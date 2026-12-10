import {
  addressPrompt,
  addressSchema,
  builderPrompt,
  builderSchema,
  plannerPrompt,
  plannerSchema,
  reviewPrompt,
  reviewerSchema,
} from './prompts.mjs';
import { createV2Reporter } from './progress.mjs';
import { createReality } from './reality.mjs';
import { sanitizeText } from './sanitize.mjs';

export const workflowV2Name = 'workloom-factory-v2';

const defaultLenses = ['architecture', 'engineering', 'security'];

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
      const reporter = createV2Reporter({ ctx, scope, now });

      const reality = realityFactory({
        host: scope.host,
        repository: scope.repository,
        actor: scope.actor,
        repoDir: args.repoDir,
      });

      const finish = (fields) => {
        const outcome = {
          engine: 'v2',
          runId: ctx.runId,
          issue: scope.issue,
          endpoint,
          iterations: 0,
          ...fields,
          ...(fields.blocker ? { blocker: sanitizeText(fields.blocker) } : {}),
        };
        outcome.report = reporter.formatFinishTable(outcome);
        try { ctx.log(outcome.report); } catch { /* Best-effort logging. */ }
        return outcome;
      };

      const priorIters = readConsumedIterationCount(journal, ctx.runId);
      reporter.logEntry(
        priorIters > 0 ? 'resumed' : 'started',
        priorIters > 0
          ? `Resuming after ${priorIters}/${maxIterations} previously consumed iteration(s).`
          : `Base ${scope.base} (${scope.baseSha?.slice(0, 7) ?? 'live'}).`
      );

      // 1. Discover live reality first
      ctx.phase('Discover');
      const discoverStart = now();
      const issue = await reality.readIssue(scope.issue, ctx.signal);
      let existingPr = await reality.findPrByBranch(scope.branch, ctx.signal);
      if (existingPr?.state === 'merged') {
        reporter.logPhase('Discover', 'passed', `PR #${existingPr.number} is already merged as ${existingPr.mergeCommitSha?.slice(0, 7) ?? 'verified'}.`, {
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
        });
      }
      if (issue.state !== 'open') {
        reporter.logPhase('Discover', 'blocked', `Issue #${scope.issue} is ${issue.state}, not open.`, { elapsedMs: now() - discoverStart });
        return finish({
          status: 'blocked',
          issueUrl: issue.url,
          blocker: `Issue #${scope.issue} is ${issue.state}, not open.`,
        });
      }

      await reality.ensureWorktree({
        worktree: scope.worktree,
        branch: scope.branch,
        base: scope.base,
        signal: ctx.signal,
      });

      const initialSync = await reality.syncBase({ worktree: scope.worktree, base: scope.base, signal: ctx.signal });
      const initialWt = await reality.worktreeState({
        worktree: scope.worktree,
        baseSha: initialSync.baseSha,
        signal: ctx.signal,
      });
      reporter.logPhase(
        'Discover',
        'passed',
        existingPr
          ? `Reusing open PR #${existingPr.number} (${initialWt.commitsAhead} commit(s) ahead of ${scope.base} @ ${initialSync.baseSha.slice(0, 7)}); sync=${initialSync.status}.`
          : `Worktree ready on ${scope.branch} (${initialWt.commitsAhead} commit(s) ahead of ${scope.base} @ ${initialSync.baseSha.slice(0, 7)}); sync=${initialSync.status}.`,
        { pr: existingPr, headSha: initialWt.headSha, elapsedMs: now() - discoverStart }
      );

      // Reusable multi-lens Review helper (shared by Plan review AND Candidate code review)
      async function runReviewPanel({ subject, labelPrefix, plan, prObj, headSha, baseSha, diff, lenses, history }) {
        ctx.phase('Review');
        const cfg = phaseCfg('review');
        const started = now();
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
              }),
              { schema: reviewerSchema, ...cfg.modelOpts }
            );
            const normalized = normalizeReviewResult(raw);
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
        if (missingLens) {
          return {
            ok: false,
            missingLens,
            elapsedMs: now() - started,
            results: rawResults,
          };
        }
        return {
          ok: true,
          elapsedMs: now() - started,
          results: lenses.map((lens, i) => ({ lens, ...rawResults[i] })),
        };
      }

      // 2. Plan & Reusable Plan Review (durable via ctx.step; skipped on resume if PR already exists with commits)
      let acceptedPlan = '';
      let planUrl = null;

      if (!(existingPr && existingPr.state === 'open' && initialWt.commitsAhead > 0)) {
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

        if (publishPlan) {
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

      // 3. Convergent Build -> Test -> Review -> Address -> Prove -> Deliver Loop
      let nextTask = initialSync.status === 'conflicts' ? 'resolve-conflicts' : null;
      let taskDetails = initialSync.status === 'conflicts'
        ? `Conflicted files after merging ${scope.base} (${initialSync.baseSha.slice(0, 12)}):\n${initialSync.conflictFiles.join('\n')}`
        : '';
      let pr = existingPr?.state === 'open' ? existingPr : null;
      let headSha = initialWt.headSha;
      let baseSha = initialSync.baseSha;
      let reviewUrl = null;
      let proofUrl = null;
      let lastBlocker = '';
      const reviewHistory = [];
      const handledFeedbackIds = new Set();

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

      for (let iter = priorIters + 1; iter <= maxIterations; iter++) {
        ctx.signal?.throwIfAborted();
        const consumeIteration = (reason) => recordIterationConsumed(journal, ctx.runId, iter, headSha, reason);
        reporter.logPhase(
          'Iteration',
          'started',
          `Iteration ${iter}/${maxIterations} (${nextTask ?? 'evaluate'}).`,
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
        if (nextTask !== 'resolve-conflicts') {
          const sync = await reality.syncBase({ worktree: scope.worktree, base: scope.base, signal: ctx.signal });
          baseSha = sync.baseSha;
          headSha = sync.headSha;
          if (sync.status === 'merged') {
            reporter.logPhase('Address (sync)', 'passed', `Merged latest ${scope.base} (${baseSha.slice(0, 7)}) cleanly into ${scope.branch}.`, { pr, headSha });
          } else if (sync.status === 'conflicts') {
            nextTask = 'resolve-conflicts';
            taskDetails = `Conflicted files after merging ${scope.base} (${baseSha.slice(0, 12)}):\n${sync.conflictFiles.join('\n')}`;
            reporter.logPhase('Address (sync)', 'blocked', `Merge conflicts in: ${sync.conflictFiles.join(', ')}.`, { pr, headSha });
          }
        }

        // 3c. Determine whether Build (initial implementation) or Address (repairs/comments/conflicts) is due
        let wt = await reality.worktreeState({ worktree: scope.worktree, baseSha, signal: ctx.signal });
        if (!nextTask) {
          if (wt.conflictFiles.length) {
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
          const isBuild = nextTask === 'implement';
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

          const workerResult = isBuild
            ? await ctx.agent(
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
              { label: `v2:build:iter-${iter}:implement`, schema: builderSchema, ...cfg.modelOpts }
            )
            : await ctx.agent(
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
              { label: `v2:address:iter-${iter}:${nextTask}`, schema: addressSchema, ...cfg.modelOpts }
            );

          const workElapsed = now() - workStart;
          if (!workerResult) {
            lastBlocker = `${phaseName} returned no usable result during ${nextTask} (iteration ${iter}).`;
            reporter.logPhase(phaseName, 'blocked', lastBlocker, { pr, headSha, model: cfg.model, reasoningEffort: cfg.reasoningEffort, elapsedMs: workElapsed });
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

          wt = await reality.worktreeState({ worktree: scope.worktree, baseSha, signal: ctx.signal });
          headSha = wt.headSha;
          reporter.logPhase(
            isBuild ? 'Build' : `Address (${nextTask})`,
            'passed',
            workerResult.summary || `Completed ${nextTask} (${wt.commitsAhead} commit(s) ahead).`,
            { pr, headSha, model: cfg.model, reasoningEffort: cfg.reasoningEffort, elapsedMs: workElapsed }
          );

          if (wt.conflictFiles.length) {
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
        const validation = await reality.runValidation({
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
        const prePushSync = await reality.syncBase({ worktree: scope.worktree, base: scope.base, signal: ctx.signal });
        baseSha = prePushSync.baseSha;
        headSha = prePushSync.headSha;
        if (prePushSync.status === 'conflicts') {
          nextTask = 'resolve-conflicts';
          taskDetails = `Target ${scope.base} moved and conflicted in:\n${prePushSync.conflictFiles.join('\n')}`;
          lastBlocker = taskDetails;
          reporter.logPhase('Address (sync)', 'blocked', `Target moved with conflicts in: ${prePushSync.conflictFiles.join(', ')}.`, { pr, headSha });
          consumeIteration('pre-push-conflicts');
          continue;
        }
        if (prePushSync.status === 'merged') {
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
        }

        // 3e. Push branch and ensure draft PR idempotently
        headSha = await reality.pushBranch({ worktree: scope.worktree, branch: scope.branch, signal: ctx.signal });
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
        pr = { ...pr, headSha };
        reporter.logPhase(
          'Build',
          'passed',
          pr.created ? `Pushed ${headSha.slice(0, 7)} and opened draft PR #${pr.number}.` : `Pushed ${headSha.slice(0, 7)} to PR #${pr.number}.`,
          { pr, headSha, links: [{ label: `PR #${pr.number}`, url: pr.url }], record: false }
        );

        // 3f. Unified Parallel Independent Review (P0/P1 severity gated + cross-round memory)
        const diff = await reality.readDiff({ worktree: scope.worktree, baseSha, headSha, signal: ctx.signal });
        const panel = await runReviewPanel({
          subject: 'candidate',
          labelPrefix: `v2:review:iter-${iter}`,
          plan: acceptedPlan,
          prObj: pr,
          headSha,
          baseSha,
          diff,
          lenses: reviewLenses,
          history: reviewHistory,
        });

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

        const reviewLines = [
          `## Factory v2 Independent Review (head \`${headSha}\`, base \`${baseSha}\`)`,
          '',
          ...panel.results.map((r) => `- **${r.lens}**: ${r.verdict} — ${r.summary}`),
        ];
        const blockingSections = panel.results.filter((r) => r.verdict === 'changes_requested');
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
        if (advisorySections.length) {
          reviewLines.push('', '### Advisory Notes (non-blocking)');
          for (const r of advisorySections) {
            reviewLines.push('', `#### ${r.lens}`, r.advisoryNotes);
          }
        }
        if (!blockingSections.length && !conflictSections.length && !blockedSections.length) {
          reviewLines.push('', 'No blocking P0/P1 findings.');
        }

        const postedReview = await reality.postReviewIdempotent({
          pr: pr.number,
          headSha,
          marker: `<!-- workloom:v2-review:${headSha.slice(0, 12)} -->`,
          body: reviewLines.join('\n'),
          signal: ctx.signal,
        });
        reviewUrl = postedReview.url;
        reporter.logPhase(
          'Review',
          blockingSections.length || conflictSections.length || blockedSections.length ? 'changes_requested' : 'passed',
          blockingSections.length
            ? `Published review with P0/P1 findings from: ${blockingSections.map((r) => r.lens).join(', ')}.`
            : 'Published clean independent review.',
          { pr, headSha, links: [{ label: 'Review', url: reviewUrl }] }
        );

        const prevRound = reviewHistory.at(-1) ?? null;
        const deltaFiles = prevRound?.headSha && typeof reality.readChangedFiles === 'function'
          ? await reality.readChangedFiles({ worktree: scope.worktree, fromSha: prevRound.headSha, toSha: headSha, signal: ctx.signal }).catch(() => diff.files ?? [])
          : (diff.files ?? []);
        const currentRound = { iter, headSha, files: diff.files ?? [], deltaFiles, lenses: panel.results };
        reviewHistory.push(currentRound);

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
          const oscillation = detectOscillation(reviewHistory);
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
        const postedProof = await reality.postCommentIdempotent({
          number: pr.number,
          marker: `<!-- workloom:v2-proof:${headSha.slice(0, 12)} -->`,
          body: proofBody,
          signal: ctx.signal,
        });
        proofUrl = postedProof.url;
        reporter.logPhase('Prove', 'passed', 'Published revision-bound delivery proof.', {
          pr,
          headSha,
          elapsedMs: now() - proveStart,
          links: [{ label: 'Proof', url: proofUrl }],
        });

        if (endpoint === 'draft') {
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
            reporter.logPhase('Deliver', 'pending', `Waiting for CI checks on ${headSha.slice(0, 7)} (${poll + 1}/${ciMaxPolls}).`, {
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
            reporter.logPhase('Deliver', 'paused', `Pausing (${ciPauseCount}/${maxCiPauses}) while CI checks remain pending on ${headSha.slice(0, 7)}.`, {
              pr,
              headSha,
            });
            await ctx.pause(`pending-ci:${headSha.slice(0, 12)}:pause-${ciPauseCount}`);
            ci = await reality.inspectCi({ headSha, signal: ctx.signal });
          } else {
            break;
          }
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

        // Recheck target branch freshness before ready/merge
        const liveBase = await reality.readRemoteRef(scope.base, ctx.signal);
        if (liveBase !== baseSha) {
          reporter.logPhase('Deliver', 'pending', `Base ${scope.base} advanced to ${liveBase.slice(0, 7)} during CI; syncing and re-verifying.`, { pr, headSha });
          lastBlocker = `Base branch ${scope.base} kept advancing during delivery.`;
          consumeIteration('base-moved-ci');
          continue;
        }

        if (endpoint === 'ready') {
          await reality.markReady({ pr: pr.number, nodeId: pr.nodeId, headSha, signal: ctx.signal });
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
          reporter.logPhase('Deliver', 'pending', `Base moved to ${gate.liveBase?.slice(0, 7)} at merge gate; syncing and re-verifying.`, { pr, headSha });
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

        await reality.markReady({ pr: pr.number, nodeId: pr.nodeId, headSha, signal: ctx.signal });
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
          reporter.logPhase('Deliver', 'pending', `Base moved to ${mergeOutcome.liveBase?.slice(0, 7)} right before merge; syncing and re-verifying.`, { pr, headSha });
          lastBlocker = `Base ${scope.base} moved before merge submission.`;
          consumeIteration('base-moved-pre-merge');
          continue;
        }
        reporter.logPhase('Deliver', 'passed', `Merged PR #${pr.number} as ${mergeOutcome.mergeCommitSha?.slice(0, 7)}.`, {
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
        });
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
        iterations: maxIterations,
        blocker: `Did not converge within ${maxIterations} self-healing iterations. Last issue: ${lastBlocker || 'unresolved work'}`,
      });
    },
  };
}
