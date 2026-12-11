import assert from 'node:assert/strict';
import { isAbsolute, normalize, win32 } from 'node:path';
import { githubHost, githubRoot, isCanonicalGitHubRepository, storedGitHubHost } from '../../../../skills/setup-repo/scripts/github-target.mjs';
import { readFactoryConfig, resolveCorrectionBudget } from '../../../../skills/factory/scripts/phase-config.mjs';
import { digest } from '../journal.mjs';
import { confirmPlanContinuation, executionModeHold } from '../human-input.mjs';
import { workflowV2Name } from './workflow.mjs';
import { sanitizeText } from './sanitize.mjs';
import { issueAcceptance, itemProgress, planContext, planDefaults, planJournalKey, readItemEvidence, readPlanEvidence,
  validPlanLenses } from './evidence.mjs';
import { planProgress, planProgressText } from './plan.mjs';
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
  const currentPhase = res.planHold ? 'Plan' : native.currentPhase?.title ??
    native.phases?.findLast?.((p) => p.status === 'active' || p.status === 'running' || p.status === 'completed')?.title ??
    (native.status === 'completed' ? 'Settled' : 'Running');
  const statusLabel = native.status === 'completed' ? (res.status ?? 'completed') : native.status;
  const progress = record.repairItem && journal
    ? itemProgress(readItemEvidence(journal, record.repairItem.key), record.repairItem.maximum)
    : res;
  const repairs = progress.repairs;
  const panels = progress.reviewPanels;
  const planEvidence = readPlanEvidence(journal, planJournalKey(record.repairItem?.key, record.runId));
  const plan = res.planProgress ?? (planEvidence.panel && planProgress(planEvidence.round, planEvidence));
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

  return [
    `Factory v2 status: ${statusLabel}`,
    '',
    '| Issue | PR | Endpoint | Phase | Status | Summary |',
    '| --- | --- | --- | --- | --- | --- |',
    `| [Issue #${scope.issue}](${issueUrl}) | ${prCell} | ${scope.endpoint} | ${currentPhase} | ${statusLabel} | ${detail.replace(/\|/g, '&#124;')} |`,
    ...accounting,
    ...(plan ? [planProgressText(plan), `Plan lenses: ${plan.lenses.map(({ lens, verdict }) => `${lens}: ${verdict}`).join(', ')}.`] : []),
    ...(res.planHold ? [`Plan hold: ${res.planHold.kind}${res.planHold.finding ? ` (${res.planHold.lens}: ${res.planHold.finding})` : ''}.`] : []),
  ].join('\n');
}

