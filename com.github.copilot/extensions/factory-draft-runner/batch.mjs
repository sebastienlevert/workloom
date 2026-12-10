import assert from 'node:assert/strict';
import { normalize, win32 } from 'node:path';
import { bindScope, issueKey } from './runner.mjs';

export function bindBatch({ scopes, mode = 'sequential', maxAgents }) {
  assert(Array.isArray(scopes) && scopes.length >= 2 && scopes.length <= 16,
    'An explicit batch requires two to sixteen issues');
  const issues = scopes.map(bindScope);
  const first = issues[0];
  const compatible = ['host', 'repository', 'base', 'baseSha', 'actor', 'authorityRef'];
  assert(issues.every((item) => item.endpoint === 'draft' && compatible.every((key) => item[key] === first[key])),
    'A batch requires compatible scope and a draft endpoint');
  assert(new Set(issues.map(issueKey)).size === issues.length &&
    new Set(issues.map(({ branch }) => branch.toLowerCase())).size === issues.length,
  'Batch issues and branches must be distinct');
  const paths = issues.map(({ worktree }) => (
    /^[a-zA-Z]:[\\/]/.test(worktree) ? win32.normalize(worktree).toLowerCase() : normalize(worktree)
  ).replaceAll('\\', '/').replace(/\/+$/, ''));
  assert(paths.every((path, index) => paths.every((other, otherIndex) =>
    index === otherIndex || (path !== other && !path.startsWith(`${other}/`) && !other.startsWith(`${path}/`)))),
  'Batch worktrees must be distinct and cannot be nested');
  assert(mode === 'sequential' && maxAgents === undefined ||
    mode === 'parallel' && Number.isSafeInteger(maxAgents) && maxAgents > 0 && maxAgents <= issues.length,
  'Parallel execution requires a positive explicit cap no larger than the batch');
  return { issues, mode, concurrency: maxAgents ?? 1 };
}

export const batchItemId = (runId, ordinal) => `${runId}:item-${ordinal + 1}`;

export const batchItemResult = (scope, ordinal, result) => ({ ...result, issue: scope.issue,
  ...(scope.host ? { host: scope.host, repository: scope.repository, ordinal } : {}) });

export async function runBatch(batch, runItem, signal) {
  const results = batch.issues.map((scope, ordinal) => batchItemResult(scope, ordinal, { status: 'pending' }));
  let cursor = 0;
  let paused = false;
  const workers = Array.from({ length: batch.concurrency }, async () => {
    while (!paused && cursor < batch.issues.length) {
      signal?.throwIfAborted();
      const ordinal = cursor++;
      const scope = batch.issues[ordinal];
      try {
        const result = await runItem(scope, ordinal);
        results[ordinal] = batchItemResult(scope, ordinal, result);
        if (result.status !== 'verified-draft') paused = true;
      } catch (error) {
        paused = true;
        throw error;
      }
    }
  });
  // Settle already-admitted lanes before returning an interruption to the host.
  const settled = await Promise.allSettled(workers);
  const failure = settled.find((worker) => worker.status === 'rejected');
  if (failure) throw failure.reason;
  return { status: results.some((item) => item.status === 'interrupted') ? 'interrupted'
    : results.some((item) => item.status === 'developer-input') ? 'developer-input'
    : results.some((item) => item.status === 'capability-hold') ? 'capability-hold'
    : results.every((item) => item.status === 'verified-draft') ? 'verified-drafts' : 'blocked', items: results };
}
