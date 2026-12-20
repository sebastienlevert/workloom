import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import { constants as bufferLimits } from 'node:buffer';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, readdir, readFile, readlink, realpath, rename, rmdir, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep, win32 } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { githubHost, githubRoot, parseGitHubRemote } from '../../../../skills/setup-repo/scripts/github-target.mjs';
import { readNativeRuleAccess } from '../../../../skills/approve/scripts/native-rule-access.mjs';
import { parseFactoryRouting, validateValidationPolicy } from '../../../../skills/factory/scripts/phase-config.mjs';
import { clipTail, sanitizeText } from './sanitize.mjs';
import { digest } from '../journal.mjs';
import { conflictUnexpectedFiles, matchesPrTarget } from './base-integration.mjs';
import { sourceSnapshot } from './source-recovery.mjs';
import { byteHash, exactUtf8, issueAcceptance, reviewLimits, sectionPatch, validContextPath, validSourceSelector } from './evidence.mjs';
import { publicReviewPaths } from './review-publication.mjs';

const MAX_BUFFER_BYTES = 16 * 1024 * 1024;
const MAX_DIRTY_BYTES = 64 * 1024 * 1024;
const validationsInFlight = new Set();
const otherGitOperations = ['CHERRY_PICK_HEAD', 'REVERT_HEAD', 'REBASE_HEAD', 'MERGE_AUTOSTASH',
  'rebase-apply', 'rebase-merge', 'sequencer', 'BISECT_START', 'index.lock'];

const dependencyReadReasons = {
  transient: 'GitHub or its connection remained unavailable after three read attempts',
  access: 'GitHub denied access; verify the current account and repository access',
  throttled: 'GitHub rate-limited the request; wait for the limit to reset',
  missing: 'GitHub returned HTTP 404; verify endpoint availability and issue access',
  format: 'GitHub returned malformed or incomplete dependency pages',
  identity: 'GitHub returned inconsistent or duplicate dependency identities',
  cli: 'GitHub CLI could not be started',
  unknown: 'the GitHub CLI read failed for an unclassified reason',
};

export class DependencyReadError extends Error {
  constructor(kind) {
    super(dependencyReadReasons[kind] ?? dependencyReadReasons.unknown);
  }
}

export const publicationReadExhausted = 'GitHub issue read failed after three bounded attempts';

function classifyGitHubRead(error) {
  if (error?.killed === true) return 'transient';
  if (['ENOENT', 'EACCES', 'EPERM'].includes(error?.code) && !error.exited) return 'cli';
  if (!error?.exited || error.code !== 1 || typeof error.stderr !== 'string') return 'unknown';
  const stderr = error.stderr.trim();
  const http = /^gh: [^\r\n]* \(HTTP ([1-5]\d{2})\)$/m.exec(stderr)?.[1];
  if (http === '429' || http === '403' && /\b(?:rate limit|abuse detection)\b/i.test(stderr)) return 'throttled';
  if (http === '401' || http === '403' || /^To get started with GitHub CLI, (?:please )?run:\s*gh auth login\b/.test(stderr)) return 'access';
  if (http === '404') return 'missing';
  if (['408', '500', '502', '503', '504'].includes(http) ||
      !http && /\b(?:connection reset by peer|connection timed out|TLS handshake timeout|temporary failure in name resolution|Client\.Timeout exceeded)\b|:\s*(?:unexpected )?EOF$/m.test(stderr)) {
    return 'transient';
  }
  return 'unknown';
}
const gitBlobHash = (bytes) => createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
function lfBlobFromCrlf(bytes) {
  const raw = bytes.toString('latin1');
  if (!raw.includes('\r\n') || /\x00|\r(?!\n)|(?<!\r)\n/.test(raw)) return;
  return gitBlobHash(Buffer.from(raw.replaceAll('\r\n', '\n'), 'latin1'));
}
const statKeys = ['dev', 'ino', 'mode', 'size', 'birthtimeNs', 'mtimeNs', 'ctimeNs'];
const statIdentity = (stat) => statKeys.map((key) => String(stat[key]));
const sameStat = (a, b, opening = false) => a && b && statKeys.every((key) =>
  a[key] === b[key] || opening && process.platform === 'win32' && key === 'ctimeNs');

export class PlanDiscoveryError extends Error {}
export class PlanSourceError extends Error {}
export class PlanSourceMissing extends PlanSourceError {}
export class CandidateSourceMissing extends Error {}

async function loadApprovalRuntime(path) {
  try { return await import(path); }
  catch { throw new Error('Packaged approval runtime could not be loaded. Update or reinstall Workloom before retrying delivery.'); }
}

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
      const error = signal.reason ?? new Error('Aborted');
      if (error && typeof error === 'object') {
        error.executionStarted = false;
        error.executionSettled = true;
      }
      return reject(error);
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
      err.executionStarted = Boolean(child.pid);
      err.executionSettled = !child.pid;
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
      err.exited = Number.isInteger(code);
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

