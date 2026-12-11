import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { lstat, open, readlink } from 'node:fs/promises';
import { dirname, join, win32 } from 'node:path';
import { githubHost, githubRoot, parseGitHubRemote } from '../../../../skills/setup-repo/scripts/github-target.mjs';
import { readNativeRuleAccess } from '../../../../skills/approve/scripts/native-rule-access.mjs';
import { clipTail, sanitizeText } from './sanitize.mjs';
import { digest } from '../journal.mjs';

const MAX_BUFFER_BYTES = 16 * 1024 * 1024;
const MAX_DIRTY_BYTES = 64 * 1024 * 1024;

export function defaultExec(file, args, options = {}) {
  const { cwd, input, timeout = 60_000, signal, env } = options;
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      return reject(signal.reason ?? new Error('Aborted'));
    }
    const child = spawn(file, args, {
      cwd,
      env: env ?? process.env,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const stdoutChunks = [];
    const stderrChunks = [];
    let totalBytes = 0;
    let settled = false;
    let timer;

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      try { child.kill(); } catch { /* Best-effort kill. */ }
      err.stdout = Buffer.concat(stdoutChunks).toString('utf8');
      err.stderr = Buffer.concat(stderrChunks).toString('utf8');
      reject(err);
    };
    const onAbort = () => fail(signal.reason ?? new Error('Aborted'));

    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    if (timeout > 0) {
      timer = setTimeout(() => {
        const err = new Error(`Command timed out after ${timeout}ms: ${file}`);
        err.killed = true;
        fail(err);
      }, timeout);
    }

    child.stdout.on('data', (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes > MAX_BUFFER_BYTES) return fail(new Error(`Output exceeded maxBuffer (${MAX_BUFFER_BYTES} bytes)`));
      stdoutChunks.push(chunk);
    });
    child.stderr.on('data', (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes > MAX_BUFFER_BYTES) return fail(new Error(`Output exceeded maxBuffer (${MAX_BUFFER_BYTES} bytes)`));
      stderrChunks.push(chunk);
    });
    child.stdin.on('error', () => { /* Ignore EPIPE if child exits before reading all stdin. */ });
    child.on('error', fail);
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      if (code === 0) return resolve({ stdout, stderr });
      const err = new Error(`Command failed with exit code ${code}: ${file} ${args.join(' ')}`);
      err.code = code;
      err.stdout = stdout;
      err.stderr = stderr;
      reject(err);
    });

    if (input !== undefined) child.stdin.end(input, 'utf8');
    else child.stdin.end();
  });
}

function parseJson(raw, label) {
  try {
    return JSON.parse(raw);
  } catch (error) {
    throw new Error(`Invalid JSON from ${label}: ${error.message}`);
  }
}

function isSha(value) {
  return typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
}

/**
 * Deterministic Git & GitHub Reality Layer.
 * Owns all live observations, local validation, and idempotent irreversible writes.
 */
