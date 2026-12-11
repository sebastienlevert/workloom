import assert from 'node:assert/strict';
import {
  addressPrompt,
  addressSchema,
  builderPrompt,
  builderSchema,
  plannerPrompt,
  plannerSchema,
  reviewPrompt,
  reviewerSchema,
  reviewReadSchema,
  sectionReviewerSchema,
} from './prompts.mjs';
import { createV2Reporter } from './progress.mjs';
import { createReality } from './reality.mjs';
import { sanitizeText } from './sanitize.mjs';
import { digest, journalRecordFits } from '../journal.mjs';
import { githubRoot } from '../../../../skills/setup-repo/scripts/github-target.mjs';
import {
  assessFindings, boundedText, byteHash, completeDiff, issueAcceptance, itemProgress, patchManifest,
  readItemEvidence, retainedReviewChain, reviewChunks, reviewCoverage, reviewDiffProblem, reviewDispatchBinding, reviewLimits, sectionReceiptKey,
  touchesBroadContract,
} from './evidence.mjs';

export const workflowV2Name = 'workloom-factory-v2';

const defaultLenses = ['architecture', 'engineering', 'security'];
const maxTransitions = 64;
class CandidateHold extends Error {}
function checkoutFingerprint(wt) {
  const state = [wt.headSha, wt.dirtyFiles, wt.conflictFiles, wt.mergeHead ?? null];
  if (wt.dirtyFiles.length) {
    if (!wt.dirtyFingerprint) throw new CandidateHold('Dirty checkout contents could not be verified.');
    state.push(wt.dirtyFingerprint);
  }
  return digest(state);
}
const isCleanCheckout = (wt) => !wt.dirtyFiles.length && !wt.conflictFiles.length && !wt.mergeHead;
const sameLenses = (a, b) => a.length === b.length && a.every((lens, i) => lens === b[i]);
const isReviewHold = ({ verdict }) => verdict === 'blocked' || verdict === 'conflict';
const exactRange = (diff, fromSha, headSha) => diff.fromSha === fromSha && diff.headSha === headSha &&
  Number.isSafeInteger(diff.bytes) && diff.bytes >= 0 && /^[a-f0-9]{64}$/.test(diff.hash ?? '');

function reviewHold(panel, bytes, limit, missing) {
  return new CandidateHold(`Complete ${panel.mode} patch review held (from ${panel.fromSha}, head ${panel.headSha}, base ${panel.baseSha}; ${bytes} measured patch bytes): missing ${missing}; limit: ${limit}. Split the change or arrange a complete independent review within the evidence limits, then retry.`);
}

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