function nulRecords(raw, name, emptyAllowed = false) {
  if (raw === '' && emptyAllowed) return [];
  if (typeof raw !== 'string' || !raw.endsWith('\0') || /\uFFFD/.test(raw)) throw new Error('Invalid or incomplete ' + name + '.');
  return raw.slice(0, -1).split('\0');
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
  ownedQueue,
} = {}) {
  const host = githubHost(rawHost);
  const repoRoot = `repos/${repository}`;
  const [owner] = repository.split('/');
  const gitEnv = { ...process.env, GIT_NO_REPLACE_OBJECTS: '1', GIT_OPTIONAL_LOCKS: '0' };

  async function git(cwd, args, options = {}) {
    const { stdout } = await exec('git', ['--no-pager', ...args], { cwd, env: gitEnv, ...options });
    return stdout.trim();
  }

  async function ghApi(endpoint, { method = 'GET', body, paginate = false, rawPages = false, signal,
    retryPublicationRead = false } = {}) {
    const args = ['api', '--hostname', host, endpoint, '--method', method];
    if (paginate) args.push('--paginate', '--slurp');
    let input;
    if (body !== undefined) {
      args.push('--input', '-');
      input = JSON.stringify(body);
    }
    const read = () => exec('gh', args, { input, signal });
    let response;
    if (retryPublicationRead) {
      assert(method === 'GET' && body === undefined && !paginate, 'Publication retries require a single read-only GET.');
      for (const wait of [250, 750, null]) {
        signal?.throwIfAborted();
        try { response = await read(); break; }
        catch (error) {
          signal?.throwIfAborted();
          if (classifyGitHubRead(error) !== 'transient') throw error;
          if (wait === null) throw new Error(publicationReadExhausted);
          await delay(wait, undefined, { signal });
        }
      }
    } else response = await read();
    const { stdout } = response;
    const parsed = parseJson(stdout, `gh api ${endpoint}`);
    if (!paginate) return parsed;
    if (!Array.isArray(parsed) || !parsed.length || !rawPages && parsed.some((page) => !Array.isArray(page))) {
      throw new Error('Incomplete paginated response from ' + endpoint + '.');
    }
    return rawPages ? parsed : parsed.flat();
  }

  async function ghGraphql(query, variables = {}, signal) {
    const response = await ghApi('graphql', { method: 'POST', body: { query, variables }, signal });
    if (response.errors?.length || !response.data) {
      throw new Error(`GitHub GraphQL error: ${response.errors?.[0]?.message ?? 'missing data'}`);
    }
    return response.data;
  }

  async function readIssue(issueNumber, signal, strict = false, { retryPublicationRead } = {}) {
    const data = await ghApi(`${repoRoot}/issues/${issueNumber}`, { signal, retryPublicationRead });
    if (data.number !== issueNumber || data.pull_request || typeof data.title !== 'string' ||
        !('body' in data) || (data.body !== null && typeof data.body !== 'string')) {
      throw new Error('Could not read original issue acceptance.');
    }
    if (strict && (data.html_url?.toLowerCase() !== `${githubRoot({ host, repository })}/issues/${issueNumber}` ||
        typeof data.node_id !== 'string' || !data.node_id || !['open', 'closed'].includes(data.state))) {
      throw new Error('Canonical issue identity and state could not be verified.');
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

  async function readOwnerContext({ issue: issueNumber, signal }) {
    const query = `query($owner:String!,$repo:String!,$issue:Int!,$after:String){
      repository(owner:$owner,name:$repo){nameWithOwner issue(number:$issue){
        id number url title body state createdAt updatedAt lastEditedAt author{login} editor{login}
        comments(first:100,after:$after){totalCount pageInfo{hasNextPage endCursor}
          nodes{id url body createdAt lastEditedAt author{login} editor{login}}
        }
      }}
    }`;
    const comments = new Map();
    const cursors = new Set();
    const root = `${githubRoot({ host, repository })}/issues/${issueNumber}`;
    const revision = (row) => row.lastEditedAt ?? row.createdAt;
    const revisionAuthor = (row) => (row.lastEditedAt ? row.editor : row.author)?.login ?? null;
    let after = null, issue, count;
    do {
      const data = await ghGraphql(query, { owner, repo: repository.split('/')[1], issue: issueNumber, after }, signal);
      const row = data.repository?.issue;
      const page = row?.comments;
      if (data.repository?.nameWithOwner?.toLowerCase() !== repository.toLowerCase() || row?.number !== issueNumber ||
          row.url?.toLowerCase() !== root.toLowerCase() || !row.id || typeof row.title !== 'string' ||
          typeof row.body !== 'string' || !['OPEN', 'CLOSED'].includes(row.state) || !row.updatedAt || !row.createdAt ||
          !Number.isSafeInteger(page?.totalCount) || page.totalCount < 0 || page.totalCount > 500 ||
          !Array.isArray(page.nodes) || typeof page.pageInfo?.hasNextPage !== 'boolean') {
        throw new Error('Complete original issue context could not be verified.');
      }
      const observed = { nodeId: row.id, number: row.number, url: row.url, title: row.title, body: row.body,
        state: row.state.toLowerCase(), updatedAt: row.updatedAt, revision: revision(row),
        // GitHub does not attribute all title/body changes to a single editor.
        revisionAuthor: row.lastEditedAt === row.updatedAt ? revisionAuthor(row) : null };
      if (issue && (digest(issue) !== digest(observed) || count !== page.totalCount)) {
        throw new Error('Issue context changed during pagination; no partial projection was accepted.');
      }
      issue = observed;
      count = page.totalCount;
      for (const comment of page.nodes) {
        const databaseId = Number(comment?.url?.split('#issuecomment-')[1]);
        if (!comment?.id || comments.has(comment.id) || !Number.isSafeInteger(databaseId) || databaseId <= 0 ||
            comment.url?.toLowerCase() !== `${root.toLowerCase()}#issuecomment-${databaseId}` ||
            typeof comment.body !== 'string' || !revision(comment)) {
          throw new Error('Issue comment identity or revision could not be verified.');
        }
        comments.set(comment.id, { id: comment.id, databaseId, body: comment.body,
          author: comment.author?.login ?? null, revision: revision(comment), revisionAuthor: revisionAuthor(comment) });
      }
      after = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
      if (page.pageInfo.hasNextPage && (!after || cursors.has(after) || !page.nodes.length || comments.size >= count)) {
        throw new Error('Issue comment pagination did not advance.');
      }
      cursors.add(after);
    } while (after);
    if (comments.size !== count) throw new Error('Issue comment projection is incomplete.');
    return { issue, comments: [...comments.values()] };
  }

  async function readBatchRepository(signal, { writable = false } = {}) {
    const data = await ghApi(repoRoot, { signal });
    if (data.full_name?.toLowerCase() !== repository.toLowerCase() ||
        data.html_url?.toLowerCase() !== githubRoot({ host, repository }).toLowerCase() ||
        (writable && (data.archived !== false || data.disabled !== false)) ||
        typeof data.default_branch !== 'string' || !data.default_branch) {
      throw new Error('Canonical GitHub repository and target could not be verified.');
    }
    return data.default_branch;
  }

  async function readBatchPrerequisites(issue, signal) {
    const endpoint = `${repoRoot}/issues/${issue}/dependencies/blocked_by?per_page=100`;
    let stdout;
    for (const wait of [250, 750, null]) {
      signal?.throwIfAborted();
      try {
        ({ stdout } = await exec('gh', ['api', '--hostname', host, endpoint, '--method', 'GET', '--paginate', '--slurp'],
          { signal, timeout: 12_000 }));
        break;
      } catch (error) {
        signal?.throwIfAborted();
        const kind = classifyGitHubRead(error);
        if (kind !== 'transient' || wait === null) throw new DependencyReadError(kind);
        await delay(wait, undefined, { signal });
      }
    }
    signal?.throwIfAborted();
    let pages;
    try { pages = JSON.parse(stdout); } catch { throw new DependencyReadError('format'); }
    if (!Array.isArray(pages) || !pages.length || pages.some((page) =>
      !Array.isArray(page) || page.length > 100 || pages.length > 1 && !page.length)) throw new DependencyReadError('format');
    const seen = new Set();
    return pages.flat().map((item) => {
      const match = typeof item?.html_url === 'string' &&
        /^https:\/\/([^/]+)\/([^/]+\/[^/]+)\/issues\/([1-9]\d*)$/i.exec(item.html_url);
      const target = match && parseGitHubRemote(`https://${match[1]}/${match[2]}`);
      if (!target || target.host !== host || item.pull_request || !Number.isSafeInteger(item.number) ||
          item.number !== Number(match[3]) || typeof item.repository_url !== 'string' || item.repository_url.toLowerCase() !==
            `${host === 'github.com' ? 'https://api.github.com' : `https://${host}/api/v3`}/repos/${target.repository}` ||
          seen.has(item.html_url.toLowerCase())) {
        throw new DependencyReadError('identity');
      }
      seen.add(item.html_url.toLowerCase());
      return { ...target, issue: item.number };
    });
  }

  async function readHistoricalBatchDelivery({ issue, base, exact, signal }) {
    base ??= await readBatchRepository(signal);
    const closing = 'number id headRefOid baseRefName merged mergeCommit{oid} repository{nameWithOwner} ' +
      'closingIssuesReferences(first:100){totalCount pageInfo{hasNextPage} nodes{number repository{nameWithOwner}}}';
    const data = await ghGraphql('query($owner:String!,$repo:String!,$issue:Int!){repository(owner:$owner,name:$repo){' +
      'nameWithOwner issue(number:$issue){number state timelineItems(last:1,itemTypes:[CLOSED_EVENT,REOPENED_EVENT]){' +
      'nodes{__typename ... on ClosedEvent{closer{__typename ... on PullRequest{' + closing + '} ' +
      '... on Commit{oid associatedPullRequests(first:100){totalCount pageInfo{hasNextPage} nodes{' + closing + '}}}}}}}}}}',
    { owner, repo: repository.split('/')[1], issue }, signal);
    const node = data.repository?.issue;
    if (data.repository?.nameWithOwner?.toLowerCase() !== repository.toLowerCase() || node?.number !== issue ||
        !['OPEN', 'CLOSED'].includes(node.state)) throw new Error('Issue closure identity is unavailable.');
    if (node.state !== 'CLOSED') return null;
    const event = node.timelineItems?.nodes;
    if (!Array.isArray(event) || event.length !== 1 || event[0]?.__typename !== 'ClosedEvent') return null;
    const closer = event[0].closer;
    const complete = (connection) => connection?.pageInfo?.hasNextPage === false && Array.isArray(connection.nodes) &&
      connection.totalCount === connection.nodes.length;
    if (closer?.__typename === 'Commit' && !complete(closer.associatedPullRequests)) {
      throw new Error('Could not verify all PRs associated with the issue closing commit.');
    }
    const candidates = closer?.__typename === 'PullRequest' ? [closer] : closer?.__typename === 'Commit'
      ? closer.associatedPullRequests.nodes.filter((pr) => pr?.mergeCommit?.oid === closer.oid) : [];
    const linked = candidates.filter((pr) => {
      if (pr?.merged !== true || !Number.isSafeInteger(pr.number) || !pr.id || !isSha(pr.headRefOid) || !isSha(pr.mergeCommit?.oid) ||
          pr.baseRefName !== base || pr.repository?.nameWithOwner?.toLowerCase() !== repository.toLowerCase()) return false;
      if (exact && (pr.number !== exact.pr || pr.id !== exact.nodeId || pr.headRefOid !== exact.headSha ||
          pr.mergeCommit.oid !== exact.mergeCommitSha)) return false;
      if (!complete(pr.closingIssuesReferences)) throw new Error('Closing issue references are not verifiably complete.');
      return pr.closingIssuesReferences.nodes.some((ref) => ref?.number === issue &&
        ref.repository?.nameWithOwner?.toLowerCase() === repository.toLowerCase());
    });
    if (linked.length !== 1) return null;
    const pr = linked[0];
    const tip = await readRemoteRef(base, signal);
    const commit = pr.mergeCommit.oid;
    if (tip !== commit) {
      const compare = await ghApi(`${repoRoot}/compare/${commit}...${tip}?per_page=1`, { signal });
      if (!['ahead', 'identical'].includes(compare.status) || compare.merge_base_commit?.sha !== commit) return null;
    }
    return { pr: pr.number, nodeId: pr.id, headSha: pr.headRefOid, mergeCommitSha: commit, base };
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

  async function readResetPublishedBranch({ worktree, branch, signal }) {
    const root = await resolveBaseRepo(worktree, signal);
    await verifyOrigin(root, signal);
    return readPublishedBranch({ worktree: root, branch, signal });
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
    if (!Number.isSafeInteger(prNumber) || prNumber < 1) throw new Error('Exactly one PR number is required.');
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
      authorType: pr.user?.type ?? null,
      authorAssociation: pr.author_association ?? null,
      mergeCommitSha: pr.merge_commit_sha ?? null,
      commits: pr.commits,
      changedFiles: pr.changed_files,
      additions: pr.additions,
      deletions: pr.deletions,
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

  async function verifyBatchDestination({ branch, worktree, base }, signal) {
    if (await readBatchRepository(signal, { writable: true }) !== base) throw new Error('Original Factory batch target branch changed.');
    await verifyOrigin(repoDir, signal);
    if (branch === base || await lstat(worktree).then(() => true, (error) => {
      if (error.code !== 'ENOENT') throw error;
      return false;
    })) throw new Error('Reserved batch worktree is already occupied.');
    if (await git(repoDir, ['for-each-ref', '--format=%(refname)', '--', `refs/heads/${branch}`], { signal }) ||
        await git(repoDir, ['ls-remote', '--heads', 'origin', `refs/heads/${branch}`], { signal }) ||
        await findPrByBranch(branch, signal)) throw new Error('Reserved batch branch or PR is already occupied.');
  }

  async function readBatchPolicy({ base, baseSha }, signal) {
    await verifyOrigin(repoDir, signal);
    await git(repoDir, ['fetch', '--no-tags', '--no-write-fetch-head', 'origin', '--', `refs/heads/${base}`], { signal });
    const pins = await readPolicyPins({ worktree: repoDir, baseSha, files: [], signal });
    if (await readRemoteRef(base, signal) !== baseSha) throw new Error('Target moved during batch admission.');
    return pins.fingerprint;
  }

  async function verifyWorktree({ worktree, branch, signal }) {
    if (await git(worktree, ['rev-parse', '--show-prefix'], { signal }) !== '' ||
        await git(worktree, ['branch', '--show-current'], { signal }) !== branch) {
      throw new Error('Checkout root or branch does not match the admitted worktree.');
    }
    await verifyOrigin(worktree, signal);
  }

  async function readRestartCheckout({ worktree, branch }, signal) {
    assertWorktreeEnvironment();
    await verifyOrigin(repoDir, signal);
    const ref = `refs/heads/${branch}`;
    const rows = (await git(repoDir, ['worktree', 'list', '--porcelain', '-z'], { signal }))
      .split('\0\0').filter(Boolean).map((row) => row.split('\0'));
    const pathKey = (value) => {
      const path = resolve(value);
      return process.platform === 'win32' ? path.toLowerCase() : path;
    };
    const registered = rows.filter((row) => row.includes(`branch ${ref}`) ||
      row[0].startsWith('worktree ') && pathKey(row[0].slice(9)) === pathKey(worktree));
    const listing = await git(repoDir, ['for-each-ref', '--format=%(refname) %(objectname)', '--', ref], { signal });
    const local = listing ? listing.split('\n').find((line) => line.startsWith(`${ref} `))?.slice(ref.length + 1) : null;
    assert(!local || isSha(local), 'Old local branch tip is unreadable.');
    const entry = await lstat(worktree).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (!entry) {
      assert(!registered.length, 'A registered checkout is missing or still occupies the old branch.');
      return { worktree: null, local: local ?? null };
    }
    assert(local && entry.isDirectory() && pathKey(await realpath(worktree)) === pathKey(worktree) &&
      registered.length === 1 && registered[0].includes(`branch ${ref}`) &&
      pathKey(registered[0][0].slice(9)) === pathKey(worktree) &&
      registered[0].includes(`HEAD ${local}`) && !registered[0].some((line) => /^(?:locked|prunable)\b/.test(line)),
    'Old checkout is not an unlocked, uniquely registered worktree on the exact branch.');
    const { gitDir, id } = await worktreeIdentity({ worktree, branch, signal });
    await assertIdleIndex(worktree, gitDir, signal);
    assert(!await git(worktree, ['status', '--porcelain=v1', '--untracked-files=all', '--ignored=matching'], { signal }),
      'The old checkout contains uncommitted, untracked or ignored files. No files were removed.');
    const state = await worktreeState({ worktree, includeDirtyContent: true, signal });
    assert(state.headSha === local && !state.dirtyFiles.length && !state.conflictFiles.length && !state.mergeHead,
      'Old checkout changed during verification.');
    return { worktree, local, identity: id, state };
  }

  async function verifyRestartIssuePulls({ issue, prior, signal }) {
    const data = await ghGraphql('query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){' +
      'issue(number:$number){number closedByPullRequestsReferences(first:100){totalCount ' +
      'nodes{number state repository{nameWithOwner}} pageInfo{hasNextPage}}}}}',
    { owner, name: repository.split('/')[1], number: issue }, signal);
    const observed = data.repository?.issue;
    const links = observed?.closedByPullRequestsReferences;
    assert(observed?.number === issue && Array.isArray(links?.nodes) && links.pageInfo?.hasNextPage === false &&
      links.totalCount === links.nodes.length && links.nodes.every((pr) => pr.state === 'CLOSED' ||
        pr.state === 'OPEN' && pr.number === prior && pr.repository?.nameWithOwner?.toLowerCase() === repository.toLowerCase()),
    'Issue-linked PR evidence is incomplete or another candidate owns this issue.');
  }

  async function closeRestartPr(pr, signal) {
    const before = await readPr(pr.number, signal);
    assert(before.nodeId === pr.nodeId && before.headSha === pr.headSha && before.state === 'open',
      'The old PR changed immediately before closing.');
    const intent = await readDeliveryIntent({ pr: before.number, nodeId: before.nodeId, headSha: before.headSha,
      baseSha: before.baseSha, signal });
    assert(!intent.autoMerge && !intent.entry, 'The old PR gained a delivery effect.');
    await ghApi(`${repoRoot}/pulls/${pr.number}`, { method: 'PATCH', body: { state: 'closed' }, signal });
  }

  async function deleteRestartRemote(scope, expected, signal) {
    await verifyOrigin(repoDir, signal);
    const ref = `refs/heads/${scope.branch}`;
    const live = await findPrByBranch(scope.branch, signal);
    assert(live?.state === 'closed' && live.headSha === expected, 'Remote retirement requires the original closed PR.');
    await git(repoDir, ['push', `--force-with-lease=${ref}:${expected}`, '--', 'origin', `:${ref}`], { signal });
  }

  async function removeRestartWorktree(scope, original, signal) {
    const current = await readRestartCheckout(scope, signal);
    assert(current.worktree === original.worktree && current.local === original.local && current.identity === original.identity,
      'Old worktree changed before removal.');
    await git(repoDir, ['worktree', 'remove', '--', current.worktree], { signal });
  }

  async function deleteRestartLocal(scope, expected, signal) {
    const current = await readRestartCheckout(scope, signal);
    assert(!current.worktree && current.local === expected, 'Old local branch changed before deletion.');
    await git(repoDir, ['update-ref', '-d', `refs/heads/${scope.branch}`, expected], { signal });
  }

  async function ensureWorktree({ worktree, branch, base, signal, createOnly = false, beforeWrite }) {
    if (existsSync(join(worktree, '.git'))) {
      if (createOnly) throw new Error('The batch destination is already occupied; no owned creation was recorded.');
      await verifyWorktree({ worktree, branch, signal });
      return { worktree, reused: true };
    }
    const baseRepo = await resolveBaseRepo(worktree, signal);
    await verifyOrigin(baseRepo, signal);
    await beforeWrite?.();
    await git(baseRepo, ['fetch', 'origin', '--prune', '--', `refs/heads/${base}:refs/remotes/origin/${base}`], { signal });
    let branchExists = false;
    try {
      const ref = await git(baseRepo, ['for-each-ref', '--format=%(refname)', '--', `refs/heads/${branch}`], { signal });
      branchExists = ref.trim() === `refs/heads/${branch}`;
    } catch { /* Treat missing ref as new branch. */ }
    await beforeWrite?.();
    if (branchExists && !createOnly) {
      await git(baseRepo, ['worktree', 'add', '--', worktree, branch], { signal });
    } else {
      await git(baseRepo, ['worktree', 'add', '-b', branch, '--', worktree, `refs/remotes/origin/${base}`], { signal });
    }
    return { worktree, reused: false };
  }

  function assertWorktreeEnvironment() {
    assert(!['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE'].some((key) => gitEnv[key]),
      'Git environment redirects the worktree or index.');
  }

  async function worktreeIdentity({ worktree, branch, signal }) {
    assertWorktreeEnvironment();
    await verifyWorktree({ worktree, branch, signal });
    const root = await realpath(worktree);
    const gitDir = await git(root, ['rev-parse', '--absolute-git-dir'], { signal });
    const [directory, dotGit, administration] = await Promise.all([root, join(root, '.git'), gitDir]
      .map((path) => lstat(path, { bigint: true })));
    assert(directory.isDirectory() && (dotGit.isFile() || dotGit.isDirectory()) && administration.isDirectory(),
      'Unsupported worktree identity.');
    // Directory timestamps can change as a consequence of the merge itself.
    return { gitDir, id: digest([root, await realpath(gitDir), ...[directory, dotGit, administration]
      .map((stat) => [stat.dev, stat.ino, stat.birthtimeNs].map(String))]) };
  }

  async function assertIdleIndex(worktree, gitDir, signal) {
    const busy = ['MERGE_HEAD', 'AUTO_MERGE', ...otherGitOperations];
    assert(!busy.some((name) => existsSync(join(gitDir, name))), 'Checkout has another Git operation in progress.');
    const flags = nulRecords(await git(worktree, ['ls-files', '-v', '-z'], { signal }), 'clean index inventory', true);
    assert(flags.every((entry) => entry.startsWith('H ')), 'Checkout index has unsupported visibility flags.');
  }

  async function fetchIntegrationTarget({ worktree, branch, base, signal, beforeWrite }) {
    await verifyWorktree({ worktree, branch, signal });
    await beforeWrite?.();
    await git(worktree, ['fetch', 'origin', '--', `refs/heads/${base}:refs/remotes/origin/${base}`], { signal });
    return git(worktree, ['rev-parse', `refs/remotes/origin/${base}`], { signal });
  }

  async function verifyIntegrationStart({ worktree, branch, intent, signal }) {
    const { gitDir, id } = await worktreeIdentity({ worktree, branch, signal });
    await assertIdleIndex(worktree, gitDir, signal);
    const state = await worktreeState({ worktree, baseSha: intent.baseSha, includeDirtyContent: true, signal });
    assert(id === intent.identity && state.branch === branch && state.headSha === intent.headSha &&
      state.headTree === intent.headTree && !state.dirtyFiles.length && !state.mergeHead && !state.conflictFiles.length,
    'Unattributable checkout: clean starting state changed before integration.');
    await assertIdleIndex(worktree, gitDir, signal);
    return state;
  }

  async function syncBase({ worktree, branch, base, expectedHead, expectedBase, signal, integration, beforeWrite }) {
    if (integration) assertWorktreeEnvironment();
    const baseSha = await fetchIntegrationTarget({ worktree, branch, base, signal, beforeWrite });
    let headSha = await git(worktree, ['rev-parse', 'HEAD'], { signal });
    if (expectedHead && headSha !== expectedHead) throw new Error('Checkout head changed before base sync.');
    if (expectedBase && baseSha !== expectedBase) throw new Error('Target base changed before decision continuation.');
    await integration?.beforeTarget?.(baseSha);
    const mergeHead = await readMergeHead(worktree, signal);
    if (mergeHead) {
      if (integration) throw new Error('Unattributable checkout: a merge already exists without an owned integration witness.');
      if (mergeHead !== baseSha) throw new Error('Unfinished merge targets an earlier base; reconcile it before continuing.');
      const files = await git(worktree, ['diff', '--name-only', '--diff-filter=U'], { signal });
      return { status: 'conflicts', baseSha, headSha, conflictFiles: files ? files.split(/\r?\n/) : [] };
    }
    try {
      await git(worktree, ['merge-base', '--is-ancestor', baseSha, expectedHead ?? 'HEAD'], { signal });
      return { status: 'up-to-date', baseSha, headSha, conflictFiles: [] };
    } catch (error) {
      if (integration && (error.code !== 1 || signal?.aborted)) throw error;
    }

    let intent;
    if (integration) {
      const { gitDir, id } = await worktreeIdentity({ worktree, branch, signal });
      await assertIdleIndex(worktree, gitDir, signal);
      intent = await integration.beforeMerge({ headSha, baseSha, identity: id, launchProtocol: 1 });
      try {
        await integration.beforeWrite(intent);
        await verifyIntegrationStart({ worktree, branch, intent, signal });
        await beforeWrite?.();
        signal?.throwIfAborted();
      } catch (error) {
        integration.recordNotStarted?.(intent);
        throw error;
      }
      integration.recordLaunch?.(intent);
    } else await beforeWrite?.();
    try {
      await git(worktree, [...(integration ? ['-c', 'rerere.enabled=false'] : []),
        'merge', ...(integration ? ['-s', 'ort'] : []), '--no-ff', '--no-edit', baseSha], { signal });
    } catch (error) {
      if (integration) {
        if (error.code !== 1 || error.exited !== true || signal?.aborted) {
          throw new Error('Base integration write is uncertain: Git did not report a normal conflict exit.');
        }
        const witness = await conflictWitness({ worktree, branch, signal, intent });
        integration.recordConflict(witness.hash);
        return { status: 'conflicts', baseSha, headSha, conflictFiles: witness.conflictFiles };
      }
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

  async function dirtyContent(worktree, entries, signal, gitBlobs = false, lfBlobs) {
    const paths = [...new Set(entries.map((entry) => entry.slice(3)))].sort();
    if (paths.length > 512) throw new Error('Dirty checkout exceeds the content evidence path bound.');
    let remaining = MAX_DIRTY_BYTES;
    const files = [];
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
      let before = await stat(file);
      if (!before) {
        files.push([path, null]);
        continue;
      }
      if (before.isSymbolicLink()) {
        const link = await readlink(file, { encoding: 'buffer' });
        files.push([path, 'link', gitBlobs
          ? gitBlobHash(link) : link.toString('base64')]);
      } else if (before.isFile() && before.size <= BigInt(remaining)) {
        const handle = await open(file, 'r');
        try {
          // NTFS can update the directory entry's cached change time on open.
          const opened = await handle.stat({ bigint: true });
          if (!sameStat(before, opened, true)) throw new Error('Dirty checkout changed while reading its contents.');
          before = opened;
          const hash = createHash(gitBlobs ? 'sha1' : 'sha256');
          if (gitBlobs) hash.update(`blob ${before.size}\0`);
          const raw = lfBlobs && before.size > 0n ? [] : null;
          let bytes = 0;
          for await (const chunk of handle.createReadStream({ autoClose: false, end: Number(before.size), signal })) {
            bytes += chunk.length;
            hash.update(chunk);
            raw?.push(chunk);
          }
          if (BigInt(bytes) !== before.size || !sameStat(before, await handle.stat({ bigint: true }))) {
            throw new Error('Dirty checkout changed while reading its contents.');
          }
          remaining -= bytes;
          files.push([path, Number(before.mode), hash.digest('hex')]);
          if (raw) {
            const lf = lfBlobFromCrlf(Buffer.concat(raw, bytes));
            if (lf) lfBlobs.set(path, lf);
          }
        } finally {
          await handle.close();
        }
      } else {
        throw new Error('Dirty checkout contains an unsupported entry or exceeds the content evidence byte bound.');
      }
      if (!sameStat(before, await stat(file))) throw new Error('Dirty checkout changed while reading its contents.');
      if (gitBlobs) files.at(-1).push(statIdentity(before));
    }
    if (gitBlobs) {
      for (const [path, mode, , identity] of files) {
        const current = await stat(join(worktree, ...path.split('/')));
        if ((current && !mode) || (mode && (!current || digest(statIdentity(current)) !== digest(identity)))) {
          throw new Error('Dirty checkout changed while reading its contents.');
        }
      }
    }
    return files;
  }

  async function conflictWitness({ worktree, branch, intent, signal }) {
    const mismatch = (ok, detail) => assert(ok, `Unattributable checkout: ${detail}.`);
    const { gitDir, id } = await worktreeIdentity({ worktree, branch, signal });
    mismatch(id === intent.identity, 'worktree identity differs from the integration intent');
    const options = { signal };
    const onlyIgnoredDependencies = async () => {
      const all = await git(worktree, ['ls-files', '--others', '-z'], options);
      if (!all) return true;
      if (!nulRecords(all, 'untracked merge paths').every((path) => path.startsWith('node_modules/'))) return false;
      const root = await lstat(join(worktree, 'node_modules'));
      return root.isDirectory() && !root.isSymbolicLink() &&
        all === await git(worktree, ['ls-files', '--others', '--ignored', '--exclude-standard', '-z', '--', 'node_modules/'], options);
    };
    const snapshot = async () => {
      const [head, index, state] = await Promise.all([
        git(worktree, ['rev-parse', 'HEAD', 'HEAD^{tree}'], options),
        git(worktree, ['ls-files', '--stage', '-z'], options),
        dirtyContent(gitDir, ['index', 'MERGE_HEAD', 'ORIG_HEAD', 'AUTO_MERGE', 'MERGE_MSG', 'MERGE_MODE']
          .map((name) => ` M ${name}`), signal, true),
      ]);
      mismatch(!otherGitOperations.some((name) => existsSync(join(gitDir, name))) &&
        state.every(([, mode]) => typeof mode === 'number'), 'worktree has a competing operation or incomplete merge state');
      return { head, index, state };
    };
    const before = await snapshot();
    const tree = await git(worktree, ['rev-parse', '--verify', 'AUTO_MERGE^{tree}'], options);
    const holdsRef = (name, oid) => before.state.find(([path]) => path === name)?.[2] === gitBlobHash(Buffer.from(`${oid}\n`));
    mismatch(before.head === `${intent.headSha}\n${intent.headTree}` && holdsRef('MERGE_HEAD', intent.baseSha) &&
      holdsRef('ORIG_HEAD', intent.headSha) && isSha(tree) && holdsRef('AUTO_MERGE', tree),
    'HEAD, ORIG_HEAD, MERGE_HEAD or AUTO_MERGE is not the pinned merge');
    const mergeBase = await git(worktree, ['merge-base', '--all', intent.headSha, intent.baseSha], options);
    mismatch(isSha(mergeBase), 'the merge has no single verifiable merge base');
    const inventory = async (revision) => new Map(nulRecords(
      await git(worktree, ['ls-tree', '-r', '-z', revision], options), 'merge tree inventory', true,
    ).map((entry) => {
      const match = /^(100644|100755|120000) blob ([a-f0-9]{40})\t([\s\S]+)$/.exec(entry);
      mismatch(match, 'merge contains an unsupported tree entry');
      return [match[3], `${match[1]} ${match[2]}`];
    }));
    const [output, ...inputs] = await Promise.all([tree, mergeBase, intent.headSha, intent.baseSha].map(inventory));
    mismatch(output.size <= 512, 'merge tree exceeds the exact observation path bound');
    const index = new Map();
    for (const entry of nulRecords(before.index, 'merge index inventory')) {
      const match = /^((?:100644|100755|120000) [a-f0-9]{40}) ([0-3])\t([\s\S]+)$/.exec(entry);
      mismatch(match, 'merge contains an unsupported index entry');
      const [, blob, stage, path] = match;
      if (!index.has(path)) index.set(path, new Map());
      mismatch(!index.get(path).has(stage), 'merge index stages are ambiguous');
      index.get(path).set(stage, blob);
    }
    const conflictFiles = [];
    mismatch(index.size === output.size, 'index paths differ from the Git conflict tree');
    for (const [path, stages] of index) {
      if (stages.has('0')) {
        mismatch(stages.size === 1 && stages.get('0') === output.get(path), 'clean index entries differ from the Git conflict tree');
      } else {
        mismatch(output.get(path)?.startsWith('100') && stages.size === 3 && inputs.every((input, i) =>
          input.get(path)?.startsWith('100') && stages.get(String(i + 1)) === input.get(path)),
        'conflict stages differ from the pinned merge inputs or require unsupported conflict handling');
        conflictFiles.push(path);
      }
    }
    mismatch(conflictFiles.length && await onlyIgnoredDependencies(), conflictUnexpectedFiles);
    const lfBlobs = new Map();
    const files = await dirtyContent(worktree, [...output.keys()].map((path) => ` M ${path}`), signal, true, lfBlobs);
    const fileMode = await git(worktree, ['config', '--bool', 'core.filemode'], options);
    const crlfPaths = [];
    for (const [path, mode, blob] of files) {
      const expected = output.get(path);
      const gitMode = mode === 'link' ? '120000' : mode && (fileMode === 'true'
        ? (mode & 0o100 ? '100755' : '100644') : expected.slice(0, 6));
      if (typeof mode === 'number' && lfBlobs.has(path) && `${gitMode} ${lfBlobs.get(path)}` === expected &&
          `${gitMode} ${blob}` !== expected && expected.startsWith('100')) {
        crlfPaths.push(path);
      } else mismatch(`${gitMode} ${blob}` === expected && (mode === 'link') === expected.startsWith('120000'),
        'worktree bytes, file type or mode differ from the Git conflict tree');
    }
    if (crlfPaths.length) {
      const config = await git(worktree, ['config', '--get', 'core.autocrlf'], options)
        .catch((error) => { if (error.code !== 1 || signal?.aborted) throw error; return ''; });
      mismatch(config.toLowerCase() === 'true', 'CRLF worktree bytes are not explained by the Git checkout configuration');
      const textPaths = new Set(nulRecords(await git(worktree, ['ls-files', '--eol', '-z'], options), 'merge path line endings')
        .filter((entry) => /^i\/\S*\s+w\/crlf\s+attr\//.test(entry))
        .map((entry) => entry.slice(entry.indexOf('\t') + 1)));
      mismatch(crlfPaths.every((path) => textPaths.has(path)), 'CRLF worktree bytes lack verified Git text classification');
      const attrs = ['text', 'eol', 'crlf', 'filter', 'working-tree-encoding', 'ident'];
      const observed = nulRecords(await git(worktree, ['check-attr', '-z', '--stdin', ...attrs],
        { ...options, input: `${crlfPaths.join('\0')}\0` }), 'merge path attributes');
      mismatch(observed.length === crlfPaths.length * attrs.length * 3 && crlfPaths.every((path, i) =>
        attrs.every((name, j) => {
          const [actualPath, attribute, value] = observed.slice((i * attrs.length + j) * 3, (i * attrs.length + j + 1) * 3);
          return actualPath === path && attribute === name && (value === 'unspecified' ||
            name === 'text' && (value === 'set' || value === 'auto') || name === 'eol' && value === 'crlf');
        })), 'CRLF worktree bytes require plain Git text checkout attributes');
    }
    const after = await snapshot();
    if (digest(after) !== digest(before) || !await onlyIgnoredDependencies() ||
        (await worktreeIdentity({ worktree, branch, signal })).id !== id) {
      throw new Error('Merge state changed while reading its contents.');
    }
    return { hash: digest([id, tree, before, files]), conflictFiles };
  }

  async function verifyIntegrationCommit({ worktree, branch, intent, headSha, signal }) {
    const { id } = await worktreeIdentity({ worktree, branch, signal });
    return id === intent.identity && await git(worktree, ['rev-list', '--parents', '-1', 'HEAD'], { signal }) ===
      `${headSha} ${intent.headSha} ${intent.baseSha}`;
  }

  async function worktreeState({ worktree, baseSha, includeDirtyContent = false, signal }) {
    const headSha = await git(worktree, ['rev-parse', 'HEAD'], { signal });
    const headTree = await readTree({ worktree, revision: headSha, signal });
    const baseTree = baseSha && await readTree({ worktree, revision: baseSha, signal });
    const branch = await git(worktree, ['branch', '--show-current'], { signal });
    const countRaw = baseSha ? await git(worktree, ['rev-list', '--count', `${baseSha}..HEAD`], { signal }) : null;
    const statusArgs = ['status', '--porcelain=v1', '--untracked-files=all', '--ignore-submodules=none'];
    const dirtyRaw = includeDirtyContent
      ? (await exec('git', ['--no-pager', ...statusArgs, '-z', '--no-renames'], { cwd: worktree, signal, env: gitEnv })).stdout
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

  async function inspectSourceCheckout({ worktree, branch, baseSha, signal }) {
    const options = { worktree, branch, signal };
    const { id, gitDir } = await worktreeIdentity(options);
    await assertIdleIndex(worktree, gitDir, signal);
    const before = await worktreeState({ ...options, baseSha, includeDirtyContent: true });
    const after = await worktreeState({ ...options, baseSha, includeDirtyContent: true });
    await assertIdleIndex(worktree, gitDir, signal);
    assert((await worktreeIdentity(options)).id === id && digest(before) === digest(after),
      'Source checkout changed during observation.');
    return { ...after, identity: id };
  }

  async function verifySourceIdle(options) {
    const { gitDir } = await worktreeIdentity(options);
    await assertIdleIndex(options.worktree, gitDir, options.signal);
  }

  async function inspectRescueCommit({ headSha, ...options }) {
    assertWorktreeEnvironment();
    assert(isSha(headSha), 'Rescue requires the full commit SHA.');
    if (repoDir) {
      const common = async (cwd) => realpath(await git(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir'],
        { signal: options.signal }));
      assert(await common(options.worktree) === await common(repoDir),
        'Rescue checkout is not registered with the admitted repository.');
    }
    const [commit, ...parents] = (await git(options.worktree,
      ['rev-list', '--parents', '--max-count=1', headSha, '--'], { signal: options.signal })).split(' ');
    assert(commit === headSha && parents.length === 1 && isSha(parents[0]), 'Rescue requires exactly one parent.');
    const state = await inspectSourceCheckout(options);
    assert(state.headSha === headSha && !state.dirtyFiles.length && !state.conflictFiles.length && !state.mergeHead,
      'Rescue requires the exact clean local commit.');
    return { ...state, parent: parents[0] };
  }

  const rescueFixtureName = /^\.factory-204-tests-[A-Za-z0-9]{6}$/;
  const rescuePath = (path) => path.length <= 160 && path.split('/').every((part) =>
    /^[A-Za-z0-9_.-]+$/.test(part) && !['.', '..'].includes(part) && !part.endsWith('.') &&
    !/^\.git(?:$|attributes$|modules$)/i.test(part) && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part));

  async function rescueFixture(root, signal) {
    const files = [], directories = [];
    let entries = 0;
    const walk = async (prefix) => {
      assert((await lstat(join(root, prefix))).isDirectory(), 'Fixture contains an unsafe directory.');
      directories.push(prefix);
      for (const name of (await readdir(join(root, prefix))).sort()) {
        signal?.throwIfAborted();
        const path = prefix ? `${prefix}/${name}` : name;
        assert(rescuePath(path) && path.split('/').length <= 8 && ++entries <= 512, 'Unsupported fixture inventory.');
        const stat = await lstat(join(root, path));
        if (stat.isDirectory()) {
          assert(path === 'session' || path === 'session/files' || path.startsWith('session/files/'), 'Unknown fixture directory.');
          await walk(path);
        } else {
          assert(stat.isFile() && path.startsWith('session/files/'), 'Unrecognized fixture data.');
          files.push(path);
        }
      }
    };
    await walk('');
    assert(files.length, 'Empty or unknown Factory fixture.');
    return { files: files.sort(), hash: digest([directories, await dirtyContent(root, files.map((path) => `?? ${path}`), signal)]) };
  }

  async function inspectDirtyRescue(options) {
    const { worktree, signal } = options;
    const before = await inspectSourceCheckout(options);
    const fixtures = new Map(), paths = [];
    for (const entry of before.dirtyFiles) {
      const mode = entry.slice(0, 2), path = entry.slice(3), first = path.split('/')[0];
      assert(rescuePath(path) && [' M', ' D', '??'].includes(mode), 'Unsupported staged, conflicting or special source path.');
      if (mode === '??' && rescueFixtureName.test(first)) {
        if (!fixtures.has(first)) fixtures.set(first, []);
        fixtures.get(first).push(path.slice(first.length + 1));
        continue;
      }
      assert(mode !== '??' || !path.split('/').some((part) => part.startsWith('.') ||
        /(?:^|[-_.])(?:secrets?|credentials?|tokens?|keys?|env)(?:$|[-_.])/i.test(part)), 'Unrecognized untracked source path.');
      assert(mode === ' D' || (await lstat(join(worktree, path))).isFile(), 'Rescue source must be a regular file.');
      paths.push(path);
    }
    assert(paths.length && paths.length <= 32 && paths.join('\n').length <= 2400 &&
      new Set(paths.map((path) => path.toLowerCase())).size === paths.length && fixtures.size <= 1, 'Rescue inventory exceeds its review bounds.');
    let fixture = null;
    if (fixtures.size) {
      const [[name, listed]] = fixtures;
      const observed = await rescueFixture(join(worktree, name), signal);
      assert(digest(listed.sort()) === digest(observed.files), 'The fixture has hidden, ignored or unverified contents.');
      fixture = { name, hash: observed.hash };
    }
    assert(digest(await worktreeState({ ...options, includeDirtyContent: true })) ===
      digest(Object.fromEntries(Object.entries(before).filter(([key]) => key !== 'identity'))), 'Rescue contents changed during inventory.');
    return { paths, fixture, snapshot: sourceSnapshot(before), baseSha: options.baseSha };
  }

  async function rescueArchive(worktree, headSha, signal) {
    const common = await realpath(await git(worktree, ['rev-parse', '--path-format=absolute', '--git-common-dir'], { signal }));
    const admin = relative(await realpath(worktree), common);
    assert(isAbsolute(admin) || admin.startsWith(`..${sep}`), 'The rescue archive must be outside the source checkout.');
    return join(common, `workloom-rescue-${headSha}`);
  }

  async function withRescueCandidate({ worktree, branch, signal, baseSha, preview, issue, apply }) {
    const { id, gitDir } = await worktreeIdentity({ worktree, branch, signal });
    assert(id === preview.snapshot.identity, 'Rescue checkout identity changed.');
    await assertIdleIndex(worktree, gitDir, signal);
    const attributes = nulRecords(await git(worktree, ['check-attr', '-z', 'filter', 'working-tree-encoding', '--', ...preview.paths], { signal }),
      'rescue attributes');
    assert(attributes.length === preview.paths.length * 6 && attributes.every((value, index) =>
      index % 3 !== 2 || ['unspecified', 'unset'].includes(value)), 'Rescue source uses a custom Git filter or encoding.');
    const index = await mkdtemp(join(gitDir, 'workloom-rescue-index-'));
    const env = { ...gitEnv, GIT_INDEX_FILE: join(index, 'index') };
    let tree, headSha;
    try {
      await git(worktree, ['read-tree', preview.snapshot.headSha], { signal, env });
      await git(worktree, ['--literal-pathspecs', 'add', '-A', '--', ...preview.paths], { signal, env });
      tree = await git(worktree, ['write-tree'], { signal, env });
      assert(isSha(tree) && tree !== preview.snapshot.headTree, 'Rescue has no source changes.');
      headSha = await git(worktree, ['commit-tree', tree, '-p', preview.snapshot.headSha,
        '-m', `fix(factory): preserve interrupted source for #${issue}`], { signal });
      assert(isSha(headSha), 'Could not prepare a one-parent rescue commit.');
    } finally {
      await unlink(env.GIT_INDEX_FILE).catch((error) => { if (error.code !== 'ENOENT') throw error; });
      await rmdir(index);
    }
    assert(digest(await inspectDirtyRescue({ worktree, branch, signal, baseSha })) === digest(preview),
      'Recovery source changed before applying the prepared snapshot.');
    const archive = preview.fixture && await rescueArchive(worktree, headSha, signal);
    const guard = await apply({ headSha, tree });
    if (archive) {
      guard();
      await mkdir(archive);
      guard();
      await rename(join(worktree, preview.fixture.name), join(archive, preview.fixture.name));
    }
    await assertIdleIndex(worktree, gitDir, signal);
    guard();
    await git(worktree, ['read-tree', tree], { signal });
    const status = await worktreeState({ worktree, includeDirtyContent: true, signal });
    assert(status.headSha === preview.snapshot.headSha && status.branch === branch &&
      status.dirtyFiles.every((row) => ['M ', 'A ', 'D '].includes(row.slice(0, 2))) &&
      await git(worktree, ['write-tree'], { signal }) === tree, 'Rescue index or source changed before moving the branch.');
    await assertIdleIndex(worktree, gitDir, signal);
    guard();
    await git(worktree, ['update-ref', `refs/heads/${branch}`, headSha, preview.snapshot.headSha], { signal });
  }

  async function verifyPreparedRescue({ worktree, branch, signal, intent }) {
    const { id } = await worktreeIdentity({ worktree, branch, signal });
    const { fixture, snapshot } = intent.preview;
    if (id !== snapshot.identity) return false;
    if (!fixture) return true;
    if (!rescueFixtureName.test(fixture.name)) return false;
    const archive = await rescueArchive(worktree, intent.headSha, signal);
    if (!(await lstat(archive)).isDirectory()) return false;
    const saved = await rescueFixture(join(archive, fixture.name), signal);
    return saved.hash === fixture.hash;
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

  async function readReviewInventory({ pr, base, baseSha, headSha, mode, files, publicSummary, signal }) {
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
    const hash = digest([host, repository, pr, base, baseSha, headSha, mode, files, discovered]);
    return publicSummary ? { hash, projection: publicReviewPaths(files, expanded) } : hash;
  }

  async function readReviewContext({ worktree, revision, path, start, end, signal, evidenceVersion }) {
    if (evidenceVersion === 1) {
      if (!isSha(revision) || !validSourceSelector({ path, start, end })) throw new Error('Invalid pinned source selector.');
      const get = (args, measureStdout) => exec('git', ['--no-pager', '--no-replace-objects', ...args],
        { cwd: worktree, signal, measureStdout, timeout: 0 });
      const tree = await get(['ls-tree', '-z', '--full-tree', revision, '--', `:(literal)${path}`], bufferLimits.MAX_LENGTH);
      assertMeasurement(tree, bufferLimits.MAX_LENGTH);
      signal?.throwIfAborted();
      if (tree.bytes === 0) throw new CandidateSourceMissing('The requested path is absent at the pinned candidate revision.');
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
      blob = await exec('git', ['--no-pager', '--no-replace-objects', 'cat-file', 'blob', `${revision}:${path}`],
        { cwd: worktree, signal, measureStdout: bufferLimits.MAX_STRING_LENGTH });
    } catch (error) {
      if (signal?.aborted || error?.name === 'AbortError') throw error;
      if (['EACCES', 'EPERM', 'permission_denied'].includes(error?.data?.code ?? error?.code) ||
          /\b(?:permission denied|access is denied)\b/i.test(error?.stderr ?? '')) {
        throw new PlanSourceError('Access to the requested exact-base Plan source was denied.');
      }
      let absent = false;
      try {
        const tree = await exec('git', ['--no-pager', '--no-replace-objects', 'ls-tree', '-z', '--full-tree',
          revision, '--', `:(literal)${path}`], { cwd: worktree, signal, measureStdout: reviewLimits.inventoryBytes });
        assertMeasurement(tree, reviewLimits.inventoryBytes);
        absent = tree.bytes === 0 && tree.buffer?.length === 0;
      } catch (lookupError) {
        if (signal?.aborted || lookupError?.name === 'AbortError') throw lookupError;
      }
      if (absent) throw new PlanSourceMissing('The requested path is absent at the exact Plan base.');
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
  const knownAssociations = new Set([...trustedAssociations, 'CONTRIBUTOR', 'FIRST_TIMER', 'FIRST_TIME_CONTRIBUTOR', 'MANNEQUIN', 'NONE']);
  const hasReviewerIdentity = (login, type, association) =>
    typeof login === 'string' && login.trim() && typeof type === 'string' && type.trim() && knownAssociations.has(association);
  const isTrustedReviewer = (login, type, association) =>
    type !== 'Bot' && login.toLowerCase() !== actor.toLowerCase() && trustedAssociations.has(association);
  const hasFeedbackBody = (body) => typeof body === 'string' && body.trim() &&
    !/^<!-- workloom:v2-[\w:-]+ -->$/.test(body.trim());

  async function readPrFeedback({ pr, headSha, requireComplete = false, signal }) {
    let reason;
    const incomplete = (error) => {
      if (requireComplete || signal?.aborted || error?.name === 'AbortError') throw error;
      reason ??= error?.message || 'PR feedback could not be verified.';
    };
    const [repoOwner, repoName] = repository.split('/');
    const target = { owner: repoOwner, name: repoName, number: pr };
    const feedbackFields = 'id fullDatabaseId body author{ login __typename } authorAssociation';
    const sourceId = (node) => /^\d+$/.test(node.fullDatabaseId ?? '') ? String(node.fullDatabaseId) : node.id;
    const hasId = (id) => typeof id === 'string' && id.length > 0;
    const readConnection = (page, label) => {
      if (!Array.isArray(page?.nodes) || page.nodes.some((node) => !node) || typeof page.pageInfo?.hasNextPage !== 'boolean') {
        incomplete(new Error(`${label} page could not be verified.`));
        return [];
      }
      if (page.pageInfo.hasNextPage) {
        incomplete(new Error(`${label} exceeds the single-response bound; GitHub does not provide a consistent snapshot across feedback pages.`));
      }
      return page.nodes;
    };
    const readSnapshot = async () => {
      const entries = [];
      const fingerprint = createHash('sha256');
      const record = (...fields) => fingerprint.update(digest(fields));
      let pull;
      try {
        // Independently fetched pages can present the same mixed state on every traversal.
        pull = (await ghGraphql(
          `query($owner:String!,$name:String!,$number:Int!){
            repository(owner:$owner,name:$name){
              pullRequest(number:$number){
                headRefOid
                reviewThreads(first:100){
                  pageInfo{ hasNextPage }
                  nodes{
                    id isResolved isOutdated path line
                    comments(first:100){ pageInfo{ hasNextPage } nodes{ ${feedbackFields} } }
                  }
                }
                reviews(first:100){
                  pageInfo{ hasNextPage }
                  nodes{ ${feedbackFields} state submittedAt commit{ oid } }
                }
              }
            }
          }`, target, signal))?.repository?.pullRequest;
        if (!isSha(headSha) || pull?.headRefOid !== headSha) {
          throw new Error('Review feedback could not be verified on the exact PR head.');
        }
      } catch (error) {
        incomplete(error);
        return { entries };
      }
      const threadIds = new Set();
      const commentIds = new Set();
      for (const thread of readConnection(pull.reviewThreads, 'Review thread')) {
        if (!hasId(thread.id) || threadIds.has(thread.id) ||
            typeof thread.isResolved !== 'boolean' || typeof thread.isOutdated !== 'boolean') {
          incomplete(new Error('Review thread identity or state could not be verified.'));
          continue;
        }
        threadIds.add(thread.id);
        record('thread', thread.id, thread.isResolved, thread.isOutdated, thread.path, thread.line);
        if (thread.isResolved) continue;
        // Applicability follows the live thread, not the comment's original commit or latest reply.
        for (const comment of readConnection(thread.comments, 'Review comment')) {
          const id = sourceId(comment);
          const { login, __typename: type } = comment.author ?? {};
          const association = comment.authorAssociation;
          if (!hasId(id) || commentIds.has(id) || !hasReviewerIdentity(login, type, association) || typeof comment.body !== 'string') {
            incomplete(new Error('Review comment identity, reviewer identity or body could not be verified.'));
            continue;
          }
          commentIds.add(id);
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

      const latestOpinionByUser = new Map();
      const commentedReviews = [];
      const reviewIds = new Set();
      for (const review of readConnection(pull.reviews, 'Review-level feedback')) {
        const id = sourceId(review);
        const { state, body, submittedAt, authorAssociation: association } = review;
        if (!hasId(id) || reviewIds.has(id) ||
            !['APPROVED', 'CHANGES_REQUESTED', 'COMMENTED', 'DISMISSED', 'PENDING'].includes(state)) {
          incomplete(new Error('Review-level feedback identity or state could not be verified.'));
          continue;
        }
        reviewIds.add(id);
        // Dismissal retracts this review even when the author no longer exists.
        if (state === 'DISMISSED') {
          record('review', id, state);
          continue;
        }
        const { login, __typename: type } = review.author ?? {};
        if (!hasReviewerIdentity(login, type, association) || body !== null && typeof body !== 'string') {
          incomplete(new Error('Review-level feedback body or reviewer identity could not be verified.'));
          continue;
        }
        const commit = review.commit?.oid;
        record('review', id, state, login, type, association, commit, body, submittedAt);
        if (!isTrustedReviewer(login, type, association)) continue;
        const entry = {
          id: `review:${id}`,
          author: login,
          path: null,
          line: null,
          state,
          reviewedHead: isSha(commit) ? commit : null,
          body: sanitizeText(body),
        };
        if (state === 'APPROVED' || state === 'CHANGES_REQUESTED') {
          const timestamp = typeof submittedAt === 'string' ? Date.parse(submittedAt) : NaN;
          if (!Number.isFinite(timestamp)) {
            incomplete(new Error('Review submission order could not be verified.'));
            continue;
          }
          const author = login.toLowerCase();
          const latest = latestOpinionByUser.get(author);
          if (!latest || timestamp > latest.timestamp) latestOpinionByUser.set(author, { timestamp, entries: [entry] });
          // A same-second approval does not prove which opinion came last.
          else if (timestamp === latest.timestamp) latest.entries.push(entry);
        } else if (state === 'COMMENTED' && hasFeedbackBody(body)) {
          commentedReviews.push(entry);
        }
      }
      const activeRequests = [...latestOpinionByUser.values()].flatMap((opinion) => opinion.entries)
        .filter((entry) => entry.state === 'CHANGES_REQUESTED');
      entries.push(...commentedReviews, ...activeRequests);
      return { entries, fingerprint: fingerprint.digest('hex') };
    };
    const first = await readSnapshot();
    const entries = first.entries;
    if (!reason) {
      const second = await readSnapshot();
      if (reason || first.fingerprint !== second.fingerprint) {
        incomplete(new Error('PR feedback changed while verifying the bounded scan.'));
        entries.push(...second.entries);
      }
    }
    return { entries, complete: reason === undefined, ...(reason && { reason }) };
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

  async function resolveValidationPolicy({ worktree, baseSha, validation, signal }) {
    assert(validation?.version === 1, 'Unsupported validation protocol');
    const defaults = validateValidationPolicy(validation.defaults);
    let tree = baseSha, present = true;
    for (const [index, name] of ['.workloom', 'factory.json'].entries()) {
      const limit = reviewLimits.blobBytes;
      const listing = await exec('git', ['--no-pager', '--no-replace-objects', 'ls-tree', '-z', tree],
        { cwd: worktree, signal, measureStdout: limit });
      assertMeasurement(listing, limit);
      assert(listing.buffer, 'Validation configuration tree exceeds the inspection capacity');
      const records = nulRecords(exactUtf8(listing.buffer), 'validation configuration tree', true).map((line) => {
        const entry = /^(\d{6}) (blob|tree|commit) ([a-f0-9]{40})\t(.+)$/s.exec(line);
        assert(entry, 'Malformed validation configuration tree');
        return { mode: entry[1], type: entry[2], oid: entry[3], path: entry[4] };
      });
      const matches = records.filter(({ path }) => path.toLowerCase() === name.toLowerCase());
      assert(matches.length <= 1 && (!matches.length || matches[0].path === name), 'Ambiguous validation configuration path');
      if (!matches.length) { present = false; break; }
      const entry = matches[0];
      assert(index === 0 ? entry.mode === '040000' && entry.type === 'tree'
        : ['100644', '100755'].includes(entry.mode) && entry.type === 'blob',
      'Validation configuration requires a regular tree and file');
      tree = entry.oid;
    }
    const source = present ? await readValidationInput({ worktree, revision: baseSha, path: '.workloom/factory.json', signal }) : null;
    assert(!present || source !== null, 'Declared validation configuration could not be verified');
    assert(!present || gitBlobHash(Buffer.from(source)) === tree, 'Validation configuration differs from its declared Git tree entry');
    const override = source === null ? undefined : parseFactoryRouting(Buffer.from(source)).validation;
    const policy = { ...defaults, ...override,
      commandTimeouts: { ...defaults.commandTimeouts, ...override?.commandTimeouts } };
    assert(Number.isSafeInteger(policy.timeoutMs) && policy.timeoutMs > 0, 'Missing admitted validation deadline');
    return { version: 1, policy, source: source === null ? null : { path: '.workloom/factory.json', blob: tree } };
  }

  async function resolveValidation({ worktree, headSha, baseSha, commands: explicit, validation, signal }) {
    const whitespace = { label: 'git diff --check', file: 'git', args: ['--no-pager', 'diff', '--check', baseSha] };
    const npmCommand = (script, run = script !== 'test') => {
      const args = run ? ['run', script] : ['test'];
      return { label: ['npm', ...args].join(' '), ...(process.platform === 'win32'
        ? { file: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', 'npm', ...args] }
        : { file: 'npm', args }) };
    };
    const incomplete = (failedCommand, source, action, kind) => ({
      ok: false, incomplete: true, failedCommand, passed: [],
      outputTail: `Required check ${failedCommand} (${source}) cannot be established. ${action}`,
      ...(kind && { kind, executionSettled: true }),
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
        return incomplete(command.label, source, `Restore a valid tracked package.json with a nonempty "${script}" script on the candidate.`, 'test-failed');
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
    let validationInputs;
    if (validation !== undefined) {
      try {
        const selected = await resolveValidationPolicy({ worktree, baseSha, validation, signal });
        const { policy } = selected;
        for (const command of effective) command.timeoutMs = Object.hasOwn(policy.commandTimeouts, command.label)
          ? policy.commandTimeouts[command.label] : policy.timeoutMs;
        const environment = Object.entries(process.env).sort(([a], [b]) => a.localeCompare(b));
        validationInputs = { ...selected,
          runtime: { node: process.version, platform: process.platform, arch: process.arch, environment: digest(environment) } };
      } catch (error) {
        if (signal?.aborted || error?.name === 'AbortError') throw error;
        return { ...incomplete('validation deadline configuration', `.workloom/factory.json at ${baseSha}`,
          'Verify the trusted validation policy and admitted defaults; no command was dispatched.'),
        kind: 'configuration', executionSettled: true };
      }
    }
    return { ok: true, commands: effective, requirements: required,
      scripts: npmChecks.map(([name]) => [name, ...['pre', '', 'post'].map((prefix) => scriptDefinition(`${prefix}${name}`))]),
      ...(validationInputs && { validation: validationInputs }) };
  }

  async function runValidation({ worktree, suite, signal }) {
    assert(suite.validation === undefined || suite.validation?.version === 1, 'Unsupported resolved validation protocol');
    const modern = suite.validation?.version === 1;
    let key;
    if (modern) {
      assert(suite.commands.every(({ timeoutMs }) => Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 3_600_000),
        'Resolved validation commands require finite positive deadlines');
      let path;
      try { path = await realpath(worktree); }
      catch (error) {
        if (error.code === 'ENOENT') path = resolve(worktree);
        else return { ok: false, incomplete: true, kind: 'launch-failed', executionSettled: true,
          passed: [], failedCommand: 'validation working directory', outputTail: 'Validation working directory could not be verified; no command was dispatched.' };
      }
      key = process.platform === 'win32' ? path.toLowerCase() : path;
      if (validationsInFlight.has(key)) return { ok: false, incomplete: true, kind: 'in-flight', executionSettled: false,
        passed: [], failedCommand: 'validation', outputTail: 'Prior validation execution has not verifiably settled; do not overlap or replay it.' };
      validationsInFlight.add(key);
    }
    const passed = [];
    let executionSettled = true;
    try {
      for (const cmd of suite.commands) {
        try {
          await exec(cmd.file, cmd.args, { cwd: worktree, timeout: modern ? cmd.timeoutMs : 600_000, signal });
          passed.push(cmd.label);
        } catch (error) {
          if (signal?.aborted || error?.name === 'AbortError' ||
              ['workflow_limit_reached', 'workflow_cancelled'].includes(error?.data?.code ?? error?.code)) {
            executionSettled = error?.executionSettled === true;
            throw error;
          }
          const combined = [error.stdout, error.stderr, error.message].filter(Boolean).join('\n');
          const kind = error.killed || error.code === 'ETIMEDOUT' ? 'timeout'
            : ['ENOENT', 'EACCES', 126, 127, 9009].includes(error.code) ? 'launch-failed'
              : error.exited === true ? 'test-failed' : 'unknown';
          executionSettled = kind === 'test-failed' || kind === 'launch-failed' &&
            (error.executionStarted === false || error.exited === true);
          return {
            ok: false, passed, failedCommand: cmd.label, outputTail: clipTail(combined, 8192),
            ...(modern && { kind, incomplete: kind !== 'test-failed', executionSettled, timeoutMs: cmd.timeoutMs }),
          };
        }
      }
      return { ok: true, passed, failedCommand: null, outputTail: '', ...(modern && { executionSettled: true }) };
    } finally {
      if (modern && executionSettled) validationsInFlight.delete(key);
    }
  }

  async function pushBranch({ worktree, branch, expectedHead, signal, beforeWrite }) {
    await verifyWorktree({ worktree, branch, signal });
    const headSha = await git(worktree, ['rev-parse', 'HEAD'], { signal });
    if (expectedHead && headSha !== expectedHead) throw new Error('Checkout head changed before push.');
    await beforeWrite?.();
    await git(worktree, ['push', 'origin', `${expectedHead ?? 'HEAD'}:refs/heads/${branch}`], { signal });
    const remoteSha = await readRemoteRef(branch, signal);
    if (remoteSha !== headSha) {
      throw new Error(`Push verification failed: local ${headSha} != remote ${remoteSha}`);
    }
    return headSha;
  }

  async function ensureDraftPr({ branch, base, issue, title, body, signal, beforeWrite }) {
    const existing = await findPrByBranch(branch, signal);
    if (existing && existing.state === 'open') {
      if (existing.baseRef && existing.baseRef !== base) {
        throw new Error(`Open PR #${existing.number} targets base "${existing.baseRef}", expected "${base}"`);
      }
      return { ...existing, created: false };
    }
    await beforeWrite?.();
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

  function strictReviewMatch(reviews, marker, matchesReview) {
    if (!Array.isArray(reviews) || reviews.some((row) => !Number.isSafeInteger(row?.id) ||
      typeof row.state !== 'string' || row.body !== null && typeof row.body !== 'string') ||
      new Set(reviews.map(({ id }) => id)).size !== reviews.length) {
      throw new Error('Complete review publication readback could not be verified.');
    }
    const marked = reviews.filter(({ body }) => body?.includes(marker));
    if (marked.length > 1 || marked.length === 1 && !matchesReview(marked[0])) {
      throw new Error('Review publication readback is duplicate or contradictory.');
    }
    return marked;
  }

  async function findPublishedReview({ pr, headSha, marker, bodyHash, strict = false, signal }) {
    const reviews = await ghApi(`${repoRoot}/pulls/${pr}/reviews?per_page=100`, { paginate: true, signal });
    const matchesReview = (entry) => typeof entry.body === 'string' &&
      entry.body.startsWith(`${marker}\n`) && digest(entry.body.slice(marker.length + 1)) === bodyHash &&
      entry.commit_id === headSha && entry.state === 'COMMENTED' && matchesPublication(entry, entry.body);
    const matching = strict ? strictReviewMatch(reviews, marker, matchesReview) : reviews.filter(matchesReview);
    if (matching.length !== 1) return null;
    const { id, html_url: url, body } = matching[0];
    return { id, url, hash: digest(body) };
  }

  async function postReviewIdempotent({ pr, headSha, marker, body, verify = false, reconcileOnly = false, beforeWrite,
    strict = Boolean(beforeWrite), signal }) {
    const safeBody = `${marker}\n${sanitizeText(body)}`;
    const matchesReview = (review) => review?.commit_id === headSha &&
      review.state === 'COMMENTED' && matchesPublication(review, safeBody);
    const reviews = await ghApi(`${repoRoot}/pulls/${pr}/reviews?per_page=100`, { paginate: true, signal });
    const existing = strict ? strictReviewMatch(reviews, marker, matchesReview)[0]
      : reviews.find((r) => verify ? matchesReview(r) : r.commit_id === headSha &&
        r.state === 'COMMENTED' && typeof r.body === 'string' && r.body.includes(marker));
    if (existing) {
      return { id: existing.id, url: existing.html_url, reused: true };
    }
    if (reconcileOnly) throw new Error('Review publication outcome is unverified; no write was replayed.');
    await beforeWrite?.();
    signal?.throwIfAborted();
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

  async function collaborator(login, signal) {
    if (typeof login !== 'string' || !/^[a-z0-9_-]+(?:\[bot\])?$/i.test(login)) throw new Error('Unverified GitHub login.');
    const data = await ghApi(repoRoot + '/collaborators/' + encodeURIComponent(login) + '/permission', { signal });
    if (data.user?.login?.toLowerCase() !== login.toLowerCase() ||
        !['none', 'read', 'triage', 'write', 'maintain', 'admin'].includes(data.role_name)) {
      throw new Error('Could not verify repository role for ' + login + '.');
    }
    return { role: data.role_name, writeAccess: ['write', 'maintain', 'admin'].includes(data.role_name) };
  }

  async function readBatchActor({ signal } = {}) {
    const data = await ghApi('user', { signal });
    if (typeof data.login !== 'string' || !/^[a-z\d_-]{1,64}$/i.test(data.login) ||
        data.type !== 'User' || !Number.isSafeInteger(data.id)) {
      throw new Error('Authenticated GitHub actor is not a verified human account.');
    }
    const access = await collaborator(data.login, signal);
    if (!access.writeAccess) throw new Error('Admitted GitHub actor does not have verified repository write access.');
    return { login: data.login, id: data.id, ...access };
  }

  async function readDeliveryActor({ signal } = {}) {
    const current = await readBatchActor({ signal });
    if (current.login.toLowerCase() !== actor.toLowerCase()) {
      throw new Error('Authenticated GitHub actor does not match the admitted human account.');
    }
    return current;
  }

  const queueFields = 'id headCommit{oid} baseCommit{oid} enqueuer{login} pullRequest{id} state';
  const nativeTargetMatches = (value, base, baseSha, projectedBase) =>
    base
      ? value.baseRef?.name === base && value.baseRef.target?.oid === baseSha && isSha(value.baseRefOid) &&
        (value.baseRefOid === baseSha || value.baseRefOid === projectedBase)
      : value.baseRefOid === baseSha;
  const exactDeliveryBase = async (live, { base, baseSha, branch, worktree, signal }) =>
    await matchesPrTarget({ io: { isAncestor, readRemoteRef }, scope: { repository, base, branch, worktree }, live, target: baseSha, signal }) &&
    (live.baseSha === baseSha || await isAncestor({ worktree, fromSha: baseSha, toSha: live.headSha, signal }));

  async function readDeliveryIntent({ pr, nodeId, headSha, base, baseSha, projectedBase, signal }) {
    const data = await ghGraphql(
      'query($id:ID!){node(id:$id){... on PullRequest{id number headRefOid baseRefOid isDraft state ' +
      'headRefName baseRefName baseRef{name target{oid}} headRepository{nameWithOwner} baseRepository{nameWithOwner} ' +
      'closingIssuesReferences(first:100){totalCount nodes{number repository{nameWithOwner}} pageInfo{hasNextPage}} ' +
      'reviews(first:1){totalCount} autoMergeRequest{enabledAt} mergeQueueEntry{' + queueFields + '}}}}',
      { id: nodeId }, signal);
    const value = data.node;
    if (!value || value.id !== nodeId || value.number !== pr || value.headRefOid !== headSha ||
        !nativeTargetMatches(value, base, baseSha, projectedBase) || typeof value.isDraft !== 'boolean' ||
        !['OPEN', 'MERGED', 'CLOSED'].includes(value.state) ||
        value.baseRepository?.nameWithOwner?.toLowerCase() !== repository.toLowerCase() ||
        !Object.hasOwn(value, 'autoMergeRequest') || !Object.hasOwn(value, 'mergeQueueEntry')) {
      throw new Error('Live auto-merge and queue intent could not be verified on the exact PR.');
    }
    return { autoMerge: value.autoMergeRequest !== null, entry: value.mergeQueueEntry === null ? null :
      queueEntry(value.mergeQueueEntry, nodeId), pr: value };
  }

  function queueEntry(entry, nodeId) {
    if (!entry?.id || !entry.enqueuer?.login || entry.pullRequest?.id !== nodeId ||
        !isSha(entry.headCommit?.oid) || !isSha(entry.baseCommit?.oid) || typeof entry.state !== 'string') {
      throw new Error('Native queue entry identity, owner or candidate is unknown.');
    }
    return { id: entry.id, actor: entry.enqueuer.login, headSha: entry.headCommit.oid,
      baseSha: entry.baseCommit.oid, nodeId, state: entry.state };
  }

  async function readResolvedDiscussions({ pr, nodeId, headSha, base, baseSha, projectedBase, signal }) {
    const cursors = new Set();
    const seen = new Map();
    let after = null;
    let total;
    do {
      const data = await ghGraphql(
        'query($id:ID!,$after:String){node(id:$id){... on PullRequest{id number headRefOid baseRefOid baseRef{name target{oid}} ' +
        'reviewThreads(first:100,after:$after){totalCount nodes{id isResolved} pageInfo{hasNextPage endCursor}}}}}',
        { id: nodeId, after }, signal);
      const value = data.node;
      const threads = value?.reviewThreads;
      if (value?.id !== nodeId || value.number !== pr || value.headRefOid !== headSha ||
          !nativeTargetMatches(value, base, baseSha, projectedBase) || !Number.isSafeInteger(threads?.totalCount) || threads.totalCount < 0 ||
          total !== undefined && threads.totalCount !== total || !Array.isArray(threads.nodes) ||
          threads.nodes.length > 100 || typeof threads.pageInfo?.hasNextPage !== 'boolean') {
        throw new Error('Required discussion evidence is unavailable or changed during pagination.');
      }
      total = threads.totalCount;
      for (const thread of threads.nodes) {
        if (typeof thread?.id !== 'string' || !thread.id || typeof thread.isResolved !== 'boolean' || seen.has(thread.id)) {
          throw new Error('Required discussion disposition is unknown or page repeated.');
        }
        seen.set(thread.id, thread.isResolved);
      }
      if (!threads.pageInfo.hasNextPage) break;
      after = threads.pageInfo.endCursor;
      if (typeof after !== 'string' || !after || cursors.has(after) || !threads.nodes.length || seen.size >= total || cursors.size >= 99) {
        throw new Error('Required discussion pagination is incomplete.');
      }
      cursors.add(after);
    } while (true);
    if (seen.size !== total) throw new Error('Required discussion pages did not contain every thread.');
    if ([...seen.values()].some((resolved) => !resolved)) throw new Error('Required review discussion remains unresolved.');
    return [...seen.keys()].sort();
  }

  async function listWithCount(path, field, signal) {
    const pages = await ghApi(path, { paginate: true, rawPages: true, signal });
    if (!Array.isArray(pages) || !pages.length || pages.some((page) =>
      !Number.isSafeInteger(page?.total_count) || page.total_count !== pages[0].total_count || !Array.isArray(page[field]))) {
      throw new Error('Incomplete GitHub evidence: ' + field + '.');
    }
    const rows = pages.flatMap((page) => page[field]);
    if (rows.length !== pages[0].total_count || rows.length >= 1000 ||
        new Set(rows.map((row) => row.id)).size !== rows.length || rows.some((row) => !Number.isSafeInteger(row?.id))) {
      throw new Error('GitHub evidence is incomplete or at its API cap: ' + field + '.');
    }
    return rows;
  }

  async function readPolicyPins({ worktree, baseSha, files, signal }) {
    const options = { cwd: worktree, signal, env: gitEnv };
    const run = async (args) => (await exec('git', ['--no-pager', ...args], options)).stdout;
    const raw = await run(['ls-tree', '-r', '-t', '--full-tree', '-z', baseSha]);
    const records = nulRecords(raw, 'exact base policy tree', true).map((line) => {
      const entry = /^(\d{6}) (blob|tree|commit) ([a-f0-9]{40})\t(.+)$/s.exec(line);
      if (!entry) throw new Error('Malformed entry in verified base policy tree.');
      const [, mode, type, oid, path] = entry;
      return { mode, type, oid, path };
    });
    const policies = records.filter(({ path }) => /(?:^|\/)APPROVALS\.(?:md|ya?ml)$/i.test(path));
    const nested = policies.filter(({ path }) => {
      const slash = path.lastIndexOf('/');
      const dir = path.slice(0, slash + 1);
      return slash >= 0 && (!files || files.some((file) => file.path.startsWith(dir) || file.previousPath?.startsWith(dir)));
    });
    if (nested.length) {
      throw new Error('An applicable nested APPROVALS file uses an active policy filename; hierarchical evaluation is not supported. ' +
        'Passive examples use separate .example filenames.');
    }
    const exact = (name) => {
      const matches = policies.filter(({ path }) => path.toLowerCase() === name.toLowerCase());
      if (matches.length > 1 || matches[0] && matches[0].path !== name) throw new Error('Ambiguous trusted policy path: ' + name);
      return matches[0] ?? null;
    };
    const md = exact('APPROVALS.md');
    const yml = exact('APPROVALS.yml');
    const yaml = yml ? undefined : exact('APPROVALS.yaml');
    async function read(entry) {
      if (!entry) return null;
      if (entry.type !== 'blob' || !['100644', '100755'].includes(entry.mode)) {
        throw new Error('Unsupported trusted policy file type: ' + entry.path + '.');
      }
      const blob = await run(['cat-file', 'blob', entry.oid]);
      const oid = createHash('sha1').update('blob ' + Buffer.byteLength(blob) + '\0').update(blob).digest('hex');
      if (oid !== entry.oid || !blob.trim() || /[\u0000\uFFFD]/.test(blob)) {
        throw new Error('Invalid or unreadable trusted policy blob: ' + entry.path + '.');
      }
      return blob;
    }
    return { fingerprint: digest([md, yml, yaml]), markdown: md, markdownBody: await read(md),
      sidecar: yml ?? yaml, yaml: await read(yml ?? yaml) };
  }

  async function readAuthoredModes({ worktree, baseSha, headSha, signal }) {
    const { stdout } = await exec('git', ['--no-pager', 'diff', '--raw', '--no-abbrev', '-z', '-M',
      '--no-ext-diff', '--ignore-submodules=none', baseSha, headSha, '--'], { cwd: worktree, signal, env: gitEnv });
    const rows = nulRecords(stdout, 'authored diff');
    const files = [];
    for (let index = 0; index < rows.length;) {
      const entry = /^:(\d{6}) (\d{6}) [a-f0-9]{40} [a-f0-9]{40} ([ADMR]\d*)$/.exec(rows[index++]);
      const firstPath = rows[index++];
      const rename = entry?.[3][0] === 'R';
      const path = rename ? rows[index++] : firstPath;
      if (!entry || !firstPath || !path || files.some((file) => file.path === path)) throw new Error('Incomplete or unsupported authored diff.');
      const modes = [entry[1], entry[2]];
      if (modes.some((mode) => !['000000', '100644', '100755'].includes(mode)) ||
          [firstPath, path].some((name) => /(?:^|\/)\.gitattributes$/i.test(name))) {
        throw new Error('High-risk diff has an unsupported mode or attributes change: ' + path + '.');
      }
      files.push({ path, ...(rename ? { previousPath: firstPath } : {}), oldMode: entry[1], newMode: entry[2],
        status: { A: 'added', D: 'removed', M: 'modified', R: 'renamed' }[entry[3][0]] });
    }
    return files;
  }

  async function readPusher({ headRef, headSha, signal }) {
    const rows = await ghApi(repoRoot + '/activity?ref=' + encodeURIComponent('refs/heads/' + headRef) + '&per_page=100', { signal });
    if (!Array.isArray(rows) || rows.some((row) => typeof row?.ref !== 'string' || typeof row?.timestamp !== 'string')) {
      throw new Error('Branch activity cannot establish last-push ownership.');
    }
    if (rows.some((row, index) => !Number.isFinite(Date.parse(row.timestamp)) ||
        index > 0 && Date.parse(rows[index - 1].timestamp) < Date.parse(row.timestamp))) {
      throw new Error('Unordered branch activity cannot establish last-push ownership.');
    }
    const [latest, preceding] = rows.filter((row) => row.ref === 'refs/heads/' + headRef);
    if (!latest || latest.after !== headSha || !['push', 'force_push', 'branch_creation'].includes(latest.activity_type) ||
        preceding?.timestamp === latest.timestamp ||
        !latest.actor?.login || !['User', 'Bot'].includes(latest.actor.type)) {
      throw new Error('No verified branch activity for the exact latest push.');
    }
    return latest.actor;
  }

  async function verifyPackaging(headSha, checks, signal) {
    const candidates = checks.filter((check) => check.name === 'packaging');
    if (candidates.length !== 1) throw new Error('Required packaging check is missing or ambiguous.');
    const check = candidates[0];
    const prefix = githubRoot({ host, repository }) + '/actions/runs/';
    const details = check.details_url?.startsWith(prefix) && /^(\d+)\/job\/(\d+)(?:\?.*)?$/.exec(check.details_url.slice(prefix.length));
    if (!details || check.app?.slug !== 'github-actions' || check.conclusion !== 'success' || check.status !== 'completed') {
      throw new Error('Required packaging check is not a successful GitHub Actions job from this repository.');
    }
    const [, runId, jobId] = details;
    const [run, job] = await Promise.all([
      ghApi(repoRoot + '/actions/runs/' + runId, { signal }), ghApi(repoRoot + '/actions/jobs/' + jobId, { signal }),
    ]);
    if (String(run.id) !== runId || String(job.id) !== jobId || String(job.run_id) !== runId ||
        run.name !== 'Validate marketplace' || run.path !== '.github/workflows/validate-marketplace.yml' ||
        run.head_sha !== headSha || job.head_sha !== headSha || job.name !== 'packaging' ||
        !job.check_run_url?.endsWith('/check-runs/' + check.id) ||
        job.status !== 'completed' || job.conclusion !== 'success' || job.run_attempt !== run.run_attempt ||
        run.repository?.full_name?.toLowerCase() !== repository.toLowerCase()) {
      throw new Error('The required packaging result is not from the current Validate marketplace workflow attempt.');
    }
    return [run.id, run.run_attempt, job.id];
  }

  async function evaluateMergeGate(candidate) {
    const { worktree, base, baseSha, headSha, pr, nodeId, branch, issue, evidence, operation, signal } = candidate;
    const deny = (reason) => ({ eligible: false, reason });
    try {
      if (!['ready', 'merge'].includes(operation)) return deny('Explicit selected delivery operation is required.');
      const liveBase = await readRemoteRef(base, signal);
      if (liveBase !== baseSha) return { ...deny('Target branch moved before delivery.'), baseMoved: true, liveBase };
      const livePr = await readPr(pr, signal);
      if (livePr.number !== pr || livePr.nodeId !== nodeId || livePr.state !== 'open' || livePr.headSha !== headSha ||
          livePr.baseRef !== base || livePr.headRef !== branch ||
          livePr.baseRepoFullName?.toLowerCase() !== repository.toLowerCase() ||
          livePr.headRepoFullName?.toLowerCase() !== repository.toLowerCase() ||
          (operation === 'merge' && livePr.isDraft) || livePr.mergeable !== true || !await exactDeliveryBase(livePr, candidate)) {
        return deny('Exact PR, repositories, revisions, draft state or clean mergeability could not be verified.');
      }
      if (!new RegExp('^Closes #' + issue + '[ \\t]*\\r?$', 'm').test(livePr.body)) return deny('Standalone closing issue clause is missing.');
      const liveCandidate = { ...candidate, projectedBase: livePr.baseSha };
      const intent = await readDeliveryIntent(liveCandidate);
      if (intent.autoMerge || intent.entry && intent.entry.id !== candidate.ownedEntry) return deny('External native delivery intent is present.');
      const target = intent.pr.closingIssuesReferences;
      if (intent.pr.state !== 'OPEN' || intent.pr.isDraft !== livePr.isDraft || intent.pr.headRefName !== branch ||
          intent.pr.baseRefName !== base || intent.pr.headRepository?.nameWithOwner?.toLowerCase() !== repository.toLowerCase() ||
          target?.totalCount !== 1 || target.pageInfo?.hasNextPage !== false || target.nodes?.length !== 1 ||
          target.nodes[0]?.number !== issue || target.nodes[0].repository?.nameWithOwner?.toLowerCase() !== repository.toLowerCase()) {
        return deny('Exact PR closing-issue linkage or candidate identity is not verified.');
      }
      const currentIssue = await readIssue(issue, signal);
      if (!evidence?.fingerprint || !evidence.review?.id || !evidence.proof?.id || !evidence.validation?.length ||
          currentIssue.state !== 'open' || issueAcceptance(currentIssue, issue) !== evidence.acceptance) {
        return deny('Current issue acceptance, substantive review, validation and proof are required.');
      }
      const approvers = await ghApi(repoRoot + '/pulls/' + pr + '/reviews?per_page=100', { paginate: true, signal });
      if (!Array.isArray(approvers) || approvers.length !== intent.pr.reviews?.totalCount || approvers.length >= 1000 ||
          new Set(approvers.map(({ id }) => id)).size !== approvers.length ||
          approvers.some((row) => !Number.isSafeInteger(row?.id) || !row.user?.login ||
            !['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED', 'COMMENTED', 'PENDING'].includes(row.state) ||
            row.state !== 'PENDING' && !Number.isFinite(Date.parse(row.submitted_at)))) {
        return deny('Complete ordered pull request reviews could not be verified.');
      }
      const latest = new Map();
      for (const review of approvers.sort((a, b) => Date.parse(a.submitted_at) - Date.parse(b.submitted_at) || a.id - b.id)) {
        if (['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(review.state)) latest.set(review.user.login.toLowerCase(), review);
      }
      if ([...latest.values()].some(({ state }) => state === 'CHANGES_REQUESTED')) return deny('PR has an active CHANGES_REQUESTED review.');
      const revisedReview = evidence.ownerContext && approvers.find((review) => review.id === evidence.review.id &&
        review.commit_id === headSha && review.state === 'COMMENTED');
      if (evidence.ownerContext && !revisedReview) {
        return deny('The independent review after owner context was not verified for fresh approval.');
      }

      const files = await readAuthoredModes({ worktree, baseSha, headSha, signal });
      const pins = await readPolicyPins({ worktree, baseSha, files, signal });
      if (candidate.policyPin && candidate.policyPin !== pins.fingerprint) return deny('Trusted base policy changed; renewed explicit authority is required.');
      const workloomPolicy = pins.markdown?.oid === 'd4eae34a19a90056bd7bfad0de24ea2c2795d93c';
      if (pins.markdown && !workloomPolicy) return deny('Present trusted Markdown policy has no supported deterministic interpretation.');
      if (workloomPolicy && (!pins.sidecar || base !== 'main')) return deny('Trusted Markdown policy requires its sidecar and the main target.');

      const native = await readNativeRules({ host, repository, branch: base });
      if (!native?.identityVerified || !native.writeAccessVerified || native.login?.toLowerCase() !== actor.toLowerCase() ||
          native.status === 'blocked' || native.reads?.length !== 2) return deny('Native branch rules or actor write access could not be verified.');
      const protection = native.reads.find(({ api }) => api === 'branch-protection');
      const rules = native.reads.find(({ api }) => api === 'effective-rules');
      if (!['available', 'not-protected', 'feature-unavailable'].includes(protection?.availability) ||
          !['available', 'feature-unavailable'].includes(rules?.availability) ||
          protection.availability === 'available' && !protection.data ||
          rules.availability === 'available' && !Array.isArray(rules.data)) return deny('Complete legacy and inherited branch rule reads are required.');
      if ((pins.markdown || pins.sidecar) && native.reads.some(({ availability }) => availability === 'feature-unavailable')) {
        return deny('Present trusted policy does not permit the private-plan native inspection exception.');
      }
      const legacy = protection.data ?? {};
      const pullRules = [legacy.required_pull_request_reviews, ...(rules.data ?? [])
        .filter(({ type }) => type === 'pull_request').map(({ parameters }) => parameters)].filter(Boolean);
      const nativeChecks = [legacy.required_status_checks, ...(rules.data ?? [])
        .filter(({ type }) => type === 'required_status_checks').map(({ parameters }) => parameters)].filter(Boolean);
      const queue = (rules.data ?? []).filter(({ type }) => type === 'merge_queue');
      const supported = new Set(['creation', 'deletion', 'non_fast_forward', 'required_linear_history',
        'pull_request', 'required_status_checks', 'merge_queue']);
      const other = (rules.data ?? []).find(({ type }) => !supported.has(type));
      if (other) return deny('Cannot verify effective ' + other.type + ' rule from ' +
        (other.ruleset_source ?? other.ruleset_id ?? 'inherited ruleset') + '.');
      if (legacy.required_signatures?.enabled || legacy.lock_branch?.enabled || legacy.restrictions) {
        return deny('Cannot verify legacy branch signatures, lock, or restricted-push condition.');
      }
      if (queue.length > 1) return deny('Multiple effective native merge queue rules are ambiguous.');
      if (operation === 'merge' && queue.length && (livePr.baseSha !== baseSha || intent.pr.baseRefOid !== baseSha)) {
        return deny('Native queue admission requires an exact current PR base projection.');
      }
      if (pullRules.some((rule) => rule.require_extra_approval_for_unattributed_changes)) {
        return deny('Cannot verify effective pull_request approval for unattributed changes.');
      }
      const strict = nativeChecks.some((rule) => rule.strict || rule.strict_required_status_checks_policy);
      if (strict && !queue.length && !await isAncestor({ worktree, fromSha: baseSha, toSha: headSha, signal })) {
        return deny('Strict native checks require current target ancestry.');
      }
      const needsDiscussion = Boolean(pins.markdown || pins.sidecar || legacy.required_conversation_resolution?.enabled ||
        pullRules.some((rule) => rule.required_review_thread_resolution));
      const discussions = needsDiscussion ? await readResolvedDiscussions(liveCandidate) : [];

      const needsPusher = pullRules.some((rule) => rule.require_last_push_approval);
      const needsOwners = pullRules.some((rule) => rule.require_code_owner_reviews || rule.require_code_owner_review);
      const teamRules = pullRules.flatMap((rule) => rule.required_reviewers ?? []).filter((rule) => rule.minimum_approvals > 0);
      let pusher;
      if (needsPusher) pusher = await readPusher({ headRef: branch, headSha, signal });
      const approvalsNeeded = Math.max(0, ...pullRules.map((rule) => rule.required_approving_review_count ?? 0));
      const admin = await readDeliveryActor({ signal });
      const access = new Map([[admin.login.toLowerCase(), admin]]);
      const role = async (login) => {
        if (!access.has(login.toLowerCase())) access.set(login.toLowerCase(), await collaborator(login, signal));
        return access.get(login.toLowerCase());
      };
      if (!livePr.author || !['User', 'Bot'].includes(livePr.authorType)) return deny('Native PR opener identity is unknown.');
      const approvals = [];
      if (approvalsNeeded || needsPusher || needsOwners || teamRules.length || pins.sidecar) {
        for (const review of latest.values()) {
          if (review.state !== 'APPROVED' || review.commit_id !== headSha ||
              review.user.login.toLowerCase() === livePr.author.toLowerCase() ||
              revisedReview && Date.parse(review.submitted_at) <= Date.parse(revisedReview.submitted_at)) continue;
          if (!['User', 'Bot'].includes(review.user.type)) return deny('Native reviewer identity is unknown.');
          const permission = await role(review.user.login);
          approvals.push({ login: review.user.login, kind: review.user.type === 'User' ? 'human' : 'bot',
            writeAccess: permission.writeAccess, role: permission.role, state: review.state, commitId: headSha,
            submittedAt: review.submitted_at });
        }
      }
      const independent = approvals.filter((review) => review.writeAccess && review.kind === 'human');
      if (independent.length < approvalsNeeded) return deny('Native branch rules require more current independent approvals.');
      if (needsPusher && !independent.some((review) => review.login.toLowerCase() !== pusher.login.toLowerCase())) {
        return deny('Native rules require current approval independent of the last pusher.');
      }
      const teamEvidence = [];
      const teamsByPerson = new Map();
      const resolveTeam = async (slug, login) => {
        if (!/^[\w-]+\/[\w-]+$/.test(slug)) throw new Error('Unsupported team identity: ' + slug);
        const key = login.toLowerCase() + ':' + slug.toLowerCase();
        if (!teamsByPerson.has(key)) {
          const [org, team] = slug.split('/');
          // A denied or ambiguous 404 cannot prove that a private team has no membership.
          const membership = await ghApi('orgs/' + org + '/teams/' + team + '/memberships/' + encodeURIComponent(login), { signal });
          if (!['active', 'pending'].includes(membership.state) || !['member', 'maintainer'].includes(membership.role)) {
            throw new Error('Could not establish required team membership: ' + slug + '.');
          }
          teamsByPerson.set(key, membership.state === 'active');
          teamEvidence.push([slug, login, membership.state, membership.role]);
        }
        return teamsByPerson.get(key);
      };
      const authoredPaths = files.flatMap((file) => [file.path, ...(file.previousPath ? [file.previousPath] : [])]);
      if (needsOwners || teamRules.length) {
        const { default: { picomatch } } = await loadApprovalRuntime('../../../../skills/approve/scripts/vendor/policy-runtime.cjs');
        const matchPath = (pattern, path, mode) => {
          if (typeof pattern !== 'string' || !pattern || /[!\[\]{}\\]/.test(pattern)) {
            throw new Error('Unsupported native path matcher: ' + pattern);
          }
          const core = pattern.replace(/^\//, '');
          const glob = (mode === 'ruleset' || pattern.startsWith('/') || core.includes('/') && !core.endsWith('/') ? '' : '**/') +
            core + (core.endsWith('/') ? '**' : '');
          const options = { dot: true, noext: true, nobrace: true };
          return picomatch.isMatch(path, glob, options) || mode === 'codeowners' && !core.endsWith('/') &&
            picomatch.isMatch(path, glob + '/**', options);
        };
        if (needsOwners) {
          const rows = await ghApi(repoRoot + '/codeowners/errors?ref=' + baseSha, { signal });
          if (!Array.isArray(rows.errors) || rows.errors.length) return deny('Trusted native CODEOWNERS syntax is unavailable or invalid.');
          const options = { cwd: worktree, signal, env: gitEnv };
          const paths = ['.github/CODEOWNERS', 'CODEOWNERS', 'docs/CODEOWNERS'];
          const { stdout } = await exec('git', ['--no-pager', 'ls-tree', '-r', '-t', '-z', baseSha, '--', ...paths], options);
          const entries = nulRecords(stdout, 'trusted CODEOWNERS', true);
          const row = paths.map((path) => entries.find((entry) => entry.endsWith('\t' + path))).find(Boolean);
          if (row) {
            const oid = /^100(?:644|755) blob ([a-f0-9]{40})\t/.exec(row)?.[1];
            if (!oid) return deny('Unsupported trusted native CODEOWNERS file type.');
            const { stdout: body } = await exec('git', ['--no-pager', 'cat-file', 'blob', oid], options);
            if (Buffer.byteLength(body) >= 3 * 1024 * 1024 || /[\u0000\uFFFD]/.test(body)) return deny('Unreadable native CODEOWNERS.');
            const owners = body.split(/\r?\n/).map((line) => line.replace(/\s*#.*$/, '').trim()).filter(Boolean)
              .map((line) => line.split(/\s+/));
            for (const path of authoredPaths) {
              const rule = owners.findLast(([pattern]) => matchPath(pattern, path, 'codeowners'));
              if (!rule?.slice(1).length) continue;
              let satisfied = false;
              for (const name of rule.slice(1)) {
                if (!/^@[\w-]+(?:\/[\w-]+)?$/.test(name)) return deny('Unsupported native CODEOWNER account for ' + path + '.');
                for (const reviewer of independent) {
                  if (name.slice(1).toLowerCase() === reviewer.login.toLowerCase() ||
                      name.includes('/') && await resolveTeam(name.slice(1), reviewer.login)) {
                    satisfied = true;
                    break;
                  }
                }
                if (satisfied) break;
              }
              if (!satisfied) return deny('Native CODEOWNER approval is missing for ' + path + '.');
            }
          }
        }
        for (const rule of teamRules) {
          if (!rule.file_patterns.some((pattern) => authoredPaths.some((path) => matchPath(pattern, path, 'ruleset')))) continue;
          const team = await ghApi('teams/' + rule.reviewer.id, { signal });
          if (team.id !== rule.reviewer.id || !team.organization?.login || !team.slug) return deny('Native required reviewer team identity is unverified.');
          let count = 0;
          for (const reviewer of independent) {
            if (await resolveTeam(team.organization.login + '/' + team.slug, reviewer.login)) count++;
          }
          if (count < rule.minimum_approvals) return deny('Native required path/team approvals are missing for ' + team.slug + '.');
        }
      }

      const requirements = nativeChecks.flatMap((rule) => {
        const bound = [...(rule.checks ?? []), ...(rule.required_status_checks ?? [])];
        return [...bound, ...(rule.contexts ?? []).filter((name) => !bound.some((check) => check.context === name))
          .map((context) => ({ context }))];
      });
      const [checks, statuses] = await Promise.all([
        listWithCount(repoRoot + '/commits/' + headSha + '/check-runs?per_page=100&filter=latest', 'check_runs', signal),
        requirements.length ? listWithCount(repoRoot + '/commits/' + headSha + '/status?per_page=100', 'statuses', signal) : [],
      ]);
      if (checks.some((check) => check.head_sha !== headSha) || checks.some((check) => check.status !== 'completed' ||
        !['success', 'neutral', 'skipped'].includes(check.conclusion))) return deny('Current head check evidence is not green.');
      for (const required of requirements) {
        const id = required.integration_id ?? required.app_id;
        const matching = checks.filter((check) => check.name === required.context && (!(id > 0) || check.app?.id === id));
        const legacyStatus = !(id > 0) && statuses.filter((status) => status.context === required.context);
        if (!(matching.length === 1 && matching[0].conclusion === 'success' && (!legacyStatus || !legacyStatus.length) ||
            matching.length === 0 && legacyStatus?.length === 1 && legacyStatus[0].state === 'success')) {
          return deny('Native required check is missing, ambiguous or failed: ' + required.context + '.');
        }
      }
      const packaging = workloomPolicy ? await verifyPackaging(headSha, checks, signal) : null;
      if (workloomPolicy && ['git diff --check', 'npm test', 'npm run validate'].some((cmd) => !evidence.validation.includes(cmd))) {
        return deny('Workloom policy requires all three exact-candidate local checks.');
      }
      const meta = await ghApi(repoRoot, { signal });
      if (meta.full_name?.toLowerCase() !== repository.toLowerCase()) return deny('Repository merge configuration is unknown.');
      const allowed = ['squash', 'merge', 'rebase'].filter((method) => meta['allow_' + method + '_merge'] === true &&
        pullRules.every((rule) => !rule.allowed_merge_methods || rule.allowed_merge_methods.includes(method)) &&
        (method !== 'merge' || !(legacy.required_linear_history?.enabled || (rules.data ?? []).some((rule) => rule.type === 'required_linear_history'))));
      const selectedMethod = queue.length ? queue[0].parameters?.merge_method?.toLowerCase() :
        allowed.includes('squash') ? 'squash' : !workloomPolicy && allowed.length === 1 ? allowed[0] : null;
      if (!selectedMethod || !allowed.includes(selectedMethod) || workloomPolicy && selectedMethod !== 'squash') {
        return deny('No unambiguous permitted native merge method.');
      }
      if (queue.length && !await queueCapabilities(signal)) return deny('Required merge queue lacks head-bound admission or entry-bound withdrawal.');

      const [filesRaw, commitsRaw, revs] = await Promise.all([
        ghApi(repoRoot + '/pulls/' + pr + '/files?per_page=100', { paginate: true, signal }),
        ghApi(repoRoot + '/pulls/' + pr + '/commits?per_page=100', { paginate: true, signal }),
        git(worktree, ['rev-list', baseSha + '..' + headSha, '--'], { signal }),
      ]);
      const byPath = new Map(files.map((file) => [file.path, file]));
      if (!Array.isArray(filesRaw) || filesRaw.length !== livePr.changedFiles || filesRaw.length !== files.length ||
          new Set(filesRaw.map((file) => file.filename)).size !== files.length || files.length >= 2000 ||
          filesRaw.some((file) => !byPath.has(file.filename) || byPath.get(file.filename).status !== file.status ||
            byPath.get(file.filename).previousPath !== file.previous_filename || !Number.isSafeInteger(file.additions) ||
            !Number.isSafeInteger(file.deletions) || file.additions < 0 || file.deletions < 0) ||
          filesRaw.reduce((sum, file) => sum + file.additions, 0) !== livePr.additions ||
          filesRaw.reduce((sum, file) => sum + file.deletions, 0) !== livePr.deletions) {
        return deny('Complete authored paths, modes and diff counts could not be reconciled.');
      }
      const commits = new Set(revs.split(/\r?\n/));
      if (!Array.isArray(commitsRaw) || commitsRaw.length !== livePr.commits || commitsRaw.length !== commits.size ||
          commitsRaw.length >= 250 || !commits.has(headSha) || new Set(commitsRaw.map(({ sha }) => sha)).size !== commits.size ||
          commitsRaw.some(({ sha, author }) => !commits.has(sha) || !author?.login || !['User', 'Bot'].includes(author.type))) {
        return deny('Complete authored commits and actor identities could not be verified.');
      }
      const people = [ { login: livePr.author, type: livePr.authorType }, ...commitsRaw.map(({ author }) => author) ];
      const authors = [];
      for (const [login, person] of new Map(people.map((person) => [person.login.toLowerCase(), person]))) {
        if (people.some((row) => row.login.toLowerCase() === login && row.type !== person.type)) return deny('Conflicting author identities.');
        authors.push({ login: person.login, kind: person.type === 'User' ? 'human' : 'bot', ...await role(person.login) });
      }
      const opener = authors.find(({ login }) => login.toLowerCase() === livePr.author.toLowerCase());
      const latestCommitAuthor = commitsRaw.find(({ sha }) => sha === headSha).author;
      const outsideContributor = authors.some(({ writeAccess }) => !writeAccess);
      // An unknown push actor does not supply an author seat; independent eligible reviews can still fill seats.
      if (pins.sidecar && !pusher && opener.writeAccess && !outsideContributor) {
        try { pusher = await readPusher({ headRef: branch, headSha, signal }); }
        catch (error) { if (signal?.aborted) throw error; }
      }
      const policyFiles = filesRaw.map((file) => ({ ...byPath.get(file.filename), additions: file.additions,
        deletions: file.deletions, kind: 'file', previousKind: 'file' }));
      const diffLines = policyFiles.reduce((sum, file) => sum + file.additions + file.deletions, 0);
      const protectedPath = /(?:^|\/)(?:APPROVALS\.(?:md|ya?ml)|AGENTS\.md|CODEOWNERS|\.git[^/]*)$|^\.github\/|^skills\/(?:approve|merge|ship|review|watch|pr|implement|plan-issue|factory|address|setup-repo|init|queue|session)\//i;
      const paths = policyFiles.flatMap(({ path, previousPath }) => previousPath ? [path, previousPath] : [path]);
      const textOnly = paths.every((path) => /^(?:README\.md|(?:docs|skills)\/.+\.(?:md|txt))$/.test(path) && !protectedPath.test(path));
      const risky = paths.some((path) => /(?:^|\/)(?:APPROVALS\.(?:md|ya?ml)|CODEOWNERS|\.git[^/]*)$|^\.github\//i.test(path));
      const risk = risky || evidence.risk?.value === 'high' ? 'high' :
        textOnly && files.length <= 10 && diffLines <= 300 && !evidence.broadImpact && evidence.risk?.value === 'low' ? 'low' :
        evidence.risk?.value === 'moderate' && evidence.risk.recovery ? 'moderate' : 'unknown';
      const signoff = workloomPolicy && candidate.endpoint === 'merge' && evidence.authority &&
        ['maintain', 'admin'].includes(admin.role);
      if (workloomPolicy && (['unknown', 'high'].includes(risk) || risk === 'moderate' && !signoff)) {
        return deny('Trusted Markdown risk, recovery or maintainer sign-off conditions are not satisfied.');
      }
      if (candidate.endpoint === 'merge' && ['unknown', 'high'].includes(risk)) {
        return deny('Candidate risk or recovery is not verified for autonomous merge.');
      }
      const policyEvidence = { files: policyFiles, authors, commits: commitsRaw.map(({ sha, author }) =>
        [sha, author.login, author.type]), pusher: pusher ?? null, risk, signoff };
      if (pins.sidecar) {
        const { parsePolicy, evaluatePolicy } = await loadApprovalRuntime('../../../../skills/approve/scripts/approval-policy.mjs');
        const parsed = parsePolicy(pins.yaml);
        const referencedTeams = new Set();
        const addTeams = (value) => {
          if (typeof value === 'string') {
            for (const match of value.matchAll(/(?:^|[\s\[,'(!])!?(?!(?:pr|repo|rule|copilot)\/)([\w-]+\/[\w-]+)(?=$|[\s\],')])/g)) {
              referencedTeams.add(match[1]);
            }
          } else if (value && typeof value === 'object') {
            Object.entries(value).filter(([key]) => !['paths', 'purpose'].includes(key)).forEach(([, item]) => addTeams(item));
          }
        };
        addTeams(parsed);
        for (const person of [...authors, ...approvals].filter((person) => person.writeAccess)) {
          const teams = [];
          for (const slug of referencedTeams) {
            if (await resolveTeam(slug, person.login)) teams.push(slug);
          }
          person.teams = teams;
        }
        const classifier = (value, source, values) => ({ status: 'complete', headSha, baseSha, value, source, ...(values ? { values } : {}) });
        const evaluation = evaluatePolicy(parsed, {
          headSha, baseSha, base, filesComplete: true, authorsComplete: true, approvalsComplete: true,
          isFork: false, outsideContributor, files: policyFiles, authors, openedBy: opener.login,
          latestCommit: { authorLogin: latestCommitAuthor.login,
            ...(pusher?.type === latestCommitAuthor.type ? { pusherLogin: pusher.login } : {}) },
          approvals, findingsEvidence: { headSha, baseSha, source: evidence.review.url }, classifiers: {
            'copilot/code_review': classifier('pass', evidence.review.url),
            'repo/change_risk': classifier(risk, evidence.fingerprint, ['low', 'moderate', 'high', 'unknown']),
            'repo/maintainer_signoff': classifier(signoff ? 'pass' : 'absent', evidence.authority ?? 'No eligible consent', ['pass', 'absent']),
          },
        });
        if (!evaluation.policySatisfied || evaluation.mode !== 'enforce') return deny('Trusted sidecar blocked delivery: ' + evaluation.reasons.join('; '));
        policyEvidence.rules = evaluation.rules;
      }
      const currentBase = await readRemoteRef(base, signal);
      if (currentBase !== baseSha) return { ...deny('Target moved at the end of the delivery gate.'), baseMoved: true, liveBase: currentBase };
      const currentIntent = await readDeliveryIntent(liveCandidate);
      if (currentIntent.autoMerge || currentIntent.entry?.id !== intent.entry?.id ||
          currentIntent.pr.isDraft !== intent.pr.isDraft || currentIntent.pr.state !== 'OPEN' ||
          digest(currentIntent.pr.closingIssuesReferences) !== digest(target)) {
        return deny('PR identity, issue linkage or native delivery intent changed during the gate.');
      }
      return { eligible: true, pr: livePr, policyPin: pins.fingerprint, method: selectedMethod, queue: Boolean(queue.length), actor: admin,
        fingerprint: digest([evidence.fingerprint, pins.fingerprint, native.reads, discussions, approvers, approvals,
          checks, statuses, packaging, policyEvidence, teamEvidence, selectedMethod, Boolean(queue.length), intent.entry?.id ?? null,
          admin, livePr.title, livePr.body, target]) };
    } catch (error) {
      if (signal?.aborted) throw error;
      return deny('Could not verify complete delivery evidence: ' + sanitizeText(error.message));
    }
  }

  // GitHub's PR-ID-only dequeue cannot compare the entry ID at dispatch.
  // An exact-entry owner must be available before supporting native enqueue.
  async function queueCapabilities(signal) {
    if (typeof ownedQueue?.available !== 'function' || typeof ownedQueue?.withdrawExact !== 'function' ||
        typeof ownedQueue?.observeExactOutcome !== 'function') return false;
    const data = await ghGraphql(
      '{__type(name:"EnqueuePullRequestInput"){inputFields{name type{kind name ofType{kind name}}}}}', {}, signal);
    return data.__type?.inputFields?.some((field) => field.name === 'expectedHeadOid' &&
      (field.type?.name ?? field.type?.ofType?.name) === 'GitObjectID') &&
      await ownedQueue.available({ host, repository, signal });
  }

  async function beforeDelivery(candidate, operation) {
    const { pr, nodeId, headSha, base, baseSha, branch, issue, signal } = candidate;
    const liveBase = await readRemoteRef(base, signal);
    if (liveBase !== baseSha) throw new Error('Target moved at the native delivery boundary.');
    const live = await readPr(pr, signal);
    if (live.number !== pr || live.state !== 'open' || live.nodeId !== nodeId || live.headSha !== headSha ||
        live.headRef !== branch || live.baseRef !== base ||
        live.baseRepoFullName?.toLowerCase() !== repository.toLowerCase() ||
        live.headRepoFullName?.toLowerCase() !== repository.toLowerCase() ||
        live.isDraft !== (operation === 'ready') || !new RegExp('^Closes #' + issue + '[ \\t]*\\r?$', 'm').test(live.body) ||
        !await exactDeliveryBase(live, candidate)) {
      throw new Error('PR changed at the native delivery boundary.');
    }
    if (operation === 'enqueue' && live.baseSha !== baseSha) {
      throw new Error('Native queue admission requires an exact current PR base projection.');
    }
    const intent = await readDeliveryIntent({ ...candidate, projectedBase: operation === 'enqueue' ? undefined : live.baseSha });
    if (intent.autoMerge || intent.entry || intent.pr.isDraft !== live.isDraft || intent.pr.state !== 'OPEN') {
      throw new Error('Conflicting or changed native delivery intent.');
    }
    if (typeof candidate.beforeDispatch !== 'function') throw new Error('Controller-owned delivery guard is missing.');
  }

  async function markReady(candidate) {
    const { pr, nodeId, headSha, base, baseSha, signal } = candidate;
    await beforeDelivery(candidate, 'ready');
    await candidate.beforeDispatch('ready');
    const changed = await ghGraphql(
      'mutation($id:ID!){markPullRequestReadyForReview(input:{pullRequestId:$id}){pullRequest{id isDraft headRefOid}}}',
      { id: nodeId }, signal);
    const result = changed.markPullRequestReadyForReview?.pullRequest;
    if (result?.id !== nodeId || result.headRefOid !== headSha || result.isDraft !== false) {
      throw new Error('Native ready response did not confirm the intended transition.');
    }
    const verified = await readPr(pr, signal);
    if (verified.nodeId !== nodeId || verified.isDraft || verified.state !== 'open' || verified.headSha !== headSha ||
        verified.baseRef !== base || !await exactDeliveryBase(verified, candidate) ||
        await readRemoteRef(base, signal) !== baseSha) {
      throw new Error('PR ready transition could not be verified.');
    }
    return verified;
  }

  async function squashMerge(candidate) {
    const { pr, nodeId, headSha, issue, title, method, signal } = candidate;
    if (!['squash', 'rebase', 'merge'].includes(method)) throw new Error('No verified direct merge method.');
    await beforeDelivery(candidate, 'merge');
    await candidate.beforeDispatch('merge');
    const response = await ghApi(repoRoot + '/pulls/' + pr + '/merge', {
      method: 'PUT',
      body: { sha: headSha, merge_method: method, commit_title: title,
        commit_message: 'Closes #' + issue + '\n\nCo-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>' },
      signal,
    });
    if (response.merged === true && isSha(response.sha)) candidate.recordMergeResponse?.(response.sha);
    const verifiedPr = await readPr(pr, signal);
    const verifiedIssue = await readIssue(issue, signal);
    if (response.merged !== true || !isSha(response.sha) || verifiedPr.nodeId !== nodeId ||
        verifiedPr.state !== 'merged' || verifiedPr.headSha !== headSha || verifiedPr.mergeCommitSha !== response.sha ||
        verifiedIssue.state !== 'closed' ||
        verifiedPr.baseRepoFullName?.toLowerCase() !== repository.toLowerCase()) {
      throw new Error('Verified exact-head merge and original issue closure are not both available.');
    }
    return { merged: true, mergeCommitSha: response.sha, baseRepoFullName: verifiedPr.baseRepoFullName, issueClosed: true };
  }

  async function enqueue(candidate) {
    const { nodeId, headSha, baseSha, signal } = candidate;
    if (!await queueCapabilities(signal)) throw new Error('Required exact native queue capability is unavailable.');
    await beforeDelivery(candidate, 'enqueue');
    await candidate.beforeDispatch('enqueue');
    const data = await ghGraphql(
      'mutation($id:ID!,$head:GitObjectID!){enqueuePullRequest(input:{pullRequestId:$id,expectedHeadOid:$head})' +
      '{mergeQueueEntry{' + queueFields + '}}}', { id: nodeId, head: headSha }, signal);
    const entry = queueEntry(data.enqueuePullRequest?.mergeQueueEntry, nodeId);
    const verified = await readDeliveryIntent(candidate);
    if (!verified.entry || verified.entry.id !== entry.id || entry.headSha !== headSha ||
        entry.baseSha !== baseSha || entry.actor.toLowerCase() !== actor.toLowerCase() || verified.autoMerge) {
      throw new Error('Owned native queue admission could not be verified.');
    }
    return entry;
  }

  async function withdraw(candidate) {
    const state = await readDeliveryIntent(candidate);
    if (state.entry?.id !== candidate.entry.id || state.entry.headSha !== candidate.entry.headSha ||
        state.entry.actor.toLowerCase() !== actor.toLowerCase() || state.autoMerge ||
        !ownedQueue || !await ownedQueue.available({ host, repository, signal: candidate.signal })) {
      throw new Error('Exact owned queue entry cannot safely be withdrawn.');
    }
    await candidate.beforeDispatch('withdraw');
    const result = await ownedQueue.withdrawExact({ host, repository, entry: candidate.entry, signal: candidate.signal });
    const verified = await readDeliveryIntent(candidate);
    if (result?.removedEntryId !== candidate.entry.id || verified.entry || verified.autoMerge || verified.pr.state !== 'OPEN') {
      throw new Error('Native queue withdrawal outcome is outstanding.');
    }
    return { removedEntryId: result.removedEntryId };
  }

  async function verifyQueueOutcome({ intent, entry, live, signal }) {
    if (!ownedQueue?.observeExactOutcome) return null;
    const result = await ownedQueue.observeExactOutcome({ host, repository, entry, signal });
    if (result?.entryId !== entry.id || result.nodeId !== intent.nodeId || result.headSha !== intent.headSha) return null;
    if (result.status === 'merged' && isSha(result.mergeCommitSha) && result.mergeCommitSha === live.mergeCommitSha) return 'merged';
    return result.status === 'ejected' && live.state === 'open' ? 'ejected' : null;
  }

  return {
    host,
    repository,
    actor,
    readIssue,
    readOwnerContext,
    readBatchIssue: (issue, signal) => readIssue(issue, signal, true),
    readBatchActor,
    readBatchRepository,
    readBatchPrerequisites,
    readHistoricalBatchDelivery,
    readBatchPolicy,
    verifyBatchDestination,
    verifyOrigin,
    readRemoteRef,
    readPublishedBranch,
    readResetPublishedBranch,
    findPrByBranch,
    readPr,
    ensureWorktree,
    verifyWorktree, readRestartCheckout, verifyRestartIssuePulls, closeRestartPr,
    deleteRestartRemote, removeRestartWorktree, deleteRestartLocal,
    fetchIntegrationTarget, verifyIntegrationStart,
    syncBase,
    conflictWitness,
    verifyIntegrationCommit,
    worktreeState,
    inspectSourceCheckout,
    verifySourceIdle,
    inspectRescueCommit,
    inspectDirtyRescue,
    withRescueCandidate,
    verifyPreparedRescue,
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
    resolveValidationPolicy, resolveValidation,
    runValidation,
    pushBranch,
    ensureDraftPr,
    postCommentIdempotent,
    findPublishedProof,
    postReviewIdempotent,
    findPublishedReview,
    verifyPublication,
    inspectCi,
    readDeliveryActor,
    readDeliveryIntent,
    readPolicyPins,
    evaluateMergeGate,
    markReady,
    squashMerge,
    enqueue,
    withdraw,
    verifyQueueOutcome,
  };
}
