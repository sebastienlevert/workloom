import assert from 'node:assert/strict';
import { dirname, isAbsolute, win32 } from 'node:path';
import { githubHost, githubRoot, isCanonicalGitHubRepository, storedGitHubHost } from '../../../../skills/setup-repo/scripts/github-target.mjs';
import { readFactoryConfig } from '../../../../skills/factory/scripts/phase-config.mjs';
import { digest } from '../journal.mjs';
import { executionModeHold } from '../human-input.mjs';
import { workflowV2Name } from './workflow.mjs';
import { sanitizeText } from './sanitize.mjs';

const isSha = (v) => typeof v === 'string' && /^[a-f0-9]{40}$/.test(v);
const isRef = (v) => typeof v === 'string' && v.length > 0 && v.length <= 200 && !/[\s~^:?*[\]\\]|\.\./.test(v);

function bindV2Scope(input) {
  assert(input && typeof input === 'object' && !Array.isArray(input), 'Factory v2 scope is required');
  const host = storedGitHubHost(input.host);
  const endpoint = input.endpoint ?? 'draft';
  assert(['draft', 'ready', 'merge'].includes(endpoint), 'Unsupported endpoint');
  assert(endpoint !== 'merge' || input.mergeConsent === '--runner --merge',
    'Merge endpoint requires explicit mergeConsent: "--runner --merge"');
  assert(isCanonicalGitHubRepository(input.repository), 'Canonical GitHub repository is required');
  assert(Number.isSafeInteger(input.issue) && input.issue > 0, 'Positive integer issue is required');
  assert(typeof input.actor === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(input.actor), 'Valid actor login is required');
  assert(typeof input.authorityRef === 'string' && input.authorityRef.trim().length > 0 && input.authorityRef.length <= 256,
    'Authority reference is required');
  assert(isRef(input.base) && isSha(input.baseSha) && isRef(input.branch) && input.branch !== input.base,
    'Valid base, baseSha, and distinct branch are required');
  assert(typeof input.worktree === 'string' && input.worktree.length > 0 && input.worktree.length <= 1024 &&
    (isAbsolute(input.worktree) || /^[a-zA-Z]:[\\/]/.test(input.worktree) && win32.isAbsolute(input.worktree)),
  'Absolute isolated worktree path is required');
  return {
    repository: input.repository,
    issue: input.issue,
    actor: input.actor,
    authorityRef: input.authorityRef,
    base: input.base,
    baseSha: input.baseSha,
    branch: input.branch,
    worktree: input.worktree,
    endpoint,
    backend: input.backend ?? 'subagent',
    ...(endpoint === 'merge' ? { mergeConsent: input.mergeConsent } : {}),
    ...(host ? { host } : {}),
  };
}

export function v2IssueKey({ host, repository, issue }) {
  const stored = storedGitHubHost(host);
  return `v2:kickoff:${stored ? `host-${digest([stored, repository])}` : repository}#${issue}`;
}

function defaultModels() {
  try {
    const config = readFactoryConfig();
    return {
      planning: config.phases?.planning,
      implementation: config.phases?.implementation,
      review: config.phases?.review,
    };
  } catch {
    return {};
  }
}

export function formatV2Status(native, record) {
  const scope = record.scope;
  const issueUrl = `${githubRoot(scope)}/issues/${scope.issue}`;
  const res = native.result ?? {};
  const prCell = res.prUrl ? `[PR #${res.pr}](${res.prUrl})` : '—';
  const statusLabel = native.status === 'completed' ? (res.status ?? 'completed') : native.status;
  const detail = res.blocker
    ? sanitizeText(res.blocker).replace(/\r?\n/g, ' ').slice(0, 300)
    : res.mergeCommit
      ? `Merged as ${res.mergeCommit.slice(0, 12)}`
      : native.status === 'running'
        ? 'Running autonomous Factory v2 loop.'
        : `Status: ${statusLabel}`;

  return [
    `Factory v2 status: ${statusLabel}`,
    '',
    '| Issue | PR | Endpoint | Engine | Status | Summary |',
    '| --- | --- | --- | --- | --- | --- |',
    `| [Issue #${scope.issue}](${issueUrl}) | ${prCell} | ${scope.endpoint} | v2 | ${statusLabel} | ${detail.replace(/\|/g, '&#124;')} |`,
  ].join('\n');
}

