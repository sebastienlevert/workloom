import assert from 'node:assert/strict';
import { isAbsolute, normalize, win32 } from 'node:path';
import { githubHost, githubRoot, isCanonicalGitHubRepository, storedGitHubHost } from '../../../../skills/setup-repo/scripts/github-target.mjs';
import { readFactoryConfig, resolveCorrectionBudget } from '../../../../skills/factory/scripts/phase-config.mjs';
import { digest } from '../journal.mjs';
import { executionModeHold } from '../human-input.mjs';
import { workflowV2Name } from './workflow.mjs';
import { sanitizeText } from './sanitize.mjs';
import { itemProgress, readItemEvidence } from './evidence.mjs';
import { askDecision, decisionStatus, readDecision, readDecisionAnswer, uncertainDecisionPublication,
  verifyDecisionCandidate, v2IssueKey } from './decision.mjs';
import { formatDecisionStatus } from './progress.mjs';
import { createReality } from './reality.mjs';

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

export { v2IssueKey };

function attemptReservationKey(baseKey, attempt) {
  return `${baseKey}:attempt-${attempt}:reserve`;
}

function attemptNativeKey(baseKey, attempt) {
  return `${baseKey}:attempt-${attempt}:native`;
}

function readV2Attempts(journal, baseKey) {
  const keys = journal.keysWithPrefix(`${baseKey}:attempt-`);
  const numbers = new Set(keys.flatMap((key) => {
    const match = /:attempt-([1-9]\d*):(?:reserve|native)$/.exec(key);
    return match ? [Number(match[1])] : [];
  }));
  const attempts = [...numbers].sort((a, b) => a - b).map((attempt) => ({
    attempt,
    reservation: journal.read(attemptReservationKey(baseKey, attempt)),
    record: journal.read(attemptNativeKey(baseKey, attempt)) ?? null,
  }));
  const legacy = journal.read(baseKey);
  if (legacy) attempts.unshift({ attempt: 1, reservation: legacy, record: legacy });
  return attempts;
}

function latestV2Attempt(attempts) {
  return attempts.at(-1) ?? { attempt: 0, reservation: null, record: null };
}

function defaultModels() {
  try {
    const config = readFactoryConfig();
    return {
      planning: config.phases?.planning,
      implementation: config.phases?.implementation,
      review: config.phases?.review,
      proof: config.phases?.proof,
      delivery: config.phases?.delivery,
    };
  } catch {
    return {};
  }
}

const validPhaseNames = new Set(['plan', 'build', 'test', 'review', 'address', 'prove', 'deliver']);
const validEfforts = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

function normalizePhaseOverrides(raw) {
  if (raw === undefined) return undefined;
  assert(raw && typeof raw === 'object' && !Array.isArray(raw), 'Factory v2 phases must be an object');
  const out = {};
  for (const [phase, entry] of Object.entries(raw)) {
    assert(validPhaseNames.has(phase), `Unknown Factory v2 phase override "${phase}"`);
    assert(entry && typeof entry === 'object' && !Array.isArray(entry), `Phase "${phase}" override must be an object`);
    const clean = {};
    if (entry.model !== undefined) {
      assert(typeof entry.model === 'string' && /^[a-z0-9][a-z0-9._-]*$/i.test(entry.model), `Invalid model for phase "${phase}"`);
      clean.model = entry.model;
    }
    if (entry.reasoningEffort !== undefined) {
      assert(validEfforts.has(entry.reasoningEffort), `Invalid reasoningEffort for phase "${phase}"`);
      clean.reasoningEffort = entry.reasoningEffort;
    }
    if (entry.guidance !== undefined) {
      assert(typeof entry.guidance === 'string' && entry.guidance.length <= 2000, `Guidance for phase "${phase}" must be a bounded string`);
      clean.guidance = entry.guidance;
    }
    out[phase] = clean;
  }
  return out;
}

