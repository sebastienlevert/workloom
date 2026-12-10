import assert from 'node:assert/strict';
import { isAbsolute, win32 } from 'node:path';
import { githubHost, githubRoot, isCanonicalGitHubRepository, storedGitHubHost } from '../../../../skills/setup-repo/scripts/github-target.mjs';
import { readFactoryConfig } from '../../../../skills/factory/scripts/phase-config.mjs';
import { digest } from '../journal.mjs';
import { executionModeHold } from '../human-input.mjs';
import { workflowV2Name } from './workflow.mjs';
import { sanitizeText } from './sanitize.mjs';

const isSha = (v) => typeof v === 'string' && /^[a-f0-9]{40}$/.test(v);
// Strict Git ref check (leading alphanumeric, no control chars, no option-like leading '-', no '..' or '.lock').
const isRef = (v) => typeof v === 'string' && v.length > 0 && v.length <= 200 &&
  /^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/.test(v) &&
  !v.includes('..') && !v.includes('//') && !v.endsWith('/') && !v.endsWith('.') &&
  !v.split('/').some((seg) => !seg || seg.startsWith('.') || seg.endsWith('.lock'));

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

function attemptReservationKey(baseKey, attempt) {
  return `${baseKey}:attempt-${attempt}:reserve`;
}

function attemptNativeKey(baseKey, attempt) {
  return `${baseKey}:attempt-${attempt}:native`;
}

function readLatestV2Attempt(journal, baseKey) {
  const keys = journal.keysWithPrefix(`${baseKey}:attempt-`);
  let maxAttempt = 0;
  for (const key of keys) {
    const match = /:attempt-(\d+):(?:reserve|native)$/.exec(key);
    if (match) {
      const n = Number(match[1]);
      if (n > maxAttempt) maxAttempt = n;
    }
  }
  if (maxAttempt > 0) {
    const reservation = journal.read(attemptReservationKey(baseKey, maxAttempt));
    const native = journal.read(attemptNativeKey(baseKey, maxAttempt));
    return { attempt: maxAttempt, reservation, record: native ?? null };
  }
  const legacy = journal.read(baseKey);
  if (legacy) return { attempt: 1, reservation: legacy, record: legacy };
  return { attempt: 0, reservation: null, record: null };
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
    const baseKey = v2IssueKey(scope);
    const latest = readLatestV2Attempt(journal, baseKey);

    if (latest.attempt > 0) {
      if (!latest.record) {
        return {
          engine: 'v2',
          status: 'admission-uncertain',
          issue: `${githubRoot(scope)}/issues/${scope.issue}`,
          endpoint: scope.endpoint,
          report: `Factory v2 start attempt ${latest.attempt} was reserved without a verified native runId; inspect session runs before retrying.`,
        };
      }
      const native = await session.workflow.getRun(latest.record.runId);
      const isTerminal = ['completed', 'cancelled'].includes(native.status);
      const alreadyMerged = native.status === 'completed' && native.result?.status === 'merged';
      if (!isTerminal || alreadyMerged) {
        return {
          engine: 'v2',
          runId: latest.record.runId,
          nativeStatus: native.status,
          issue: `${githubRoot(scope)}/issues/${scope.issue}`,
          endpoint: latest.record.scope.endpoint,
          result: native.result ?? null,
          report: formatV2Status(native, latest.record),
        };
      }
    }

    const hold = await executionModeHold(session);
    if (hold) return hold;
    invocation?.signal?.throwIfAborted();

    const nextAttempt = latest.attempt + 1;
    const reserveKey = attemptReservationKey(baseKey, nextAttempt);
    const reserved = journal.claim(reserveKey, {
      version: 2,
      engine: 'v2',
      attempt: nextAttempt,
      scope,
      reservedAt: Date.now(),
    });
    if (!reserved) {
      return {
        engine: 'v2',
        status: 'admission-conflict',
        issue: `${githubRoot(scope)}/issues/${scope.issue}`,
        endpoint: scope.endpoint,
        report: `A concurrent Factory v2 start already reserved attempt ${nextAttempt}; inspect status instead of starting another run.`,
      };
    }

    const workflowArgs = {
      scope,
      ...(args.repoDir ? { repoDir: args.repoDir } : {}),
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
    assert(typeof admitted?.runId === 'string' && admitted.runId, 'Workflow start did not return a verified runId');
    const record = { version: 2, engine: 'v2', attempt: nextAttempt, runId: admitted.runId, scope, createdAt: Date.now() };
    assert(journal.claim(attemptNativeKey(baseKey, nextAttempt), record), 'Native run receipt already claimed');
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
  const latest = readLatestV2Attempt(journal, v2IssueKey(target));
  if (!latest.record) return null;

  const native = await session.workflow.getRun(latest.record.runId);
  if (action === 'resume') {
    assert(['paused', 'halted', 'error'].includes(native.status), `Factory v2 run ${latest.record.runId} is ${native.status}, not resumable`);
    const hold = await executionModeHold(session);
    if (hold) return hold;
    invocation?.signal?.throwIfAborted();
    const resumed = await session.workflow.resume(latest.record.runId, { notifyOnComplete: true, logPhaseNames: true });
    return {
      engine: 'v2',
      runId: resumed.runId,
      nativeStatus: resumed.status,
      issue: `${githubRoot(latest.record.scope)}/issues/${latest.record.scope.issue}`,
      endpoint: latest.record.scope.endpoint,
      result: resumed.result ?? null,
      report: formatV2Status(resumed, latest.record),
    };
  }

  return {
    engine: 'v2',
    runId: native.runId,
    nativeStatus: native.status,
    issue: `${githubRoot(latest.record.scope)}/issues/${latest.record.scope.issue}`,
    endpoint: latest.record.scope.endpoint,
    result: native.result ?? null,
    report: formatV2Status(native, latest.record),
  };
}

export function findV2Record(journal, target) {
  if (!target?.repository || !Number.isSafeInteger(target.issue)) return null;
  const baseKey = v2IssueKey({
    repository: target.repository,
    issue: target.issue,
    host: target.host ? githubHost(target.host) : undefined,
  });
  return readLatestV2Attempt(journal, baseKey).record;
}