export async function handleV2Action({ session, journal, workflowV2, args, invocation, models }) {
  const action = args.action;
  assert(['start', 'status', 'resume'].includes(action), `Factory v2 supports start, status, and resume (got "${action}")`);

  if (action === 'start') {
    const scope = bindV2Scope(args.scope);
    const key = v2IssueKey(scope);
    const existing = journal.read(key);
    if (existing) {
      const native = await session.workflow.getRun(existing.runId);
      return {
        engine: 'v2',
        runId: existing.runId,
        nativeStatus: native.status,
        issue: `${githubRoot(scope)}/issues/${scope.issue}`,
        endpoint: scope.endpoint,
        result: native.result ?? null,
        report: formatV2Status(native, existing),
      };
    }

    const hold = await executionModeHold(session);
    if (hold) return hold;
    invocation?.signal?.throwIfAborted();

    const workflowArgs = {
      scope,
      repoDir: dirname(scope.worktree),
      publishPlan: args.publishPlan === true,
      ...(args.maxIterations !== undefined ? { maxIterations: args.maxIterations } : {}),
      ...(args.maxPlanRounds !== undefined ? { maxPlanRounds: args.maxPlanRounds } : {}),
      ...(args.reviewLenses !== undefined ? { reviewLenses: args.reviewLenses } : {}),
      models: models ?? defaultModels(),
    };
    const admitted = await session.workflow.start(workflowV2 ?? workflowV2Name, {
      args: workflowArgs,
      notifyOnComplete: true,
      logPhaseNames: true,
    });
    const record = { version: 2, engine: 'v2', runId: admitted.runId, scope, createdAt: Date.now() };
    journal.claim(key, record);
    return {
      engine: 'v2',
      runId: admitted.runId,
      nativeStatus: admitted.status,
      issue: `${githubRoot(scope)}/issues/${scope.issue}`,
      endpoint: scope.endpoint,
      result: admitted.result ?? null,
      report: formatV2Status(admitted, record),
    };
  }

  const target = { repository: args.repository, issue: args.issue, host: storedGitHubHost(args.host) };
  assert(isCanonicalGitHubRepository(target.repository) && Number.isSafeInteger(target.issue) && target.issue > 0,
    'Exact repository and issue are required');
  const record = journal.read(v2IssueKey(target));
  if (!record) return null;

  const native = await session.workflow.getRun(record.runId);
  if (action === 'resume') {
    assert(['paused', 'halted', 'error'].includes(native.status), `Factory v2 run ${record.runId} is ${native.status}, not resumable`);
    const hold = await executionModeHold(session);
    if (hold) return hold;
    invocation?.signal?.throwIfAborted();
    const resumed = await session.workflow.resume(record.runId, { notifyOnComplete: true, logPhaseNames: true });
    return {
      engine: 'v2',
      runId: resumed.runId,
      nativeStatus: resumed.status,
      issue: `${githubRoot(record.scope)}/issues/${record.scope.issue}`,
      endpoint: record.scope.endpoint,
      result: resumed.result ?? null,
      report: formatV2Status(resumed, record),
    };
  }

  return {
    engine: 'v2',
    runId: native.runId,
    nativeStatus: native.status,
    issue: `${githubRoot(record.scope)}/issues/${record.scope.issue}`,
    endpoint: record.scope.endpoint,
    result: native.result ?? null,
    report: formatV2Status(native, record),
  };
}

export function findV2Record(journal, target) {
  if (!target?.repository || !Number.isSafeInteger(target.issue)) return null;
  return journal.read(v2IssueKey({
    repository: target.repository,
    issue: target.issue,
    host: target.host ? githubHost(target.host) : undefined,
  })) ?? null;
}