export async function handleV2Action({ session, journal, workflowV2, args, invocation, models, realityFactory = createReality }) {
  const action = args.action;
  assert(['start', 'status', 'resume'].includes(action), `Factory v2 supports start, status, and resume (got "${action}")`);
  assert(args.planPredecessor === undefined || action !== 'resume' &&
    typeof args.planPredecessor === 'string' && /^[\w-]{1,160}$/.test(args.planPredecessor),
  'Plan predecessor requires an exact run ID on start or status.');

  if (action === 'start') {
    const scope = bindV2Scope(args.scope);
    assert(args.maxIterations === undefined || Number.isSafeInteger(args.maxIterations) &&
      args.maxIterations > 0 && args.maxIterations <= 10, 'Factory v2 maxIterations must be between 1 and 10');
    const normalizedPhases = normalizePhaseOverrides(args.phases);
    assert(args.maxPlanRounds === undefined || Number.isSafeInteger(args.maxPlanRounds) &&
      args.maxPlanRounds >= 1 && args.maxPlanRounds <= 5, 'Factory v2 maxPlanRounds must be between 1 and 5');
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
          const recorded = [record.legacyMaximum, reservation?.legacyMaximum,
            native.result?.iterationMaximum, native.args?.maxIterations].filter((value) => value !== undefined);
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
      if (previousNative?.result?.planHold && args.planPredecessor === undefined) {
        return { engine: 'v2', status: 'blocked', runId: latest.record.runId, nativeStatus: previousNative.status,
          report: 'Separate admission after a Plan hold must name the exact held run in planPredecessor.' };
      }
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
    const heldRecord = args.planPredecessor === undefined ? predecessor
      : attempts.find(({ record }) => record.runId === args.planPredecessor)?.record;
    assert(args.planPredecessor === undefined || heldRecord && (!predecessor || heldRecord === predecessor) &&
      githubRoot(heldRecord.scope) === githubRoot(scope) && heldRecord.scope.issue === scope.issue,
      'Named Plan predecessor does not match this host, repo, issue or same-item destination.');
    const planKey = heldRecord && planJournalKey(heldRecord.repairItem?.key, heldRecord.runId);
    const held = readPlanEvidence(journal, planKey);
    const accepted = planKey && journal.read(`${planKey}:accepted`);
    const recoveringPlan = Boolean(held.context && !accepted || held.kind || args.planPredecessor !== undefined);
    let planLenses = args.planReviewLenses ?? predecessor?.planReviewLenses ?? reviewLenses ?? planDefaults;
    let planRounds = args.maxPlanRounds ?? predecessor?.maxPlanRounds ?? 3;
    let planRecovery;
    let planReply;
    const boundRoot = heldRecord?.sessionId && heldRecord.sessionId === session.sessionId &&
      invocation?.sessionId === session.sessionId && !invocation.agentId;
    const holdPlan = (detail) => ({
      engine: 'v2', status: 'blocked', runId: heldRecord.runId, nativeStatus: 'completed',
      issue: `${githubRoot(scope)}/issues/${scope.issue}`, endpoint: scope.endpoint,
      report: `Plan continuation held${held.finding ? ` (${held.finding.lens}: ${held.finding.id})` : ''}: ${detail}`,
    });
    if (recoveringPlan) {
      const observed = prior?.runId === heldRecord.runId ? prior :
        previousNative?.runId === heldRecord.runId ? previousNative : await session.workflow.getRun(heldRecord.runId);
      if (!held.context || observed?.runId !== heldRecord.runId ||
          !['completed', 'cancelled'].includes(observed.status) || !boundRoot) {
        return holdPlan('The original parent session, private held question or settled predecessor is unverified.');
      }
      if (!predecessor && (observed.status !== 'completed' || !observed.result?.planHold)) {
        return holdPlan('Separate admission must name a completed Plan hold.');
      }
      const priorLenses = heldRecord.planReviewLenses ?? observed.args?.planReviewLenses ?? observed.args?.reviewLenses ?? planDefaults;
      const priorRounds = heldRecord.maxPlanRounds ?? observed.args?.maxPlanRounds ?? 3;
      assert((args.planReviewLenses === undefined || digest(args.planReviewLenses) === digest(priorLenses)) &&
        (args.maxPlanRounds === undefined || args.maxPlanRounds === priorRounds),
      'Plan continuation cannot change independent lenses or the planning limit.');
      planLenses = priorLenses;
      planRounds = priorRounds;
      if (predecessor && scope.endpoint !== predecessor.scope.endpoint) return holdPlan('The selected endpoint changed.');
      const reality = realityFactory({ ...scope, repoDir: args.repoDir });
      let context;
      try {
        const policy = await reality.readReviewPolicy({ base: scope.base, endpoint: scope.endpoint });
        assert(typeof policy === 'string' && policy);
        const current = await reality.readIssue(scope.issue, invocation.signal);
        const liveBase = await reality.readRemoteRef(scope.base, invocation.signal);
        assert(current?.state === 'open' && liveBase === scope.baseSha);
        context = planContext(scope, issueAcceptance(current, scope.issue), liveBase);
      } catch {
        invocation?.signal?.throwIfAborted();
        return holdPlan('Reverify the actor, open issue and live base before continuing.');
      }
      if (predecessor && context.acceptance !== held.context.acceptance) {
        return holdPlan('Original issue acceptance changed; explicitly authorize a separate admission for the revised issue with a distinct authority, branch and worktree.');
      }
      if (!predecessor && context.acceptance === held.context.acceptance) {
        return holdPlan('The named predecessor has unchanged acceptance; continue its existing item.');
      }
      if (held.kind === 'overflow') return holdPlan('The predecessor exceeded the bounded evidence store. Reconcile all consequential findings manually before starting a fresh independent review.');
      planRecovery = { key: planKey, predecessor: heldRecord.runId, historyDigest: digest(held), context, attempt: nextAttempt,
        reservationKey: attemptReservationKey(baseKey, nextAttempt) };
      if (predecessor && (held.finding?.kind === 'decision' ||
          held.finding?.kind === 'external' && digest(context) === digest(held.context) ||
          digest(context) === digest(held.context) && !['incomplete', 'stale', 'checkout'].includes(held.kind))) {
        const finding = held.finding;
        const message = finding
          ? `Factory Plan hold for ${scope.repository}#${scope.issue}, run ${heldRecord.runId} / ${finding.id}.\n` +
            `${finding.requirement} (${finding.source})\n` +
            (finding.kind === 'decision' ? `${finding.opposingRequirement} (${finding.opposingSource})\n${finding.action}`
              : `Prerequisite owner: ${finding.owner}. ${finding.action}\nWhat verified change supplied this prerequisite?`)
          : `Factory Plan hold for ${scope.repository}#${scope.issue}, run ${heldRecord.runId}.\n` +
            `${held.reason ?? 'The previous Plan did not converge.'}\nWhat concrete correction or newly verified evidence should the panel reassess?`;
        const answer = await confirmPlanContinuation(session, `${message}\nPinned base: ${context.baseSha}.`);
        invocation?.signal?.throwIfAborted();
        if (!answer) return holdPlan(finding?.kind === 'decision'
          ? 'Missing the host-confirmed answer to the bound developer question. A comment or phase guidance is not an answer.'
          : 'Missing host-confirmed changed evidence for this hold.');
        planRecovery.replyKey = `${planKey}:reply:${nextAttempt}`;
        planReply = { context, predecessor: heldRecord.runId, id: finding?.id ?? null,
          question: finding ? digest(finding) : null, itemKey: repairItem?.key ?? null,
          attempt: nextAttempt, actor: scope.actor, sessionId: session.sessionId, answer };
      }
    }

    assert(validPlanLenses(planLenses), 'Plan review lenses must be distinct nonempty identifiers.');
    const reserveKey = attemptReservationKey(baseKey, nextAttempt);
    const reserved = journal.claim(reserveKey, {
      version: 2,
      engine: 'v2',
      attempt: nextAttempt,
      scope,
      sessionId: session.sessionId,
      ...(planRecovery && { planRecovery }),
      ...(repairItem ? { repairItem } : { legacyMaximum, predecessorRunIds }),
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
    if (planReply) assert(journal.claim(planRecovery.replyKey, planReply), 'Private Plan reply receipt already exists.');

    const workflowArgs = {
      scope,
      ...(args.repoDir ? { repoDir: args.repoDir } : {}),
      publishPlan: args.publishPlan === true,
      ...(repairItem ? { repairItem } : {
        maxIterations: legacyMaximum,
        predecessorRunIds,
      }),
      maxPlanRounds: planRounds,
      ...(reviewLenses !== undefined ? { reviewLenses } : {}),
      planReviewLenses: planLenses,
      ...(planRecovery && { planRecovery }),
      ...(normalizedPhases ? { phases: normalizedPhases } : {}),
      models: models ?? defaultModels(),
    };
    const admitted = await session.workflow.start(workflowV2 ?? workflowV2Name, {
      args: workflowArgs,
      notifyOnComplete: true,
      logPhaseNames: false,
    });
    assert(typeof admitted?.runId === 'string' && admitted.runId, 'Workflow start did not return a verified runId');
    const record = { version: 2, engine: 'v2', attempt: nextAttempt, runId: admitted.runId, scope,
      sessionId: session.sessionId, planReviewLenses: planLenses, maxPlanRounds: planRounds,
      ...(repairItem ? { repairItem, ...(reviewLenses ? { reviewLenses } : {}) } : { legacyMaximum, predecessorRunIds }), createdAt: Date.now() };
    assert(journal.claim(attemptNativeKey(baseKey, nextAttempt), record), 'Native run receipt already claimed');
    return {
      engine: 'v2',
      runId: admitted.runId,
      nativeStatus: admitted.status,
      issue: `${githubRoot(scope)}/issues/${scope.issue}`,
      endpoint: scope.endpoint,
      result: admitted.result ?? null,
      report: formatV2Status(admitted, record, journal),
    };
  }

  const target = { repository: args.repository, issue: args.issue, host: storedGitHubHost(args.host) };
  assert(isCanonicalGitHubRepository(target.repository) && Number.isSafeInteger(target.issue) && target.issue > 0,
    'Exact repository and issue are required');
  const attempts = readV2Attempts(journal, v2IssueKey(target));
  const latest = args.planPredecessor ? attempts.find(({ record }) => record?.runId === args.planPredecessor)
    : latestV2Attempt(attempts);
  if (!latest?.record) return null;

  const native = await session.workflow.getRun(latest.record.runId);
  assert(native?.runId === latest.record.runId, 'Native run identity differs from the admission receipt');
  if (args.planPredecessor) {
    assert(latest.record.sessionId && latest.record.sessionId === session.sessionId &&
      invocation?.sessionId === session.sessionId && !invocation.agentId, 'Private Plan holds require the original root session.');
    const held = readPlanEvidence(journal, planJournalKey(latest.record.repairItem?.key, native.runId));
    const { finding, reason } = held;
    const detail = finding?.kind === 'decision' ? `${finding.action}\n${finding.requirement} (${finding.source})\n` +
      `${finding.opposingRequirement} (${finding.opposingSource})`
      : finding?.kind === 'external' ? `${finding.owner}: ${finding.action}\n${finding.requirement} (${finding.source})` : reason;
    return { engine: 'v2', runId: native.runId, nativeStatus: native.status,
      report: [formatV2Status(native, latest.record, journal), detail && `Private Plan hold detail: ${detail}`].filter(Boolean).join('\n') };
  }
  if (action === 'resume') {
    assert(['paused', 'halted', 'error'].includes(native.status), `Factory v2 run ${latest.record.runId} is ${native.status}, not resumable` +
      (native.result?.planHold ? '; explicitly start a Plan continuation' : ''));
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

  return {
    engine: 'v2',
    runId: native.runId,
    nativeStatus: native.status,
    issue: `${githubRoot(latest.record.scope)}/issues/${latest.record.scope.issue}`,
    endpoint: latest.record.scope.endpoint,
    result: native.result ?? null,
    report: formatV2Status(native, latest.record, journal),
  };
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