export function formatV2Status(native, record, journal) {
  const scope = record.scope;
  const issueUrl = `${githubRoot(scope)}/issues/${scope.issue}`;
  const res = native.result ?? {};
  const prCell = res.prUrl
    ? `[PR #${res.pr}](${res.prUrl})${res.headSha ? ` (\`${res.headSha.slice(0, 7)}\`)` : ''}`
    : '—';
  const currentPhase = native.currentPhase?.title ??
    native.phases?.findLast?.((p) => p.status === 'active' || p.status === 'running' || p.status === 'completed')?.title ??
    (native.status === 'completed' ? 'Settled' : 'Running');
  const statusLabel = native.status === 'completed' ? (res.status ?? 'completed') : native.status;
  const progress = record.repairItem && journal
    ? itemProgress(readItemEvidence(journal, record.repairItem.key), record.repairItem.maximum)
    : res;
  const repairs = progress.repairs;
  const panels = progress.reviewPanels;
  const accounting = repairs ? [
    `Repairs: ${repairs.consumed} consumed, ${repairs.remaining} remaining (maximum ${repairs.maximum}).`,
    `Candidate panels: ${panels.full} full, ${panels.delta} delta${panels.latest ? ` (latest ${panels.latest}${panels.reason ? `: ${panels.reason}` : ''})` : ''}.`,
    ...(res.reviewScope?.reason && res.reviewScope.reason !== panels.reason ? [`Review scope: ${res.reviewScope.mode} — ${res.reviewScope.reason}.`] : []),
  ] : [];
  const iterInfo = !repairs && Number.isSafeInteger(res.iterations) && res.iterations > 0 ? ` (${res.iterations} iter)` : '';
  const detail = res.blocker
    ? sanitizeText(res.blocker).replace(/\r?\n/g, ' ').slice(0, 300)
    : res.mergeCommit
      ? `Merged as ${res.mergeCommit.slice(0, 12)}`
      : native.status === 'running'
        ? `Active phase: ${currentPhase}.`
        : `Status: ${statusLabel}${iterInfo}`;
  const decision = decisionStatus(journal, readDecision(journal, record.runId));

  return [
    `Factory v2 status: ${statusLabel}`,
    '',
    '| Issue | PR | Endpoint | Phase | Status | Summary |',
    '| --- | --- | --- | --- | --- | --- |',
    `| [Issue #${scope.issue}](${issueUrl}) | ${prCell} | ${scope.endpoint} | ${currentPhase} | ${statusLabel} | ${detail.replace(/\|/g, '&#124;')} |`,
    ...accounting,
    ...(record.decisionSuccessor ? [`Continued from developer request ${record.decisionSuccessor.requestId}; finite allowance added: ${record.decisionSuccessor.increment}.`] : []),
    ...(decision ? ['', formatDecisionStatus(decision)] : []),
  ].join('\n');
}

async function admit({ session, journal, workflowV2, baseKey, attempt, workflowArgs, record }) {
  const { scope } = record;
  const admitted = await session.workflow.start(workflowV2 ?? workflowV2Name, {
    args: workflowArgs, notifyOnComplete: true, logPhaseNames: false,
  });
  assert(typeof admitted?.runId === 'string' && admitted.runId, 'Workflow start did not return a verified runId');
  record = { version: 2, engine: 'v2', attempt, ...record, runId: admitted.runId, workflowArgs, createdAt: Date.now() };
  assert(journal.claim(attemptNativeKey(baseKey, attempt), record), 'Native run receipt already claimed');
  return reportRun(admitted, record, journal);
}

function reportRun(native, record, journal) {
  return {
    engine: 'v2', runId: native.runId, nativeStatus: native.status,
    issue: `${githubRoot(record.scope)}/issues/${record.scope.issue}`, endpoint: record.scope.endpoint,
    result: native.result ?? null,
    ...(record.decisionSuccessor && { continuation: record.decisionSuccessor }),
    ...(readDecision(journal, record.runId) && { decision: decisionStatus(journal, readDecision(journal, record.runId)) }),
    report: formatV2Status(native, record, journal),
  };
}

