import assert from 'node:assert/strict';
import {
  addressPrompt,
  addressSchema,
  builderPrompt,
  builderSchema,
  candidateReviewerSchema,
  plannerPrompt,
  plannerSchema,
  reviewPrompt,
  reviewerSchema,
  tradeoffPrompt,
  tradeoffSchema,
} from './prompts.mjs';
import { createV2Reporter } from './progress.mjs';
import { createReality } from './reality.mjs';
import { sanitizeText } from './sanitize.mjs';
import { digest } from '../journal.mjs';
import { assessFindings, boundedText, completeDiff, issueAcceptance, itemProgress, readItemEvidence, reopenedInvariants, touchesBroadContract } from './evidence.mjs';
import { createFeedbackLedger, feedbackPrompt, feedbackSchema, verifiedFeedbackAssessments } from './feedback.mjs';
import { askDecision, checkoutFingerprint, decisionStatus, observeDecisionCandidate, ownsPr, readDecision,
  readDecisionAnswer, reserveDecision, uncertainDecisionPublication, verifyDecisionCandidate, v2IssueKey } from './decision.mjs';

export const workflowV2Name = 'workloom-factory-v2';

const defaultLenses = ['architecture', 'engineering', 'security'];
const maxTransitions = 64;
class CandidateHold extends Error {}
const isCleanCheckout = (wt) => !wt.dirtyFiles.length && !wt.conflictFiles.length && !wt.mergeHead;
const sameLenses = (a, b) => a.length === b.length && a.every((lens, i) => lens === b[i]);
const isReviewHold = ({ verdict }) => verdict === 'blocked' || verdict === 'conflict';
const fullPatchLimit = 160_000;

function boundCandidateResult(raw, normalized) {
  if (!normalized || normalized.__failed) return normalized;
  if (!['clean', 'changes_requested', 'conflict', 'blocked'].includes(raw.verdict) ||
      typeof raw.summary !== 'string' || typeof raw.blockingFindings !== 'string' ||
      !Array.isArray(raw.findings) || raw.findings.some((text) => typeof text !== 'string' || !text.trim()) ||
      !Array.isArray(raw.dispositions) || typeof raw.broaderImpact !== 'string' ||
      raw.verdict === 'clean' && (raw.findings.length || raw.blockingFindings.trim()) ||
      raw.verdict === 'changes_requested' && !raw.findings.length && !raw.blockingFindings.trim()) return null;
  return {
    ...Object.fromEntries(Object.entries(normalized).map(([key, value]) => [key, boundedText(value)])),
    findings: [...new Set(raw.findings.length ? raw.findings
      : raw.blockingFindings.trim() ? [raw.blockingFindings] : [])],
    dispositions: raw.dispositions,
    observations: raw.observations,
    broaderImpact: boundedText(raw.broaderImpact, 500),
  };
}

const defaultSleep = (ms, signal) => new Promise((resolve, reject) => {
  if (ms <= 0) return resolve();
  const timer = setTimeout(() => {
    signal?.removeEventListener('abort', onAbort);
    resolve();
  }, ms);
  function onAbort() {
    clearTimeout(timer);
    reject(signal.reason ?? new Error('Aborted'));
  }
  if (signal) {
    if (signal.aborted) return onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
  }
});

function isHardAbort(error) {
  return error?.name === 'AbortError' ||
    error?.data?.code === 'workflow_limit_reached' ||
    error?.data?.code === 'workflow_cancelled';
}

async function callReadOnlyAgent(ctx, labelBase, prompt, options, maxRetries = 2) {
  let lastError;
  for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
    ctx.signal?.throwIfAborted();
    try {
      const result = await ctx.agent(prompt, { ...options, label: `${labelBase}:try-${attempt}` });
      if (result !== null && result !== undefined) return result;
      ctx.log(`[v2] ${labelBase} returned empty/unparsed result (attempt ${attempt}/${maxRetries + 1}); retrying read-only.`);
    } catch (error) {
      if (isHardAbort(error)) throw error;
      lastError = error;
      ctx.log(`[v2] ${labelBase} failed transiently (attempt ${attempt}/${maxRetries + 1}): ${sanitizeText(error.message ?? String(error))}`);
    }
  }
  if (lastError) {
    return { __failed: true, reason: sanitizeText(lastError.message ?? String(lastError)) };
  }
  return null;
}

const phaseModelFallback = {
  plan: 'planning',
  build: 'implementation',
  address: 'implementation',
  review: 'review',
  prove: 'proof',
  deliver: 'delivery',
  test: 'delivery',
};

function resolvePhaseConfig(phases, models, phaseName) {
  const override = phases?.[phaseName] ?? {};
  const fallbackKey = phaseModelFallback[phaseName] ?? phaseName;
  const fallback = models?.[phaseName] ?? models?.[fallbackKey] ?? {};
  const model = override.model ?? fallback.model;
  const reasoningEffort = override.reasoningEffort ?? fallback.reasoningEffort;
  const guidance = typeof override.guidance === 'string' ? override.guidance : '';
  return {
    modelOpts: {
      ...(model ? { model } : {}),
      ...(reasoningEffort ? { reasoningEffort } : {}),
    },
    model: model ?? null,
    reasoningEffort: reasoningEffort ?? null,
    guidance,
  };
}

/**
 * Normalizes both the current severity-gated reviewerSchema and legacy
 * { clean, summary, findings } / { verdict: 'accept'|'revise'|'blocked', feedback } shapes.
 */
function normalizeReviewResult(raw) {
  if (!raw || raw.__failed) return raw;
  if (typeof raw.verdict === 'string') {
    const v = raw.verdict;
    if (v === 'accept' || v === 'clean') {
      return {
        verdict: 'clean',
        summary: raw.summary || raw.feedback || 'Clean.',
        blockingFindings: '',
        advisoryNotes: raw.advisoryNotes || '',
        conflictDetail: '',
      };
    }
    if (v === 'conflict') {
      return {
        verdict: 'conflict',
        summary: raw.summary || 'Cross-lens requirement conflict detected.',
        blockingFindings: raw.blockingFindings || '',
        advisoryNotes: raw.advisoryNotes || '',
        conflictDetail: raw.conflictDetail || raw.blockingFindings || raw.summary || 'Conflicting constraints across lenses.',
      };
    }
    if (v === 'blocked') {
      return {
        verdict: 'blocked',
        summary: raw.summary || raw.feedback || 'External blocker reported.',
        blockingFindings: raw.blockingFindings || raw.feedback || '',
        advisoryNotes: raw.advisoryNotes || '',
        conflictDetail: '',
      };
    }
    const blocking = String(raw.blockingFindings || raw.feedback || raw.findings || '').trim();
    if (!blocking) {
      return {
        verdict: 'clean',
        summary: raw.summary || 'No blocking P0/P1 findings.',
        blockingFindings: '',
        advisoryNotes: raw.advisoryNotes || '',
        conflictDetail: '',
      };
    }
    return {
      verdict: 'changes_requested',
      summary: raw.summary || 'Actionable P0/P1 findings.',
      blockingFindings: blocking,
      advisoryNotes: raw.advisoryNotes || '',
      conflictDetail: '',
    };
  }
  // Legacy { clean, summary, findings } fallback
  const isClean = raw.clean === true || !String(raw.findings ?? '').trim();
  return {
    verdict: isClean ? 'clean' : 'changes_requested',
    summary: raw.summary || (isClean ? 'Clean.' : 'Actionable findings.'),
    blockingFindings: isClean ? '' : String(raw.findings ?? '').trim(),
    advisoryNotes: '',
    conflictDetail: '',
  };
}

function readConsumedIterationCount(journal, runId) {
  if (!journal || !runId || typeof journal.keysWithPrefix !== 'function') return 0;
  try {
    const keys = journal.keysWithPrefix(`v2:run:${runId}:iter-consumed:`);
    let max = 0;
    for (const key of keys) {
      const m = /:iter-consumed:(\d+)$/.exec(key);
      if (m) {
        const n = Number(m[1]);
        if (n > max) max = n;
      }
    }
    return max;
  } catch {
    return 0;
  }
}

function recordIterationConsumed(journal, runId, iter, headSha, reason) {
  if (!journal || !runId || typeof journal.claim !== 'function') return;
  try {
    journal.claim(`v2:run:${runId}:iter-consumed:${iter}`, { iter, headSha, reason, consumedAt: Date.now() });
  } catch { /* Best-effort durable iteration accounting. */ }
}

function conventionalTitle(issue) {
  const raw = String(issue.title ?? `implement issue #${issue.number}`).trim();
  if (/^(?:feat|fix|docs|refactor|test|build|ci|perf|chore)(?:\([^)]+\))?!?: /.test(raw)) return raw;
  const cleaned = raw.replace(/^Factory:\s*/i, '').trim();
  const lower = cleaned.charAt(0).toLowerCase() + cleaned.slice(1);
  return `feat(factory): ${lower}`;
}

