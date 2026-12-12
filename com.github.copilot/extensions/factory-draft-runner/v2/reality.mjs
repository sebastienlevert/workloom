import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import { constants as bufferLimits } from 'node:buffer';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, open, readFile, readlink } from 'node:fs/promises';
import { dirname, join, win32 } from 'node:path';
import { githubHost, githubRoot, parseGitHubRemote } from '../../../../skills/setup-repo/scripts/github-target.mjs';
import { readNativeRuleAccess } from '../../../../skills/approve/scripts/native-rule-access.mjs';
import { clipTail, sanitizeText } from './sanitize.mjs';
import { digest } from '../journal.mjs';
import { byteHash, exactUtf8, reviewLimits, sectionPatch, validContextPath, validSourceSelector } from './evidence.mjs';

const MAX_BUFFER_BYTES = 16 * 1024 * 1024;
const MAX_DIRTY_BYTES = 64 * 1024 * 1024;

export class PlanDiscoveryError extends Error {}
export class PlanSourceError extends Error {}

function planInputKind(path) {
  if (/(?:^|\/)APPROVALS\.(?:md|ya?ml)$/i.test(path)) return 'merge-policy';
  if (/(?:^|\/)(?:AGENTS\.md|CLAUDE\.md|CODEOWNERS|POLICY\.md|copilot-instructions\.md|CONTRIBUTING(?:\.md)?|[^/]+\.instructions\.md)$/i.test(path)) return 'policy';
  if (/(?:^|\/)(?:issue_template|pull_request_template)(?:\/|\.|$)/i.test(path)) return 'template';
  if (/^\.github\/(?:workflows|rulesets)\//i.test(path) || /(?:^|\/)(?:DELIVERY|VALIDATION)\.md$/i.test(path)) return 'delivery';
  if (/(?:^|\/)(?:package\.json|Makefile|Cargo\.toml|pyproject\.toml|pom\.xml|build\.gradle(?:\.kts)?|go\.mod|justfile|[^/]+\.(?:sln|csproj))$/i.test(path) ||
      /(?:^|\/)(?:eslint|vitest|jest|playwright)\.config\.[cm]?[jt]s$|^scripts\/(?:validate|verify|test)[^/]*$/i.test(path)) return 'validation';
  return null;
}

export function defaultExec(file, args, options = {}) {
  const { cwd, input, timeout = 60_000, signal, env, measureStdout } = options;
  const hash = measureStdout === undefined ? null : createHash('sha256');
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
    let stdoutBytes = 0;
    let retainedBytes = 0;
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
      if (!hash) err.stdout = Buffer.concat(stdoutChunks).toString('utf8');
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
      if (hash) {
        stdoutBytes += chunk.length;
        hash.update(chunk);
        const keep = Math.min(chunk.length, measureStdout - retainedBytes);
        if (keep > 0) stdoutChunks.push(Buffer.from(chunk.subarray(0, keep)));
        retainedBytes += keep;
        return;
      }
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
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      if (code === 0) {
        if (hash) return resolve({ bytes: stdoutBytes, hash: hash.digest('hex'),
          buffer: stdoutBytes <= measureStdout ? Buffer.concat(stdoutChunks, retainedBytes) : null, stderr });
        return resolve({ stdout: Buffer.concat(stdoutChunks).toString('utf8'), stderr });
      }
      const err = new Error(`Command failed with exit code ${code}: ${file} ${args.join(' ')}`);
      err.code = code;
      if (!hash) err.stdout = Buffer.concat(stdoutChunks).toString('utf8');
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

function exactInventory(buffer) {
  const files = [];
  for (let offset = 0; offset < buffer.length;) {
    const next = buffer.indexOf(0, offset);
    assert(next > offset, 'Expected nonempty NUL-terminated Git paths.');
    files.push(exactUtf8(buffer.subarray(offset, next)));
    offset = next + 1;
  }
  return files;
}

function assertMeasurement({ bytes, hash, buffer }, limit) {
  assert(Number.isSafeInteger(bytes) && bytes >= 0 && /^[a-f0-9]{64}$/.test(hash ?? '') &&
    (bytes > limit ? buffer === null : Buffer.isBuffer(buffer) && buffer.length === bytes && byteHash(buffer) === hash),
  'Git output was not measured completely.');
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

  async function syncBase({ worktree, branch, base, expectedHead, signal }) {
    await verifyWorktree({ worktree, branch, signal });
    await git(worktree, ['fetch', 'origin', '--', `refs/heads/${base}:refs/remotes/origin/${base}`], { signal });
    const baseSha = await git(worktree, ['rev-parse', `refs/remotes/origin/${base}`], { signal });
    let headSha = await git(worktree, ['rev-parse', 'HEAD'], { signal });
    if (expectedHead && headSha !== expectedHead) throw new Error('Checkout head changed before base sync.');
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
    const headTree = await readTree({ worktree, revision: headSha, signal });
    const baseTree = baseSha && await readTree({ worktree, revision: baseSha, signal });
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
    return { branch, headSha, headTree, ...(baseSha ? { baseTree, commitsAhead: Number(countRaw) || 0 } : {}),
      dirtyFiles, conflictFiles, mergeHead, dirtyFingerprint };
  }

  async function readTree({ worktree, revision, signal }) {
    if (!isSha(revision)) throw new Error('Tree identity requires an exact revision.');
    const tree = await git(worktree, ['rev-parse', '--verify', `${revision}^{tree}`], { signal });
    if (!isSha(tree)) throw new Error('Git did not identify an exact tree.');
    return tree;
  }

  function readMergeHead(worktree, signal) {
    return git(worktree, ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD'], { signal }).catch((error) => {
      if (error.code !== 1 || signal?.aborted) throw error;
      return null;
    });
  }

  async function readDiff({ worktree, baseSha, headSha, maxBytes = reviewLimits.deltaInline, signal, evidenceVersion }) {
    if (!isSha(baseSha) || !isSha(headSha)) throw new Error('Review diff requires exact revisions.');
    const legacy = evidenceVersion === undefined;
    assert(legacy || evidenceVersion === 1, 'Unsupported candidate evidence version.');
    const patchCapacity = legacy ? reviewLimits.patchBytes : bufferLimits.MAX_LENGTH;
    const inventoryCapacity = legacy ? reviewLimits.inventoryBytes : bufferLimits.MAX_LENGTH;
    const gitDiff = (flags, measureStdout) => exec('git', ['--no-pager', ...(!legacy ? ['--no-replace-objects'] : []),
      'diff', '--no-ext-diff', '--no-textconv',
      '--no-color', '--no-renames', '--ignore-submodules=none', '--submodule=short', ...flags, baseSha, headSha, '--'],
    { cwd: worktree, signal, measureStdout, ...(!legacy && measureStdout !== undefined && { timeout: 0 }) });
    const measured = await gitDiff(['--binary', '--full-index'], patchCapacity);
    const { bytes, hash, buffer } = measured;
    assertMeasurement(measured, patchCapacity);
    const evidence = { bytes, hash, fromSha: baseSha, headSha };
    if (!buffer) return { ...evidence, problem: { missing: 'entire patch', limit: legacy ? `${patchCapacity} patch bytes` : 'native Git byte buffer capacity' } };
    let patch;
    let sections;
    let files;
    try {
      if (bytes <= maxBytes || legacy) patch = exactUtf8(buffer);
      if (bytes > maxBytes) sections = sectionPatch(buffer, hash, { legacy });
    }
    catch { return { ...evidence, problem: { missing: 'exact patch text', limit: 'strict UTF-8 round-trip' } }; }
    let inventory;
    try {
      inventory = await gitDiff(['--name-only', '-z'], inventoryCapacity);
      assertMeasurement(inventory, inventoryCapacity);
    } catch (error) {
      if (signal?.aborted) throw error;
      return { ...evidence, problem: { missing: 'complete file inventory', limit: 'successful Git inventory read' } };
    }
    if (!inventory.buffer) return { ...evidence, problem: {
      missing: `file inventory (${inventory.bytes} bytes)`, limit: legacy ? `${inventoryCapacity} inventory bytes` : 'native Git byte buffer capacity',
    } };
    try {
      files = exactInventory(inventory.buffer);
    } catch { return { ...evidence, problem: { missing: 'exact NUL-delimited file inventory', limit: 'strict UTF-8 round-trip' } }; }
    const broadPattern = /^(?:GIT binary patch|(?:(?:new|deleted) file |old |new )mode (?:120000|160000)|index .* (?:120000|160000)\r?$|Submodule )/m;
    // Mode/index records are whole short lines; the overlap also catches headers split across long-line sections.
    const broadImpact = patch !== undefined ? broadPattern.test(patch)
      : sections?.some(({ text, start, end }, i) => {
        const previous = sections[i - 1];
        const begin = previous?.start ?? start;
        const left = begin && buffer[begin - 1] !== 10 ? '\0' : '';
        const right = end < bytes.length && buffer[end] !== 10 ? '\0' : '';
        return broadPattern.test(`${left}${previous?.text ?? ''}${text}${right}`);
      });
    const common = { ...evidence, files, broadImpact, ...(!legacy && { evidenceVersion, inventoryBytes: inventory.bytes, inventoryHash: inventory.hash }) };
    if (bytes <= maxBytes) {
      let stat;
      try { ({ stdout: stat } = await gitDiff(['--stat'])); }
      catch (error) {
        if (signal?.aborted) throw error;
        // The stat is display-only; the exact patch and path inventory are already complete.
        stat = `${files.length} changed file(s); summary unavailable.`;
      }
      return { ...common, stat, patch, truncated: false };
    }
    return sections ? { ...common, sections, truncated: false } : { ...evidence, problem: {
      missing: 'complete section inventory', limit: `${reviewLimits.sections} review sections`,
    } };
  }

  async function readReviewInventory({ pr, base, baseSha, headSha, mode, files, signal }) {
    const endpoint = `${repoRoot}/pulls/${pr}`;
    const snapshot = async () => {
      const live = await ghApi(endpoint, { signal });
      assert(live?.number === pr && live.state === 'open' && live.head?.sha === headSha &&
        live.base?.ref === base && live.base?.sha === baseSha &&
        live.base?.repo?.full_name?.toLowerCase() === repository.toLowerCase(), 'Candidate changed during inventory read.');
      assert(Number.isSafeInteger(live.changed_files) && live.changed_files >= 0 && live.changed_files <= 3000,
        'GitHub file inventory is unavailable or exceeds native pagination capacity.');
      return live.changed_files;
    };
    const expected = await snapshot();
    const { stdout } = await exec('gh', ['api', '--hostname', host, `${endpoint}/files?per_page=100`, '--paginate',
      '--jq', 'map({filename, status, previous_filename}) | @json'], { signal });
    const pages = stdout.trimEnd().split(/\r?\n/).map((line) => parseJson(line, 'GitHub PR file page'));
    assert(await snapshot() === expected && Array.isArray(pages) &&
      pages.length === Math.max(1, Math.ceil(expected / 100)) &&
      pages.every((page, i) => Array.isArray(page) && page.length === Math.min(100, expected - i * 100)),
    'Incomplete GitHub PR file inventory.');
    const seen = new Set();
    const expanded = new Set();
    const valid = (path) => typeof path === 'string' && path.length && !path.includes('\0');
    const discovered = pages.flat().map(({ filename, status, previous_filename: previous }) => {
      assert(valid(filename) && !seen.has(filename) &&
        ['added', 'removed', 'modified', 'renamed', 'copied', 'changed', 'unchanged'].includes(status), 'Invalid GitHub PR file inventory.');
      seen.add(filename);
      expanded.add(filename);
      if (status === 'renamed') {
        assert(valid(previous) && previous !== filename, 'GitHub omitted the original path of a rename.');
        expanded.add(previous);
      }
      return [filename, status, status === 'renamed' ? previous : null];
    });
    // The GitHub inventory describes the full PR; a repair delta can include a path reverted out of that inventory.
    if (mode === 'full') {
      assert(expanded.size === files.length && files.every((path) => expanded.has(path)),
        'GitHub inventory differs from the verified full Git comparison.');
    }
    return digest([host, repository, pr, base, baseSha, headSha, mode, files, discovered]);
  }

  async function readReviewContext({ worktree, revision, path, start, end, signal, evidenceVersion }) {
    if (evidenceVersion === 1) {
      if (!isSha(revision) || !validSourceSelector({ path, start, end })) throw new Error('Invalid pinned source selector.');
      const get = (args, measureStdout) => exec('git', ['--no-pager', '--no-replace-objects', ...args],
        { cwd: worktree, signal, measureStdout, timeout: 0 });
      const tree = await get(['ls-tree', '-z', '--full-tree', revision, '--', `:(literal)${path}`], bufferLimits.MAX_LENGTH);
      assertMeasurement(tree, bufferLimits.MAX_LENGTH);
      const entry = tree.buffer && /^(100644|100755) blob ([a-f0-9]{40}|[a-f0-9]{64})\t([^\0]+)\0$/u.exec(exactUtf8(tree.buffer));
      if (!entry || entry[3] !== path) throw new Error('Pinned regular source blob unavailable.');
      const object = entry[2];
      const blob = await get(['cat-file', 'blob', object], bufferLimits.MAX_LENGTH);
      assertMeasurement(blob, bufferLimits.MAX_LENGTH);
      const capacity = () => Object.assign(new Error('Pinned source exceeds native Node.js capacity.'), { code: 'candidate_source_capacity' });
      if (!blob.buffer) throw capacity();
      const oid = createHash(object.length === 40 ? 'sha1' : 'sha256').update(`blob ${blob.bytes}\0`).update(blob.buffer).digest('hex');
      if (oid !== object) throw new Error('Pinned Git blob identity mismatch.');
      if (blob.buffer.includes(0)) throw new Error('Pinned source is not text.');
      const first = start ?? 1;
      let totalLines = 0, from = 0, to = blob.bytes;
      for (let offset = 0; offset < blob.bytes;) {
        if (++totalLines === first) from = offset;
        const newline = blob.buffer.indexOf(10, offset);
        offset = newline < 0 ? blob.bytes : newline + 1;
        if (totalLines === end) to = offset;
      }
      if (first > totalLines && (totalLines || start !== undefined || end !== undefined)) {
        throw new Error('Pinned range starts after end of file.');
      }
      if (from || to < blob.bytes) {
        const decoder = new TextDecoder('utf-8', { fatal: true });
        const chunkBytes = 64 * 1024;
        for (let offset = 0; offset < blob.bytes; offset += chunkBytes) {
          signal?.throwIfAborted();
          decoder.decode(blob.buffer.subarray(offset, offset + chunkBytes), { stream: true });
        }
        decoder.decode();
      }
      const range = blob.buffer.subarray(from, to);
      let text;
      try { text = exactUtf8(range); }
      catch (error) { if (error?.code === 'ERR_STRING_TOO_LONG' || error instanceof RangeError) throw capacity(); throw error; }
      return { revision, path, start: first, end: Math.min(end ?? totalLines, totalLines), totalLines, object,
        blobHash: blob.hash, blobBytes: blob.bytes, offset: from, rangeHash: byteHash(range), text };
    }
    assert(evidenceVersion === undefined, 'Unsupported candidate evidence version.');
    if (!isSha(revision) || typeof path !== 'string' || Buffer.byteLength(path) > 1024 ||
        /[\0\\]/.test(path) || path.split('/').some((part) => !part || part === '.' || part === '..') ||
        !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 ||
        end < start || end - start >= reviewLimits.contextLines) throw new Error('Invalid pinned blob range.');
    const blob = await exec('git', ['--no-pager', 'cat-file', 'blob', `${revision}:${path}`],
      { cwd: worktree, signal, measureStdout: reviewLimits.blobBytes });
    assertMeasurement(blob, reviewLimits.blobBytes);
    if (!blob.buffer) throw new Error(`Pinned blob is ${blob.bytes} bytes (limit ${reviewLimits.blobBytes}).`);
    const raw = exactUtf8(blob.buffer);
    const lines = raw.match(/[^\n]*\n|[^\n]+$/g) ?? [];
    if (end > lines.length) throw new Error(`Pinned blob has only ${lines.length} lines.`);
    const text = lines.slice(start - 1, end).join('');
    if (Buffer.byteLength(text) > reviewLimits.contextBytes) throw new Error(`Pinned range exceeds ${reviewLimits.contextBytes} context bytes.`);
    return { revision, path, start, end, blobHash: blob.hash, text };
  }

  async function readPlanContext({ worktree, revision, path, start = 1, end, signal }) {
    if (!isSha(revision) || !validContextPath(path) || !Number.isSafeInteger(start) || start < 1 ||
        (end !== undefined && (!Number.isSafeInteger(end) || end < start))) {
      throw new PlanSourceError('Plan context requires a repository-relative path and valid inclusive line coordinates.');
    }
    let blob;
    try {
      blob = await exec('git', ['--no-pager', 'cat-file', 'blob', `${revision}:${path}`],
        { cwd: worktree, signal, measureStdout: bufferLimits.MAX_STRING_LENGTH });
    } catch (error) {
      if (signal?.aborted || error?.name === 'AbortError') throw error;
      throw new PlanSourceError('The requested source blob is unavailable at the exact Plan base.');
    }
    try { assertMeasurement(blob, bufferLimits.MAX_STRING_LENGTH); }
    catch { throw new PlanSourceError('The source blob did not pass complete byte verification.'); }
    if (!blob.buffer) throw new PlanSourceError('The source blob exceeds the Node.js text decoding capacity.');
    let source;
    try { source = exactUtf8(blob.buffer); }
    catch { throw new PlanSourceError('The requested source blob is not verifiable UTF-8 text.'); }
    let totalLines = 0, from = 0, to = source.length;
    for (let offset = 0; offset < source.length;) {
      if (++totalLines === start) from = offset;
      const newline = source.indexOf('\n', offset);
      offset = newline < 0 ? source.length : newline + 1;
      if (totalLines === end) to = offset;
    }
    if (start > totalLines && (totalLines || start !== 1 || end !== undefined)) {
      throw new PlanSourceError('The requested source range starts after the end of the exact-base file.');
    }
    return { revision, path, start, end: Math.min(end ?? totalLines, totalLines),
      totalLines, blobHash: blob.hash, text: source.slice(from, to) };
  }

  async function discoverPlanInputs({ worktree, revision, endpoint, signal }) {
    let tree;
    let listing;
    try {
      tree = await readTree({ worktree, revision, signal });
      listing = await exec('git', ['--no-pager', 'ls-tree', '-r', '-z', '--full-tree', tree],
        { cwd: worktree, signal, measureStdout: reviewLimits.inventoryBytes });
      assertMeasurement(listing, reviewLimits.inventoryBytes);
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new PlanDiscoveryError('Restore a successful, measured Git tree inventory at the exact base before Plan review.');
    }
    if (!listing.buffer) throw new PlanDiscoveryError('The exact-base tree inventory exceeds its byte limit. Bound the admitted repository scope before Plan review.');
    let raw;
    try { raw = exactUtf8(listing.buffer); }
    catch { throw new PlanDiscoveryError('The exact-base tree inventory is not valid UTF-8. Reconcile the listed Git paths before Plan review.'); }
    if (raw && !raw.endsWith('\0')) throw new PlanDiscoveryError('Restore a complete NUL-terminated Git tree inventory before Plan review.');
    const entries = raw ? raw.slice(0, -1).split('\0') : [];
    const seen = new Set();
    const relevant = [];
    for (const entry of entries) {
      const match = /^(100644|100755|120000|160000) (blob|commit) ([a-f0-9]{40})\t([\s\S]+)$/.exec(entry);
      if (!match || (match[1] === '160000') !== (match[2] === 'commit')) {
        throw new PlanDiscoveryError('Reconcile an invalid exact-base Git tree inventory entry before Plan review.');
      }
      const [, mode, , oid, path] = match;
      if (seen.has(path) || path.split('/').some((part) => !part || part === '.' || part === '..')) {
        throw new PlanDiscoveryError('Reconcile an invalid or repeated exact-base Git tree path before Plan review.');
      }
      seen.add(path);
      const kind = planInputKind(path);
      if (kind) relevant.push({ mode, oid, path, kind });
    }
    if (relevant.length > 200) throw new PlanDiscoveryError('The exact-base prerequisite inventory exceeds its path limit. Bound the admitted scope before Plan review.');
    const blobs = [];
    let remaining = 4 * reviewLimits.blobBytes;
    for (const { mode, oid, path, kind } of relevant) {
      if (kind === 'merge-policy' && endpoint !== 'merge') {
        blobs.push({ path, kind, oid, appliesToEndpoint: false });
        continue;
      }
      const label = JSON.stringify(sanitizeText(path));
      if (!/^100/.test(mode)) throw new PlanDiscoveryError(`Reconcile listed prerequisite ${label}; it is not a regular Git blob at the exact base.`);
      const limit = Math.min(reviewLimits.blobBytes, remaining);
      let blob;
      try {
        blob = await exec('git', ['--no-pager', 'cat-file', 'blob', oid],
          { cwd: worktree, signal, measureStdout: limit });
        assertMeasurement(blob, limit);
        if (!blob.buffer) throw new Error('Blob exceeds its bound.');
        exactUtf8(blob.buffer);
      } catch (error) {
        if (signal?.aborted) throw error;
        throw new PlanDiscoveryError(`Restore a complete exact-base read of listed prerequisite blob ${label} before Plan review.`);
      }
      remaining -= blob.bytes;
      blobs.push({ path, kind, oid, hash: blob.hash, bytes: blob.bytes, appliesToEndpoint: true });
    }
    return { revision, tree, endpoint, scope: 'repository tree: policy, template, validation, and delivery paths',
      complete: true, inventoryHash: listing.hash, blobs };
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

  async function readChangedFiles({ worktree, fromSha, toSha, signal, evidenceVersion }) {
    if (!fromSha || !toSha || fromSha === toSha) return [];
    if (!isSha(fromSha) || !isSha(toSha)) throw new Error('Changed files require exact revisions.');
    if (evidenceVersion === 1) {
      const measured = await exec('git', ['--no-pager', '--no-replace-objects', 'diff', '--name-only', '--no-renames',
        '--ignore-submodules=none', '-z', fromSha, toSha, '--'],
      { cwd: worktree, signal, measureStdout: bufferLimits.MAX_LENGTH, timeout: 0 });
      assertMeasurement(measured, bufferLimits.MAX_LENGTH);
      if (!measured.buffer) throw new Error('Exact changed-file inventory exceeds native Git byte buffer capacity.');
      return exactInventory(measured.buffer);
    }
    const raw = await git(worktree, ['diff', '--name-only', '--no-renames', '-z', fromSha, toSha, '--'], { signal });
    return raw.split('\0').filter(Boolean);
  }

  const trustedAssociations = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);

  async function readPrFeedback({ pr, headSha, signal }) {
    const items = [];
    // 1. Query unresolved, non-outdated review threads via GraphQL; require trusted collaborator & exclude actor/bots.
    try {
      const [repoOwner, repoName] = repository.split('/');
      const data = await ghGraphql(
        `query($owner:String!,$name:String!,$number:Int!){
          repository(owner:$owner,name:$name){
            pullRequest(number:$number){
              reviewThreads(first:50){
                nodes{
                  isResolved
                  isOutdated
                  path
                  line
                  comments(last:10){
                    nodes{
                      databaseId
                      body
                      author{ login __typename }
                      authorAssociation
                      commit{ oid }
                    }
                  }
                }
              }
            }
          }
        }`,
        { owner: repoOwner, name: repoName, number: pr },
        signal
      );
      const threads = data?.repository?.pullRequest?.reviewThreads?.nodes ?? [];
      for (const thread of threads) {
        if (thread.isResolved || thread.isOutdated) continue;
        const comments = thread.comments?.nodes ?? [];
        const latest = comments.at(-1);
        if (!latest || typeof latest.body !== 'string' || !latest.body.trim()) continue;
        if (latest.body.includes('<!-- workloom:v2-')) continue;
        const login = latest.author?.login ?? '';
        if (!login || latest.author?.__typename === 'Bot') continue;
        if (login.toLowerCase() === actor.toLowerCase()) continue;
        if (!trustedAssociations.has(latest.authorAssociation)) continue;
        if (headSha && latest.commit?.oid && latest.commit.oid !== headSha) continue;
        items.push({
          id: `thread:${latest.databaseId ?? `${thread.path}:${thread.line}`}`,
          author: login,
          path: thread.path ?? null,
          line: thread.line ?? null,
          body: sanitizeText(latest.body).slice(0, 1200),
        });
      }
    } catch { /* Fall through to review-level check if GraphQL threads are unavailable. */ }

    // 2. Include active CHANGES_REQUESTED reviews bound to headSha from trusted collaborators (excluding actor/bots).
    const reviews = await ghApi(`${repoRoot}/pulls/${pr}/reviews?per_page=100`, { paginate: true, signal }).catch(() => []);
    const latestByUser = new Map();
    for (const r of Array.isArray(reviews) ? reviews : []) {
      const login = r.user?.login?.toLowerCase();
      if (!login || r.user?.type === 'Bot' || login === actor.toLowerCase()) continue;
      if (!trustedAssociations.has(r.author_association)) continue;
      if (['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(r.state)) {
        latestByUser.set(login, r);
      }
    }
    for (const r of latestByUser.values()) {
      if (r.state !== 'CHANGES_REQUESTED') continue;
      if (headSha && r.commit_id && r.commit_id !== headSha) continue;
      if (typeof r.body !== 'string' || !r.body.trim() || r.body.includes('<!-- workloom:v2-')) continue;
      items.push({
        id: `review:${r.id}`,
        author: r.user?.login ?? 'reviewer',
        path: null,
        line: null,
        body: sanitizeText(r.body).slice(0, 1200),
      });
    }
    return items;
  }

  async function readValidationInput({ worktree, revision, path, signal }) {
    assert(isSha(revision), 'Validation inputs require exact Git revisions.');
    const { stdout: text } = await exec('git', ['--no-pager', '--no-replace-objects', 'ls-tree', '--full-tree', '-z', revision, '--', `:(literal)${path}`],
      { cwd: worktree, signal });
    if (!text) return null;
    const entry = /^(100644|100755) blob ([a-f0-9]{40})\t([^\0]+)\0$/.exec(text);
    assert(entry?.[3] === path, `${path} must be a regular file at ${revision}.`);
    const limit = reviewLimits.blobBytes;
    const blob = await exec('git', ['--no-pager', '--no-replace-objects', 'cat-file', 'blob', entry[2]],
      { cwd: worktree, signal, measureStdout: limit });
    assertMeasurement(blob, limit);
    assert(blob.buffer, `${path} exceeds the validation input limit.`);
    assert(createHash('sha1').update(`blob ${blob.bytes}\0`).update(blob.buffer).digest('hex') === entry[2],
      `${path} does not match its pinned Git blob.`);
    return exactUtf8(blob.buffer);
  }

  async function resolveValidation({ worktree, headSha, baseSha, commands: explicit, signal }) {
    const whitespace = { label: 'git diff --check', file: 'git', args: ['--no-pager', 'diff', '--check', baseSha] };
    const npmCommand = (script, run = script !== 'test') => {
      const args = run ? ['run', script] : ['test'];
      return { label: ['npm', ...args].join(' '), ...(process.platform === 'win32'
        ? { file: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', 'npm', ...args] }
        : { file: 'npm', args }) };
    };
    const incomplete = (failedCommand, source, action) => ({
      ok: false, incomplete: true, failedCommand, passed: [],
      outputTail: `Required check ${failedCommand} (${source}) cannot be established. ${action}`,
    });
    const pinned = (revision, path) => readValidationInput({ worktree, revision, path, signal });
    const policy = await pinned(baseSha, 'APPROVALS.md');
    const required = [];
    for (const match of (policy ?? '').matchAll(/All required local checks must pass:\s*([^\n]*(?:\r?\n[ \t]+[^\n]+)*)/gi)) {
      const source = `APPROVALS.md:${policy.slice(0, match.index).split('\n').length} at ${baseSha}`;
      const labels = [...match[1].matchAll(/`([^`\r\n]+)`/g)].map(([, label]) => label);
      if (!labels.length || match[1].replace(/`[^`\r\n]+`|[.,\s]|\band\b/g, '')) {
        return incomplete('local validation', source, 'Specify the exact required commands in the trusted base policy.');
      }
      for (const label of labels) {
        const script = label === 'npm test' ? 'test' : /^npm run ([\w-]+)$/.exec(label)?.[1];
        const command = label === whitespace.label ? whitespace : script && npmCommand(script, label !== 'npm test');
        if (!command) return incomplete(label, source, 'Configure a supported exact command for this trusted base requirement.');
        required.push({ command, source, ...(script && { script }) });
      }
    }

    const hasOverride = explicit !== undefined && (!Array.isArray(explicit) || explicit.length > 0);
    const defaultNpmChecks = ['validate', 'test'].map((name) => [name, npmCommand(name)]);
    const manifest = !hasOverride || required.some(({ script }) => script) ||
      Array.isArray(explicit) && explicit.some((entry) => defaultNpmChecks.some(([, cmd]) =>
        entry?.label === cmd.label))
      ? await pinned(headSha, 'package.json') : null;
    let pkg;
    if (manifest !== null) {
      try { pkg = JSON.parse(manifest); }
      catch { /* An unparseable candidate manifest cannot satisfy a required npm check. */ }
    }
    const scriptDefinition = (name) => Object.hasOwn(pkg?.scripts ?? {}, name) &&
      typeof pkg.scripts[name] === 'string' && pkg.scripts[name].trim() ? pkg.scripts[name] : null;
    const commands = hasOverride ? explicit : [whitespace, ...defaultNpmChecks
      .filter(([name]) => scriptDefinition(name)).map(([, command]) => command)];
    if (!Array.isArray(commands) || commands.length > 32 || commands.some((cmd) =>
      typeof cmd?.label !== 'string' || !cmd.label.trim() || typeof cmd.file !== 'string' || !cmd.file.trim() ||
      !Array.isArray(cmd.args) || cmd.args.some((arg) => typeof arg !== 'string'))) {
      return incomplete('validation command specification', 'admitted Test configuration', 'Supply bounded executable, argument and label entries.');
    }
    const effective = commands.map(({ label, file, args }) => ({ label, file, args: [...args] }));
    if (!hasOverride) {
      for (const { command } of required) {
        if (!effective.some(({ label }) => label === command.label)) effective.push(command);
      }
    }
    if (effective.length > 32 || Buffer.byteLength(JSON.stringify({ effective, required })) > 8_000) {
      return incomplete('validation command specification', 'admitted Test configuration and trusted base', 'Supply a smaller ordered suite.');
    }
    for (const { command, source, script } of required) {
      if (script && !scriptDefinition(script)) {
        return incomplete(command.label, source, `Restore a valid tracked package.json with a nonempty "${script}" script on the candidate.`);
      }
      const named = effective.filter(({ label }) => label === command.label);
      if (named.length !== 1 || digest(named[0]) !== digest(command)) {
        return incomplete(command.label, source, 'Run the exact required executable and arguments; remove any omitted, substituted or duplicate override.');
      }
    }
    const npmChecks = [...new Map([
      ...required.filter(({ script }) => script).map(({ command, source, script }) => [script, { label: command.label, source }]),
      ...defaultNpmChecks.filter(([name, npm]) => !required.some(({ script }) => script === name) &&
        effective.some((command) => digest(command) === digest(npm)))
        .map(([name, { label }]) => [name, { label, source: 'resolved Test suite' }]),
    ]).entries()];
    if (npmChecks.length) {
      const [[, { label, source }]] = npmChecks;
      const pkgPath = join(worktree, 'package.json');
      const info = await lstat(pkgPath).catch((error) => { if (error.code !== 'ENOENT') throw error; });
      const local = info?.isFile() && info.size <= reviewLimits.blobBytes ? await readFile(pkgPath, 'utf8') : null;
      if (manifest === null || local?.replace(/\r\n/g, '\n') !== manifest.replace(/\r\n/g, '\n')) {
        return incomplete(label, source, 'Restore the owned checkout of the tracked candidate package.json before running npm.');
      }
    }
    return { ok: true, commands: effective, requirements: required,
      scripts: npmChecks.map(([name]) => [name, ...['pre', '', 'post'].map((prefix) => scriptDefinition(`${prefix}${name}`))]) };
  }

  async function runValidation({ worktree, suite, signal }) {
    const passed = [];
    for (const cmd of suite.commands) {
      try {
        await exec(cmd.file, cmd.args, { cwd: worktree, timeout: 600_000, signal });
        passed.push(cmd.label);
      } catch (error) {
        if (signal?.aborted || error?.name === 'AbortError') throw error;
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

  async function postCommentIdempotent({ number, marker, body, verify = false, beforeWrite, signal }) {
    const safeBody = `${marker}\n${sanitizeText(body)}`;
    const comments = await ghApi(`${repoRoot}/issues/${number}/comments?per_page=100`, { paginate: true, signal });
    const existing = comments.find((c) => verify ? matchesPublication(c, safeBody) &&
      c.issue_url?.endsWith(`/${repoRoot}/issues/${number}`) :
      typeof c.body === 'string' && c.body.includes(marker));
    if (existing) {
      return { id: existing.id, url: existing.html_url, reused: true };
    }
    await beforeWrite?.();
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

  async function findPublishedProof({ number, marker, bodyHash, signal }) {
    const comments = await ghApi(`${repoRoot}/issues/${number}/comments?per_page=100`, { paginate: true, signal });
    const matching = comments.filter((entry) => entry.body?.startsWith(`${marker}\n`) &&
      digest(entry.body) === bodyHash && matchesPublication(entry, entry.body) &&
      entry.issue_url?.endsWith(`/${repoRoot}/issues/${number}`));
    if (matching.length !== 1) return null;
    const { id, html_url: url, body } = matching[0];
    return { id, url, hash: digest(body) };
  }

  async function findPublishedReview({ pr, headSha, marker, bodyHash, signal }) {
    const reviews = await ghApi(`${repoRoot}/pulls/${pr}/reviews?per_page=100`, { paginate: true, signal });
    const matching = reviews.filter((entry) => typeof entry.body === 'string' &&
      entry.body.startsWith(`${marker}\n`) && digest(entry.body.slice(marker.length + 1)) === bodyHash &&
      entry.commit_id === headSha && entry.state === 'COMMENTED' && matchesPublication(entry, entry.body));
    if (matching.length !== 1) return null;
    const { id, html_url: url, body } = matching[0];
    return { id, url, hash: digest(body) };
  }

  async function postReviewIdempotent({ pr, headSha, marker, body, verify = false, reconcileOnly = false, signal }) {
    const safeBody = `${marker}\n${sanitizeText(body)}`;
    const matchesReview = (review) => review?.commit_id === headSha &&
      review.state === 'COMMENTED' && matchesPublication(review, safeBody);
    const reviews = await ghApi(`${repoRoot}/pulls/${pr}/reviews?per_page=100`, { paginate: true, signal });
    const existing = reviews.find((r) => verify ? matchesReview(r) : r.commit_id === headSha &&
      r.state === 'COMMENTED' && typeof r.body === 'string' && r.body.includes(marker));
    if (existing) {
      return { id: existing.id, url: existing.html_url, reused: true };
    }
    if (reconcileOnly) throw new Error('Review publication outcome is unverified; no write was replayed.');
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
    findPrByBranch,
    readPr,
    ensureWorktree,
    verifyWorktree,
    syncBase,
    worktreeState,
    readTree,
    discoverPlanInputs,
    readDiff,
    readReviewInventory,
    readReviewContext,
    readPlanContext,
    isAncestor,
    readReviewPolicy,
    readChangedFiles,
    readPrFeedback,
    resolveValidation,
    runValidation,
    pushBranch,
    ensureDraftPr,
    postCommentIdempotent,
    findPublishedProof,
    postReviewIdempotent,
    findPublishedReview,
    verifyPublication,
    inspectCi,
    evaluateMergeGate,
    markReady,
    squashMerge,
  };
}