async function callReadOnlyAgent(ctx, labelBase, prompt, options, maxRetries = 2, beforeAttempt) {
  let lastError;
  for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
    ctx.signal?.throwIfAborted();
    beforeAttempt?.();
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

async function reviewEvidence({ ctx, label, panel, diff, lens, render, modelOpts, readInventory, readContext, store, charge, outstanding }) {
  const stop = (limit, detail) => { throw reviewHold(panel, diff.bytes, limit, `${lens} ${detail}`); };
  const call = (step, prompt, schema, limit) => {
    if (Buffer.byteLength(prompt) > limit) stop(`${limit} prompt bytes`, `${step} (joint evidence does not fit)`);
    return callReadOnlyAgent(ctx, `${label}${step}`, prompt, { schema, ...modelOpts }, 2, () => {
      if (!charge()) stop(`${reviewLimits.calls} panel calls including retries`, step);
    });
  };
  async function addContext(context, requests) {
    let added = false;
    for (const request of requests) {
      const revision = new Map([['from', panel.fromSha], ['head', panel.headSha], ['base', panel.baseSha]]).get(request?.revision);
      const { path, start, end } = request ?? {};
      if (!revision || typeof path !== 'string' || Buffer.byteLength(path) > 1024 ||
          !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start ||
          end - start >= reviewLimits.contextLines) stop(`valid pinned path and at most ${reviewLimits.contextLines} lines per range`, 'source request');
      const key = JSON.stringify([revision, path, start, end]);
      if (context.has(key)) continue;
      if (context.size >= reviewLimits.contextRanges) stop(`${reviewLimits.contextRanges} pinned ranges per verdict`, 'source request');
      let result;
      try { result = await readContext({ revision, path, start, end }); }
      catch (error) {
        if (isHardAbort(error) || ctx.signal?.aborted) throw error;
        stop(`pinned UTF-8 blob (${reviewLimits.blobBytes} bytes) and range (${reviewLimits.contextBytes} bytes)`,
          `unavailable ${request.revision}:${boundedText(path, 120)}:${start}-${end}: ${boundedText(error.message, 220)}`);
      }
      if (result?.revision !== revision || result.path !== path || result.start !== start || result.end !== end ||
          !/^[a-f0-9]{64}$/.test(result.blobHash ?? '') || typeof result.text !== 'string' ||
          Buffer.byteLength(result.text) > reviewLimits.contextBytes) {
        stop('matching pinned source evidence', 'mismatched revision or range');
      }
      context.set(key, result);
      added = true;
    }
    return added;
  }
  const initialContext = new Map();
  let inventory;
  let requestedPatch = false;
  for (let attempt = 0; !inventory || !requestedPatch; attempt++) {
    if (attempt > reviewLimits.comparisons) stop('bounded read requests', 'inventory or exact patch request');
    const prompt = attempt ? render({ read: true, files: inventory && diff.files, context: [...initialContext.values()] }) : render();
    const request = await call(`:evidence-${attempt}`, prompt, reviewReadSchema, reviewLimits.promptBytes);
    if (typeof request?.requestInventory !== 'boolean' || typeof request.requestPatch !== 'boolean' ||
        !Array.isArray(request.contextRanges) || request.contextRanges.length > reviewLimits.contextRanges) {
      stop('structured read-only evidence support', 'inventory/patch request; configure a reviewer that supports read requests and retry');
    }
    let added = false;
    if (request.requestInventory && !inventory) {
      inventory = await readInventory();
      if (inventory?.filesHash !== panel.manifest.filesHash || !/^[a-f0-9]{64}$/.test(inventory?.discoveryHash ?? '')) {
        stop('complete GitHub discovery and exact Git inventory', 'verified inventory; restore the evidence reader and retry');
      }
      added = true;
    }
    if (request.requestPatch && !requestedPatch) {
      requestedPatch = true;
      added = true;
    }
    if (!await addContext(initialContext, request.contextRanges) && !added) {
      stop('observed reads of both inventory and exact patch', 'read request did not advance coverage');
    }
  }
  const observations = [];
  const newFindings = new Map();
  let held;
  const broader = new Set();
  const chunks = reviewChunks(diff);
  const { sectioned } = panel.manifest;
  for (const [index, section] of (sectioned ? [...chunks, null] : [chunks[0] ?? null]).entries()) {
    const final = !sectioned || !section;
    const id = final ? 'final' : section.id;
    const scope = final ? 'final verdict' : `section ${id}/${chunks.length}`;
    const hold = (limit, detail) => stop(limit, `${scope}${detail ? ` (${detail})` : ''}`);
    const related = new Map();
    const context = index === 0 ? initialContext : new Map();
    for (let comparison = 0; ; comparison++) {
      const currentFindings = [...new Map([...outstanding.map((finding) => [finding.id, finding]), ...newFindings]).values()];
      if (Buffer.byteLength(JSON.stringify(currentFindings)) > reviewLimits.findingBytes) {
        hold(`${reviewLimits.findingBytes} retained finding bytes`);
      }
      const prompt = render({ panel, files: diff.files, section, observations,
        related: [...related.values()], context: [...context.values()] }, currentFindings);
      const step = sectioned ? `:section-${id}:read-${comparison}` : comparison ? `:read-${comparison}` : '';
      const raw = await call(step, prompt, sectionReviewerSchema, sectioned ? reviewLimits.promptBytes : reviewLimits.inlinePromptBytes);
      const verdict = boundCandidateResult(raw, normalizeReviewResult(raw?.verdict === 'changes_requested' && raw?.findings?.length
        ? { ...raw, blockingFindings: raw.findings.join('\n') } : raw));
      if (verdict?.verdict === 'changes_requested') {
        let receipt;
        try {
          const observed = assessFindings([{ ...verdict, lens, dispositions: [] }], []).outstanding;
          receipt = { outstanding: observed };
        } catch (error) {
          receipt = { blocker: reviewHold(panel, diff.bytes, `${reviewLimits.findingBytes} retained finding bytes`,
            `${lens} ${scope}: could not retain open review findings: ${boundedText(error.message, 240)}`).message };
        }
        const key = `section-findings:${panel.sequence}:${lens}:${id}:${comparison}`;
        if (receipt.outstanding) receipt.outstanding = receipt.outstanding.filter((finding) => !newFindings.has(finding.id));
        if (receipt.blocker || receipt.outstanding.length) store(key, receipt);
        if (receipt.blocker) throw new CandidateHold(receipt.blocker);
        for (const finding of receipt.outstanding) newFindings.set(finding.id, finding);
      }
      if (!verdict || verdict.__failed || !raw.summary.trim() ||
          !Array.isArray(raw.relatedSections) || !Array.isArray(raw.contextRanges) ||
          !raw.dispositions.every((d) => typeof d?.id === 'string' && ['verified-resolved', 'open'].includes(d.status) &&
            typeof d.evidence === 'string') || Buffer.byteLength(JSON.stringify(raw.dispositions)) > reviewLimits.findingBytes) {
        hold('one usable result per lens and section (up to 3 attempts)', 'missing or malformed usable verdict');
      }
      if (verdict.broaderImpact) broader.add(verdict.broaderImpact);
      if (!raw.relatedSections.length && !raw.contextRanges.length) {
        if (!section && !related.size && !context.size && raw.dispositions.some(({ id, status }) =>
          status === 'verified-resolved' && outstanding.some((finding) => finding.id === id && finding.lens === lens))) {
          hold('final disposition backed by actual revision-pinned evidence', 'no section or source range read');
        }
        store(sectionReceiptKey(panel.sequence, lens, id), {
          binding: reviewDispatchBinding(panel, lens, section ? panel.manifest.sections[section.id - 1] : null),
          filesHash: digest(diff.files), discoveryHash: inventory.discoveryHash,
          patchHash: section ? byteHash(Buffer.from(section.text)) : diff.bytes === 0 ? byteHash(Buffer.alloc(0)) : null,
          promptHash: byteHash(Buffer.from(prompt)), resultHash: digest(verdict),
        });
        if (!final) {
          observations.push({ id, verdict: verdict.verdict, summary: verdict.summary, advisoryNotes: verdict.advisoryNotes,
            broaderImpact: verdict.broaderImpact });
          if (isReviewHold(verdict)) held ??= verdict;
          break;
        }
        return { result: { ...(held ?? verdict), broaderImpact: boundedText([...broader].join('; '), 500) },
          newFindings: [...newFindings.values()] };
      }
      if (comparison >= reviewLimits.comparisons) hold(`${reviewLimits.comparisons} comparison reads per verdict`);
      if (raw.relatedSections.length > reviewLimits.related || raw.contextRanges.length > reviewLimits.contextRanges) {
        hold(`${reviewLimits.related} related sections and ${reviewLimits.contextRanges} pinned ranges per verdict`);
      }
      let added = false;
      for (const next of raw.relatedSections) {
        if (!Number.isSafeInteger(next) || !chunks[next - 1]) hold('only inventoried sections can be read', `unknown section ${boundedText(next, 40)}`);
        if (next !== section?.id && !related.has(next)) {
          related.set(next, chunks[next - 1]);
          added = true;
        }
      }
      if (related.size > reviewLimits.related) hold(`${reviewLimits.related} related sections per verdict`);
      if (!await addContext(context, raw.contextRanges) && !added) {
        hold('one usable verdict after receiving requested evidence', 'repeated comparison without progress');
      }
    }
  }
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

/**
 * Detects a genuine cross-lens oscillation cycle (A -> B -> A) across review history:
 * a lens blocking in the current round previously blocked, became clean in an intervening
 * round while another lens blocked, and now re-blocked as that intervening lens became clean,
 * with overlapping delta files between rounds.
 */
export function detectOscillation(history) {
  if (!Array.isArray(history) || history.length < 3) return null;
  const currRound = history.at(-1);
  const prevRound = history.at(-2);
  const currBlocking = new Set(currRound.lenses.filter((l) => l.verdict === 'changes_requested').map((l) => l.lens));
  const prevBlocking = new Set(prevRound.lenses.filter((l) => l.verdict === 'changes_requested').map((l) => l.lens));
  if (!currBlocking.size || !prevBlocking.size) return null;

  const newlyBlocking = [...currBlocking].filter((lens) => !prevBlocking.has(lens));
  const newlyClean = [...prevBlocking].filter((lens) => !currBlocking.has(lens));
  if (!newlyBlocking.length || !newlyClean.length) return null;

  // Require an earlier round where at least one newlyBlocking lens had previously blocked
  // while at least one newlyClean lens was clean (proving a true A -> B -> A reversal cycle).
  const priorCycles = history.slice(0, -2);
  const cycledLens = newlyBlocking.find((lens) =>
    priorCycles.some((earlier) => {
      const earlierBlocking = new Set(earlier.lenses.filter((l) => l.verdict === 'changes_requested').map((l) => l.lens));
      return earlierBlocking.has(lens) && newlyClean.some((other) => !earlierBlocking.has(other));
    })
  );
  if (!cycledLens) return null;

  const prevDelta = new Set(prevRound.deltaFiles ?? prevRound.files ?? []);
  const currDelta = currRound.deltaFiles ?? currRound.files ?? [];
  const overlap = prevDelta.size && currDelta.length
    ? currDelta.filter((f) => prevDelta.has(f))
    : [];
  if (prevDelta.size && currDelta.length && !overlap.length) return null;

  const prevDetails = prevRound.lenses
    .filter((l) => newlyClean.includes(l.lens))
    .map((l) => `${l.lens} (round ${prevRound.iter}): ${l.summary}`)
    .join('; ');
  const currDetails = currRound.lenses
    .filter((l) => newlyBlocking.includes(l.lens))
    .map((l) => `${l.lens} (round ${currRound.iter}): ${l.summary}`)
    .join('; ');

  return {
    cycledLens,
    newlyBlocking,
    newlyClean,
    overlap,
    reason:
      `Cross-lens review oscillation detected on ${overlap.length ? overlap.join(', ') : 'the same PR'}: ` +
      `fixing [${prevDetails}] re-triggered opposing findings from [${currDetails}]. ` +
      `Decide which constraint takes precedence before continuing.`,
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
      description: 'Self-healing autonomous Factory v2 workflow with granular configurable phases (Discover, Plan, Build, Test, Review, Address, Prove, Deliver), reusable multi-lens Review, anti-oscillation convergence, and rich host-session logging.',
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
      const ownsPr = (live) => live?.baseRef === scope.base && live.headRef === scope.branch &&
        live.headRepoFullName?.toLowerCase() === scope.repository.toLowerCase() &&
        live.baseRepoFullName?.toLowerCase() === scope.repository.toLowerCase();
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
        if (!item && !(error instanceof CandidateHold)) throw error;
        return finish({ ...lastCandidate, status: 'blocked', blocker: error.message ?? String(error) });
      });

      async function execute() {
      if (item) {
        const reserveKey = item.key.replace(/:item-(\d+)$/, ':attempt-$1:reserve');
        const admission = journal.read(reserveKey);
        assert(admission?.repairItem?.key === item.key && admission.repairItem.maximum === item.maximum &&
          ['repository', 'issue', 'host', 'actor', 'authorityRef', 'branch', 'worktree', 'base', 'backend']
            .every((key) => admission.scope[key] === scope[key]), 'Original repair admission or owner could not be verified.');
        const currentKey = reserveKey.replace(/:attempt-\d+:reserve$/, `:attempt-${item.attempt}:reserve`);
        const current = journal.read(currentKey);
        const native = journal.read(currentKey.replace(/:reserve$/, ':native'));
        assert(current && digest(current.scope) === digest(scope) && digest(current.repairItem) === digest(item) &&
          (!native || native.runId === ctx.runId), 'Current attempt does not match its reservation or native receipt.');
        refreshEvidence();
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
      const ensureAcceptance = async () => {
        const current = await reality.readIssue(scope.issue, ctx.signal);
        if (current.state !== 'open' || issueAcceptance(current, scope.issue) !== acceptance) {
          throw new CandidateHold(`Original issue #${scope.issue} state or acceptance changed; reconcile the authorized scope before proceeding.`);
        }
      };
      const readInputs = async () => {
        const policy = await reality.readReviewPolicy({ base: scope.base, endpoint });
        if (typeof policy !== 'string' || !policy) throw new CandidateHold('Applicable review policy could not be read.');
        const implementationPlan = item ? journal.read(`${item.key}:accepted-plan`)?.plan ?? '' : '';
        const inputs = digest({
          acceptance,
          lenses: reviewLenses,
          review: phaseCfg('review'),
          implementationPlan,
          policy,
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
      const syncCheckout = (expected) => reality.syncBase({ ...checkout, base: scope.base, expectedHead: expected?.headSha });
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
          if (!ownsPr(live) || live.state !== 'merged' || live.headSha !== existingPr.headSha || !live.mergeCommitSha ||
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
          if (!ownsPr(live) || live.state !== 'open' || live.headSha !== existingPr.headSha) {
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

      if (itemEvidence?.writes.length) {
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
      async function runReviewPanel({ subject, labelPrefix, plan, prObj, headSha, baseSha, diff, lenses, history, reviewScope, dispatch }) {
        ctx.phase('Review');
        const cfg = phaseCfg('review');
        const started = now();
        reporter.logPhase(
          subject === 'plan' ? 'Review (plan)' : 'Review',
          'started',
          `Launching ${lenses.length} independent lens(es): ${lenses.join(', ')}.`,
          { pr: prObj, headSha, model: cfg.model, reasoningEffort: cfg.reasoningEffort, record: false }
        );

        const receipts = new Map();
        const observedFindings = new Map(reviewScope?.outstanding?.map((finding) => [finding.id, finding]));
        let findingHold;
        const store = (key, value) => {
          if (findingHold) throw findingHold;
          if (key.startsWith('section-findings:')) {
            for (const finding of value.outstanding ?? []) observedFindings.set(finding.id, finding);
            if (Buffer.byteLength(JSON.stringify([...observedFindings.values()])) > reviewLimits.findingBytes) {
              findingHold = reviewHold(dispatch, diff.bytes, `${reviewLimits.findingBytes} retained finding bytes`, 'complete open finding ledger');
              value = { blocker: findingHold.message };
            } else if (value.blocker) {
              findingHold = new CandidateHold(value.blocker);
            }
          }
          if (item) claim(key, value);
          receipts.set(key, value);
          if (findingHold) throw findingHold;
        };
        let calls = 0;
        let inventoryRead;
        const readInventory = () => inventoryRead ??= Promise.resolve().then(() => {
          if (typeof reality.readReviewInventory !== 'function') {
            throw new CandidateHold('Candidate evidence reader unavailable; restore the host-qualified GitHub file reader and retry.');
          }
          return reality.readReviewInventory({ pr: prObj.number, base: scope.base, baseSha,
            headSha, mode: dispatch.mode, files: diff.files, signal: ctx.signal });
        });
        const rawResults = await ctx.parallel(
          lenses.map((lens) => async () => {
            const lensStart = now();
            const label = `${labelPrefix}:${lens}`;
            const render = (sectionReview, outstanding = reviewScope?.outstanding) => reviewPrompt({
              subject,
              lens,
              issue,
              repository: scope.repository,
              plan,
              prUrl: dispatch?.prUrl,
              headSha,
              base: scope.base,
              baseSha,
              fromSha: dispatch?.fromSha,
              worktree: scope.worktree,
              reviewHistory: history,
              guidance: cfg.guidance,
              ...reviewScope,
              outstanding,
              sectionReview,
            });
            let normalized;
            let newFindings = [];
            if (dispatch) {
              try {
                ({ result: normalized, newFindings } = await reviewEvidence({
                  ctx, label, panel: dispatch, diff, lens, render, modelOpts: cfg.modelOpts, store, readInventory,
                  charge: () => {
                    if (findingHold) throw findingHold;
                    return ++calls <= reviewLimits.calls;
                  }, outstanding: reviewScope.outstanding,
                  readContext: (request) => reality.readReviewContext({ worktree: scope.worktree, ...request, signal: ctx.signal }),
                }));
              } catch (error) {
                if (isHardAbort(error) || ctx.signal?.aborted) throw error;
                return { hold: error instanceof CandidateHold ? error.message
                  : reviewHold(dispatch, diff.bytes, 'complete verified evidence reads and final receipts',
                    `${lens} lens: ${boundedText(error.message, 240)}`).message };
              }
            } else {
              normalized = normalizeReviewResult(await callReadOnlyAgent(ctx, label, render(),
                { schema: reviewerSchema, ...cfg.modelOpts }));
            }
            if (normalized && !normalized.__failed) {
              reporter.logPhase(
                subject === 'plan' ? `Review (plan: ${lens})` : `Review (${lens})`,
                normalized.verdict === 'clean' ? 'passed' : normalized.verdict,
                normalized.summary,
                { pr: prObj, headSha, model: cfg.model, reasoningEffort: cfg.reasoningEffort, elapsedMs: now() - lensStart }
              );
            }
            return { normalized, newFindings };
          })
        );

        const hold = rawResults.find((result) => result?.hold);
        const missingLens = lenses.find((_, i) => !rawResults[i]?.normalized || rawResults[i].normalized.__failed);
        if (dispatch?.manifest && missingLens && !hold) {
          throw reviewHold(dispatch, diff.bytes, 'complete verified section and final receipts', `${missingLens} lens`);
        }
        const coverage = dispatch?.manifest && reviewCoverage(dispatch, (key) => item
          ? journal.read(`${item.key}:${key}`) : receipts.get(key));
        if (dispatch?.manifest && !coverage && !hold) {
          throw reviewHold(dispatch, diff.bytes, 'matching controller-recorded receipts', 'lens/section coverage');
        }
        return {
          ok: !missingLens,
          missingLens,
          hold: hold?.hold,
          coverage,
          newFindings: rawResults.flatMap((result) => result?.newFindings ?? []),
          elapsedMs: now() - started,
          results: lenses.flatMap((lens, i) => {
            const result = rawResults[i]?.normalized;
            return result && !result.__failed ? [{ lens, ...result }] : [];
          }),
        };
      }

      // 2. Plan & Reusable Plan Review (durable via ctx.step; skipped on resume if PR already exists with commits)
      let acceptedPlan = '';
      let planUrl = null;

      const savedPlan = item && journal.read(`${item.key}:accepted-plan`);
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
        }

        if (!item && publishPlan) {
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
      if (item && publishPlan && acceptedPlan) {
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
      const handledFeedbackIds = new Set();
      let baseline = itemEvidence?.reviews.at(-1);
      let legacyOutstanding = [];
      let repairInputs;
      const candidateHold = (blocker) => {
        throw new CandidateHold(blocker);
      };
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
            live.baseRef !== scope.base || item && !ownsPr(live)) {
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
      const matchesReviewPatch = async (dispatch) => {
        const measured = await reality.readDiff({
          worktree: scope.worktree, baseSha: dispatch.fromSha, headSha: dispatch.headSha,
          maxBytes: dispatch.mode === 'full' ? reviewLimits.fullInline : reviewLimits.deltaInline, signal: ctx.signal,
        });
        return completeDiff(measured) && exactRange(measured, dispatch.fromSha, dispatch.headSha) &&
          measured.hash === dispatch.patchHash &&
          digest(patchManifest(measured)) === digest(dispatch.manifest);
      };

      if (priorIters >= maxIterations) {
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

      const logIntegratedBase = () => reporter.logPhase('Address (sync)', 'passed',
        `Merged latest ${scope.base} (${baseCommit(baseSha)}) cleanly into ${scope.branch}.`, { pr, headSha });
      const transitionLimit = item ? maxTransitions : maxIterations;
      converge: for (let iter = priorIters + 1; iter <= transitionLimit; iter++) {
        ctx.signal?.throwIfAborted();
        const consumeIteration = (reason) => { if (!item) recordIterationConsumed(journal, ctx.runId, iter, headSha, reason); };
        reporter.logPhase(
          'Iteration',
          'started',
          item ? `Transition ${iter}/${transitionLimit} (${nextTask ?? 'evaluate'}); ${itemProgress(itemEvidence, item.maximum).repairs.remaining} repair(s) remaining.`
            : `Iteration ${iter}/${maxIterations} (${nextTask ?? 'evaluate'}).`,
          { pr, headSha, record: false }
        );

        // 3a. Inspect live PR comments against remote PR head BEFORE local syncBase advances HEAD
        if (!nextTask && pr && typeof reality.readPrFeedback === 'function') {
          const remotePrHead = pr.headSha ?? headSha;
          const feedback = await reality.readPrFeedback({ pr: pr.number, headSha: remotePrHead, signal: ctx.signal });
          const freshFeedback = feedback.filter((item) => !handledFeedbackIds.has(item.id));
          if (freshFeedback.length) {
            for (const item of freshFeedback) handledFeedbackIds.add(item.id);
            nextTask = 'fix-comments';
            taskDetails = freshFeedback
              .map((c) => `- **${c.author}**${c.path ? ` (${c.path}${c.line ? `:${c.line}` : ''})` : ''}: ${c.body}`)
              .join('\n');
          }
        }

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
          } else if (wt.commitsAhead === 0) {
            nextTask = 'implement';
          }
        }

        if (nextTask) {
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
                details: taskDetails,
                reviewHistory,
                guidance: cfg.guidance,
              }),
              { label, schema: addressSchema, ...cfg.modelOpts }
            );
          let workerResult;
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
              candidateHold(`Repair budget exhausted (${repairs.consumed}/${repairs.maximum}); no corrective write dispatched. ${lastBlocker || taskDetails}`);
            }
            if (pr) {
              const live = await reality.readPr(pr.number, ctx.signal);
              if (live?.state !== 'open' || live.headSha !== pr.headSha || !ownsPr(live)) {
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
            workerResult = await dispatch();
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
            reporter.logPhase(phaseName, 'blocked', conflictReason, { pr, headSha, model: cfg.model, reasoningEffort: cfg.reasoningEffort, elapsedMs: workElapsed });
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
              blocker: `Cross-lens conflict reported during ${nextTask}: ${conflictReason}`,
            });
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
            continue;
          }
          validation = postMergeVal;
        }

        // 3e. Push branch and ensure draft PR idempotently
        if (item) {
          await observed('Could not verify authorized inputs before publication', () => readInputs());
          const current = await reality.worktreeState({ worktree: scope.worktree, baseSha, signal: ctx.signal });
          if (!isCleanCheckout(current) || current.headSha !== headSha || current.branch !== scope.branch) {
            candidateHold('Checkout changed or became dirty after validation.');
          }
          if (pr) {
            const live = await reality.readPr(pr.number, ctx.signal);
            if (!ownsPr(live) || live.state !== 'open' || live.headSha !== pr.headSha) {
              candidateHold('Published candidate changed before pushing the validated revision.');
            }
          }
        }
        const pushedHead = await reality.pushBranch({ ...checkout, expectedHead: item ? headSha : undefined });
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
        pr = await reality.ensureDraftPr({
          branch: scope.branch,
          base: scope.base,
          issue: issue.number,
          title: prTitle,
          body: prBody,
          signal: ctx.signal,
        });
        const livePr = await reality.readPr(pr.number, ctx.signal);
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
        const reviewIntentPrefix = item && `review-intent:${digest([pr.number, headSha, baseSha, inputs])}:`;
        if (item) {
          for (const key of journal.keysWithPrefix(`${item.key}:${reviewIntentPrefix}`)) {
            if (key.endsWith(':published') || journal.read(`${key}:published`)) continue;
            const intent = journal.read(key);
            if (!/^<!-- workloom:v2-review:[a-f0-9]{64} -->$/.test(intent?.marker ?? '') ||
                !/^[a-f0-9]{64}$/.test(intent?.bodyHash ?? '')) {
              candidateHold('An earlier review publication intent is invalid; no review write was replayed.');
            }
            const ref = await observed('Could not reconcile an earlier review publication', () => reality.findPublishedReview({
              pr: pr.number, headSha, marker: intent.marker, bodyHash: intent.bodyHash, signal: ctx.signal,
            }));
            if (!ref) candidateHold('An earlier review publication on this candidate is unverified; no review write was replayed.');
            await verifyPublication('review', ref);
            claim(`${key.slice(item.key.length + 1)}:published`, ref);
          }
        }
        let panelScope;
        let diff;
        let panel;
        let reused = false;
        let wideningReason = 'initial authored candidate';
        const savedPanel = itemEvidence?.panels.at(-1);
        const prUrl = `${githubRoot(scope)}/pull/${pr.number}`;
        const savedCoverage = savedPanel
          ? reviewCoverage(savedPanel, (key) => journal.read(`${item.key}:${key}`)) : null;
        const sameReviewInputs = savedPanel && baseline?.inputs === inputs && baseline.baseSha === baseSha &&
          baseline.sequence === savedPanel.sequence && savedPanel.inputs === inputs &&
          savedPanel.prUrl === prUrl && savedPanel.headSha === baseline.headSha && savedPanel.baseSha === baseline.baseSha &&
          savedPanel.mode === baseline.mode && sameLenses(savedPanel.lenses ?? [], reviewLenses) &&
          typeof savedPanel.patchHash === 'string' &&
          savedCoverage && savedCoverage === baseline.coverage &&
          baseline.pr === pr.number && baseline.round?.lenses &&
          sameLenses(baseline.round.lenses.map(({ lens }) => lens), reviewLenses) &&
          Array.isArray(baseline.outstanding);
        const heldBaseline = sameReviewInputs && baseline.round.lenses.some(isReviewHold);
        const chain = sameReviewInputs && !heldBaseline
          ? retainedReviewChain(savedPanel, (key) => journal.read(`${item.key}:${key}`), itemEvidence.panels) : null;
        let verifiedBaseline = Boolean(chain) &&
          !chain.some(({ panel }) => itemEvidence.rejectedReviews.has(panel.sequence));
        for (const { panel: retainedPanel, review: retainedReview } of (verifiedBaseline ? chain : [])) {
          if (retainedReview.pr === pr.number && !retainedReview.round.lenses.some(isReviewHold)) {
            try {
              if (await validateRetainedReview(retainedReview) && await matchesReviewPatch(retainedPanel)) continue;
            } catch (error) {
              if (isHardAbort(error) || ctx.signal?.aborted) throw error;
            }
          }
          claim(`rejected-review:${retainedPanel.sequence}`, { panelHash: digest(retainedPanel) });
          refreshEvidence();
          verifiedBaseline = false;
        }
        if (verifiedBaseline && baseline.headSha === headSha) {
          if ((await liveInputs(inputs, 'Could not verify live inputs before review reuse')).baseMoved) {
            lastBlocker = 'Target base changed before review reuse; verdict discarded.';
            consumeIteration('base-moved-before-review-reuse');
            continue;
          }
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
              } catch (error) { if (isHardAbort(error) || ctx.signal?.aborted) throw error; }
              if (diff?.problem) {
                latestPanelScope = { mode: 'delta', reason: null };
                throw reviewHold({ mode: 'delta', fromSha: baseline.headSha, headSha, baseSha },
                  diff.bytes, diff.problem.limit, diff.problem.missing);
              }
              const problem = reviewDiffProblem(diff, { requireChanges: true });
              if ((diff?.sections && problem) || (!problem && !exactRange(diff, baseline.headSha, headSha))) {
                throw reviewHold({ mode: 'delta', fromSha: baseline.headSha, headSha, baseSha }, diff.bytes,
                  'matching complete Git evidence', 'exact patch range or byte coverage');
              }
              if (problem) wideningReason = `repair delta ${problem}`;
              else if (diff.broadImpact || touchesBroadContract(diff.files)) wideningReason = 'repair touches broader contracts';
              else wideningReason = null;
            }
          }
        }
        const outstandingFindings = () => itemEvidence?.assessments.at(-1)?.outstanding ?? baseline?.outstanding ?? legacyOutstanding;
        let currentPanel;
        const priorForFindings = () => [...new Map([...panelScope.outstanding, ...(panel.newFindings ?? [])]
          .map((finding) => [finding.id, finding])).values()];
        while (!panel) {
          const mode = wideningReason ? 'full' : 'delta';
          latestPanelScope = { mode, reason: wideningReason };
          if (mode === 'full') {
            diff = await observed(`Full authored patch unavailable (${wideningReason})`, () => reality.readDiff({
              worktree: scope.worktree, baseSha, headSha, maxBytes: reviewLimits.fullInline, signal: ctx.signal,
            }));
          }
          const fromSha = mode === 'delta' ? baseline.headSha : baseSha;
          const range = { mode, fromSha, headSha, baseSha };
          if (diff?.problem) throw reviewHold(range, diff.bytes, diff.problem.limit, diff.problem.missing);
          const problem = reviewDiffProblem(diff);
          if ((diff?.sections && problem) || (!problem && !exactRange(diff, fromSha, headSha))) {
            throw reviewHold(range, diff.bytes, 'matching complete Git evidence', 'exact patch range or byte coverage');
          }
          if (problem) candidateHold(`Full authored patch ${problem} (${wideningReason}); complete evidence is required for independent review.`);
          panelScope = { mode, wideningReason, outstanding: outstandingFindings() };
          const readyForPanel = await liveInputs(inputs, 'Could not verify live inputs immediately before candidate panel');
          if (readyForPanel.baseMoved) {
            lastBlocker = 'Target base changed before candidate panel dispatch.';
            consumeIteration('base-moved-before-panel');
            continue converge;
          }
          const sequence = item ? (itemEvidence.panels.at(-1)?.sequence ?? 0) + 1 : iter;
          currentPanel = { sequence, ...range, inputs, reason: wideningReason, patchHash: diff.hash, lenses: reviewLenses,
            prUrl,
            ...(mode === 'delta' && { predecessor: baseline.sequence }),
            manifest: patchManifest(diff) };
          if (item) {
            claim(`panel:${sequence}`, currentPanel);
            refreshEvidence();
          }
          reporter.logPhase('Review', 'started', mode === 'full'
            ? `Full candidate panel: ${wideningReason}.` : `Delta candidate panel from ${prCommit(pr.number, baseline.headSha)}.`, { pr, headSha });
          panel = await runReviewPanel({
            subject: 'candidate',
            labelPrefix: item ? `v2:review:panel-${itemEvidence.panels.at(-1).sequence}:${headSha}` : `v2:review:iter-${iter}`,
            plan: acceptedPlan, prObj: pr, headSha, baseSha, diff, lenses: reviewLenses, history: reviewHistory,
            reviewScope: panelScope, dispatch: currentPanel,
          });
          if (item) refreshEvidence();
          if (!item) legacyOutstanding = priorForFindings();
          const afterPanel = await liveInputs(inputs, 'Could not verify live inputs after candidate panel');
          if (afterPanel.baseMoved) {
            lastBlocker = 'Target base changed during candidate panel; verdict discarded.';
            consumeIteration('base-moved-during-review');
            continue converge;
          }
          if (panel.hold) candidateHold(panel.hold);
          if (mode === 'delta' && panel.ok && panel.results.some((r) => r.broaderImpact) &&
              !panel.results.some(isReviewHold)) {
            wideningReason = boundedText(`reviewer identified broader impact: ${panel.results.filter((r) => r.broaderImpact)
              .map((r) => `${r.lens}: ${r.broaderImpact}`).join('; ')}`, 600);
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

        if (currentPanel) {
          if (item && reviewCoverage(currentPanel, (key) => journal.read(`${item.key}:${key}`)) !== panel.coverage) {
            throw reviewHold(currentPanel, diff.bytes, 'matching controller-recorded receipts', 'lens/section coverage at assessment');
          }
          if (!await observed('Could not revalidate exact patch before assessment', () => matchesReviewPatch(currentPanel))) {
            throw reviewHold(currentPanel, diff.bytes, 'stable exact-patch revision and inventory', 'fresh matching patch evidence');
          }
          const fresh = await liveInputs(inputs, 'Could not verify live inputs before review assessment');
          if (fresh.baseMoved) {
            lastBlocker = 'Target base changed before review assessment; verdict discarded.';
            continue converge;
          }
        }
        const prior = reused ? outstandingFindings() : priorForFindings();
        const newFindingIds = new Set(panel.newFindings?.map(({ id }) => id));
        const findings = reused ? { outstanding: prior, resolved: [] }
          : await observed('Incomplete independent review evidence', async () => {
            try {
              return assessFindings(panel.results.map((result) => ({
                ...result, dispositions: result.dispositions?.filter(({ id }) => !newFindingIds.has(id)),
              })), prior);
            } catch (error) {
              throw reviewHold(currentPanel, diff.bytes, `${reviewLimits.findingBytes} assessment bytes`,
                `complete finding assessment: ${boundedText(error.message, 240)}`);
            }
          });
        if (!item && findings) legacyOutstanding = findings.outstanding;
        const reviewLines = [
          `## Factory v2 Independent Review (head \`${headSha}\`, base \`${baseSha}\`)`,
          ...(item ? [`Scope: ${panelScope?.mode ?? baseline?.mode}.`] : []),
          '',
          ...panel.results.map((r) => `- **${r.lens}**: ${r.verdict} — ${r.summary}`),
        ];
        const blockingSections = findings
          ? [...new Set(findings.outstanding.map(({ lens }) => lens))].map((lens) => ({
            lens,
            blockingFindings: findings.outstanding.filter((finding) => finding.lens === lens)
              .map(({ id, text }) => `- [${id}] ${text}`).join('\n'),
          }))
          : panel.results.filter((r) => r.verdict === 'changes_requested');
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
          if (findings?.resolved.length) {
            reviewLines.push('', '### Independently verified fixes',
              ...findings.resolved.map(({ id, lens, evidence }) => `- [${id}] ${lens}: ${evidence}`));
          }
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
          const marker = `<!-- workloom:v2-review:${digest([headSha, baseSha, inputs, body,
            currentPanel.mode, currentPanel.fromSha, currentPanel.patchHash])} -->`;
          const prevRound = reviewHistory.at(-1) ?? null;
          const deltaFiles = panelScope.mode !== 'delta' && prevRound?.headSha && typeof reality.readChangedFiles === 'function'
            ? await reality.readChangedFiles({ worktree: scope.worktree, fromSha: prevRound.headSha, toSha: headSha, signal: ctx.signal }).catch(() => diff.files)
            : diff.files;
          const lenses = item ? panel.results.map(({ findings: _findings, dispositions: _dispositions, broaderImpact: _impact, ...result }) => ({
            ...result,
            blockingFindings: boundedText(result.blockingFindings, 600),
          })) : panel.results;
          const effectiveLenses = lenses.map((result) => item && result.verdict === 'clean' &&
            blockingSections.some(({ lens }) => lens === result.lens) ? { ...result, verdict: 'changes_requested' } : result);
          const currentRound = { iter, headSha, files: diff.files, ...(!sameLenses(deltaFiles, diff.files) && { deltaFiles }), lenses };
          const sequence = currentPanel.sequence;
          const retained = { sequence, pr: pr.number, baseSha, headSha, inputs, mode: panelScope.mode,
            reason: panelScope.wideningReason, ...findings, round: currentRound,
            coverage: panel.coverage };
          let reconcileOnly = false;
          let intentKey;
          if (item) {
            const reviewKey = `${item.key}:review:${sequence}`;
            if (!journalRecordFits(reviewKey, { ...retained, publication: {
              id: Number.MAX_SAFE_INTEGER, url: `${pr.url}#pullrequestreview-${Number.MAX_SAFE_INTEGER}`, hash: digest(body),
            } })) candidateHold('Complete independent review receipt exceeds the journal limit; no review published.');
            intentKey = `${reviewIntentPrefix}${digest(marker)}`;
            const prior = journal.read(`${item.key}:${intentKey}`);
            if (journal.keysWithPrefix(`${item.key}:${reviewIntentPrefix}`).some((key) =>
              !key.endsWith(':published') && key !== `${item.key}:${intentKey}` && !journal.read(`${key}:published`))) {
              candidateHold('A different review publication on this candidate is unverified; reconcile before posting.');
            }
            if (prior) {
              if (prior.marker !== marker || prior.bodyHash !== digest(sanitizeText(body))) {
                candidateHold('The original review publication intent no longer matches.');
              }
              reconcileOnly = true;
            } else {
              claim(intentKey, { marker, bodyHash: digest(sanitizeText(body)) });
            }
          }
          const postedReview = await observed('Independent review publication could not be verified', () => reality.postReviewIdempotent({
            pr: pr.number, headSha, marker, body, verify: true, reconcileOnly, signal: ctx.signal,
          }));
          reviewUrl = postedReview.url;
          reviewRef = publicationRef(postedReview, marker, body);
          reviewHistory.push({ ...currentRound, lenses: effectiveLenses });
          if (item) {
            await verifyPublication('review', reviewRef);
            if (!journal.read(`${item.key}:${intentKey}:published`)) claim(`${intentKey}:published`, reviewRef);
            const published = await liveInputs(inputs, 'Could not verify live inputs after review publication');
            if (published.baseMoved) {
              lastBlocker = 'Target base changed before review readback; verdict discarded.';
              continue converge;
            }
            baseline = { ...retained, publication: reviewRef };
            await observed('Could not retain complete independent review', async () => claim(`review:${sequence}`, baseline));
            refreshEvidence();
          }
        }
        lastCandidate = { ...lastCandidate, reviewUrl };
        reporter.logPhase('Review',
          blockingSections.length || conflictSections.length || blockedSections.length ? 'changes_requested' : 'passed',
          `${reused ? 'Reused verified' : 'Published'} ${item ? (baseline.mode + ' ') : ''}independent review${blockingSections.length
            ? ` with open P0/P1 findings from: ${blockingSections.map((r) => r.lens).join(', ')}` : ''}.`,
          { pr, headSha, links: [{ label: 'Review', url: reviewUrl }] });

        if (conflictSections.length) {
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
            blocker: `Cross-lens conflict flagged by ${conflictSections.map((r) => r.lens).join(', ')}: ${conflictSections.map((r) => r.conflictDetail).join(' | ')}`,
          });
        }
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
        if (blockingSections.length) {
          const oscillation = reused ? null : detectOscillation(reviewHistory);
          if (oscillation) {
            reporter.logPhase('Review', 'blocked', oscillation.reason, { pr, headSha, links: [{ label: 'Review', url: reviewUrl }] });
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
              blocker: oscillation.reason,
            });
          }
          nextTask = 'fix-review';
          repairInputs = { baseSha, inputs };
          taskDetails = blockingSections
            .map((r) => `### ${r.lens} blocking findings\n${r.blockingFindings || r.summary}`)
            .join('\n\n');
          lastBlocker = `Independent review found unresolved P0/P1 issues (${blockingSections.map((r) => r.lens).join(', ')}).`;
          consumeIteration('review-blocking-findings');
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
        const proofMarker = `<!-- workloom:v2-proof:${digest([headSha, baseSha, inputs, reviewRef, proofBody])} -->`;
        const postedProof = await observed('Delivery proof publication could not be verified', () => reality.postCommentIdempotent({
          number: pr.number,
          marker: proofMarker,
          body: proofBody,
          verify: true,
          signal: ctx.signal,
        }));
        const proofRef = publicationRef(postedProof, proofMarker, proofBody);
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
        await reality.markReady({ pr: pr.number, nodeId: pr.nodeId, headSha, base: scope.base, baseSha, signal: ctx.signal });
        if ((await verifiedInputs(inputs, 'Could not verify live inputs immediately before merge', { verifyProof: proofRef })).baseMoved) {
          lastBlocker = 'Target base changed before merge.';
          consumeIteration('base-moved-before-merge');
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