export async function handleV2Action({ session, journal, workflowV2, args, invocation, models, realityFactory = createReality }) {
  const action = args.action;
  assert(['start', 'status', 'resume', 'continue'].includes(action), `Unsupported Factory v2 action "${action}"`);
  if (action !== 'continue') assert(args.requestId === undefined, 'Decision request IDs require explicit continuation');

  if (action === 'start') {
    const scope = bindV2Scope(args.scope);
    assert(args.maxIterations === undefined || Number.isSafeInteger(args.maxIterations) &&
      args.maxIterations > 0 && args.maxIterations <= 10, 'Factory v2 maxIterations must be between 1 and 10');
    const normalizedPhases = normalizePhaseOverrides(args.phases);
    const baseKey = v2IssueKey(scope);
    const attempts = readV2Attempts(journal, baseKey);
    const latest = latestV2Attempt(attempts);
    let previousNative;

    if (latest.attempt > 0) {
      const uncertain = attempts.findLast(({ record }) => !record);
      if (uncertain) {
        return {
          engine: 'v2',
          status: 'admission-uncertain',
          issue: `${githubRoot(scope)}/issues/${scope.issue}`,
          endpoint: scope.endpoint,
          report: `Factory v2 start attempt ${uncertain.attempt} was reserved without a verified native runId; inspect session runs before retrying.`,
        };
      }
      const native = previousNative = await session.workflow.getRun(latest.record.runId);
      assert(native?.runId === latest.record.runId, 'Native run identity differs from the admission receipt');
      if (readDecision(journal, native.runId)) return reportRun(native, latest.record, journal);
      const attemptKey = `${baseKey}:attempt-${latest.attempt}`;
      if (latest.record.decisionSuccessor && (!journal.read(`${attemptKey}:decision-boundary-passed`) ||
          uncertainDecisionPublication(journal, attemptKey))) {
        return reportRun(native, latest.record, journal);
      }
      if (latest.record.decisionSuccessor && !latest.record.repairItem &&
          !['verified-draft', 'verified-ready', 'pending-ci', 'merged'].includes(native.result?.status)) {
        return reportRun(native, latest.record, journal);
      }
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
          report: formatV2Status(native, latest.record, journal),
        };
      }
    }

    const hold = await executionModeHold(session);
    if (hold) return hold;
    invocation?.signal?.throwIfAborted();

    const nextAttempt = latest.attempt + 1;
    const pathKey = (path) => {
      if (win32.isAbsolute(path) && /^[a-z]:/i.test(path)) return win32.normalize(path).replace(/\\+$/, '').toLowerCase();
      return normalize(path).replace(/\/+$/, '');
    };
    const sameDestination = (prior) => prior && prior.base === scope.base &&
      prior.branch === scope.branch && pathKey(prior.worktree) === pathKey(scope.worktree);
    const matching = attempts.filter(({ record }) => sameDestination(record.scope));
    const predecessor = matching.at(-1)?.record;
    const previousItem = predecessor?.repairItem ? predecessor : null;
    const legacy = predecessor && !previousItem;
    let legacyMaximum;
    let predecessorRunIds;
    let prior;
    if (predecessor) {
      assert(matching.every(({ record }) => ['actor', 'authorityRef', 'backend', 'worktree']
        .every((key) => record.scope[key] === scope[key])),
        'Same-item continuation must preserve the original actor, authority and execution owner.');
      const readSettled = async (record) => {
        const native = record.runId === previousNative?.runId ? previousNative : await session.workflow.getRun(record.runId);
        assert(native?.runId === record.runId && ['completed', 'cancelled'].includes(native.status),
          'Same-item predecessor is not verifiably settled.');
        return native;
      };
      prior = await readSettled(predecessor);
      if (prior.result?.status === 'merged') return {
        engine: 'v2', runId: prior.runId, nativeStatus: prior.status, result: prior.result,
        report: formatV2Status(prior, predecessor, journal),
      };
      const holdLegacy = (reason) => ({
        engine: 'v2', status: 'blocked', runId: predecessor.runId, nativeStatus: prior.status,
        issue: `${githubRoot(scope)}/issues/${scope.issue}`, endpoint: predecessor.scope.endpoint,
        report: `Same-item continuation held: ${reason}.`,
      });
      if (matching.some(({ record }) => Boolean(record.repairItem) !== Boolean(previousItem))) {
        return holdLegacy('retained legacy and repair-batch admissions disagree');
      }
      if (legacy) {
        const maxima = new Set();
        const runIds = new Set(matching.flatMap(({ record }) => [...(record.predecessorRunIds ?? []), record.runId]));
        for (const { record, reservation } of matching) {
          const native = record === predecessor ? prior : await readSettled(record);
          if (native.result?.status === 'merged') return {
            engine: 'v2', runId: native.runId, nativeStatus: native.status, result: native.result,
            report: formatV2Status(native, record, journal),
          };
          const allowance = record.legacyAllowance ?? 0;
          const recorded = [record.legacyMaximum, reservation?.legacyMaximum,
            native.result?.iterationMaximum === undefined ? undefined : native.result.iterationMaximum - allowance,
            native.args?.maxIterations === undefined ? undefined : native.args.maxIterations - allowance].filter((value) => value !== undefined);
          if (!maxima.size && !recorded.length) {
            return holdLegacy('the original legacy iteration maximum is missing, invalid, or inconsistent');
          }
          for (const maximum of recorded) maxima.add(maximum);
        }
        [legacyMaximum] = maxima;
        if (maxima.size !== 1 || !Number.isSafeInteger(legacyMaximum) || legacyMaximum < 1 || legacyMaximum > 10) {
          return holdLegacy('the original legacy iteration maximum is missing, invalid, or inconsistent');
        }
        predecessorRunIds = [...runIds];
      }
    } else {
      assert(attempts.every(({ record: { scope: prior } }) => prior.authorityRef !== scope.authorityRef &&
        prior.branch !== scope.branch && pathKey(prior.worktree) !== pathKey(scope.worktree)),
      'Separate admission requires distinct authority, branch and worktree.');
    }
    const repairItem = previousItem
      ? { ...previousItem.repairItem, predecessor: previousItem.runId, attempt: nextAttempt }
      : legacy ? undefined : { key: `${baseKey}:item-${nextAttempt}`, maximum: resolveCorrectionBudget(readFactoryConfig(),
        args.maxIterations === undefined ? {} : { maximum: args.maxIterations, consumed: 0 }).maximum,
        admission: nextAttempt, attempt: nextAttempt };
    const inheritedLenses = previousItem?.reviewLenses ?? (legacy ? prior.args?.reviewLenses : undefined);
    const reviewLenses = args.reviewLenses ?? inheritedLenses;
    if (reviewLenses !== undefined) {
      assert(Array.isArray(reviewLenses) && reviewLenses.length > 0 && reviewLenses.length <= 8 &&
        reviewLenses.every((lens) => typeof lens === 'string' && /^[\w-]{1,40}$/.test(lens)) &&
        new Set(reviewLenses).size === reviewLenses.length, 'Review lenses must be distinct nonempty identifiers.');
    }
    const reserveKey = attemptReservationKey(baseKey, nextAttempt);
    const reserved = journal.claim(reserveKey, {
      version: 2,
      engine: 'v2',
      attempt: nextAttempt,
      scope,
      ...(repairItem ? { repairItem } : { legacyMaximum, legacyAllowance: predecessor?.legacyAllowance ?? 0, predecessorRunIds }),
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
      ...(repairItem ? { repairItem } : {
        maxIterations: legacyMaximum + (predecessor?.legacyAllowance ?? 0),
        predecessorRunIds,
      }),
      ...(args.maxPlanRounds !== undefined ? { maxPlanRounds: args.maxPlanRounds } : {}),
      ...(reviewLenses !== undefined ? { reviewLenses } : {}),
      ...(args.planReviewLenses !== undefined ? { planReviewLenses: args.planReviewLenses } : {}),
      ...(normalizedPhases ? { phases: normalizedPhases } : {}),
      models: models ?? defaultModels(),
      ...(predecessor?.workflowArgs?.productDecisionRunId && { productDecisionRunId: predecessor.workflowArgs.productDecisionRunId }),
    };
    return admit({ session, journal, workflowV2, baseKey, attempt: nextAttempt, workflowArgs, record: {
      scope, ...(repairItem ? { repairItem, ...(reviewLenses ? { reviewLenses } : {}) }
        : { legacyMaximum, legacyAllowance: predecessor?.legacyAllowance ?? 0, predecessorRunIds }),
    } });
  }

  const target = { repository: args.repository, issue: args.issue, host: storedGitHubHost(args.host) };
  assert(isCanonicalGitHubRepository(target.repository) && Number.isSafeInteger(target.issue) && target.issue > 0,
    'Exact repository and issue are required');
  const baseKey = v2IssueKey(target);
  const attempts = readV2Attempts(journal, baseKey);
  const latest = latestV2Attempt(attempts);
  if (!latest.record) return latest.reservation ? {
    engine: 'v2', status: 'admission-uncertain',
    report: `Factory v2 attempt ${latest.attempt} has no verified native receipt. Inspect session runs; do not retry an uncertain start.`,
  } : null;

  const native = await session.workflow.getRun(latest.record.runId);
  assert(native?.runId === latest.record.runId, 'Native run identity differs from the admission receipt');
  if (action === 'continue') {
    assert(args.engine === 'v2' && typeof args.host === 'string' && /^[a-f0-9]{64}$/.test(args.requestId ?? '') &&
      Object.keys(args).every((key) => ['action', 'engine', 'host', 'repository', 'issue', 'requestId'].includes(key)),
    'Decision continuation accepts only the exact engine, host, issue and request ID, never an answer or execution options.');
    const request = readDecision(journal, native.runId);
    assert(request?.id === args.requestId && digest(request.scope) === digest(latest.record.scope) &&
      request.sessionId && request.sessionId === session.sessionId &&
      invocation?.sessionId === session.sessionId && !invocation.agentId,
    'Decision is stale, mismatched, already continued or not owned by this root session.');
    const hold = await executionModeHold(session);
    if (hold) return hold;
    const detail = await session.workflow.getRunDetail(native.runId);
    if (['paused', 'halted', 'error'].includes(native.status) && detail?.runId === native.runId &&
        detail.status === native.status && detail.liveAgentCount === 0) {
      invocation.signal?.throwIfAborted();
      const resumed = await session.workflow.resume(native.runId, { notifyOnComplete: true, logPhaseNames: false });
      assert(resumed?.runId === native.runId, 'Resumed decision boundary differs from the original run.');
      const reported = reportRun(resumed, latest.record, journal);
      return { ...reported, report: `${reported.report}\n\nReopened only to settle the durable boundary after interruption. Invoke continue again once settled.` };
    }
    assert((native.status === 'completed' && native.result?.decision?.id === request.id ||
      native.status === 'cancelled' && !native.result) &&
      detail?.runId === native.runId && detail.status === native.status && detail.liveAgentCount === 0,
    'Decision predecessor is not verifiably settled.');
    const previousArgs = latest.record.workflowArgs ?? native.args;
    assert(previousArgs && digest(previousArgs.scope) === digest(request.scope), 'Predecessor execution settings are missing or changed.');
    const reality = realityFactory({ ...request.scope, repoDir: previousArgs.repoDir });
    const verify = () => verifyDecisionCandidate(request, { reality, scope: request.scope, signal: invocation.signal });
    await askDecision({ session, journal, request, signal: invocation.signal, verify });
    const answer = readDecisionAnswer(journal, request);
    if (!answer || answer.selection === 'hold') return reportRun(native, latest.record, journal);
    try { await verify(); } catch (error) {
      invocation.signal?.throwIfAborted();
      return { ...reportRun(native, latest.record, journal), status: 'stale-decision', reason: sanitizeText(error.message) };
    }
    invocation.signal?.throwIfAborted();
    const attempt = latest.attempt + 1;
    const increment = answer.selection === 'grant-one' && request.kind === 'exhaustion' ? 1 : 0;
    const decisionSuccessor = { fromRunId: native.runId, requestId: request.id, increment, attempt };
    const { scope, repairItem: priorItem, reviewLenses } = latest.record;
    const repairItem = priorItem && { ...priorItem, predecessor: native.runId, attempt, maximum: priorItem.maximum + increment };
    const legacyMaximum = repairItem ? undefined : latest.record.legacyMaximum ?? request.budget.maximum;
    const legacyAllowance = repairItem ? undefined : (latest.record.legacyAllowance ?? 0) + increment;
    const predecessorRunIds = repairItem ? undefined : [...new Set([...(previousArgs.predecessorRunIds ?? []), native.runId])];
    assert(request.budget.maximum === (priorItem?.maximum ?? legacyMaximum + legacyAllowance - increment),
      'Decision budget differs from its predecessor admission.');
    const record = { scope, decisionSuccessor, ...(repairItem ? { repairItem, reviewLenses }
      : { legacyMaximum, legacyAllowance, predecessorRunIds }) };
    if (!journal.claim(attemptReservationKey(baseKey, attempt), { version: 2, engine: 'v2', attempt,
      ...record, reservedAt: Date.now() })) {
      return { engine: 'v2', status: 'admission-conflict', report: 'This decision already reserved a successor. Inspect exact issue status.' };
    }
    const workflowArgs = { ...previousArgs, scope, decisionSuccessor,
      ...(request.kind === 'tradeoff' && { productDecisionRunId: request.runId }),
      ...(repairItem ? { repairItem } : { maxIterations: legacyMaximum + legacyAllowance, predecessorRunIds }) };
    return admit({ session, journal, workflowV2, baseKey, attempt, workflowArgs, record });
  }
  if (action === 'resume') {
    if (readDecision(journal, native.runId)) return reportRun(native, latest.record, journal);
    assert(['paused', 'halted', 'error'].includes(native.status), `Factory v2 run ${latest.record.runId} is ${native.status}, not resumable`);
    const hold = await executionModeHold(session);
    if (hold) return hold;
    invocation?.signal?.throwIfAborted();
    const resumed = await session.workflow.resume(latest.record.runId, { notifyOnComplete: true, logPhaseNames: false });
    assert(resumed?.runId === latest.record.runId, 'Resumed native run differs from the admission receipt');
    return {
      engine: 'v2',
      runId: resumed.runId,
      nativeStatus: resumed.status,
      issue: `${githubRoot(latest.record.scope)}/issues/${latest.record.scope.issue}`,
      endpoint: latest.record.scope.endpoint,
      result: resumed.result ?? null,
      report: formatV2Status(resumed, latest.record, journal),
    };
  }

  return reportRun(native, latest.record, journal);
}

export function findV2Record(journal, target) {
  if (!target?.repository || !Number.isSafeInteger(target.issue)) return null;
  const baseKey = v2IssueKey({
    repository: target.repository,
    issue: target.issue,
    host: target.host ? githubHost(target.host) : undefined,
  });
  return latestV2Attempt(readV2Attempts(journal, baseKey)).record;
}