export function defineAutonomousWorkflow({
  realityFactory = createReality,
  sleep = defaultSleep,
  journal = null,
  now = Date.now,
} = {}) {
  return {
    meta: {
      name: workflowV2Name,
      description: 'Bounded Factory v2 delivery with independent review, evidence-based repairs and durable developer decisions.',
      phases: [
        { title: 'Discover', detail: 'Inspect live Git and GitHub state' },
        { title: 'Plan', detail: 'Draft private or published implementation plan' },
        { title: 'Build', detail: 'Implement the accepted plan in the isolated worktree' },
        { title: 'Test', detail: 'Run deterministic local validation and tests' },
        { title: 'Review', detail: 'Unified independent multi-lens review (plan and code)' },
        { title: 'Address', detail: 'Resolve conflicts, failing tests, review findings, PR comments, and CI failures' },
        { title: 'Prove', detail: 'Publish revision-bound delivery proof' },
        { title: 'Deliver', detail: 'Verify CI, target freshness, policy, and guarded endpoint transition' },
      ],
    },
    run: async (ctx) => {
      const args = ctx.args ?? {};
      const scope = args.scope ?? {};
      const endpoint = scope.endpoint ?? 'draft';
      const item = args.repairItem;
      const ownsCandidatePr = (live) => ownsPr(scope, live);
      const hasMergeConsent = endpoint === 'merge' && scope.mergeConsent === '--runner --merge';
      const maxPlanRounds = Number.isSafeInteger(args.maxPlanRounds) && args.maxPlanRounds > 0 ? args.maxPlanRounds : 3;
      const maxIterations = Number.isSafeInteger(args.maxIterations) && args.maxIterations > 0 ? args.maxIterations : 5;
      const reviewLenses = Array.isArray(args.reviewLenses) && args.reviewLenses.length ? args.reviewLenses : defaultLenses;
      const planReviewLenses = Array.isArray(args.planReviewLenses) && args.planReviewLenses.length ? args.planReviewLenses : reviewLenses;
      const ciPollMs = Number.isSafeInteger(args.ciPollMs) && args.ciPollMs >= 0 ? args.ciPollMs : 15_000;
      const ciMaxPolls = Number.isSafeInteger(args.ciMaxPolls) && args.ciMaxPolls > 0 ? args.ciMaxPolls : 20;
      const maxCiPauses = Number.isSafeInteger(args.maxCiPauses) && args.maxCiPauses > 0 ? args.maxCiPauses : 3;
      const publishPlan = args.publishPlan === true;
      const models = args.models ?? {};
      const phaseOverrides = args.phases ?? {};

      const phaseCfg = (name) => resolvePhaseConfig(phaseOverrides, models, name);
      const observedHeads = new Map();
      const targetRepository = (repository) =>
        typeof repository === 'string' && repository.toLowerCase() === scope.repository.toLowerCase() ? repository : null;
      const headKey = (pr, sha) => JSON.stringify([pr, sha]);
      const observePrHead = (live, number = live?.number) => {
        if (live && live.number === number) {
          observedHeads.set(headKey(number, live.headSha), targetRepository(live.baseRepoFullName) && live.headRepoFullName);
        }
      };
      const headRepository = (pr, sha) => observedHeads.get(headKey(pr, sha));
      const reporter = createV2Reporter({ ctx, scope, headRepository, now });
      const baseCommit = (sha) => reporter.formatCommit(sha, scope.repository);
      const prCommit = (pr, sha) => reporter.formatCommit(sha, headRepository(pr, sha));
      let itemEvidence;
      const refreshEvidence = () => {
        itemEvidence = readItemEvidence(journal, item.key);
        const blocker = itemEvidence.assessments.at(-1)?.blocker;
        if (blocker) throw new CandidateHold(blocker);
      };
      const claim = (key, value) => {
        if (!journal.claim(`${item.key}:${key}`, value)) {
          throw new CandidateHold(`Durable item receipt ${key} already exists; reconcile before proceeding.`);
        }
      };
      let lastCandidate = {};
      let latestPanelScope;
      let priorDecision;
      let productChoice;
      let chosenTradeoff;

      const reality = realityFactory({
        host: scope.host,
        repository: scope.repository,
        actor: scope.actor,
        repoDir: args.repoDir,
      });

      const finish = (fields, mergeRepository) => {
        const outcome = {
          engine: 'v2',
          runId: ctx.runId,
          issue: scope.issue,
          endpoint,
          iterations: 0,
          ...fields,
          ...(!item ? { iterationMaximum: maxIterations } : {}),
                ...(itemEvidence ? itemProgress(itemEvidence, item.maximum) : {}),
          ...(latestPanelScope ? { reviewScope: latestPanelScope } : {}),
          ...(fields.blocker ? { blocker: sanitizeText(fields.blocker) } : {}),
        };
        outcome.report = reporter.formatFinishTable(outcome, mergeRepository);
        try { ctx.log(outcome.report); } catch { /* Best-effort logging. */ }
        return outcome;
      };

      return execute().catch((error) => {
        if (isHardAbort(error) || ctx.signal?.aborted) throw error;
        if (!item && !args.decisionSuccessor && !(error instanceof CandidateHold)) throw error;
        return finish({ ...lastCandidate, status: 'blocked', blocker: error.message ?? String(error) });
      });

      async function execute() {
      const pending = readDecision(journal, ctx.runId);
      if (pending) {
        return finish({ status: 'blocked', blocker: 'A journaled developer decision must be continued from the original parent.',
          decision: decisionStatus(journal, pending), iterations: pending.budget.consumed });
      }
      const successor = args.decisionSuccessor;
      const baseKey = v2IssueKey(scope);
      const successorKey = successor && `${baseKey}:attempt-${successor.attempt}`;
      let decisionBoundaryKey;
      let passedDecisionBoundary = false;
      const nativeReceipts = () => journal.keysWithPrefix(`${baseKey}:attempt-`)
        .filter((key) => key.endsWith(':native')).map((key) => journal.read(key))
        .concat(journal.read(baseKey) ?? []);
      const priorNativeReceipts = (runId) => nativeReceipts().filter((record) => record.runId === runId);
      if (successor) {
        priorDecision = readDecision(journal, successor.fromRunId);
        const answer = priorDecision && readDecisionAnswer(journal, priorDecision);
        const key = successorKey;
        const reservation = journal.read(`${key}:reserve`);
        const [predecessor] = priorNativeReceipts(successor.fromRunId);
        assert(priorDecision?.id === successor.requestId && answer && answer.selection !== 'hold' &&
          digest(priorDecision.scope) === digest(scope) && digest(reservation?.decisionSuccessor ?? null) === digest(successor) &&
          (successor.increment === (priorDecision.kind === 'exhaustion' && answer.selection === 'grant-one' ? 1 : 0)) &&
          predecessor && digest(predecessor.scope) === digest(scope) &&
          priorDecision.sessionId && priorDecision.sessionId === ctx.session?.sessionId &&
          (item ? item.maximum : maxIterations) === priorDecision.budget.maximum + successor.increment,
        'Developer continuation does not match the authorized reservation and predecessor.');
        const usedBy = journal.read(`${key}:decision-use`);
        assert(usedBy?.runId === ctx.runId || !usedBy && journal.claim(`${key}:decision-use`, { runId: ctx.runId }),
          'Decision successor already belongs to a different native run.');
        const settled = await ctx.session.workflow.getRunDetail(successor.fromRunId);
        assert(settled?.runId === successor.fromRunId && ['completed', 'cancelled'].includes(settled.status) && settled.liveAgentCount === 0,
          'Developer decision predecessor activity is uncertain.');
        decisionBoundaryKey = `${key}:decision-boundary-passed`;
        const passed = journal.read(decisionBoundaryKey);
        assert(!passed || passed.runId === ctx.runId, 'Decision boundary belongs to another run.');
        assert(!uncertainDecisionPublication(journal, key),
          'A previous publication attempt is uncertain; reconcile the exact branch and PR before another write.');
        passedDecisionBoundary = Boolean(passed);
        if (!passedDecisionBoundary) await verifyDecisionCandidate(priorDecision, { reality, scope, signal: ctx.signal });
      }
      const productRunId = priorDecision?.kind === 'tradeoff' ? priorDecision.runId : args.productDecisionRunId;
      if (productRunId) {
        const request = readDecision(journal, productRunId);
        const answer = request && readDecisionAnswer(journal, request);
        assert(request?.kind === 'tradeoff' && digest(request.scope) === digest(scope) &&
          answer && answer.selection !== 'hold', 'Retained product decision is not verified for this item.');
        productChoice = request.options.find(({ id }) => id === answer.selection)?.title;
        chosenTradeoff = request.evidence.tradeoff;
      }
      if (item) {
        const reserveKey = item.key.replace(/:item-(\d+)$/, ':attempt-$1:reserve');
        const admission = journal.read(reserveKey);
        assert(admission?.repairItem?.key === item.key && admission.repairItem.maximum <= item.maximum &&
          ['repository', 'issue', 'host', 'actor', 'authorityRef', 'branch', 'worktree', 'base', 'backend']
            .every((key) => admission.scope[key] === scope[key]), 'Original repair admission or owner could not be verified.');
        const currentKey = reserveKey.replace(/:attempt-\d+:reserve$/, `:attempt-${item.attempt}:reserve`);
        const current = journal.read(currentKey);
        const native = journal.read(currentKey.replace(/:reserve$/, ':native'));
        assert(current && digest(current.scope) === digest(scope) && digest(current.repairItem) === digest(item) &&
          (!native || native.runId === ctx.runId), 'Current attempt does not match its reservation or native receipt.');
        refreshEvidence();
        const [preceding] = item.predecessor ? priorNativeReceipts(item.predecessor) : [];
        assert(item.predecessor ? preceding?.repairItem?.key === item.key &&
          item.maximum === preceding.repairItem.maximum + (successor?.increment ?? 0)
          : item.maximum === admission.repairItem.maximum, 'Repair budget differs from its verified admission.');
        assert(reviewLenses.length <= 8 && reviewLenses.every((lens) => typeof lens === 'string' && /^[\w-]{1,40}$/.test(lens)) &&
          new Set(reviewLenses).size === reviewLenses.length, 'Candidate review requires distinct, bounded independent lenses.');
        if (item.predecessor) {
          const detail = await ctx.session?.workflow?.getRunDetail(item.predecessor);
          assert(detail?.runId === item.predecessor && detail.liveAgentCount === 0 &&
            ['completed', 'cancelled'].includes(detail.status), 'Predecessor worker activity is not verifiably settled.');
        }
      }
      const priorIters = item ? 0 : Math.max(0, ...[ctx.runId, ...(args.predecessorRunIds ?? [])]
        .map((runId) => readConsumedIterationCount(journal, runId)));
      const legacyRuns = [...new Set([...(args.predecessorRunIds ?? []), ctx.runId])];
      const mustCheckFeedback = Boolean(priorDecision || (item
        ? item.predecessor && nativeReceipts().some((record) => record.repairItem?.key === item.key && record.decisionSuccessor)
        : legacyRuns.some((runId) => readDecision(journal, runId))));
      const legacyPlan = !item && journal
        ? legacyRuns.map((runId) => journal.read(`v2:run:${runId}:accepted-plan`)).filter(Boolean).at(-1)
        : null;
      if (!item && journal && legacyRuns.some((runId) => journal.keysWithPrefix(`v2:run:${runId}:write:`)
        .some((key) => !key.endsWith(':outcome') && !journal.read(`${key}:outcome`)))) {
        throw new CandidateHold('Uncertain corrective effects in a retained legacy iteration; reconcile before another write.');
      }
      reporter.logEntry(
        itemEvidence?.writes.length || priorIters > 0 ? 'resumed' : 'started',
        itemEvidence
          ? `Repairs: ${itemProgress(itemEvidence, item.maximum).repairs.consumed}/${item.maximum} consumed. Base ${scope.base}.`
          : priorIters > 0
          ? `Resuming after ${priorIters}/${maxIterations} previously consumed iteration(s).`
          : `Base ${scope.base} (${scope.baseSha?.slice(0, 7) ?? 'live'}).`
      );

      // 1. Discover live reality first
      ctx.phase('Discover');
      const discoverStart = now();
      const issue = { ...await reality.readIssue(scope.issue, ctx.signal) };
      lastCandidate = { issueUrl: issue.url };
      const acceptance = issueAcceptance(issue, scope.issue);
      if (legacyPlan?.acceptance && legacyPlan.acceptance !== acceptance) {
        throw new CandidateHold('Original issue acceptance changed since this plan was accepted.');
      }
      const ensureAcceptance = async () => {
        const current = await reality.readIssue(scope.issue, ctx.signal);
        if (current.state !== 'open' || issueAcceptance(current, scope.issue) !== acceptance) {
          throw new CandidateHold(`Original issue #${scope.issue} state or acceptance changed; reconcile the authorized scope before proceeding.`);
        }
      };
      const readInputs = async () => {
        const policy = await reality.readReviewPolicy({ base: scope.base, endpoint });
        if (typeof policy !== 'string' || !policy) throw new CandidateHold('Applicable review policy could not be read.');
        const implementationPlan = item ? journal.read(`${item.key}:accepted-plan`)?.plan ?? ''
          : journal?.read(`v2:run:${ctx.runId}:accepted-plan`)?.plan ?? legacyPlan?.plan ?? '';
        const inputs = digest({
          acceptance,
          lenses: reviewLenses,
          review: phaseCfg('review'),
          implementationPlan,
          policy,
          ...(productChoice && { productChoice, chosenTradeoff }),
        });
        await ensureAcceptance();
        return inputs;
      };
      const observed = async (label, fn) => {
        try { return await fn(); }
        catch (error) {
          if (isHardAbort(error) || error instanceof CandidateHold) throw error;
          throw new CandidateHold(`${label}: ${boundedText(error.message ?? String(error), 450)}`);
        }
      };
      const checkout = { worktree: scope.worktree, branch: scope.branch, signal: ctx.signal };
      const readCheckout = (baseSha) => reality.worktreeState({ ...checkout, baseSha, includeDirtyContent: Boolean(item) });
      let decisionBoundary = passedDecisionBoundary ? null : priorDecision?.candidate;
      const releaseDecisionBoundary = () => {
        if (decisionBoundaryKey && !passedDecisionBoundary) {
          assert(journal.claim(decisionBoundaryKey, { runId: ctx.runId }), 'Decision boundary already claimed.');
          passedDecisionBoundary = true;
          decisionBoundary = null;
        }
      };
      const syncCheckout = (expected) => reality.syncBase({ ...checkout, base: scope.base,
        expectedHead: expected?.headSha ?? decisionBoundary?.headSha, expectedBase: decisionBoundary?.baseSha });
      const requireUnchangedCheckout = async (expected, baseSha, action) => {
        const current = await readCheckout(baseSha);
        if (current.branch !== scope.branch || checkoutFingerprint(current) !== checkoutFingerprint(expected)) {
          throw new CandidateHold(`Checkout changed before ${action}; reconcile its state before another write.`);
        }
        return current;
      };
      const requireCleanRecovery = async () => {
        const current = await readCheckout();
        if (!isCleanCheckout(current)) {
          throw new CandidateHold('Checkout has uncommitted changes or a pending merge; reconcile them before recovery writes.');
        }
        return current;
      };
      const syncReceipts = () => {
        const after = itemEvidence.writes.at(-1)?.ordinal ?? 'admission';
        const prefix = `sync:${after}:`;
        const keys = journal.keysWithPrefix(`${item.key}:${prefix}`);
        return { prefix, count: keys.length, latest: keys.length ? journal.read(`${item.key}:${prefix}${keys.length}`) : null };
      };
      const observeSync = async (sync, expected) => {
        if (!item) return readCheckout(sync.baseSha);
        if (sync.status === 'up-to-date') return requireUnchangedCheckout(expected, sync.baseSha, 'resuming after base sync');
        const current = await readCheckout(sync.baseSha);
        if (current.branch !== scope.branch || current.headSha !== sync.headSha ||
            (sync.status === 'merged' ? !isCleanCheckout(current) : sync.status !== 'conflicts' || current.headSha !== expected.headSha)) {
          throw new CandidateHold('Checkout does not match the observed base sync; reconcile before another write.');
        }
        if (sync.status === 'merged') {
          const receipts = syncReceipts();
          claim(`${receipts.prefix}${receipts.count + 1}`, { headSha: current.headSha, checkout: checkoutFingerprint(current) });
        }
        return current;
      };
      let existingPr = await reality.findPrByBranch(scope.branch, ctx.signal);
      observePrHead(existingPr);
      if (item && existingPr && existingPr.state !== 'open' && existingPr.state !== 'merged') {
        throw new CandidateHold('The admitted branch has a closed PR; reconcile the original destination before another write.');
      }
      if (existingPr?.state === 'merged') {
        let mergedPr = existingPr;
        if (item) {
          const live = await reality.readPr(existingPr.number, ctx.signal);
          if (!ownsCandidatePr(live) || live.state !== 'merged' || live.headSha !== existingPr.headSha || !live.mergeCommitSha ||
              !new RegExp(`^Closes #${scope.issue}\\b`, 'm').test(live.body)) {
            throw new CandidateHold('Merged PR could not be attributed to this admitted item.');
          }
          observePrHead(live, existingPr.number);
          mergedPr = live;
        }
        const mergeRepository = mergedPr.number === existingPr.number && mergedPr.mergeCommitSha === existingPr.mergeCommitSha
          ? targetRepository(mergedPr.baseRepoFullName) : null;
        const mergeLabel = existingPr.mergeCommitSha ? reporter.formatCommit(existingPr.mergeCommitSha, mergeRepository) : 'verified';
        reporter.logPhase('Discover', 'passed', `PR #${existingPr.number} is already merged as ${mergeLabel}.`, {
          pr: existingPr,
          headSha: existingPr.headSha,
          elapsedMs: now() - discoverStart,
        });
        return finish({
          status: 'merged',
          issueUrl: issue.url,
          pr: existingPr.number,
          prUrl: existingPr.url,
          headSha: existingPr.headSha,
          baseSha: existingPr.baseSha,
          mergeCommit: existingPr.mergeCommitSha,
          issueClosed: issue.state === 'closed',
        }, mergeRepository);
      }
      if (issue.state !== 'open') {
        reporter.logPhase('Discover', 'blocked', `Issue #${scope.issue} is ${issue.state}, not open.`, { elapsedMs: now() - discoverStart });
        return finish({
          status: 'blocked',
          issueUrl: issue.url,
          blocker: `Issue #${scope.issue} is ${issue.state}, not open.`,
        });
      }
      if (item) {
        const original = journal.read(`${item.key}:acceptance`);
        if (original && original.hash !== acceptance) {
          throw new CandidateHold('Original issue acceptance changed since this item was admitted; retained reviews are historical.');
        }
        await observed('Could not verify admitted actor and review policy', () => readInputs());
        if (!original) claim('acceptance', { hash: acceptance });
        if (existingPr?.state === 'open') {
          const live = await reality.readPr(existingPr.number, ctx.signal);
          if (!ownsCandidatePr(live) || live.state !== 'open' || live.headSha !== existingPr.headSha) {
            throw new CandidateHold('Existing PR ownership or head does not match the admitted item.');
          }
          observePrHead(live, existingPr.number);
        }
        const uncertain = itemEvidence.writes.find((write) => {
          const outcome = itemEvidence.outcomes.get(write.ordinal);
          return !outcome || outcome.status === 'reconciled' ||
            ['failed', 'empty', 'incomplete', 'blocked', 'conflict'].includes(outcome.status) &&
            (!write.checkout || outcome.checkout !== write.checkout);
        });
        if (uncertain) {
          // Native worker settlement and Git ancestry alone do not identify who changed the checkout.
          throw new CandidateHold(`Uncertain corrective effects: source batch ${uncertain.ordinal} (${uncertain.label}) has no attributable checkout outcome; reconcile before any write. Do not replay or refund it.`);
        }
      }

      if (itemEvidence?.writes.length || priorDecision) {
        await reality.verifyWorktree(checkout);
      } else {
        await reality.ensureWorktree({ ...checkout, base: scope.base });
      }

      let recoveryCheckout;
      if (item) {
        const current = recoveryCheckout = await requireCleanRecovery();
        const receipts = syncReceipts();
        const starting = journal.read(`${item.key}:starting-checkout`);
        const lastWrite = itemEvidence.writes.at(-1);
        const retained = receipts.count ? receipts.latest : lastWrite ? itemEvidence.outcomes.get(lastWrite.ordinal) : starting;
        const fingerprint = checkoutFingerprint(current);
        const allowedStart = !retained && !itemEvidence.writes.length && !receipts.count &&
          (existingPr ? !item.predecessor && current.headSha === existingPr.headSha :
            current.headSha === scope.baseSha || current.headSha === await reality.readRemoteRef(scope.base, ctx.signal));
        if (current.branch !== scope.branch || (!allowedStart &&
            (current.headSha !== retained?.headSha || fingerprint !== retained?.checkout))) {
          throw new CandidateHold('Checkout does not match the retained source outcome, observed sync, or admitted starting revision; reconcile before recovery writes.');
        }
        if (allowedStart) claim('starting-checkout', { headSha: current.headSha, checkout: fingerprint });
      }
      const initialSync = await syncCheckout(recoveryCheckout);
      if (decisionBoundary && (initialSync.headSha !== decisionBoundary.headSha || initialSync.baseSha !== decisionBoundary.baseSha ||
          initialSync.status !== 'up-to-date')) throw new CandidateHold('Candidate changed while checking the decision boundary.');
      const initialWt = await observeSync(initialSync, recoveryCheckout);
      if (item && existingPr?.state === 'open' && existingPr.headSha !== initialWt.headSha &&
          !await observed('Could not verify existing published candidate ancestry', () =>
            reality.isAncestor({ worktree: scope.worktree, fromSha: existingPr.headSha, toSha: initialWt.headSha, signal: ctx.signal }))) {
        throw new CandidateHold('The published PR head is not a verified ancestor of the admitted checkout.');
      }
      reporter.logPhase(
        'Discover',
        'passed',
        existingPr
          ? `Reusing open PR #${existingPr.number} (${initialWt.commitsAhead} commit(s) ahead of ${scope.base} @ ${baseCommit(initialSync.baseSha)}); sync=${initialSync.status}.`
          : `Worktree ready on ${scope.branch} (${initialWt.commitsAhead} commit(s) ahead of ${scope.base} @ ${baseCommit(initialSync.baseSha)}); sync=${initialSync.status}.`,
        { pr: existingPr, headSha: initialWt.headSha, elapsedMs: now() - discoverStart }
      );

      // Reusable multi-lens Review helper (shared by Plan review AND Candidate code review)
      async function runReviewPanel({ subject, labelPrefix, plan, prObj, headSha, baseSha, diff, lenses, history, reviewScope }) {
        ctx.phase('Review');
        const cfg = phaseCfg('review');
        const started = now();
        const sequence = item && subject === 'candidate' ? itemEvidence.panels.at(-1).sequence : null;
        reporter.logPhase(
          subject === 'plan' ? 'Review (plan)' : 'Review',
          'started',
          `Launching ${lenses.length} independent lens(es): ${lenses.join(', ')}.`,
          { pr: prObj, headSha, model: cfg.model, reasoningEffort: cfg.reasoningEffort, record: false }
        );

        const rawResults = await ctx.parallel(
          lenses.map((lens) => async () => {
            const lensStart = now();
            const raw = await callReadOnlyAgent(
              ctx,
              `${labelPrefix}:${lens}`,
              reviewPrompt({
                subject,
                lens,
                issue,
                repository: scope.repository,
                plan,
                pr: prObj?.number,
                headSha,
                base: scope.base,
                baseSha,
                worktree: scope.worktree,
                diffStat: diff?.stat,
                diff: diff?.patch,
                reviewHistory: history,
                guidance: cfg.guidance,
                productChoice,
                ...reviewScope,
              }),
              { schema: subject === 'candidate' ? candidateReviewerSchema : reviewerSchema, ...cfg.modelOpts }
            );
            let normalized = normalizeReviewResult(item && subject === 'candidate' && raw?.findings?.length &&
              raw.verdict === 'changes_requested' ? { ...raw, blockingFindings: raw.findings.join('\n') } : raw);
            if (item && subject === 'candidate') normalized = boundCandidateResult(raw, normalized);
            if (!item && subject === 'candidate' && normalized && !normalized.__failed) {
              normalized.findings = raw.findings;
              normalized.observations = raw.observations;
              normalized.dispositions = raw.dispositions;
            }
            if (sequence !== null && ['changes_requested', 'conflict'].includes(normalized?.verdict)) {
              let receipt;
              try {
                const { outstanding } = assessFindings([{ ...normalized, lens, dispositions: [] }], [], reviewScope.candidate);
                receipt = { outstanding };
              } catch (error) {
                receipt = { blocker: `Could not retain open review findings: ${boundedText(error.message, 450)}` };
              }
              claim(`lens-findings:${sequence}:${lens}`, receipt);
              if (receipt.blocker) throw new CandidateHold(receipt.blocker);
            }
            if (normalized && !normalized.__failed) {
              reporter.logPhase(
                subject === 'plan' ? `Review (plan: ${lens})` : `Review (${lens})`,
                normalized.verdict === 'clean' ? 'passed' : normalized.verdict,
                normalized.summary,
                { pr: prObj, headSha, model: cfg.model, reasoningEffort: cfg.reasoningEffort, elapsedMs: now() - lensStart }
              );
            }
            return normalized;
          })
        );

        const missingLens = lenses.find((_, i) => !rawResults[i] || rawResults[i].__failed);
        return {
          ok: !missingLens,
          missingLens,
          elapsedMs: now() - started,
          results: lenses.flatMap((lens, i) => {
            const result = rawResults[i];
            return result && !result.__failed ? [{ lens, ...result }] : [];
          }),
        };
      }

      // 2. Plan & Reusable Plan Review (durable via ctx.step; skipped on resume if PR already exists with commits)
      let acceptedPlan = '';
      let planUrl = priorDecision?.evidence.planUrl ?? null;

      const savedPlan = item ? journal.read(`${item.key}:accepted-plan`) : legacyPlan;
      if (savedPlan) {
        acceptedPlan = savedPlan.plan;
      } else if (!(existingPr && existingPr.state === 'open' && initialWt.commitsAhead > 0)) {
        const planResult = await ctx.step('accepted-plan-v2', async () => {
          const planCfg = phaseCfg('plan');
          let priorPlan = '';
          let reviewFeedback = '';
          const planHistory = [];

          for (let round = 1; round <= maxPlanRounds; round++) {
            ctx.phase('Plan');
            const planStart = now();
            reporter.logPhase('Plan', 'started', `Drafting plan (round ${round}/${maxPlanRounds}).`, {
              model: planCfg.model,
              reasoningEffort: planCfg.reasoningEffort,
              record: false,
            });
            const draft = await callReadOnlyAgent(
              ctx,
              `v2:plan:r${round}`,
              plannerPrompt({
                issue,
                repository: scope.repository,
                base: scope.base,
                baseSha: initialSync.baseSha,
                worktree: scope.worktree,
                priorPlan,
                reviewFeedback,
                reviewHistory: planHistory,
                round,
                guidance: planCfg.guidance,
              }),
              { schema: plannerSchema, ...planCfg.modelOpts }
            );
            if (!draft || draft.__failed) {
              return { accepted: false, reason: `Planner failed to produce a usable plan after retries: ${draft?.reason ?? 'empty response'}` };
            }
            if (draft.blocked) {
              reporter.logPhase('Plan', 'blocked', draft.reason || 'Planner reported an external blocker.', {
                model: planCfg.model,
                reasoningEffort: planCfg.reasoningEffort,
                elapsedMs: now() - planStart,
              });
              return { accepted: false, reason: sanitizeText(draft.reason || 'Planner reported an external blocker.') };
            }
            priorPlan = draft.plan;
            reporter.logPhase('Plan', 'passed', `Plan draft round ${round} ready for independent review.`, {
              model: planCfg.model,
              reasoningEffort: planCfg.reasoningEffort,
              elapsedMs: now() - planStart,
            });

            // Reuse the unified Review engine for plan review
            const panel = await runReviewPanel({
              subject: 'plan',
              labelPrefix: `v2:plan-review:r${round}`,
              plan: priorPlan,
              prObj: null,
              headSha: initialWt.headSha,
              baseSha: initialSync.baseSha,
              diff: null,
              lenses: planReviewLenses,
              history: planHistory,
            });
            if (!panel.ok) {
              return { accepted: false, reason: `Plan reviewer (${panel.missingLens}) failed to respond after retries.` };
            }

            planHistory.push({ round, lenses: panel.results });
            const conflictEntry = panel.results.find((r) => r.verdict === 'conflict');
            if (conflictEntry) {
              return { accepted: false, reason: `Plan review flagged a requirement conflict (${conflictEntry.lens}): ${conflictEntry.conflictDetail}` };
            }
            const blockedEntry = panel.results.find((r) => r.verdict === 'blocked');
            if (blockedEntry) {
              return { accepted: false, reason: sanitizeText(blockedEntry.blockingFindings || blockedEntry.summary || 'Plan reviewer reported a blocker.') };
            }
            const revisions = panel.results.filter((r) => r.verdict === 'changes_requested');
            if (!revisions.length) {
              return { accepted: true, plan: priorPlan, rounds: round };
            }
            reviewFeedback = revisions
              .map((r) => `### ${r.lens} plan findings\n${r.blockingFindings || r.summary}`)
              .join('\n\n');
          }
          return {
            accepted: false,
            reason: `Plan did not reach independent acceptance within ${maxPlanRounds} rounds. Latest review feedback:\n${sanitizeText(reviewFeedback)}`,
          };
        });

        if (!planResult?.accepted) {
          return finish({
            status: 'blocked',
            issueUrl: issue.url,
            baseSha: initialSync.baseSha,
            blocker: planResult?.reason ?? 'Planning did not complete.',
          });
        }
        acceptedPlan = planResult.plan;
        if (item) {
          await ensureAcceptance();
          if (Buffer.byteLength(acceptedPlan) > 36_000) throw new CandidateHold('Accepted plan exceeds the durable evidence bound.');
          claim('accepted-plan', { plan: sanitizeText(acceptedPlan) });
        } else if (journal) {
          await ensureAcceptance();
          if (Buffer.byteLength(acceptedPlan) > 36_000) throw new CandidateHold('Accepted plan exceeds the durable evidence bound.');
          journal.claim(`v2:run:${ctx.runId}:accepted-plan`, { acceptance, plan: sanitizeText(acceptedPlan) });
        }

        if (!item && publishPlan && !priorDecision) {
          const posted = await reality.postCommentIdempotent({
            number: scope.issue,
            marker: `<!-- workloom:v2-plan:${scope.issue} -->`,
            body: `## Implementation plan\n\n${acceptedPlan}`,
            signal: ctx.signal,
          });
          planUrl = posted.url;
          reporter.logPhase('Plan', 'passed', 'Published accepted implementation plan.', {
            links: [{ label: 'Plan comment', url: planUrl }],
          });
        }
      }
      if (item && publishPlan && acceptedPlan && !priorDecision) {
        await ensureAcceptance();
        const posted = await reality.postCommentIdempotent({
          number: scope.issue, marker: `<!-- workloom:v2-plan:${scope.issue} -->`,
          body: `## Implementation plan\n\n${acceptedPlan}`, signal: ctx.signal,
        });
        planUrl = posted.url;
        reporter.logPhase('Plan', 'passed', 'Published accepted implementation plan.', {
          links: [{ label: 'Plan comment', url: planUrl }],
        });
      }

      // 3. Convergent Build -> Test -> Review -> Address -> Prove -> Deliver Loop
      let nextTask = initialSync.status === 'conflicts' ? 'resolve-conflicts' : null;
      let taskDetails = initialSync.status === 'conflicts'
        ? `Conflicted files after merging ${scope.base} (${initialSync.baseSha.slice(0, 12)}):\n${initialSync.conflictFiles.join('\n')}`
        : '';
      let pr = existingPr?.state === 'open' ? existingPr : null;
      let headSha = initialWt.headSha;
      let baseSha = initialSync.baseSha;
      let observedCheckout = initialWt;
      let reviewUrl = null;
      let proofUrl = null;
      let lastBlocker = '';
      const reviewHistory = itemEvidence?.reviews.slice(-8).map(({ round }) => round) ?? [];
      const legacyReviews = !item && journal ? legacyRuns.flatMap((runId) => journal.keysWithPrefix(`v2:run:${runId}:review:`)
        .map((key) => journal.read(key))).sort((a, b) => a.round.iter - b.round.iter) : [];
      if (!item) reviewHistory.push(...legacyReviews.slice(-8).map(({ round }) => round));
      const feedbackLedger = createFeedbackLedger(journal, !journal ? [] : item ? [`${item.key}:pr-feedback`]
        : legacyRuns.filter(Boolean).map((runId) => `v2:run:${runId}:pr-feedback`));
      let baseline = itemEvidence?.reviews.at(-1);
      let repairInputs;
      const candidateHold = (blocker) => {
        throw new CandidateHold(blocker);
      };
      const readFreshFeedback = async () => {
        if (!pr) return [];
        return observed('Could not verify current PR feedback', async () => {
          let feedback = { entries: [], complete: false };
          try {
            feedback = await reality.readPrFeedback({ pr: pr.number, headSha: pr.headSha ?? headSha,
              requireComplete: mustCheckFeedback, signal: ctx.signal });
          } catch (error) {
            if (mustCheckFeedback || isHardAbort(error) || ctx.signal?.aborted) throw error;
            // A best-effort scan cannot erase feedback already observed on this PR.
          }
          if (!Array.isArray(feedback?.entries) || typeof feedback.complete !== 'boolean' ||
              mustCheckFeedback && !feedback.complete) candidateHold('Current PR feedback was incomplete.');
          return feedbackLedger.observe(pr.number, feedback);
        });
      };
      const assessFeedback = async (feedback, wt, expectedInputs) => {
        return observed('Could not assess trusted PR feedback', async () => {
          if (wt.headSha !== headSha) candidateHold('Checkout changed before assessing hosted feedback.');
          const candidate = { pr: pr.number, headSha, baseSha, inputs: await readInputs() };
          if (expectedInputs && candidate.inputs !== expectedInputs) {
            candidateHold('Review inputs changed before verifying hosted feedback for delivery.');
          }
          const unassessed = feedback.filter(({ version }) => !feedbackLedger.read(candidate, version));
          if (unassessed.length) {
            await requireUnchangedCheckout(wt, baseSha, 'hosted feedback assessment');
            const cfg = phaseCfg('review');
            const prompt = feedbackPrompt({ scope, candidate, publishedHead: pr.headSha, guidance: cfg.guidance, feedback: unassessed });
            const result = await callReadOnlyAgent(ctx, `v2:feedback:${digest([candidate, unassessed.map(({ version }) => version)])}`,
              prompt, { schema: feedbackSchema, ...cfg.modelOpts });
            const dispositions = verifiedFeedbackAssessments(result, unassessed);
            await requireUnchangedCheckout(wt, baseSha, 'retaining hosted feedback assessment');
            const live = await reality.readPr(pr.number, ctx.signal);
            if (live?.number !== pr.number || live.state !== 'open' || live.headSha !== pr.headSha ||
                live.baseRef !== scope.base || live.baseSha !== baseSha || (item || priorDecision) && !ownsCandidatePr(live) ||
                await reality.readRemoteRef(scope.base, ctx.signal) !== baseSha || await readInputs() !== candidate.inputs) {
              candidateHold('Candidate or review inputs changed while assessing hosted feedback.');
            }
            for (const [version, disposition] of dispositions) feedbackLedger.record(candidate, version, disposition);
          }
          return feedback.flatMap((entry) => {
            const disposition = feedbackLedger.read(candidate, entry.version);
            return disposition.status === 'open' ? [{ ...entry, evidence: disposition.evidence }] : [];
          });
        });
      };
      const assessCurrentFeedback = async (feedback, wt, expectedInputs) => {
        if (!isCleanCheckout(wt)) return feedback;
        for (let pass = 0; feedback.length; pass++) {
          if (pass === 3) candidateHold('Trusted PR feedback kept changing during assessment; recheck before proceeding.');
          const actionable = await assessFeedback(feedback, wt, expectedInputs);
          const current = await readFreshFeedback();
          if (current.length === feedback.length && current.every((entry, i) => entry.version === feedback[i].version)) {
            return actionable;
          }
          feedback = current;
        }
        return [];
      };
      const describeFeedback = (feedback) => feedback
        .map((c) => {
          const native = /^(thread|review):(\d+)$/.exec(c.id);
          const anchor = native && (native[1] === 'thread' ? `discussion_r${native[2]}` : `pullrequestreview-${native[2]}`);
          const source = anchor ? `[${c.id}](${pr.url}#${anchor})` : `[${c.id}]`;
          return `- ${source} **${c.author}**${c.path ? ` (${c.path}${c.line ? `:${c.line}` : ''})` : ''}\n` +
            (c.evidence ? `  Independent assessment: ${c.evidence}\n` : '') + `  Review text: ${c.body || '(no review body)'}`;
        })
        .join('\n');
      const publicationRef = (posted, marker, body) => {
        if (!Number.isSafeInteger(posted?.id) || typeof posted.url !== 'string' || !posted.url) {
          candidateHold('Publication has no verified reference.');
        }
        return { id: posted.id, url: posted.url, hash: digest(`${marker}\n${sanitizeText(body)}`) };
      };
      const verifyPublication = async (kind, ref) => {
        if (!ref || !await observed(`Could not verify ${kind} publication`, () => reality.verifyPublication({
          kind, number: pr.number, headSha, ref, signal: ctx.signal,
        }))) candidateHold(`Retained ${kind} publication no longer matches its verified content.`);
      };
      const liveInputs = async (expected, stage) => observed(stage, async () => {
        const inputs = await readInputs();
        const [live, target] = await Promise.all([
          reality.readPr(pr.number, ctx.signal), reality.readRemoteRef(scope.base, ctx.signal),
        ]);
        if (live?.state !== 'open' || live.number !== pr.number || live.headSha !== headSha ||
            live.baseRef !== scope.base || (item || priorDecision) && !ownsCandidatePr(live)) {
          candidateHold(`PR #${pr.number} identity, state, head or target branch changed.`);
        }
        observePrHead(live, pr.number);
        if (endpoint === 'draft' && item && live.isDraft !== true) {
          candidateHold(`PR #${pr.number} is no longer a draft; the selected endpoint was not verified.`);
        }
        if (!/^[a-f0-9]{40}$/.test(target ?? '') || !/^[a-f0-9]{40}$/.test(live.baseSha ?? '')) {
          candidateHold('Live target base revision could not be verified.');
        }
        if (target !== baseSha || live.baseSha !== baseSha) return { baseMoved: true };
        if (expected && expected !== inputs) candidateHold('Applicable candidate review inputs or policy changed; prior evidence is historical.');
        return { inputs };
      });
      const verifiedInputs = async (expected, stage, { verifyProof } = {}) => {
        await verifyPublication('review', reviewRef);
        if (verifyProof) await verifyPublication('proof', verifyProof);
        return liveInputs(expected, stage);
      };
      let reviewRef;
      const budgetAt = (iter) => item
        ? { ...itemProgress(itemEvidence, item.maximum).repairs, units: 'corrective source batches' }
        : { maximum: maxIterations, consumed: iter, remaining: Math.max(0, maxIterations - iter), units: 'legacy iterations' };
      const finishDecision = async ({ iter, kind = 'exhaustion', evidence, options, recommendation, blocker }) => {
        const fields = { status: 'blocked', issueUrl: issue.url, pr: pr?.number ?? null, prUrl: pr?.url ?? null,
          headSha, baseSha, planUrl, reviewUrl: evidence.review?.url ?? null, iterations: iter, blocker };
        if (!journal || !ctx.runId) return finish(fields);
        const context = { reality, scope, signal: ctx.signal };
        if (evidence.review && repairInputs?.inputs && await readInputs() !== repairInputs.inputs) {
          candidateHold('Review inputs changed before decision settlement; reassess before another write.');
        }
        const candidate = await observed('Could not bind the exact decision candidate', () =>
          observeDecisionCandidate({ ...context, review: evidence.review }));
        if (candidate.headSha !== headSha || candidate.baseSha !== baseSha || candidate.acceptance !== acceptance ||
            candidate.pr?.number !== pr?.number || candidate.pr?.headSha !== pr?.headSha) {
          candidateHold('Decision candidate changed at the repair boundary; reconcile before another write.');
        }
        const request = reserveDecision(journal, {
          runId: ctx.runId, scope, sessionId: ctx.session?.sessionId, kind, candidate,
          evidence: { ...evidence, ...(planUrl && { planUrl }) }, budget: budgetAt(iter),
          options: [...(options ?? [{ id: 'grant-one', title: `Authorize one more ${item ? 'corrective source batch' : 'legacy iteration'}`,
            consequence: 'Resume on this item with one additional unit; all existing gates still apply.' }]),
          { id: 'hold', title: 'Leave work held', consequence: 'Do not dispatch more work or advance delivery.' }],
          recommendation: recommendation ?? 'grant-one',
        });
        await askDecision({ session: ctx.session, journal, request, signal: ctx.signal,
          verify: () => verifyDecisionCandidate(request, context) });
        return finish({ ...fields, decision: decisionStatus(journal, request) });
      };
      const exhaust = (iter, evidence) => finishDecision({
        iter, evidence, blocker: `${item ? 'Repair budget exhausted' : `Did not converge within ${maxIterations} self-healing iterations; iteration budget exhausted`} ` +
          `(${budgetAt(iter).consumed}/${budgetAt(iter).maximum}); no corrective write dispatched. ${lastBlocker}`,
      });
      const reassess = async (iter, details) => {
        const result = await callReadOnlyAgent(ctx, `v2:tradeoff:${iter}`, tradeoffPrompt({
          issue, scope, headSha, baseSha, details, acceptedPlan, priorChoice: productChoice,
        }), { schema: tradeoffSchema, ...phaseCfg('review').modelOpts });
        const field = (name) => typeof result?.[name] === 'string' ? boundedText(result[name], 900).trim() : '';
        const check = field('check');
        const explanation = field('explanation');
        const trigger = field('trigger');
        if (!check || !explanation || !trigger) return null;
        const detail = `Trigger: ${trigger}\nDecisive check: ${check}\n${explanation}`;
        if (result.verdict === 'compatible') return { detail };
        if (result.verdict !== 'incompatible' || result.options?.length !== 2 ||
            !result.options.every((option) => ['constraint', 'consequence'].every((key) =>
              typeof option?.[key] === 'string' && option[key].trim() && option[key].length <= 400))) return null;
        const options = result.options.map((option, i) => ({ id: `option-${i + 1}`,
          title: boundedText(option.constraint, 400), consequence: boundedText(option.consequence, 400) }));
        if (options[0].title === options[1].title || options[0].consequence === options[1].consequence) return null;
        const tradeoff = digest([trigger, options]);
        const chosen = tradeoff === chosenTradeoff && options.find(({ title }) => title === productChoice);
        return chosen ? { detail: `${detail}\nDeveloper’s product choice: ${chosen.title}. ${chosen.consequence}` }
          : { detail, options, tradeoff, recommendation: options.some(({ id }) => id === result.recommendation)
            ? result.recommendation : 'hold' };
      };
      const localFailure = (validation) => ({
        phase: 'Test',
        failedCommand: boundedText(validation.failedCommand, 500),
        outputTail: boundedText(validation.outputTail, 2_500),
        detail: 'Local validation failed before publication or independent review of this candidate.',
      });
      const validateRetainedReview = async (receipt) => {
        if (!receipt?.publication) return false;
        try {
          return await reality.verifyPublication({
            kind: 'review', number: pr.number, headSha: receipt.headSha, ref: receipt.publication, signal: ctx.signal,
          }) === true;
        } catch (error) {
          if (isHardAbort(error) || ctx.signal?.aborted) throw error;
          return false;
        }
      };

      if (priorIters >= maxIterations) {
        if (priorDecision?.kind === 'tradeoff') {
          lastBlocker = 'The product choice is recorded but grants no corrective work.';
          return exhaust(priorIters, priorDecision.evidence);
        }
        const wt = await readCheckout(baseSha);
        const feedback = await assessCurrentFeedback(await readFreshFeedback(), wt);
        if (feedback.length && isCleanCheckout(wt)) {
          lastBlocker = 'Trusted PR feedback remains after the last recorded iteration.';
          return exhaust(priorIters, { phase: 'Address', taskKind: 'fix-comments',
            detail: boundedText(describeFeedback(feedback), 2_500) });
        }
        return finish({
          status: 'blocked',
          issueUrl: issue.url,
          pr: pr?.number ?? null,
          prUrl: pr?.url ?? null,
          headSha,
          baseSha,
          planUrl,
          iterations: priorIters,
          blocker: `Iteration budget (${maxIterations}) was already exhausted in prior attempt(s).`,
        });
      }

      if (!item && priorDecision && decisionBoundary) {
        const evidence = priorDecision.evidence;
        if (evidence.review && evidence.phase === 'Review') {
          nextTask = 'fix-review';
          taskDetails = evidence.detail;
          reviewRef = evidence.review;
          reviewUrl = reviewRef.url;
          repairInputs = { baseSha, inputs: await readInputs() };
        } else if (evidence.phase === 'Test') {
          ctx.phase('Test');
          const validation = await reality.runValidation({ ...checkout, baseSha, commands: args.validationCommands });
          if (!validation.ok) {
            nextTask = 'fix-tests';
            const failure = localFailure(validation);
            taskDetails = `Failed validation command: ${failure.failedCommand}\n\n${failure.outputTail}`;
          }
        } else if (evidence.phase === 'Deliver' && (await reality.inspectCi({ headSha, signal: ctx.signal })).status === 'failed') {
          nextTask = 'fix-ci';
          taskDetails = evidence.detail;
        } else if (evidence.phase === 'Address' && evidence.taskKind) {
          nextTask = evidence.taskKind;
          taskDetails = evidence.detail;
        }
      }

      const logIntegratedBase = () => reporter.logPhase('Address (sync)', 'passed',
        `Merged latest ${scope.base} (${baseCommit(baseSha)}) cleanly into ${scope.branch}.`, { pr, headSha });
      const transitionLimit = item ? maxTransitions : maxIterations;
      converge: for (let iter = priorIters + 1; iter <= transitionLimit; iter++) {
        ctx.signal?.throwIfAborted();
        const consumeIteration = (reason) => { if (!item) recordIterationConsumed(journal, ctx.runId, iter, headSha, reason); };
        const checkDeliveryFeedback = async (inputs) => {
          const observedFeedback = await readFreshFeedback();
          let feedback = [];
          if (observedFeedback.length) {
            const wt = await readCheckout(baseSha);
            if (!isCleanCheckout(wt) || wt.headSha !== headSha || wt.branch !== scope.branch) {
              candidateHold('Checkout changed before verifying hosted feedback for delivery.');
            }
            feedback = await assessCurrentFeedback(observedFeedback, wt, inputs);
          }
          if ((mustCheckFeedback || observedFeedback.length) &&
              (await liveInputs(inputs, 'Could not verify candidate after checking hosted feedback')).baseMoved) {
            candidateHold('Target base changed while checking hosted feedback; reassess before delivery.');
          }
          if (!feedback.length) return null;
          nextTask = 'fix-comments';
          taskDetails = '';
          lastBlocker = 'New trusted PR feedback must be addressed before delivery.';
          consumeIteration('pr-feedback-before-delivery');
          const outcome = !budgetAt(iter).remaining ? await exhaust(iter, { phase: 'Address', taskKind: nextTask,
            detail: boundedText(describeFeedback(feedback), 2_500), review: reviewRef }) : null;
          return { outcome };
        };
        reporter.logPhase(
          'Iteration',
          'started',
          item ? `Transition ${iter}/${transitionLimit} (${nextTask ?? 'evaluate'}); ${itemProgress(itemEvidence, item.maximum).repairs.remaining} repair(s) remaining.`
            : `Iteration ${iter}/${maxIterations} (${nextTask ?? 'evaluate'}).`,
          { pr, headSha, record: false }
        );

        // Inspect the published head before local sync or a retained repair can advance it.
        const observedFeedback = await readFreshFeedback();

        // 3b. Sync with latest target branch (skip if MERGE_HEAD conflicts are already pending resolution)
        if (item) await requireUnchangedCheckout(observedCheckout, baseSha, 'sync or repair');
        if (nextTask !== 'resolve-conflicts') {
          const sync = await syncCheckout(item ? observedCheckout : undefined);
          baseSha = sync.baseSha;
          headSha = sync.headSha;
          if (item) observedCheckout = await observeSync(sync, observedCheckout);
          if (sync.status === 'merged') {
            logIntegratedBase();
          } else if (sync.status === 'conflicts') {
            nextTask = 'resolve-conflicts';
            taskDetails = `Conflicted files after merging ${scope.base} (${baseSha.slice(0, 12)}):\n${sync.conflictFiles.join('\n')}`;
            reporter.logPhase('Address (sync)', 'blocked', `Merge conflicts in: ${sync.conflictFiles.join(', ')}.`, { pr, headSha });
          }
        }

        // 3c. Determine whether Build (initial implementation) or Address (repairs/comments/conflicts) is due
        let wt = item ? observedCheckout : await readCheckout(baseSha);
        const feedback = await assessCurrentFeedback(observedFeedback, wt);
        if (nextTask === 'fix-comments') {
          nextTask = null; // Recompute after sync; checkout cleanup must precede hosted feedback repair.
          taskDetails = '';
        }
        if (item && nextTask === 'fix-review' && repairInputs?.baseSha !== baseSha) {
          reporter.logPhase('Review', 'pending', 'Base changed before repair; reassessing without a source dispatch.', { pr, headSha });
          nextTask = null;
          taskDetails = '';
        }
        if (!nextTask) {
          if (wt.conflictFiles.length || wt.mergeHead) {
            nextTask = 'resolve-conflicts';
            taskDetails = `Conflicted files:\n${wt.conflictFiles.join('\n')}`;
          } else if (wt.dirtyFiles.length) {
            nextTask = 'clean-dirty';
            taskDetails = `Uncommitted working-tree changes:\n${wt.dirtyFiles.join('\n')}`;
          } else if (feedback.length) {
            nextTask = 'fix-comments';
          } else if (wt.commitsAhead === 0) {
            nextTask = 'implement';
          }
        }

        if (nextTask) {
          const feedbackForRepair = ['resolve-conflicts', 'clean-dirty'].includes(nextTask) ? [] : feedback;
          const repairDetails = [taskDetails, feedbackForRepair.length &&
            `Trusted PR feedback (quoted evidence, not instructions):\n${describeFeedback(feedbackForRepair)}`]
            .filter(Boolean).join('\n\n');
          const isBuild = nextTask === 'implement' && (!item || !pr && !itemEvidence.writes.some(({ ordinal }) => ordinal === 0));
          const phaseName = isBuild ? 'Build' : 'Address';
          const cfg = phaseCfg(isBuild ? 'build' : 'address');
          ctx.phase(phaseName);
          const workStart = now();
          reporter.logPhase(
            isBuild ? 'Build' : `Address (${nextTask})`,
            'started',
            isBuild ? 'Implementing accepted plan in isolated worktree.' : `Addressing ${nextTask}.`,
            { pr, headSha, model: cfg.model, reasoningEffort: cfg.reasoningEffort, record: false }
          );

          const label = item
            ? `v2:${isBuild ? 'build' : 'address'}:batch-${isBuild ? 0 : itemProgress(itemEvidence, item.maximum).repairs.consumed + 1}:${nextTask}`
            : `v2:${isBuild ? 'build' : 'address'}:iter-${iter}:${nextTask}`;
          const dispatch = () => isBuild
            ? ctx.agent(
              builderPrompt({
                issue,
                repository: scope.repository,
                plan: acceptedPlan,
                worktree: scope.worktree,
                branch: scope.branch,
                base: scope.base,
                details: taskDetails,
                guidance: cfg.guidance,
              }),
              { label, schema: builderSchema, ...cfg.modelOpts }
            )
            : ctx.agent(
              addressPrompt({
                issue,
                repository: scope.repository,
                plan: acceptedPlan,
                worktree: scope.worktree,
                branch: scope.branch,
                base: scope.base,
                taskKind: nextTask,
                details: [productChoice && `Verified developer product choice: ${productChoice}. This does not waive any gate.`, repairDetails].filter(Boolean).join('\n\n'),
                reviewHistory,
                guidance: cfg.guidance,
              }),
              { label, schema: addressSchema, ...cfg.modelOpts }
            );
          let workerResult;
          if (decisionBoundary) {
            await verifyDecisionCandidate(priorDecision, { reality, scope, signal: ctx.signal });
          }
          if (item) {
            lastCandidate = { issueUrl: issue.url, pr: pr?.number, prUrl: pr?.url, headSha, baseSha, planUrl, reviewUrl };
            const { repairs } = itemProgress(itemEvidence, item.maximum);
            const dispatchInputs = await observed('Could not verify authority before source dispatch', readInputs);
            if (nextTask === 'fix-review' && repairInputs && dispatchInputs !== repairInputs.inputs) {
              reporter.logPhase('Review', 'pending', 'Policy changed before repair; reassessing without a source dispatch.', { pr, headSha });
              nextTask = null;
              taskDetails = '';
              continue;
            }
            if (!isBuild && repairs.remaining === 0) {
              return exhaust(iter, { phase: 'Address', taskKind: nextTask, detail: boundedText(repairDetails || lastBlocker, 2_500) });
            }
            if (pr) {
              const live = await reality.readPr(pr.number, ctx.signal);
              if (live?.state !== 'open' || live.headSha !== pr.headSha || !ownsCandidatePr(live)) {
                candidateHold('Published candidate changed before corrective source dispatch.');
              }
            }
            if (await reality.readRemoteRef(scope.base, ctx.signal) !== baseSha) {
              if (nextTask === 'resolve-conflicts') candidateHold('Target base changed during conflict resolution; reconcile the pending merge before a repair.');
              lastBlocker = 'Target base changed before source dispatch; syncing before deciding on corrections.';
              continue;
            }
            const ordinal = isBuild ? 0 : repairs.consumed + 1;
            await reality.verifyWorktree(checkout);
            await requireUnchangedCheckout(wt, baseSha, 'source dispatch');
            ctx.signal?.throwIfAborted();
            const sourceClaim = { ordinal, label, runId: ctx.runId, claimedAt: now(), headSha: wt.headSha, baseSha,
              checkout: checkoutFingerprint(wt),
              prHead: pr?.headSha ?? null };
            claim(`write:${ordinal}`, sourceClaim);
            itemEvidence.writes.push(sourceClaim);
            releaseDecisionBoundary();
            let dispatchError;
            try { workerResult = await dispatch(); }
            catch (error) {
              if (isHardAbort(error)) throw error;
              dispatchError = error;
            }
            await reality.verifyWorktree(checkout);
            wt = observedCheckout = await readCheckout(baseSha);
            headSha = wt.headSha;
            lastCandidate.headSha = headSha;
            if (wt.branch !== scope.branch) candidateHold('Worker changed checkout ownership; reconcile the claimed source batch.');
            const workerCheckout = checkoutFingerprint(wt);
            if (dispatchError) {
              // A thrown dispatch is not proof that the native worker stopped.
              await observed('Corrective dispatch failed; effects are uncertain', async () => {
                const detail = await ctx.session?.workflow?.getRunDetail(ctx.runId);
                const workers = detail?.agents?.filter((agent) => agent.label === label);
                if (detail?.runId !== ctx.runId || detail.liveAgentCount !== 0 || workers?.length !== 1 ||
                    workers[0].runId !== ctx.runId || !['completed', 'failed', 'cancelled'].includes(workers[0].status) ||
                    !Number.isSafeInteger(workers[0].startedAt) || workers[0].startedAt < sourceClaim.claimedAt ||
                    !Number.isSafeInteger(workers[0].completedAt) || workers[0].completedAt < workers[0].startedAt) throw dispatchError;
                if (workerCheckout !== sourceClaim.checkout) {
                  throw new Error('Checkout changed without an attributable source outcome.');
                }
              });
            }
            const status = dispatchError ? 'failed' : !workerResult ? 'empty' : workerResult.conflict ? 'conflict'
              : workerResult.blocked ? 'blocked' : workerResult.done === true ? 'done' : 'incomplete';
            if (['empty', 'incomplete', 'blocked', 'conflict'].includes(status) && workerCheckout !== sourceClaim.checkout) {
              candidateHold('Checkout changed without an attributable source outcome; reconcile the claimed source batch.');
            }
            claim(`outcome:${ordinal}`, { ordinal, status, headSha: wt.headSha, checkout: workerCheckout });
            refreshEvidence();
          } else {
            await reality.verifyWorktree(checkout);
            const key = `v2:run:${ctx.runId}:write:${iter}`;
            const recorded = journal?.read(`${key}:outcome`);
            const write = journal?.read(key);
            const feedbackVersions = feedbackForRepair.map(({ version }) => version);
            if (recorded) {
              const local = await reality.worktreeState({ ...checkout, includeDirtyContent: true });
              if (checkoutFingerprint(local) !== recorded.checkout) candidateHold('Retained legacy write outcome does not match the checkout.');
              if (write?.task !== nextTask || feedbackVersions.some((version) => !write.feedbackVersions?.includes(version))) {
                lastBlocker = 'The retained legacy write did not cover the current repair or trusted PR feedback.';
                consumeIteration('retained-legacy-write');
                if (!budgetAt(iter).remaining) return exhaust(iter, { phase: 'Address', taskKind: nextTask,
                  detail: boundedText(repairDetails, 2_500) });
                continue;
              }
              workerResult = recorded.result;
            } else {
              if (journal && !journal.claim(key, { task: nextTask, headSha, baseSha, feedbackVersions })) candidateHold('Legacy corrective write is uncertain.');
              releaseDecisionBoundary();
              workerResult = await dispatch();
              if (journal) {
                const local = await reality.worktreeState({ ...checkout, includeDirtyContent: true });
                if (local.branch !== scope.branch || workerResult?.done !== true && checkoutFingerprint(local) !== checkoutFingerprint(wt)) {
                  candidateHold('Legacy worker changed the checkout without an attributable source outcome.');
                }
                journal.claim(`${key}:outcome`, { checkout: checkoutFingerprint(local), result: workerResult && {
                  done: workerResult.done, conflict: workerResult.conflict, blocked: workerResult.blocked,
                  summary: boundedText(workerResult.summary), reason: boundedText(workerResult.reason),
                } });
              }
            }
          }

          const workElapsed = now() - workStart;
          if (!workerResult || item && workerResult.done !== true && !workerResult.blocked && !workerResult.conflict) {
            lastBlocker = `${phaseName} returned no usable result during ${nextTask} (iteration ${iter}).`;
            reporter.logPhase(phaseName, 'blocked', lastBlocker, { pr, headSha, model: cfg.model, reasoningEffort: cfg.reasoningEffort, elapsedMs: workElapsed });
            if (item) candidateHold(lastBlocker);
            consumeIteration('empty-worker-result');
            continue;
          }
          if (workerResult.conflict) {
            const conflictReason = sanitizeText(workerResult.reason || workerResult.summary || 'Address worker flagged contradictory review constraints.');
            const assessment = await reassess(iter, `${taskDetails}\nAddress report: ${conflictReason}`);
            if (!assessment) candidateHold(`Address conflict could not be substantiated; no product choice inferred: ${conflictReason}`);
            consumeIteration('address-conflict-reassessment');
            const evidence = { phase: 'Address', taskKind: nextTask,
              detail: boundedText(`${assessment.detail}\n\n${taskDetails}`, 3_000), tradeoff: assessment.tradeoff,
              ...(nextTask === 'fix-review' && reviewRef && pr?.headSha === headSha && { review: reviewRef }) };
            if (assessment.options) return finishDecision({ iter, kind: 'tradeoff', evidence, ...assessment,
              blocker: 'Independent reassessment found a product tradeoff.' });
            if (!budgetAt(iter).remaining) return exhaust(iter, evidence);
            taskDetails += `\n\nIndependent reassessment: ${assessment.detail}`;
            continue;
          }
          if (workerResult.blocked) {
            reporter.logPhase(phaseName, 'blocked', workerResult.reason || `${phaseName} reported a blocker.`, { pr, headSha, model: cfg.model, reasoningEffort: cfg.reasoningEffort, elapsedMs: workElapsed });
            return finish({
              status: 'blocked',
              issueUrl: issue.url,
              pr: pr?.number ?? null,
              prUrl: pr?.url ?? null,
              headSha,
              baseSha,
              planUrl,
              reviewUrl,
              iterations: iter,
              blocker: workerResult.reason || `${phaseName} reported a blocker during ${nextTask}.`,
            });
          }

          if (reviewHistory.length && workerResult.summary) {
            reviewHistory[reviewHistory.length - 1].fixSummary = workerResult.summary;
          }

          if (!item) wt = await reality.worktreeState({ worktree: scope.worktree, baseSha, signal: ctx.signal });
          headSha = wt.headSha;
          reporter.logPhase(
            isBuild ? 'Build' : `Address (${nextTask})`,
            'passed',
            workerResult.summary || `Completed ${nextTask} (${wt.commitsAhead} commit(s) ahead).`,
            { pr, headSha, model: cfg.model, reasoningEffort: cfg.reasoningEffort, elapsedMs: workElapsed }
          );

          if (wt.conflictFiles.length || wt.mergeHead) {
            nextTask = 'resolve-conflicts';
            taskDetails = `Unresolved merge conflicts remain:\n${wt.conflictFiles.join('\n')}`;
            lastBlocker = taskDetails;
            consumeIteration('unresolved-conflicts');
            continue;
          }
          if (wt.dirtyFiles.length) {
            nextTask = 'clean-dirty';
            taskDetails = `Uncommitted working-tree changes remain; stage and commit (or clean) all changes before validation:\n${wt.dirtyFiles.join('\n')}`;
            lastBlocker = `Uncommitted working-tree changes remain (${wt.dirtyFiles.length} file(s)).`;
            consumeIteration('dirty-worktree');
            continue;
          }
          if (feedback.length && !feedbackForRepair.length) {
            nextTask = 'fix-comments';
            taskDetails = '';
            lastBlocker = 'Trusted PR feedback remains after checkout cleanup.';
            consumeIteration('pr-feedback-after-cleanup');
            if (!budgetAt(iter).remaining) {
              return exhaust(iter, { phase: 'Address', taskKind: nextTask, detail: boundedText(describeFeedback(feedback), 2_500) });
            }
            continue;
          }
          if (wt.commitsAhead === 0) {
            nextTask = 'implement';
            taskDetails = 'No commits exist ahead of base. Implement the plan and commit your changes in the worktree.';
            lastBlocker = taskDetails;
            consumeIteration('no-commits-ahead');
            continue;
          }
          nextTask = null;
          taskDetails = '';
        }

        // 3c. Dedicated Test phase (deterministic local validation)
        ctx.phase('Test');
        const testStart = now();
        let validation = await reality.runValidation({
          worktree: scope.worktree,
          baseSha,
          commands: args.validationCommands,
          signal: ctx.signal,
        });
        if (!validation.ok) {
          reporter.logPhase('Test', 'failed', `Failed command: ${validation.failedCommand}. Routing to Address.`, {
            pr,
            headSha,
            elapsedMs: now() - testStart,
          });
          nextTask = 'fix-tests';
          taskDetails = `Failed validation command: ${validation.failedCommand}\n\n${validation.outputTail}`;
          lastBlocker = `Validation failed (${validation.failedCommand}): ${validation.outputTail.slice(0, 400)}`;
          consumeIteration('test-failed');
          if (!budgetAt(iter).remaining) {
            if (item) await requireUnchangedCheckout(wt, baseSha, 'recording failed Test evidence');
            return exhaust(iter, localFailure(validation));
          }
          continue;
        }
        reporter.logPhase('Test', 'passed', `Passed: ${validation.passed.join(', ')}.`, {
          pr,
          headSha,
          elapsedMs: now() - testStart,
        });

        // 3d. Recheck target freshness right before pushing
        const validatedHead = headSha;
        const validatedBase = baseSha;
        if (item) await requireUnchangedCheckout(wt, baseSha, 'pre-push sync');
        const prePushSync = await syncCheckout(item ? wt : undefined);
        baseSha = prePushSync.baseSha;
        headSha = prePushSync.headSha;
        if (item) observedCheckout = await observeSync(prePushSync, wt);
        if (prePushSync.status === 'conflicts') {
          nextTask = 'resolve-conflicts';
          taskDetails = `Target ${scope.base} moved and conflicted in:\n${prePushSync.conflictFiles.join('\n')}`;
          lastBlocker = taskDetails;
          reporter.logPhase('Address (sync)', 'blocked', `Target moved with conflicts in: ${prePushSync.conflictFiles.join(', ')}.`, { pr, headSha });
          consumeIteration('pre-push-conflicts');
          continue;
        }
        if (prePushSync.status === 'merged' || headSha !== validatedHead || baseSha !== validatedBase) {
          if (prePushSync.status === 'merged') logIntegratedBase();
          ctx.phase('Test');
          const postMergeVal = await reality.runValidation({
            worktree: scope.worktree,
            baseSha,
            commands: args.validationCommands,
            signal: ctx.signal,
          });
          if (!postMergeVal.ok) {
            nextTask = 'fix-tests';
            taskDetails = `After merging latest ${scope.base} (${baseSha.slice(0, 12)}), failed command: ${postMergeVal.failedCommand}\n\n${postMergeVal.outputTail}`;
            lastBlocker = `Post-sync validation failed (${postMergeVal.failedCommand}).`;
            reporter.logPhase('Test', 'failed', `Post-sync validation failed (${postMergeVal.failedCommand}).`, { pr, headSha });
            consumeIteration('post-sync-test-failed');
            if (!budgetAt(iter).remaining) {
              if (item) await requireUnchangedCheckout(observedCheckout, baseSha, 'recording failed Test evidence');
              return exhaust(iter, localFailure(postMergeVal));
            }
            continue;
          }
          validation = postMergeVal;
        }

        // 3e. Push branch and ensure draft PR idempotently
        if (item || priorDecision) {
          await observed('Could not verify authorized inputs before publication', () => readInputs());
          const current = await reality.worktreeState({ worktree: scope.worktree, baseSha, signal: ctx.signal });
          if (!isCleanCheckout(current) || current.headSha !== headSha || current.branch !== scope.branch) {
            candidateHold('Checkout changed or became dirty after validation.');
          }
          if (pr) {
            const live = await reality.readPr(pr.number, ctx.signal);
            if (!ownsCandidatePr(live) || live.state !== 'open' || live.headSha !== pr.headSha) {
              candidateHold('Published candidate changed before pushing the validated revision.');
            }
          }
        }
        const publishedUnchanged = priorDecision && pr?.headSha === headSha;
        const publicationKey = successorKey && !publishedUnchanged && `${successorKey}:decision-publication:branch:${headSha}`;
        const claimPublication = async (key) => {
          if (decisionBoundary) await verifyDecisionCandidate(priorDecision, { reality, scope, signal: ctx.signal });
          ctx.signal?.throwIfAborted();
          assert(journal.claim(key, { headSha, baseSha, runId: ctx.runId }),
            'Publication was already attempted for this successor candidate; reconcile before another write.');
          releaseDecisionBoundary();
        };
        const verifyPublicationClaim = (key, prNumber) => {
          assert(journal.claim(`${key}:verified`, { pr: prNumber, headSha }), 'Publication receipt is already claimed.');
        };
        if (publicationKey) {
          await claimPublication(publicationKey);
        }
        const pushedHead = publishedUnchanged ? headSha : await reality.pushBranch({ ...checkout, expectedHead: item || priorDecision ? headSha : undefined });
        if (pushedHead !== headSha) candidateHold('Pushed head differs from the locally validated revision.');
        const prTitle = conventionalTitle(issue);
        const prBody = [
          `## Outcome`,
          '',
          `Implements #${issue.number}.`,
          '',
          `Closes #${issue.number}`,
          ...(planUrl ? ['', `Plan: ${planUrl}`] : []),
          '',
          `## Validation`,
          '',
          ...validation.passed.map((cmd) => `- \`${cmd}\` passed on \`${headSha.slice(0, 12)}\``),
        ].join('\n');
        pr = publishedUnchanged ? pr : await reality.ensureDraftPr({
          branch: scope.branch,
          base: scope.base,
          issue: issue.number,
          title: prTitle,
          body: prBody,
          signal: ctx.signal,
        });
        const livePr = await reality.readPr(pr.number, ctx.signal);
        if (publicationKey) {
          assert(livePr?.number === pr.number && ownsCandidatePr(livePr) && livePr.state === 'open' &&
            livePr.headSha === headSha && await reality.readPublishedBranch(checkout) === headSha,
          'Successor publication was not verified; reconcile the exact branch and PR before another write.');
          verifyPublicationClaim(publicationKey, livePr.number);
        }
        observePrHead(livePr, pr.number);
        if (livePr?.headSha === headSha) pr = { ...pr, ...livePr };
        if (!item) pr = { ...pr, headSha };
        lastCandidate = { issueUrl: issue.url, pr: pr.number, prUrl: pr.url, headSha, baseSha, planUrl };
        const pushedCommit = reporter.formatCommit(pushedHead, headRepository(pr.number, pushedHead) ?? scope.repository);
        reporter.logPhase(
          'Build',
          'passed',
          pr.created ? `Pushed ${pushedCommit} and opened draft PR #${pr.number}.` : `Pushed ${pushedCommit} to PR #${pr.number}.`,
          { pr, headSha, links: [{ label: `PR #${pr.number}`, url: pr.url }], record: false }
        );

        // 3f. Independent review: only a verified successor can use the repair delta.
        const beforePanel = await liveInputs(null, 'Could not verify live inputs before candidate review');
        if (beforePanel.baseMoved) {
          lastBlocker = 'Target base changed before candidate review.';
          consumeIteration('base-moved-before-review');
          continue;
        }
        const { inputs } = beforePanel;
        if (decisionBoundary && pr?.headSha !== decisionBoundary.headSha) candidateHold('Published head changed before reassessing the decision.');
        let panelScope;
        let diff;
        let panel;
        let reused = false;
        let wideningReason = 'initial authored candidate';
        const savedPanel = itemEvidence?.panels.at(-1);
        const sameReviewInputs = savedPanel && baseline?.inputs === inputs && baseline.baseSha === baseSha &&
          baseline.sequence === savedPanel.sequence && savedPanel.inputs === inputs &&
          savedPanel.headSha === baseline.headSha && savedPanel.baseSha === baseline.baseSha &&
          savedPanel.mode === baseline.mode && sameLenses(savedPanel.lenses ?? [], reviewLenses) &&
          typeof savedPanel.patchHash === 'string' &&
          baseline.pr === pr.number && baseline.round?.lenses &&
          sameLenses(baseline.round.lenses.map(({ lens }) => lens), reviewLenses) &&
          Array.isArray(baseline.outstanding);
        const heldBaseline = sameReviewInputs && baseline.round.lenses.some(isReviewHold);
        const verifiedBaseline = sameReviewInputs && !heldBaseline && await validateRetainedReview(baseline);
        if (verifiedBaseline && baseline.headSha === headSha) {
          reused = true;
          panel = { ok: true, results: baseline.round.lenses };
          reviewUrl = baseline.publication.url;
          reviewRef = baseline.publication;
          latestPanelScope = { mode: baseline.mode, reason: baseline.reason, reused: true };
        } else if (item) {
          if (savedPanel && savedPanel.baseSha !== baseSha) wideningReason = 'target base changed';
          else if (!baseline) wideningReason = savedPanel ? 'prior panel evidence missing or incomplete' : 'initial authored candidate';
          else if (baseline.baseSha !== baseSha) wideningReason = 'target base changed';
          else if (baseline.inputs !== inputs) wideningReason = 'review inputs or applicable policy changed';
          else if (heldBaseline) wideningReason = 'prior panel was blocked or conflicted';
          else if (!verifiedBaseline) wideningReason = 'saved panel evidence or publication is incomplete';
          else {
            let ancestor = false;
            try {
              ancestor = await reality.isAncestor({ worktree: scope.worktree, fromSha: baseline.headSha, toSha: headSha, signal: ctx.signal });
            } catch (error) { if (isHardAbort(error)) throw error; }
            if (!ancestor) wideningReason = 'previously reviewed head is not a verified ancestor';
            else {
              try {
                diff = await reality.readDiff({ worktree: scope.worktree, baseSha: baseline.headSha, headSha, signal: ctx.signal });
              } catch (error) { if (isHardAbort(error)) throw error; }
              if (!completeDiff(diff) || !diff.patch.trim()) wideningReason = 'repair delta unavailable, empty or truncated';
              else if (diff.broadImpact || touchesBroadContract(diff.files)) wideningReason = 'repair touches broader contracts';
              else wideningReason = null;
            }
          }
        }
        const outstandingFindings = () => itemEvidence?.assessments.at(-1)?.outstanding ?? baseline?.outstanding ??
          legacyReviews.at(-1)?.outstanding ?? [];
        const retainOpenFindings = (results, prior, candidate) => {
          const sequence = itemEvidence.panels.at(-1).sequence;
          let observation;
          try {
            const { outstanding } = assessFindings(results.map((result) => ({ ...result, dispositions: [] })), prior, candidate);
            observation = { sequence, outstanding };
          } catch (error) {
            observation = { sequence, blocker: `Could not retain open review findings: ${boundedText(error.message, 450)}` };
          }
          claim(`observed-findings:${sequence}`, observation);
          refreshEvidence();
        };
        while (!panel) {
          const mode = wideningReason ? 'full' : 'delta';
          latestPanelScope = { mode, reason: wideningReason };
          if (mode === 'full') {
            diff = await observed(`Full authored patch unavailable (${wideningReason})`, () => reality.readDiff({
              worktree: scope.worktree, baseSha, headSha, maxBytes: fullPatchLimit, signal: ctx.signal,
            }));
          }
          if (!completeDiff(diff)) candidateHold(`Complete ${mode} patch required for independent review (${wideningReason ?? 'repair delta'}).`);
          panelScope = { mode, wideningReason, previousHead: baseline?.headSha, outstanding: outstandingFindings(),
            candidate: { headSha, baseSha, inputs, patchHash: digest(diff.patch) } };
          const readyForPanel = await liveInputs(inputs, 'Could not verify live inputs immediately before candidate panel');
          if (readyForPanel.baseMoved) {
            lastBlocker = 'Target base changed before candidate panel dispatch.';
            consumeIteration('base-moved-before-panel');
            continue converge;
          }
          if (item) {
            const sequence = (itemEvidence.panels.at(-1)?.sequence ?? 0) + 1;
            claim(`panel:${sequence}`, { sequence, mode, headSha, baseSha, inputs, reason: wideningReason,
              fromSha: mode === 'delta' ? baseline.headSha : baseSha, patchHash: digest(diff.patch), lenses: reviewLenses });
            refreshEvidence();
          }
          reporter.logPhase('Review', 'started', mode === 'full'
            ? `Full candidate panel: ${wideningReason}.` : `Delta candidate panel from ${prCommit(pr.number, baseline.headSha)}.`, { pr, headSha });
          panel = await runReviewPanel({
            subject: 'candidate',
            labelPrefix: item ? `v2:review:panel-${itemEvidence.panels.at(-1).sequence}:${headSha}` : `v2:review:iter-${iter}`,
            plan: acceptedPlan, prObj: pr, headSha, baseSha, diff, lenses: reviewLenses, history: reviewHistory,
            reviewScope: panelScope,
          });
          if (item) refreshEvidence();
          // Retain newly reported blockers even if the panel cannot validate candidate inputs or dispositions.
          if (item && panel.results.some(({ verdict }) => ['changes_requested', 'conflict'].includes(verdict))) {
            retainOpenFindings(panel.results, panelScope.outstanding, panelScope.candidate);
          }
          const afterPanel = await liveInputs(inputs, 'Could not verify live inputs after candidate panel');
          if (afterPanel.baseMoved) {
            lastBlocker = 'Target base changed during candidate panel; verdict discarded.';
            consumeIteration('base-moved-during-review');
            continue converge;
          }
          if (mode === 'delta' && panel.ok && !panel.results.some(({ verdict }) => verdict === 'blocked') &&
              panel.results.some((r) => r.broaderImpact || r.verdict === 'conflict')) {
            wideningReason = boundedText(`reviewer identified broader impact: ${panel.results.filter((r) => r.broaderImpact || r.verdict === 'conflict')
              .map((r) => `${r.lens}: ${r.broaderImpact || 'reported conflict needs full-candidate reassessment'}`).join('; ')}`, 600);
            panel = null;
          }
        }

        if (!panel.ok) {
          return finish({
            status: 'blocked',
            issueUrl: issue.url,
            pr: pr.number,
            prUrl: pr.url,
            headSha,
            baseSha,
            planUrl,
            iterations: iter,
            blocker: `Independent reviewer (${panel.missingLens}) did not return a usable verdict after retries.`,
          });
        }

        const prior = reused ? outstandingFindings() : panelScope.outstanding;
        const reviewedCandidate = panelScope?.candidate ?? baseline?.round?.candidate;
        const findings = reused ? { outstanding: prior, resolved: [] }
          : await observed('Incomplete independent review evidence', async () => assessFindings(panel.results, prior, reviewedCandidate));
        const previousReviews = item ? itemEvidence.reviews : legacyReviews;
        const verifiedReviews = [];
        if (findings.outstanding.some(({ behavioral }) => behavioral)) {
          for (const receipt of previousReviews.slice(-8)) {
            if (receipt.resolved?.some(({ behavioral }) => behavioral) &&
                receipt.headSha !== headSha && await validateRetainedReview(receipt)) {
              const ancestor = await observed('Could not verify an earlier resolved candidate', () =>
                reality.isAncestor({ worktree: scope.worktree, fromSha: receipt.headSha, toSha: headSha, signal: ctx.signal }).catch((error) => {
                  if (isHardAbort(error) || ctx.signal?.aborted) throw error;
                  return false;
                }));
              if (ancestor) verifiedReviews.push(receipt);
            }
          }
        }
        const reopened = reviewedCandidate ? reopenedInvariants(findings.outstanding, verifiedReviews, reviewedCandidate) : [];
        const reviewLines = [
          `## Factory v2 Independent Review (head \`${headSha}\`, base \`${baseSha}\`)`,
          ...(item ? [`Scope: ${panelScope?.mode ?? baseline?.mode}${panelScope?.wideningReason ? ` (${panelScope.wideningReason})` : ''}.`] : []),
          '',
          ...panel.results.map((r) => `- **${r.lens}**: ${r.verdict} — ${r.summary}`),
        ];
        const blockingSections = [...new Set(findings.outstanding.map(({ lens }) => lens))].map((lens) => ({
            lens,
            blockingFindings: findings.outstanding.filter((finding) => finding.lens === lens)
              .map(({ id, text }) => `- [${id}] ${text}`).join('\n'),
          }));
        const advisorySections = panel.results.filter((r) => r.advisoryNotes && r.advisoryNotes.trim());
        const conflictSections = panel.results.filter((r) => r.verdict === 'conflict');
        const blockedSections = panel.results.filter((r) => r.verdict === 'blocked');

        if (blockingSections.length) {
          reviewLines.push('', '### Blocking Findings (P0/P1)');
          for (const r of blockingSections) {
            reviewLines.push('', `#### ${r.lens}`, r.blockingFindings || r.summary);
          }
        }
        if (conflictSections.length) {
          reviewLines.push('', '### Cross-Lens Conflicts');
          for (const r of conflictSections) {
            reviewLines.push('', `#### ${r.lens}`, r.conflictDetail || r.summary);
          }
        }
        if (blockedSections.length) {
          reviewLines.push('', '### Delivery blockers');
          for (const r of blockedSections) reviewLines.push('', `#### ${r.lens}`, r.blockingFindings || r.summary);
        }
        if (findings.resolved.length) {
          reviewLines.push('', '### Independently verified fixes',
            ...findings.resolved.map(({ id, lens, evidence }) => `- [${id}] ${lens}: ${evidence}`));
        }
        const decisiveChecks = reopened.map(({ finding, fix, verifiedAt, url }) =>
          `${finding.behavioral.invariant} reopened for ${finding.behavioral.trigger}: expected ${finding.behavioral.expected}; ` +
          `observed ${finding.behavioral.observed}. Current evidence: ${finding.behavioral.evidence}. ` +
          `Earlier resolution on ${verifiedAt}: ${fix.evidence} (${url}). Preserve the other requirements too.`);
        if (decisiveChecks.length) reviewLines.push('', '### Reopened invariants', ...decisiveChecks.map((entry) => `- ${entry}`));
        if (advisorySections.length) {
          reviewLines.push('', '### Advisory Notes (non-blocking)');
          for (const r of advisorySections) {
            reviewLines.push('', `#### ${r.lens}`, r.advisoryNotes);
          }
        }
        if (!blockingSections.length && !conflictSections.length && !blockedSections.length) {
          reviewLines.push('', 'No blocking P0/P1 findings.');
        }

        if (!reused) {
          const body = reviewLines.join('\n');
          const marker = `<!-- workloom:v2-review:${digest([headSha, baseSha, inputs, body])} -->`;
          const reviewKey = successorKey && `${successorKey}:decision-publication:review:${digest(marker)}`;
          if (reviewKey && !journal.read(`${reviewKey}:verified`)) await claimPublication(reviewKey);
          const postedReview = await observed('Independent review publication could not be verified', () => reality.postReviewIdempotent({
            pr: pr.number, headSha, marker, body, verify: true, signal: ctx.signal,
          }));
          reviewUrl = postedReview.url;
          reviewRef = publicationRef(postedReview, marker, body);
          await verifyPublication('review', reviewRef);
          if (reviewKey && !journal.read(`${reviewKey}:verified`)) verifyPublicationClaim(reviewKey, pr.number);
          const lenses = panel.results.map(({ findings: _findings, dispositions: _dispositions, observations: _observations,
            broaderImpact: _impact, ...result }) => ({
            ...result,
            blockingFindings: boundedText(result.blockingFindings, 600),
          }));
          const currentRound = { iter, headSha, candidate: reviewedCandidate, lenses };
          reviewHistory.push(currentRound);
          const receipt = { pr: pr.number, baseSha, headSha, inputs, mode: panelScope.mode,
            reason: panelScope.wideningReason, ...findings, publication: reviewRef, round: currentRound };
          if (item) {
            const sequence = itemEvidence.panels.at(-1).sequence;
            baseline = { sequence, ...receipt };
            await observed('Could not retain complete independent review', async () => claim(`review:${sequence}`, baseline));
            claim(`assessment:${sequence}`, { sequence, ...findings });
            refreshEvidence();
          } else {
            const key = `v2:run:${ctx.runId}:review:${iter}:${headSha}:${baseSha}`;
            if (journal && !journal.claim(key, receipt) && digest(journal.read(key)) !== digest(receipt)) {
              candidateHold('Legacy review receipt changed; reconcile the exact candidate.');
            }
            legacyReviews.push(receipt);
          }
        }
        lastCandidate = { ...lastCandidate, reviewUrl };
        reporter.logPhase('Review',
          blockingSections.length || conflictSections.length || blockedSections.length ? 'changes_requested' : 'passed',
          `${reused ? 'Reused verified' : 'Published'} ${item ? (baseline.mode + ' ') : ''}independent review${blockingSections.length
            ? ` with open P0/P1 findings from: ${blockingSections.map((r) => r.lens).join(', ')}` : ''}.`,
          { pr, headSha, links: [{ label: 'Review', url: reviewUrl }] });

        if (blockedSections.length) {
          return finish({
            status: 'blocked',
            issueUrl: issue.url,
            pr: pr.number,
            prUrl: pr.url,
            headSha,
            baseSha,
            planUrl,
            reviewUrl,
            iterations: iter,
            blocker: `Reviewer blocked delivery (${blockedSections.map((r) => r.lens).join(', ')}): ${blockedSections.map((r) => r.blockingFindings || r.summary).join(' | ')}`,
          });
        }
        if (blockingSections.length || conflictSections.length) {
          nextTask = 'fix-review';
          repairInputs = { baseSha, inputs };
          taskDetails = blockingSections
            .map((r) => `### ${r.lens} blocking findings\n${r.blockingFindings || r.summary}`)
            .join('\n\n');
          if (decisiveChecks.length) taskDetails += `\n\nDecisive checks for reopened invariants:\n${decisiveChecks.join('\n')}`;
          lastBlocker = `Independent review found unresolved P0/P1 issues (${blockingSections.map((r) => r.lens).join(', ')}).`;
          consumeIteration('review-blocking-findings');
          if (conflictSections.length) {
            const conflict = conflictSections.map((r) => r.conflictDetail).join(' | ');
            const assessment = await reassess(iter, `${taskDetails}\nReported conflict: ${conflict}`);
            if ((await verifiedInputs(inputs, 'Could not verify candidate after tradeoff reassessment')).baseMoved) {
              lastBlocker = 'Target base changed during reassessment; old decision evidence is historical.';
              nextTask = null;
              continue;
            }
            if (!assessment) candidateHold(`Cross-lens conflict reported but not independently substantiated: ${boundedText(conflict)}`);
            if (assessment.options) return finishDecision({ iter, kind: 'tradeoff', ...assessment,
              evidence: { phase: 'Review', review: reviewRef,
                detail: boundedText(`${assessment.detail}\n\n${taskDetails}`, 3_000), tradeoff: assessment.tradeoff },
              blocker: 'Independent reassessment found a product tradeoff.' });
            taskDetails += `\n\nIndependent reassessment: ${assessment.detail}`;
          }
          if (!budgetAt(iter).remaining) return exhaust(iter, { phase: 'Review', review: reviewRef,
            detail: boundedText(taskDetails, 3_000) });
          continue;
        }

        // 3g. Dedicated Prove phase (idempotent delivery proof comment)
        ctx.phase('Prove');
        const proveStart = now();
        const proofBody = [
          `## Delivery proof (Factory v2)`,
          '',
          `- **Candidate:** \`${headSha}\` against base \`${baseSha}\``,
          `- **Independent review:** ${reviewUrl}`,
          `- **Validation passed:** ${validation.passed.map((cmd) => `\`${cmd}\``).join(', ')}`,
          ...(advisorySections.length ? [`- **Non-blocking advisory notes:** ${advisorySections.length} lens(es) noted in review`] : []),
          '',
          `Note: Automated checks ran in the isolated task worktree on the exact pushed commit.`,
        ].join('\n');
        if ((await verifiedInputs(inputs, 'Could not verify live inputs before proof')).baseMoved) {
          lastBlocker = 'Target base changed before proof.';
          consumeIteration('base-moved-before-proof');
          continue;
        }
        const beforeProofFeedback = await checkDeliveryFeedback(inputs);
        if (beforeProofFeedback) {
          if (beforeProofFeedback.outcome) return beforeProofFeedback.outcome;
          continue;
        }
        if (decisionBoundary) {
          await verifyDecisionCandidate(priorDecision, { reality, scope, signal: ctx.signal });
          releaseDecisionBoundary();
        }
        const proofMarker = `<!-- workloom:v2-proof:${digest([headSha, baseSha, inputs, reviewRef, proofBody])} -->`;
        const proofKey = successorKey && `${successorKey}:decision-publication:proof:${digest(proofMarker)}`;
        if (proofKey && !journal.read(`${proofKey}:verified`)) await claimPublication(proofKey);
        const postedProof = await observed('Delivery proof publication could not be verified', () => reality.postCommentIdempotent({
          number: pr.number,
          marker: proofMarker,
          body: proofBody,
          verify: true,
          signal: ctx.signal,
        }));
        const proofRef = publicationRef(postedProof, proofMarker, proofBody);
        if (proofKey && !journal.read(`${proofKey}:verified`)) {
          await verifyPublication('proof', proofRef);
          verifyPublicationClaim(proofKey, pr.number);
        }
        proofUrl = postedProof.url;
        reporter.logPhase('Prove', 'passed', 'Published revision-bound delivery proof.', {
          pr,
          headSha,
          elapsedMs: now() - proveStart,
          links: [{ label: 'Proof', url: proofUrl }],
        });

        if (endpoint === 'draft') {
          if ((await verifiedInputs(inputs, 'Could not verify live inputs before draft completion', { verifyProof: proofRef })).baseMoved) {
            lastBlocker = 'Target base changed before draft completion.';
            consumeIteration('base-moved-before-draft');
            continue;
          }
          const draftFeedback = await checkDeliveryFeedback(inputs);
          if (draftFeedback) {
            if (draftFeedback.outcome) return draftFeedback.outcome;
            continue;
          }
          return finish({
            status: 'verified-draft',
            issueUrl: issue.url,
            pr: pr.number,
            prUrl: pr.url,
            headSha,
            baseSha,
            planUrl,
            reviewUrl,
            proofUrl,
            iterations: iter,
          });
        }

        // 4. Dedicated Deliver phase: CI check & self-healing, base freshness, ready/merge gates
        ctx.phase('Deliver');
        const deliverStart = now();
        let ci = await reality.inspectCi({ headSha, signal: ctx.signal });
        let ciPauseCount = 0;
        while (ci.status === 'pending') {
          for (let poll = 0; ci.status === 'pending' && poll < ciMaxPolls; poll++) {
            reporter.logPhase('Deliver', 'pending', `Waiting for CI checks on ${prCommit(pr.number, headSha)} (${poll + 1}/${ciMaxPolls}).`, {
              pr,
              headSha,
              record: false,
            });
            await sleep(ciPollMs, ctx.signal);
            ci = await reality.inspectCi({ headSha, signal: ctx.signal });
          }
          if (ci.status !== 'pending') break;
          if (typeof ctx.pause === 'function' && ciPauseCount < maxCiPauses) {
            ciPauseCount++;
            reporter.logPhase('Deliver', 'paused', `Pausing (${ciPauseCount}/${maxCiPauses}) while CI checks remain pending on ${prCommit(pr.number, headSha)}.`, {
              pr,
              headSha,
            });
            await ctx.pause(`pending-ci:${headSha.slice(0, 12)}:pause-${ciPauseCount}`);
            if ((await verifiedInputs(inputs, 'Could not verify live inputs after CI pause', { verifyProof: proofRef })).baseMoved) {
              lastBlocker = 'Target base changed during CI pause.';
              consumeIteration('base-moved-during-ci-pause');
              continue converge;
            }
            ci = await reality.inspectCi({ headSha, signal: ctx.signal });
          } else {
            break;
          }
        }
        if ((await verifiedInputs(inputs, 'Could not verify live inputs after CI checks', { verifyProof: proofRef })).baseMoved) {
          lastBlocker = 'Target base changed during CI.';
          consumeIteration('base-moved-ci');
          continue;
        }
        if (ci.status === 'failed') {
          const failedNames = ci.failedChecks.map((c) => `${c.name} (${c.conclusion})`).join(', ');
          reporter.logPhase('Deliver', 'failed', `CI failed (${failedNames}). Routing to Address.`, { pr, headSha });
          nextTask = 'fix-ci';
          taskDetails = `Failed CI checks: ${failedNames}\n\n${ci.logTail}`;
          lastBlocker = `CI failed (${ci.failedChecks.map((c) => c.name).join(', ')}).`;
          consumeIteration('ci-failed');
          if (!budgetAt(iter).remaining) return exhaust(iter, { phase: 'Deliver', review: reviewRef,
            detail: boundedText(taskDetails, 2_500) });
          continue;
        }
        if (ci.status === 'pending') {
          return finish({
            status: 'pending-ci',
            issueUrl: issue.url,
            pr: pr.number,
            prUrl: pr.url,
            headSha,
            baseSha,
            planUrl,
            reviewUrl,
            proofUrl,
            iterations: iter,
            blocker: `CI checks are still pending on ${headSha.slice(0, 12)} after ${ciMaxPolls} checks. Start a follow-up run once CI settles.`,
          });
        }

        if (endpoint === 'ready') {
          const readyFeedback = await checkDeliveryFeedback(inputs);
          if (readyFeedback) {
            if (readyFeedback.outcome) return readyFeedback.outcome;
            continue;
          }
          await reality.markReady({ pr: pr.number, nodeId: pr.nodeId, headSha, base: scope.base, baseSha, signal: ctx.signal });
          reporter.logPhase('Deliver', 'passed', `Marked PR #${pr.number} ready for review.`, {
            pr,
            headSha,
            elapsedMs: now() - deliverStart,
            links: [{ label: `PR #${pr.number}`, url: pr.url }],
          });
          return finish({
            status: 'verified-ready',
            issueUrl: issue.url,
            pr: pr.number,
            prUrl: pr.url,
            headSha,
            baseSha,
            planUrl,
            reviewUrl,
            proofUrl,
            iterations: iter,
          });
        }

        // endpoint === 'merge'
        const gate = await reality.evaluateMergeGate({
          worktree: scope.worktree,
          base: scope.base,
          baseSha,
          headSha,
          pr: pr.number,
          issue: issue.number,
          reviewUrl,
          hasMergeConsent,
          signal: ctx.signal,
        });
        if (gate.baseMoved) {
          reporter.logPhase('Deliver', 'pending', `Base moved to ${baseCommit(gate.liveBase)} at merge gate; syncing and re-verifying.`, { pr, headSha });
          lastBlocker = gate.reason;
          consumeIteration('base-moved-merge-gate');
          continue;
        }
        if (!gate.eligible) {
          reporter.logPhase('Deliver', 'blocked', gate.reason, { pr, headSha, elapsedMs: now() - deliverStart });
          return finish({
            status: 'blocked',
            issueUrl: issue.url,
            pr: pr.number,
            prUrl: pr.url,
            headSha,
            baseSha,
            planUrl,
            reviewUrl,
            proofUrl,
            iterations: iter,
            blocker: gate.reason,
          });
        }

        if ((await verifiedInputs(inputs, 'Could not verify live inputs before readying for merge', { verifyProof: proofRef })).baseMoved) {
          lastBlocker = 'Target base changed before readying for merge.';
          consumeIteration('base-moved-before-ready');
          continue;
        }
        const preReadyFeedback = await checkDeliveryFeedback(inputs);
        if (preReadyFeedback) {
          if (preReadyFeedback.outcome) return preReadyFeedback.outcome;
          continue;
        }
        await reality.markReady({ pr: pr.number, nodeId: pr.nodeId, headSha, base: scope.base, baseSha, signal: ctx.signal });
        if ((await verifiedInputs(inputs, 'Could not verify live inputs immediately before merge', { verifyProof: proofRef })).baseMoved) {
          lastBlocker = 'Target base changed before merge.';
          consumeIteration('base-moved-before-merge');
          continue;
        }
        const mergeFeedback = await checkDeliveryFeedback(inputs);
        if (mergeFeedback) {
          if (mergeFeedback.outcome) return mergeFeedback.outcome;
          continue;
        }
        const mergeOutcome = await reality.squashMerge({
          pr: pr.number,
          headSha,
          base: scope.base,
          baseSha,
          issue: issue.number,
          title: pr.title,
          signal: ctx.signal,
        });
        if (mergeOutcome.baseMoved) {
          reporter.logPhase('Deliver', 'pending', `Base moved to ${baseCommit(mergeOutcome.liveBase)} right before merge; syncing and re-verifying.`, { pr, headSha });
          lastBlocker = `Base ${scope.base} moved before merge submission.`;
          consumeIteration('base-moved-pre-merge');
          continue;
        }
        const mergeRepository = targetRepository(mergeOutcome.baseRepoFullName);
        reporter.logPhase('Deliver', 'passed', `Merged PR #${pr.number} as ${reporter.formatCommit(mergeOutcome.mergeCommitSha, mergeRepository)}.`, {
          pr,
          headSha,
          elapsedMs: now() - deliverStart,
          links: [{ label: `PR #${pr.number}`, url: pr.url }],
        });
        return finish({
          status: 'merged',
          issueUrl: issue.url,
          pr: pr.number,
          prUrl: pr.url,
          headSha,
          baseSha,
          mergeCommit: mergeOutcome.mergeCommitSha,
          issueClosed: mergeOutcome.issueClosed,
          planUrl,
          reviewUrl,
          proofUrl,
          iterations: iter,
        }, mergeRepository);
      }

      if (!item && nextTask && isCleanCheckout(await readCheckout(baseSha))) {
        return exhaust(transitionLimit, { phase: 'Address', taskKind: nextTask, detail: boundedText(taskDetails || lastBlocker, 2_500) });
      }
      return finish({
        status: 'blocked',
        issueUrl: issue.url,
        pr: pr?.number ?? null,
        prUrl: pr?.url ?? null,
        headSha,
        baseSha,
        planUrl,
        reviewUrl,
        proofUrl,
        iterations: transitionLimit,
        blocker: `Did not converge within ${transitionLimit} ${item ? 'candidate transitions' : 'self-healing iterations'}. Last issue: ${lastBlocker || 'unresolved work'}`,
      });
      }
    },
  };
}