export function createReality({
  host: rawHost,
  repository,
  actor,
  repoDir,
  exec = defaultExec,
  readNativeRules = readNativeRuleAccess,
} = {}) {
  const host = githubHost(rawHost);
  const repoRoot = `repos/${repository}`;
  const [owner] = repository.split('/');

  async function git(cwd, args, options = {}) {
    const { stdout } = await exec('git', ['--no-pager', ...args], { cwd, ...options });
    return stdout.trim();
  }

  async function ghApi(endpoint, { method = 'GET', body, paginate = false, signal } = {}) {
    const args = ['api', '--hostname', host, endpoint, '--method', method];
    if (paginate) args.push('--paginate', '--slurp');
    let input;
    if (body !== undefined) {
      args.push('--input', '-');
      input = JSON.stringify(body);
    }
    const { stdout } = await exec('gh', args, { input, signal });
    const parsed = parseJson(stdout, `gh api ${endpoint}`);
    return paginate && Array.isArray(parsed) ? parsed.flat() : parsed;
  }

  async function ghGraphql(query, variables = {}, signal) {
    const response = await ghApi('graphql', { method: 'POST', body: { query, variables }, signal });
    if (response.errors?.length || !response.data) {
      throw new Error(`GitHub GraphQL error: ${response.errors?.[0]?.message ?? 'missing data'}`);
    }
    return response.data;
  }

  async function readIssue(issueNumber, signal) {
    const data = await ghApi(`${repoRoot}/issues/${issueNumber}`, { signal });
    if (data.number !== issueNumber || data.pull_request || typeof data.title !== 'string' ||
        !('body' in data) || (data.body !== null && typeof data.body !== 'string')) {
      throw new Error('Could not read original issue acceptance.');
    }
    return {
      number: data.number,
      title: data.title,
      body: data.body ?? '',
      state: data.state,
      url: data.html_url ?? `${githubRoot({ host, repository })}/issues/${issueNumber}`,
      updatedAt: data.updated_at ?? null,
    };
  }

  async function readRemoteRef(branch, signal) {
    const data = await ghApi(`${repoRoot}/git/ref/heads/${encodeURIComponent(branch)}`, { signal });
    const sha = data?.object?.sha;
    if (!isSha(sha)) throw new Error(`Could not resolve remote ref ${branch}`);
    return sha;
  }

  async function readPublishedBranch({ worktree, branch, signal }) {
    const ref = `refs/heads/${branch}`;
    const output = await git(worktree, ['ls-remote', '--refs', 'origin', ref], { signal });
    if (!output) return null;
    const [sha, observed, extra] = output.split('\t');
    if (!isSha(sha) || observed !== ref || extra !== undefined) throw new Error('Published branch could not be verified.');
    return sha;
  }

  async function findPrByBranch(branch, signal) {
    const list = await ghApi(`${repoRoot}/pulls?state=all&head=${encodeURIComponent(`${owner}:${branch}`)}&per_page=10`, { signal });
    if (!Array.isArray(list) || !list.length) return null;
    const pr = list.find((item) => item.state === 'open') ?? list.find((item) => item.merged_at) ?? list[0];
    return {
      number: pr.number,
      nodeId: pr.node_id,
      url: pr.html_url,
      title: pr.title,
      body: pr.body ?? '',
      state: pr.merged_at ? 'merged' : pr.state,
      isDraft: Boolean(pr.draft),
      headSha: pr.head?.sha,
      baseSha: pr.base?.sha,
      baseRef: pr.base?.ref,
      headRef: pr.head?.ref,
      headRepoFullName: pr.head?.repo?.full_name ?? null,
      baseRepoFullName: pr.base?.repo?.full_name ?? null,
      mergeCommitSha: pr.merge_commit_sha ?? null,
    };
  }

  async function readPr(prNumber, signal) {
    const pr = await ghApi(`${repoRoot}/pulls/${prNumber}`, { signal });
    return {
      number: pr.number,
      nodeId: pr.node_id,
      url: pr.html_url,
      title: pr.title,
      body: pr.body ?? '',
      state: pr.merged ? 'merged' : pr.state,
      isDraft: Boolean(pr.draft),
      mergeable: pr.mergeable,
      headSha: pr.head?.sha,
      headRef: pr.head?.ref,
      baseSha: pr.base?.sha,
      baseRef: pr.base?.ref,
      headRepoFullName: pr.head?.repo?.full_name ?? null,
      baseRepoFullName: pr.base?.repo?.full_name ?? null,
      author: pr.user?.login ?? null,
      authorType: pr.user?.type ?? 'User',
      authorAssociation: pr.author_association ?? null,
      mergeCommitSha: pr.merge_commit_sha ?? null,
    };
  }

  async function resolveBaseRepo(worktree, signal) {
    const candidates = [repoDir, dirname(worktree), process.cwd()].filter(Boolean);
    for (const candidate of candidates) {
      if (!existsSync(candidate)) continue;
      try {
        await git(candidate, ['rev-parse', '--git-dir'], { signal });
        return candidate;
      } catch { /* Not a Git repo; try next candidate. */ }
    }
    return repoDir ?? dirname(worktree);
  }

  async function verifyOrigin(cwd, signal) {
    for (const [kind, flags] of [['fetch', []], ['push', ['--push']]]) {
      let target;
      try {
        const { stdout } = await exec('git', ['--no-pager', 'remote', 'get-url', ...flags, '--all', 'origin'], { cwd, signal });
        target = parseGitHubRemote(stdout.replace(/\r?\n$/, ''));
      } catch {
        signal?.throwIfAborted();
      }
      if (target?.host !== host || target.repository !== repository.toLowerCase()) {
        throw new Error(`Checkout origin ${kind} destination does not match the admitted GitHub repository.`);
      }
    }
  }

  async function verifyWorktree({ worktree, branch, signal }) {
    if (await git(worktree, ['rev-parse', '--show-prefix'], { signal }) !== '' ||
        await git(worktree, ['branch', '--show-current'], { signal }) !== branch) {
      throw new Error('Checkout root or branch does not match the admitted worktree.');
    }
    await verifyOrigin(worktree, signal);
  }

  async function ensureWorktree({ worktree, branch, base, signal }) {
    if (existsSync(join(worktree, '.git'))) {
      await verifyWorktree({ worktree, branch, signal });
      return { worktree, reused: true };
    }
    const baseRepo = await resolveBaseRepo(worktree, signal);
    await verifyOrigin(baseRepo, signal);
    await git(baseRepo, ['fetch', 'origin', '--prune', '--', `refs/heads/${base}:refs/remotes/origin/${base}`], { signal });
    let branchExists = false;
    try {
      const ref = await git(baseRepo, ['for-each-ref', '--format=%(refname)', '--', `refs/heads/${branch}`], { signal });
      branchExists = ref.trim() === `refs/heads/${branch}`;
    } catch { /* Treat missing ref as new branch. */ }
    if (branchExists) {
      await git(baseRepo, ['worktree', 'add', '--', worktree, branch], { signal });
    } else {
      await git(baseRepo, ['worktree', 'add', '-b', branch, '--', worktree, `refs/remotes/origin/${base}`], { signal });
    }
    return { worktree, reused: false };
  }

  async function syncBase({ worktree, branch, base, expectedHead, expectedBase, signal }) {
    await verifyWorktree({ worktree, branch, signal });
    await git(worktree, ['fetch', 'origin', '--', `refs/heads/${base}:refs/remotes/origin/${base}`], { signal });
    const baseSha = await git(worktree, ['rev-parse', `refs/remotes/origin/${base}`], { signal });
    let headSha = await git(worktree, ['rev-parse', 'HEAD'], { signal });
    if (expectedHead && headSha !== expectedHead) throw new Error('Checkout head changed before base sync.');
    if (expectedBase && baseSha !== expectedBase) throw new Error('Target base changed before decision continuation.');
    const mergeHead = await readMergeHead(worktree, signal);
    if (mergeHead) {
      if (mergeHead !== baseSha) throw new Error('Unfinished merge targets an earlier base; reconcile it before continuing.');
      const files = await git(worktree, ['diff', '--name-only', '--diff-filter=U'], { signal });
      return { status: 'conflicts', baseSha, headSha, conflictFiles: files ? files.split(/\r?\n/) : [] };
    }
    try {
      await git(worktree, ['merge-base', '--is-ancestor', baseSha, expectedHead ?? 'HEAD'], { signal });
      return { status: 'up-to-date', baseSha, headSha, conflictFiles: [] };
    } catch { /* Not an ancestor yet; merge non-destructively. */ }

    try {
      await git(worktree, ['merge', '--no-ff', '--no-edit', baseSha], { signal });
    } catch {
      const conflictsRaw = await git(worktree, ['diff', '--name-only', '--diff-filter=U'], { signal });
      const conflictFiles = conflictsRaw ? conflictsRaw.split(/\r?\n/).filter(Boolean) : [];
      if (!conflictFiles.length) throw new Error('Git merge failed without conflict markers');
      return { status: 'conflicts', baseSha, headSha, conflictFiles };
    }
    if (expectedHead) {
      const [merged, ...parents] = (await git(worktree, ['rev-list', '--parents', '-1', 'HEAD'], { signal })).split(' ');
      if (!isSha(merged) || parents.length !== 2 || parents[0] !== expectedHead || parents[1] !== baseSha) {
        throw new Error('Checkout head is not the observed base sync commit.');
      }
      headSha = merged;
    } else {
      headSha = await git(worktree, ['rev-parse', 'HEAD'], { signal });
    }
    return { status: 'merged', baseSha, headSha, conflictFiles: [] };
  }

  async function dirtyContent(worktree, entries, signal) {
    const paths = [...new Set(entries.map((entry) => entry.slice(3)))].sort();
    if (paths.length > 512) throw new Error('Dirty checkout exceeds the content evidence path bound.');
    let remaining = MAX_DIRTY_BYTES;
    const files = [];
    const sameStat = (a, b) => a && b && ['dev', 'ino', 'mode', 'size', 'mtimeNs', 'ctimeNs'].every((key) => a[key] === b[key]);
    const stat = (path) => lstat(path, { bigint: true }).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    for (const path of paths) {
      signal?.throwIfAborted();
      const parts = path.split('/');
      if (path.includes('\ufffd') || process.platform === 'win32' && win32.isAbsolute(path) ||
          parts.some((part) => !part || part === '.' || part === '..' || part.toLowerCase() === '.git' ||
            process.platform === 'win32' && /[\\:]/.test(part))) {
        throw new Error('Dirty checkout contains an unsupported path.');
      }
      let parent = worktree;
      for (const part of parts.slice(0, -1)) {
        parent = join(parent, part);
        const info = await stat(parent);
        if (info && !info.isDirectory()) throw new Error('Dirty checkout path traverses a non-directory.');
      }
      const file = join(worktree, ...parts);
      const before = await stat(file);
      if (!before) {
        files.push([path, null]);
        continue;
      }
      if (before.isSymbolicLink()) {
        files.push([path, 'link', (await readlink(file, { encoding: 'buffer' })).toString('base64')]);
      } else if (before.isFile() && before.size <= BigInt(remaining)) {
        const handle = await open(file, 'r');
        try {
          if (!sameStat(before, await handle.stat({ bigint: true }))) throw new Error('Dirty checkout changed while reading its contents.');
          const hash = createHash('sha256');
          let bytes = 0;
          for await (const chunk of handle.createReadStream({ autoClose: false, end: Number(before.size), signal })) {
            bytes += chunk.length;
            hash.update(chunk);
          }
          if (BigInt(bytes) !== before.size || !sameStat(before, await handle.stat({ bigint: true }))) {
            throw new Error('Dirty checkout changed while reading its contents.');
          }
          remaining -= bytes;
          files.push([path, Number(before.mode), hash.digest('hex')]);
        } finally {
          await handle.close();
        }
      } else {
        throw new Error('Dirty checkout contains an unsupported entry or exceeds the content evidence byte bound.');
      }
      if (!sameStat(before, await stat(file))) throw new Error('Dirty checkout changed while reading its contents.');
    }
    return files;
  }

  async function worktreeState({ worktree, baseSha, includeDirtyContent = false, signal }) {
    const headSha = await git(worktree, ['rev-parse', 'HEAD'], { signal });
    const branch = await git(worktree, ['branch', '--show-current'], { signal });
    const countRaw = baseSha ? await git(worktree, ['rev-list', '--count', `${baseSha}..HEAD`], { signal }) : null;
    const statusArgs = ['status', '--porcelain=v1', '--untracked-files=all', '--ignore-submodules=none'];
    const dirtyRaw = includeDirtyContent
      ? (await exec('git', ['--no-pager', ...statusArgs, '-z', '--no-renames'], { cwd: worktree, signal })).stdout
      : await git(worktree, statusArgs, { signal });
    const dirtyFiles = dirtyRaw.split(includeDirtyContent ? '\0' : /\r?\n/).filter(Boolean);
    const conflictsRaw = await git(worktree, ['diff', '--name-only', '--diff-filter=U'], { signal });
    const conflictFiles = conflictsRaw ? conflictsRaw.split(/\r?\n/).filter(Boolean) : [];
    const mergeHead = await readMergeHead(worktree, signal);
    let dirtyFingerprint;
    if (includeDirtyContent && dirtyFiles.length) {
      const index = await git(worktree, ['ls-files', '--stage', '-z'], { signal });
      dirtyFingerprint = digest([index, await dirtyContent(worktree, dirtyFiles, signal)]);
    }
    return { branch, headSha, ...(baseSha ? { commitsAhead: Number(countRaw) || 0 } : {}), dirtyFiles, conflictFiles, mergeHead, dirtyFingerprint };
  }

  function readMergeHead(worktree, signal) {
    return git(worktree, ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD'], { signal }).catch((error) => {
      if (error.code !== 1 || signal?.aborted) throw error;
      return null;
    });
  }

  async function readDiff({ worktree, baseSha, headSha, maxBytes = 48_000, signal }) {
    if (!isSha(baseSha) || !isSha(headSha)) throw new Error('Review diff requires exact revisions.');
    const gitDiff = (flags) => exec('git', ['--no-pager', 'diff', '--no-ext-diff', '--no-textconv',
      '--no-color', '--no-renames', '--ignore-submodules=none', '--submodule=short', ...flags, baseSha, headSha, '--'], { cwd: worktree, signal });
    const [{ stdout: stat }, { stdout: filesRaw }, { stdout: rawPatch }] = await Promise.all([
      gitDiff(['--stat']), gitDiff(['--name-only', '-z']), gitDiff(['--binary', '--full-index']),
    ]);
    const files = filesRaw.split('\0').filter(Boolean);
    const broadImpact = /^(?:GIT binary patch|(?:(?:new|deleted) file |old |new )mode (?:120000|160000)|index .* (?:120000|160000)\r?$|Submodule )/m.test(rawPatch);
    const truncated = Buffer.byteLength(rawPatch, 'utf8') > maxBytes;
    const patch = truncated
      ? `${Buffer.from(rawPatch, 'utf8').subarray(0, maxBytes).toString('utf8')}\n...[diff truncated at ${maxBytes} bytes; inspect files directly in worktree]`
      : rawPatch;
    return { stat, files, patch, truncated, broadImpact };
  }

  async function isAncestor({ worktree, fromSha, toSha, signal }) {
    if (!isSha(fromSha) || !isSha(toSha)) return false;
    await git(worktree, ['merge-base', '--is-ancestor', fromSha, toSha], { signal });
    return true;
  }

  async function readReviewPolicy({ base }) {
    const native = readNativeRules({ host, repository, branch: base });
    if (!native.login || native.login.toLowerCase() !== actor.toLowerCase() ||
        !native.identityVerified || !native.writeAccessVerified) {
      throw new Error('Authenticated actor or repository write access does not match the admitted item.');
    }
    const verified = (api, allowed) => {
      const reads = native.reads?.filter((read) => read?.api === api);
      return reads?.length === 1 && allowed.includes(reads[0].availability);
    };
    if (native.status === 'blocked' || native.reads?.length !== 2 ||
        !verified('branch-protection', ['available', 'not-protected', 'feature-unavailable']) ||
        !verified('effective-rules', ['available', 'feature-unavailable'])) {
      throw new Error('Could not verify applicable native review policy.');
    }
    return digest(native.reads);
  }

  async function readChangedFiles({ worktree, fromSha, toSha, signal }) {
    if (!fromSha || !toSha || fromSha === toSha) return [];
    if (!isSha(fromSha) || !isSha(toSha)) throw new Error('Changed files require exact revisions.');
    const raw = await git(worktree, ['diff', '--name-only', '--no-renames', '-z', fromSha, toSha, '--'], { signal });
    return raw.split('\0').filter(Boolean);
  }

  const trustedAssociations = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);
  const knownAssociations = new Set([...trustedAssociations, 'CONTRIBUTOR', 'FIRST_TIMER', 'FIRST_TIME_CONTRIBUTOR', 'MANNEQUIN', 'NONE']);
  const hasReviewerIdentity = (login, type, association) =>
    typeof login === 'string' && login.trim() && typeof type === 'string' && type.trim() && knownAssociations.has(association);
  const isTrustedReviewer = (login, type, association) =>
    type !== 'Bot' && login.toLowerCase() !== actor.toLowerCase() && trustedAssociations.has(association);
  const hasFeedbackBody = (body) => typeof body === 'string' && body.trim() &&
    !/^<!-- workloom:v2-[\w:-]+ -->$/.test(body.trim());

  async function readPrFeedback({ pr, headSha, requireComplete = false, signal }) {
    let complete = true;
    const incomplete = (error) => {
      if (requireComplete || signal?.aborted || error?.name === 'AbortError') throw error;
      complete = false;
    };
    const [repoOwner, repoName] = repository.split('/');
    const target = { owner: repoOwner, name: repoName, number: pr };
    const commentFields = 'pageInfo{ hasNextPage endCursor } nodes{ id databaseId body author{ login __typename } authorAssociation }';
    const exactPull = (data) => {
      const pull = data?.repository?.pullRequest;
      if (!isSha(headSha) || pull?.headRefOid !== headSha) {
        throw new Error('Review feedback could not be verified on the exact PR head.');
      }
      return pull;
    };
    async function* readConnection(budget, readPage, label, initialPage) {
      const cursors = new Set();
      let after = null;
      let page = initialPage;
      while (true) {
        if (page === undefined) {
          if (budget.pages-- <= 0) throw new Error(`${label} scan could not be completed within the page limit.`);
          page = await readPage(after);
        }
        if (!Array.isArray(page?.nodes) || page.nodes.some((node) => !node) || typeof page.pageInfo?.hasNextPage !== 'boolean') {
          throw new Error(`${label} page could not be verified.`);
        }
        yield* page.nodes;
        if (!page.pageInfo.hasNextPage) return;
        after = page.pageInfo.endCursor;
        if (typeof after !== 'string' || !after || cursors.has(after)) throw new Error(`${label} cursor could not be verified.`);
        cursors.add(after);
        page = undefined;
      }
    }
    const readThreads = async (after) => {
      const data = await ghGraphql(
        `query($owner:String!,$name:String!,$number:Int!,$after:String){
          repository(owner:$owner,name:$name){
            pullRequest(number:$number){
              headRefOid
              reviewThreads(first:50, after:$after){
                pageInfo{ hasNextPage endCursor }
                nodes{
                  id
                  isResolved
                  isOutdated
                  path
                  line
                  comments(first:20){ ${commentFields} }
                }
              }
            }
          }
        }`,
        { ...target, after },
        signal
      );
      return exactPull(data)?.reviewThreads;
    };
    const readComments = async (thread, after) => {
      if (!thread) throw new Error('Review thread identity could not be verified.');
      const data = await ghGraphql(
        `query($owner:String!,$name:String!,$number:Int!,$thread:ID!,$after:String!){
          repository(owner:$owner,name:$name){ pullRequest(number:$number){ headRefOid } }
          node(id:$thread){ ... on PullRequestReviewThread{ id comments(first:20, after:$after){ ${commentFields} } } }
        }`,
        { ...target, thread, after },
        signal
      );
      exactPull(data);
      if (data?.node?.id !== thread) throw new Error('Review comment page no longer matches the original thread.');
      return data.node.comments;
    };
    const readSnapshot = async () => {
      const entries = [];
      const fingerprint = createHash('sha256');
      const record = (...fields) => fingerprint.update(digest(fields));
      const budget = { pages: 20 };
      const threadIds = new Set();
      const commentIds = new Set();
      try {
        for await (const thread of readConnection(budget, readThreads, 'Review thread')) {
          if (typeof thread.id !== 'string' || !thread.id ||
              typeof thread.isResolved !== 'boolean' || typeof thread.isOutdated !== 'boolean') {
            throw new Error('Review thread identity or state could not be verified.');
          }
          if (threadIds.has(thread.id)) incomplete(new Error('Review thread repeated during pagination.'));
          threadIds.add(thread.id);
          record('thread', thread.id, thread.isResolved, thread.isOutdated, thread.path, thread.line);
          if (thread.isResolved) continue;
          if (!thread.comments) throw new Error('Review thread comments could not be verified.');
          // The live thread state determines applicability, not the comment's original commit or latest reply.
          for await (const comment of readConnection(budget, (after) => readComments(thread.id, after), 'Review comment', thread.comments)) {
            const id = comment.databaseId ?? comment.id;
            const { login, __typename: type } = comment.author ?? {};
            const association = comment.authorAssociation;
            if (!(Number.isSafeInteger(id) || typeof id === 'string' && id) ||
                !hasReviewerIdentity(login, type, association) || typeof comment.body !== 'string') {
              incomplete(new Error('Review comment identity, reviewer identity or body could not be verified.'));
              continue;
            }
            if (commentIds.has(String(id))) incomplete(new Error('Review comment repeated during pagination.'));
            commentIds.add(String(id));
            record('comment', id, login, type, association, comment.body);
            if (!isTrustedReviewer(login, type, association) || !hasFeedbackBody(comment.body)) continue;
            entries.push({
              id: `thread:${id}`,
              author: login,
              path: thread.path ?? null,
              line: thread.line ?? null,
              ...(thread.isOutdated && { outdated: true }),
              body: sanitizeText(comment.body),
            });
          }
        }
      } catch (error) {
        incomplete(error);
      }

      const reviews = await ghApi(`${repoRoot}/pulls/${pr}/reviews?per_page=100`, { paginate: true, signal }).catch((error) => {
        incomplete(error);
        return [];
      });
      if (!Array.isArray(reviews)) incomplete(new Error('Review-level feedback could not be verified.'));
      const latestOpinionByUser = new Map();
      const commentedReviews = [];
      const reviewIds = new Set();
      for (const r of Array.isArray(reviews) ? reviews : []) {
        const { login, type } = r?.user ?? {};
        const association = r?.author_association;
        if (!Number.isSafeInteger(r?.id) || reviewIds.has(r.id) ||
            !hasReviewerIdentity(login, type, association) ||
            !['APPROVED', 'CHANGES_REQUESTED', 'COMMENTED', 'DISMISSED', 'PENDING'].includes(r.state) ||
            r.body !== null && typeof r.body !== 'string') {
          incomplete(new Error('Review-level feedback identity, state, body or reviewer identity could not be verified.'));
          continue;
        }
        reviewIds.add(r.id);
        record('review', r.id, login, type, association, r.state, r.commit_id, r.body);
        if (!isTrustedReviewer(login, type, association)) continue;
        // Dismissal retracts that review, not another active request from the same reviewer.
        if (r.state === 'APPROVED' || r.state === 'CHANGES_REQUESTED') {
          latestOpinionByUser.set(login.toLowerCase(), r);
        } else if (r.state === 'COMMENTED') {
          commentedReviews.push(r);
        }
      }
      const activeRequests = [...latestOpinionByUser.values()].filter((review) => review.state === 'CHANGES_REQUESTED');
      for (const r of commentedReviews.concat(activeRequests)) {
        if (r.state !== 'CHANGES_REQUESTED' && !hasFeedbackBody(r.body)) continue;
        entries.push({
          id: `review:${r.id}`,
          author: r.user.login,
          path: null,
          line: null,
          state: r.state,
          reviewedHead: isSha(r.commit_id) ? r.commit_id : null,
          body: sanitizeText(r.body),
        });
      }
      return { entries, fingerprint: fingerprint.digest('hex') };
    };
    const first = await readSnapshot();
    const entries = first.entries;
    if (complete) {
      // The exact head alone cannot detect thread resolutions or edits between pages.
      const second = await readSnapshot();
      if (!complete || first.fingerprint !== second.fingerprint) {
        incomplete(new Error('PR feedback changed while verifying the paginated scan.'));
        entries.push(...second.entries);
      }
    }
    if (complete) {
      try {
        exactPull(await ghGraphql(
          'query($owner:String!,$name:String!,$number:Int!){ repository(owner:$owner,name:$name){ pullRequest(number:$number){ headRefOid } } }',
          target, signal));
      } catch (error) {
        incomplete(error);
      }
    }
    return { entries, complete };
  }

  function detectValidationCommands(worktree, baseSha, explicitCommands) {
    if (Array.isArray(explicitCommands) && explicitCommands.length) {
      return explicitCommands;
    }
    const commands = [{ label: 'git diff --check', file: 'git', args: ['--no-pager', 'diff', '--check', baseSha] }];
    const pkgPath = join(worktree, 'package.json');
    if (existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
        const npmCmd = (npmArgs) => process.platform === 'win32'
          ? { file: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', 'npm', ...npmArgs] }
          : { file: 'npm', args: npmArgs };
        if (pkg.scripts?.validate) commands.push({ label: 'npm run validate', ...npmCmd(['run', 'validate']) });
        if (pkg.scripts?.test) commands.push({ label: 'npm test', ...npmCmd(['test']) });
      } catch { /* Fall back to whitespace check if package.json cannot be parsed. */ }
    }
    return commands;
  }

  async function runValidation({ worktree, baseSha, commands: explicit, signal }) {
    const commands = detectValidationCommands(worktree, baseSha, explicit);
    const passed = [];
    for (const cmd of commands) {
      try {
        await exec(cmd.file, cmd.args, { cwd: worktree, timeout: 600_000, signal });
        passed.push(cmd.label);
      } catch (error) {
        const combined = [error.stdout, error.stderr, error.message].filter(Boolean).join('\n');
        return {
          ok: false,
          passed,
          failedCommand: cmd.label,
          outputTail: clipTail(combined, 8192),
        };
      }
    }
    return { ok: true, passed, failedCommand: null, outputTail: '' };
  }

  async function pushBranch({ worktree, branch, expectedHead, signal }) {
    await verifyWorktree({ worktree, branch, signal });
    const headSha = await git(worktree, ['rev-parse', 'HEAD'], { signal });
    if (expectedHead && headSha !== expectedHead) throw new Error('Checkout head changed before push.');
    await git(worktree, ['push', 'origin', `${expectedHead ?? 'HEAD'}:refs/heads/${branch}`], { signal });
    const remoteSha = await readRemoteRef(branch, signal);
    if (remoteSha !== headSha) {
      throw new Error(`Push verification failed: local ${headSha} != remote ${remoteSha}`);
    }
    return headSha;
  }

  async function ensureDraftPr({ branch, base, issue, title, body, signal }) {
    const existing = await findPrByBranch(branch, signal);
    if (existing && existing.state === 'open') {
      if (existing.baseRef && existing.baseRef !== base) {
        throw new Error(`Open PR #${existing.number} targets base "${existing.baseRef}", expected "${base}"`);
      }
      return { ...existing, created: false };
    }
    const created = await ghApi(`${repoRoot}/pulls`, {
      method: 'POST',
      body: { title, head: branch, base, body: sanitizeText(body), draft: true },
      signal,
    });
    const verified = await readPr(created.number, signal);
    return { ...verified, created: true };
  }

  const matchesPublication = (entry, safeBody) => typeof safeBody === 'string' && entry?.body === safeBody &&
    entry.user?.login?.toLowerCase() === actor.toLowerCase() && Number.isSafeInteger(entry.id) &&
    typeof entry.html_url === 'string' && entry.html_url.startsWith(`${githubRoot({ host, repository })}/`);

  async function postCommentIdempotent({ number, marker, body, verify = false, signal }) {
    const safeBody = `${marker}\n${sanitizeText(body)}`;
    const comments = await ghApi(`${repoRoot}/issues/${number}/comments?per_page=100`, { paginate: true, signal });
    const existing = comments.find((c) => verify ? matchesPublication(c, safeBody) &&
      c.issue_url?.endsWith(`/${repoRoot}/issues/${number}`) :
      typeof c.body === 'string' && c.body.includes(marker));
    if (existing) {
      return { id: existing.id, url: existing.html_url, reused: true };
    }
    const posted = await ghApi(`${repoRoot}/issues/${number}/comments`, {
      method: 'POST',
      body: { body: safeBody },
      signal,
    });
    if (verify && (!matchesPublication(posted, safeBody) || !posted.issue_url?.endsWith(`/${repoRoot}/issues/${number}`))) {
      throw new Error('Proof publication could not be verified.');
    }
    return { id: posted.id, url: posted.html_url, reused: false };
  }

  async function postReviewIdempotent({ pr, headSha, marker, body, verify = false, signal }) {
    const safeBody = `${marker}\n${sanitizeText(body)}`;
    const matchesReview = (review) => review?.commit_id === headSha &&
      review.state === 'COMMENTED' && matchesPublication(review, safeBody);
    const reviews = await ghApi(`${repoRoot}/pulls/${pr}/reviews?per_page=100`, { paginate: true, signal });
    const existing = reviews.find((r) => verify ? matchesReview(r) : r.commit_id === headSha &&
      r.state === 'COMMENTED' && typeof r.body === 'string' && r.body.includes(marker));
    if (existing) {
      return { id: existing.id, url: existing.html_url, reused: true };
    }
    const posted = await ghApi(`${repoRoot}/pulls/${pr}/reviews`, {
      method: 'POST',
      body: { commit_id: headSha, event: 'COMMENT', body: safeBody },
      signal,
    });
    if (verify && !matchesReview(posted)) throw new Error('Independent review publication could not be verified.');
    return { id: posted.id, url: posted.html_url, reused: false };
  }

  async function verifyPublication({ kind, number, headSha, ref, signal }) {
    const endpoint = kind === 'review'
      ? `${repoRoot}/pulls/${number}/reviews/${ref.id}`
      : `${repoRoot}/issues/comments/${ref.id}`;
    const entry = await ghApi(endpoint, { signal });
    return entry?.id === ref.id && entry.html_url === ref.url &&
      matchesPublication(entry, entry.body) && digest(entry.body) === ref.hash &&
      (kind === 'review' ? entry.commit_id === headSha && entry.state === 'COMMENTED'
        : entry.issue_url?.endsWith(`/${repoRoot}/issues/${number}`));
  }

  async function inspectCi({ headSha, signal }) {
    const response = await ghApi(`${repoRoot}/commits/${headSha}/check-runs?per_page=100`, { signal });
    const runs = Array.isArray(response?.check_runs) ? response.check_runs : [];
    if (!runs.length) return { status: 'none', checks: [], failedChecks: [], logTail: '' };
    const pending = runs.filter((r) => r.status !== 'completed');
    const failed = runs.filter((r) => r.status === 'completed' &&
      !['success', 'skipped', 'neutral'].includes(r.conclusion));
    if (failed.length) {
      let logTail = '';
      for (const check of failed.slice(0, 2)) {
        const match = /\/actions\/runs\/(\d+)/.exec(check.details_url ?? check.html_url ?? '');
        if (!match) continue;
        try {
          const { stdout } = await exec('gh', ['run', 'view', match[1], '--repo', `${host}/${repository}`, '--log-failed'], { signal });
          logTail += `\n### ${check.name} (run ${match[1]})\n${clipTail(stdout, 4096)}`;
        } catch (err) {
          logTail += `\n### ${check.name}\n${clipTail(err.stdout || err.stderr || check.output?.summary || '', 2048)}`;
        }
      }
      return {
        status: 'failed',
        checks: runs.map((r) => ({ name: r.name, status: r.status, conclusion: r.conclusion })),
        failedChecks: failed.map((r) => ({ name: r.name, conclusion: r.conclusion, url: r.html_url })),
        logTail: logTail.trim(),
      };
    }
    if (pending.length) {
      return {
        status: 'pending',
        checks: runs.map((r) => ({ name: r.name, status: r.status, conclusion: r.conclusion })),
        failedChecks: [],
        logTail: '',
      };
    }
    return {
      status: 'passed',
      checks: runs.map((r) => ({ name: r.name, status: r.status, conclusion: r.conclusion })),
      failedChecks: [],
      logTail: '',
    };
  }

  async function evaluateMergeGate({ worktree, base, baseSha, headSha, pr, issue, reviewUrl, hasMergeConsent, signal }) {
    if (!hasMergeConsent) {
      return { eligible: false, reason: 'Explicit merge consent (--runner --merge) is required to merge.' };
    }
    const liveBase = await readRemoteRef(base, signal);
    if (liveBase !== baseSha) {
      return { eligible: false, baseMoved: true, liveBase, reason: `Base branch ${base} moved to ${liveBase.slice(0, 12)}` };
    }
    const livePr = await readPr(pr, signal);
    if (livePr.state !== 'open' || livePr.headSha !== headSha || livePr.baseRef !== base) {
      return { eligible: false, reason: `PR #${pr} state (${livePr.state}), head (${livePr.headSha}), or base (${livePr.baseRef} != ${base}) changed.` };
    }
    if (!new RegExp(`^Closes #${issue}\\b`, 'm').test(livePr.body)) {
      return { eligible: false, reason: `PR #${pr} body is missing standalone "Closes #${issue}".` };
    }

    const reviews = await ghApi(`${repoRoot}/pulls/${pr}/reviews?per_page=100`, { paginate: true, signal });
    // Evaluate latest decisive review state per reviewer so a newer approval supersedes an older request.
    const latestByReviewer = new Map();
    for (const review of reviews) {
      const reviewer = review.user?.login?.toLowerCase();
      if (!reviewer) continue;
      if (['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(review.state)) {
        latestByReviewer.set(reviewer, review);
      }
    }
    if ([...latestByReviewer.values()].some((r) => r.state === 'CHANGES_REQUESTED')) {
      return { eligible: false, reason: 'PR has an active CHANGES_REQUESTED review.' };
    }

    // Native branch rules check (both legacy branch protection and repository rulesets)
    let nativeRules;
    try {
      nativeRules = readNativeRules({ host, repository, branch: base });
    } catch (error) {
      return { eligible: false, reason: `Could not verify native branch rules: ${error.message}` };
    }
    if (nativeRules.status === 'blocked') {
      return { eligible: false, reason: 'Native branch protection or write access could not be verified.' };
    }
    if (nativeRules.login && nativeRules.login.toLowerCase() !== actor.toLowerCase()) {
      return { eligible: false, reason: `Authenticated GitHub login "${nativeRules.login}" does not match bound actor "${actor}".` };
    }

    const reads = Array.isArray(nativeRules.reads) ? nativeRules.reads : [];
    const protection = reads.find((r) => r.api === 'branch-protection')?.data;
    const effectiveRules = reads.find((r) => r.api === 'effective-rules')?.data;
    const rulesList = Array.isArray(effectiveRules) ? effectiveRules : [];

    if (rulesList.some((rule) => rule.type === 'merge_queue')) {
      return { eligible: false, reason: 'Branch rules require native merge queue submission instead of direct squash merge.' };
    }

    let requiredApprovals = protection?.required_pull_request_reviews?.required_approving_review_count ?? 0;
    for (const rule of rulesList) {
      if (rule.type === 'pull_request') {
        const count = rule.parameters?.required_approving_review_count ?? 0;
        if (count > requiredApprovals) requiredApprovals = count;
      }
    }
    const currentApprovals = new Set(
      [...latestByReviewer.values()]
        .filter((r) => r.state === 'APPROVED' && r.commit_id === headSha &&
          r.user?.login?.toLowerCase() !== actor.toLowerCase() && r.user?.type !== 'Bot')
        .map((r) => r.user.login.toLowerCase())
    ).size;
    if (requiredApprovals > currentApprovals) {
      return { eligible: false, reason: `Branch rules require ${requiredApprovals} independent approval(s); ${currentApprovals} present.` };
    }

    // Required status checks from both legacy branch protection and effective rulesets
    const requiredContexts = new Set();
    for (const ctxName of protection?.required_status_checks?.contexts ?? []) {
      if (typeof ctxName === 'string' && ctxName) requiredContexts.add(ctxName);
    }
    for (const check of protection?.required_status_checks?.checks ?? []) {
      if (typeof check?.context === 'string' && check.context) requiredContexts.add(check.context);
    }
    for (const rule of rulesList) {
      if (rule.type === 'required_status_checks') {
        for (const check of rule.parameters?.required_status_checks ?? []) {
          if (typeof check?.context === 'string' && check.context) requiredContexts.add(check.context);
        }
      }
    }
    if (requiredContexts.size > 0) {
      const ci = await inspectCi({ headSha, signal });
      const passedNames = new Set(
        ci.checks.filter((c) => c.status === 'completed' && c.conclusion === 'success').map((c) => c.name)
      );
      const missing = [...requiredContexts].filter((name) => !passedNames.has(name));
      if (missing.length) {
        return { eligible: false, reason: `Required status checks not yet green on ${headSha.slice(0, 12)}: ${missing.join(', ')}.` };
      }
    }

    // Inspect exact file modes (block symlinks/submodules from autonomous merge)
    const rawDiff = await git(worktree, ['diff', '--raw', '--no-abbrev', baseSha, headSha], { signal });
    const modesByPath = new Map();
    const modeKind = (mode) => mode === '120000' ? 'symlink' : mode === '160000' ? 'submodule' : mode === '000000' ? undefined : 'file';
    for (const line of rawDiff.split(/\r?\n/).filter(Boolean)) {
      const match = /^:(\d{6}) (\d{6}) [a-f0-9]+ [a-f0-9]+ [A-Z]\d*\t(.+)$/.exec(line);
      if (!match) continue;
      const paths = match[3].split('\t');
      const entry = { previousKind: modeKind(match[1]) ?? 'file', kind: modeKind(match[2]) ?? 'file' };
      modesByPath.set(paths.at(-1), entry);
      if (entry.kind === 'symlink' || entry.kind === 'submodule' ||
        entry.previousKind === 'symlink' || entry.previousKind === 'submodule') {
        return { eligible: false, reason: `High-risk diff blocked autonomous merge: ${entry.kind}/${entry.previousKind} change in ${paths.at(-1)}.` };
      }
    }

    // Discover trusted base policy files (root APPROVALS.yml/.yaml + nested policies) cleanly via git ls-tree
    let treePaths = [];
    try {
      const treeRaw = await git(worktree, ['ls-tree', '-r', '--name-only', baseSha], { signal });
      treePaths = treeRaw ? treeRaw.split(/\r?\n/).filter(Boolean) : [];
    } catch {
      treePaths = [];
    }
    const rootPolicyPath = treePaths.find((p) => /^APPROVALS\.yml$/i.test(p)) ??
      treePaths.find((p) => /^APPROVALS\.yaml$/i.test(p)) ??
      null;
    const nestedPolicies = treePaths.filter((p) => p !== rootPolicyPath && /(?:^|\/)APPROVALS\.ya?ml$/i.test(p));
    if (nestedPolicies.length > 0 && !rootPolicyPath) {
      return {
        eligible: false,
        reason: `Nested APPROVALS policy file(s) present without a root policy (${nestedPolicies.join(', ')}); autonomous merge blocked.`,
      };
    }

    let policyYaml = null;
    if (rootPolicyPath) {
      try {
        policyYaml = await git(worktree, ['show', `${baseSha}:${rootPolicyPath}`], { signal });
      } catch (error) {
        return { eligible: false, reason: `Could not read trusted base ${rootPolicyPath}: ${sanitizeText(error.message ?? String(error))}` };
      }
    } else if (treePaths.length === 0) {
      // Fallback when ls-tree is unavailable in mocks or shallow environments
      for (const candidate of ['APPROVALS.yml', 'APPROVALS.yaml']) {
        try {
          policyYaml = await git(worktree, ['show', `${baseSha}:${candidate}`], { signal });
          break;
        } catch { /* Verified absent. */ }
      }
    }

    if (policyYaml !== null) {
      let parsePolicy, evaluatePolicy;
      try {
        ({ parsePolicy, evaluatePolicy } = await import('../../../../skills/approve/scripts/approval-policy.mjs'));
      } catch (error) {
        return {
          eligible: false,
          reason: `APPROVALS.yml is present on ${base} but the deterministic policy evaluator could not be loaded: ${sanitizeText(error.message ?? String(error))}`,
        };
      }
      const filesRaw = await ghApi(`${repoRoot}/pulls/${pr}/files?per_page=100`, { paginate: true, signal });
      const commitsRaw = await ghApi(`${repoRoot}/pulls/${pr}/commits?per_page=100`, { paginate: true, signal });
      const files = filesRaw.map((f) => {
        const modes = modesByPath.get(f.filename) ?? { kind: 'file', previousKind: 'file' };
        return {
          path: f.filename,
          ...(f.previous_filename ? { previousPath: f.previous_filename } : {}),
          status: f.status,
          additions: f.additions,
          deletions: f.deletions,
          kind: modes.kind,
          previousKind: modes.previousKind,
        };
      });

      const isFork = Boolean(livePr.headRepoFullName && livePr.baseRepoFullName &&
        livePr.headRepoFullName.toLowerCase() !== livePr.baseRepoFullName.toLowerCase());
      const openerLogin = livePr.author ?? actor;
      const openerWrite = openerLogin.toLowerCase() === actor.toLowerCase() ||
        ['OWNER', 'MEMBER', 'COLLABORATOR'].includes(livePr.authorAssociation);

      const authorMap = new Map();
      authorMap.set(openerLogin.toLowerCase(), {
        login: openerLogin,
        kind: livePr.authorType === 'Bot' ? 'bot' : 'human',
        writeAccess: openerWrite,
      });
      let authorsComplete = Array.isArray(commitsRaw) && commitsRaw.length > 0;
      let latestCommitAuthor = openerLogin;
      for (const commit of Array.isArray(commitsRaw) ? commitsRaw : []) {
        const login = commit?.author?.login;
        if (!login) {
          authorsComplete = false;
          continue;
        }
        const key = login.toLowerCase();
        if (!authorMap.has(key)) {
          authorMap.set(key, {
            login,
            kind: commit.author?.type === 'Bot' ? 'bot' : 'human',
            writeAccess: key === actor.toLowerCase(),
          });
        }
        if (commit.sha === headSha) latestCommitAuthor = login;
      }
      const authors = [...authorMap.values()];
      const outsideContributor = isFork || !openerWrite || authors.some((a) => !a.writeAccess);

      const highRiskPathPattern = /(?:^|\/)(?:APPROVALS\.(?:md|ya?ml)|AGENTS\.md|CODEOWNERS|\.git[^/]*)$|^\.github\//i;
      const totalDiffLines = files.reduce((sum, f) => sum + (f.additions ?? 0) + (f.deletions ?? 0), 0);
      const isTextOnly = files.length > 0 && files.every((f) => /\.(?:md|txt)$/i.test(f.path));
      const touchesPolicyOrCi = files.some((f) => highRiskPathPattern.test(f.path) || (f.previousPath && highRiskPathPattern.test(f.previousPath)));
      const changeRisk = touchesPolicyOrCi || outsideContributor
        ? 'high'
        : isTextOnly && files.length <= 10 && totalDiffLines <= 300
          ? 'low'
          : 'moderate';

      let evaluation;
      try {
        const policy = parsePolicy(policyYaml);
        evaluation = evaluatePolicy(policy, {
          headSha,
          baseSha,
          base,
          filesComplete: true,
          authorsComplete,
          approvalsComplete: true,
          isFork,
          outsideContributor,
          files,
          authors,
          openedBy: openerLogin,
          latestCommit: { authorLogin: latestCommitAuthor, pusherLogin: actor },
          approvals: [...latestByReviewer.values()].map((r) => {
            const login = r.user?.login ?? '';
            const writeAccess = login.toLowerCase() === actor.toLowerCase() ||
              ['OWNER', 'MEMBER', 'COLLABORATOR'].includes(r.author_association);
            return {
              login,
              kind: r.user?.type === 'Bot' ? 'bot' : 'human',
              writeAccess,
              state: r.state,
              commitId: r.commit_id,
            };
          }),
          evaluatedAt: new Date().toISOString(),
          nestedPolicies,
          classifiers: {
            'copilot/code_review': { headSha, baseSha, status: 'complete', value: 'pass', source: reviewUrl ?? `Exact-head review on ${headSha}` },
            'repo/change_risk': { headSha, baseSha, status: 'complete', value: changeRisk, values: ['low', 'moderate', 'high', 'unknown'], source: `Factory v2 deterministic risk classifier (${files.length} files, ${totalDiffLines} lines)` },
            'repo/maintainer_signoff': { headSha, baseSha, status: 'complete', value: 'pass', values: ['pass', 'absent'], source: 'Explicit --runner --merge conditional consent from verified maintainer.' },
          },
        });
      } catch (error) {
        return {
          eligible: false,
          reason: `APPROVALS.yml evaluation failed closed: ${sanitizeText(error.message ?? String(error))}`,
        };
      }
      if (!evaluation.policySatisfied) {
        return { eligible: false, reason: `APPROVALS.yml blocked merge: ${evaluation.reasons.join('; ')}` };
      }
    }

    return { eligible: true, pr: livePr };
  }

  async function markReady({ pr, nodeId, headSha, base, baseSha, signal }) {
    const live = await readPr(pr, signal);
    if (live.state !== 'open' || live.headSha !== headSha || (nodeId && live.nodeId !== nodeId) ||
        (base && live.baseRef !== base) || (baseSha && live.baseSha !== baseSha)) {
      throw new Error(`PR #${pr} changed before marking ready`);
    }
    if (!live.isDraft) return live;
    await ghGraphql(
      'mutation($id:ID!){markPullRequestReadyForReview(input:{pullRequestId:$id}){pullRequest{id isDraft headRefOid}}}',
      { id: nodeId ?? live.nodeId },
      signal
    );
    const verified = await readPr(pr, signal);
    if (verified.isDraft || verified.state !== 'open' || verified.headSha !== headSha ||
        (base && verified.baseRef !== base) || (baseSha && verified.baseSha !== baseSha)) {
      throw new Error(`PR #${pr} ready transition could not be verified`);
    }
    return verified;
  }

  async function squashMerge({ pr, headSha, base, baseSha, issue, title, signal }) {
    const liveBase = await readRemoteRef(base, signal);
    if (liveBase !== baseSha) {
      return { merged: false, baseMoved: true, liveBase };
    }
    await ghApi(`${repoRoot}/pulls/${pr}/merge`, {
      method: 'PUT',
      body: {
        sha: headSha,
        merge_method: 'squash',
        commit_title: title,
        commit_message: `Closes #${issue}\n\nCo-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>`,
      },
      signal,
    });
    const verifiedPr = await readPr(pr, signal);
    const verifiedIssue = await readIssue(issue, signal);
    if (verifiedPr.state !== 'merged' || !verifiedPr.mergeCommitSha) {
      throw new Error(`PR #${pr} merge could not be verified after submission`);
    }
    return {
      merged: true,
      mergeCommitSha: verifiedPr.mergeCommitSha,
      baseRepoFullName: verifiedPr.baseRepoFullName,
      issueClosed: verifiedIssue.state === 'closed',
    };
  }

  return {
    host,
    repository,
    actor,
    readIssue,
    readRemoteRef,
    readPublishedBranch,
    findPrByBranch,
    readPr,
    ensureWorktree,
    verifyWorktree,
    syncBase,
    worktreeState,
    readDiff,
    isAncestor,
    readReviewPolicy,
    readChangedFiles,
    readPrFeedback,
    runValidation,
    pushBranch,
    ensureDraftPr,
    postCommentIdempotent,
    postReviewIdempotent,
    verifyPublication,
    inspectCi,
    evaluateMergeGate,
    markReady,
    squashMerge,
  };
}
