import { builderPrompt, builderSchema, criticPrompt, criticSchema, plannerPrompt, plannerSchema,
  reviewerPrompt, reviewerSchema } from './prompts.mjs';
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

function modelOpts(models, role) {
  const entry = models?.[role];
  if (!entry) return {};
  return {
    ...(entry.model ? { model: entry.model } : {}),
    ...(entry.reasoningEffort ? { reasoningEffort: entry.reasoningEffort } : {}),
  };
}

function formatSummaryReport(outcome) {
  const lines = [
    `Factory v2 summary: ${outcome.status}`,
    `Issue: ${outcome.issueUrl ?? `#${outcome.issue}`}`,
    `Endpoint: ${outcome.endpoint}`,
    ...(outcome.prUrl ? [`PR: ${outcome.prUrl} (head ${outcome.headSha?.slice(0, 12) ?? 'unknown'})`] : []),
    ...(outcome.mergeCommit ? [`Merge commit: ${outcome.mergeCommit}`] : []),
    ...(outcome.planUrl ? [`Plan comment: ${outcome.planUrl}`] : []),
    ...(outcome.reviewUrl ? [`Review: ${outcome.reviewUrl}`] : []),
    ...(outcome.proofUrl ? [`Proof: ${outcome.proofUrl}`] : []),
    `Iterations: ${outcome.iterations}`,
    ...(outcome.blocker ? ['', `Blocker: ${outcome.blocker}`] : []),
  ];
  return lines.join('\n');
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
} = {}) {
  return {
    meta: {
      name: workflowV2Name,
      description: 'Self-healing autonomous Factory v2 workflow: reality-first recovery, private plan/critique loop, convergent build/sync/validate/review/CI loop, and guarded delivery.',
      phases: [
        { title: 'Discover', detail: 'Inspect live Git and GitHub state' },
        { title: 'Plan', detail: 'Private Planner and independent Critic loop' },
        { title: 'Build and Self-Heal', detail: 'Implement, sync target, validate, review, and repair' },
        { title: 'Deliver', detail: 'Verify CI, policy, and guarded endpoint transition' },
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
      const ciPollMs = Number.isSafeInteger(args.ciPollMs) && args.ciPollMs >= 0 ? args.ciPollMs : 15_000;
      const ciMaxPolls = Number.isSafeInteger(args.ciMaxPolls) && args.ciMaxPolls > 0 ? args.ciMaxPolls : 20;
      const publishPlan = args.publishPlan === true;
      const models = args.models ?? {};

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
        outcome.report = formatSummaryReport(outcome);
        try { ctx.log(outcome.report); } catch { /* Best-effort logging. */ }
        return outcome;
      };

      // 1. Discover live reality first
      ctx.phase('Discover');
      const issue = await reality.readIssue(scope.issue, ctx.signal);
      let existingPr = await reality.findPrByBranch(scope.branch, ctx.signal);
      if (existingPr?.state === 'merged') {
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

      // 2. Private Plan & Independent Critique (durable via ctx.step; skipped on resume if PR already exists with commits)
      let acceptedPlan = '';
      let planUrl = null;

      if (!(existingPr && existingPr.state === 'open' && initialWt.commitsAhead > 0)) {
        ctx.phase('Plan');
        const planResult = await ctx.step('accepted-plan-v2', async () => {
          let priorPlan = '';
          let criticFeedback = '';
          for (let round = 1; round <= maxPlanRounds; round++) {
            ctx.log(`[v2] Planning round ${round}/${maxPlanRounds} for #${scope.issue}`);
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
                criticFeedback,
                round,
              }),
              { schema: plannerSchema, ...modelOpts(models, 'planning') }
            );
            if (!draft || draft.__failed) {
              return { accepted: false, reason: `Planner failed to produce a usable plan after retries: ${draft?.reason ?? 'empty response'}` };
            }
            if (draft.blocked) {
              return { accepted: false, reason: sanitizeText(draft.reason || 'Planner reported an external blocker.') };
            }
            priorPlan = draft.plan;

            ctx.log(`[v2] Independent critique round ${round}/${maxPlanRounds} for #${scope.issue}`);
            const critique = await callReadOnlyAgent(
              ctx,
              `v2:critic:r${round}`,
              criticPrompt({
                issue,
                repository: scope.repository,
                base: scope.base,
                baseSha: initialSync.baseSha,
                worktree: scope.worktree,
                plan: priorPlan,
              }),
              { schema: criticSchema, ...modelOpts(models, 'review') }
            );
            if (!critique || critique.__failed) {
              return { accepted: false, reason: `Plan critic failed to respond after retries: ${critique?.reason ?? 'empty response'}` };
            }
            if (critique.verdict === 'accept') {
              return { accepted: true, plan: priorPlan, rounds: round };
            }
            if (critique.verdict === 'blocked') {
              return { accepted: false, reason: sanitizeText(critique.feedback || 'Critic reported an unresolvable blocker.') };
            }
            criticFeedback = critique.feedback;
          }
          return {
            accepted: false,
            reason: `Plan did not reach independent acceptance within ${maxPlanRounds} rounds. Latest critic feedback:\n${sanitizeText(criticFeedback)}`,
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
        }
      }

      // 3. Convergent Self-Healing Build -> Sync -> Validate -> Review -> CI -> Deliver Loop
      ctx.phase('Build and Self-Heal');
      let nextTask = initialSync.status === 'conflicts' ? 'resolve-conflicts' : null;
      let taskDetails = initialSync.status === 'conflicts'
        ? `Conflicted files after merging ${scope.base} (${initialSync.baseSha.slice(0, 12)}):\n${initialSync.conflictFiles.join('\n')}`
        : '';
      let pr = existingPr;
      let headSha = initialWt.headSha;
      let baseSha = initialSync.baseSha;
      let reviewUrl = null;
      let proofUrl = null;
      let lastBlocker = '';

      for (let iter = 1; iter <= maxIterations; iter++) {
        ctx.signal?.throwIfAborted();
        ctx.log(`[v2] Iteration ${iter}/${maxIterations} (${nextTask ?? 'evaluate'})`);

        // 3a. Sync with latest target branch (skip if MERGE_HEAD conflicts are already pending resolution)
        if (nextTask !== 'resolve-conflicts') {
          const sync = await reality.syncBase({ worktree: scope.worktree, base: scope.base, signal: ctx.signal });
          baseSha = sync.baseSha;
          headSha = sync.headSha;
          if (sync.status === 'conflicts') {
            nextTask = 'resolve-conflicts';
            taskDetails = `Conflicted files after merging ${scope.base} (${baseSha.slice(0, 12)}):\n${sync.conflictFiles.join('\n')}`;
          }
        }

        // 3b. Run Builder when work or repair is due
        let wt = await reality.worktreeState({ worktree: scope.worktree, baseSha, signal: ctx.signal });
        if (!nextTask && (wt.commitsAhead === 0 || wt.dirtyFiles.length > 0 || wt.conflictFiles.length > 0)) {
          nextTask = wt.conflictFiles.length ? 'resolve-conflicts' : 'implement';
          if (wt.conflictFiles.length) taskDetails = `Conflicted files:\n${wt.conflictFiles.join('\n')}`;
        }

        if (nextTask) {
          const built = await ctx.agent(
            builderPrompt({
              issue,
              repository: scope.repository,
              plan: acceptedPlan,
              worktree: scope.worktree,
              branch: scope.branch,
              base: scope.base,
              taskKind: nextTask,
              details: taskDetails,
            }),
            { label: `v2:build:iter-${iter}:${nextTask}`, schema: builderSchema, ...modelOpts(models, 'implementation') }
          );
          if (!built) {
            lastBlocker = `Builder returned no usable result during ${nextTask} (iteration ${iter}).`;
            continue;
          }
          if (built.blocked) {
            return finish({
              status: 'blocked',
              issueUrl: issue.url,
              pr: pr?.number ?? null,
              prUrl: pr?.url ?? null,
              headSha,
              baseSha,
              planUrl,
              iterations: iter,
              blocker: built.reason || `Builder reported a blocker during ${nextTask}.`,
            });
          }

          wt = await reality.worktreeState({ worktree: scope.worktree, baseSha, signal: ctx.signal });
          headSha = wt.headSha;
          if (wt.conflictFiles.length) {
            nextTask = 'resolve-conflicts';
            taskDetails = `Unresolved merge conflicts remain:\n${wt.conflictFiles.join('\n')}`;
            lastBlocker = taskDetails;
            continue;
          }
          if (wt.dirtyFiles.length) {
            nextTask = 'implement';
            taskDetails = `Uncommitted working-tree changes remain; stage and commit (or clean) all changes before validation:\n${wt.dirtyFiles.join('\n')}`;
            lastBlocker = `Uncommitted working-tree changes remain (${wt.dirtyFiles.length} file(s)).`;
            continue;
          }
          if (wt.commitsAhead === 0) {
            nextTask = 'implement';
            taskDetails = 'No commits exist ahead of base. Implement the plan and commit your changes in the worktree.';
            lastBlocker = taskDetails;
            continue;
          }
          nextTask = null;
          taskDetails = '';
        }

        // 3c. Deterministic local validation
        const validation = await reality.runValidation({
          worktree: scope.worktree,
          baseSha,
          commands: args.validationCommands,
          signal: ctx.signal,
        });
        if (!validation.ok) {
          nextTask = 'fix-tests';
          taskDetails = `Failed validation command: ${validation.failedCommand}\n\n${validation.outputTail}`;
          lastBlocker = `Validation failed (${validation.failedCommand}): ${validation.outputTail.slice(0, 400)}`;
          continue;
        }

        // 3d. Recheck target freshness right before pushing
        const prePushSync = await reality.syncBase({ worktree: scope.worktree, base: scope.base, signal: ctx.signal });
        baseSha = prePushSync.baseSha;
        headSha = prePushSync.headSha;
        if (prePushSync.status === 'conflicts') {
          nextTask = 'resolve-conflicts';
          taskDetails = `Target ${scope.base} moved and conflicted in:\n${prePushSync.conflictFiles.join('\n')}`;
          lastBlocker = taskDetails;
          continue;
        }
        if (prePushSync.status === 'merged') {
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

        // 3f. Parallel Independent Review (free prose, automatic read-only retries)
        const diff = await reality.readDiff({ worktree: scope.worktree, baseSha, headSha, signal: ctx.signal });
        const reviewResults = await ctx.parallel(
          reviewLenses.map((lens) => () => callReadOnlyAgent(
            ctx,
            `v2:review:iter-${iter}:${lens}`,
            reviewerPrompt({
              issue,
              repository: scope.repository,
              plan: acceptedPlan,
              pr: pr.number,
              headSha,
              baseSha,
              worktree: scope.worktree,
              diffStat: diff.stat,
              diff: diff.patch,
              lens,
            }),
            { schema: reviewerSchema, ...modelOpts(models, 'review') }
          ))
        );

        const missingLens = reviewLenses.find((_, i) => !reviewResults[i] || reviewResults[i].__failed);
        if (missingLens) {
          return finish({
            status: 'blocked',
            issueUrl: issue.url,
            pr: pr.number,
            prUrl: pr.url,
            headSha,
            baseSha,
            planUrl,
            iterations: iter,
            blocker: `Independent reviewer (${missingLens}) did not return a usable verdict after retries.`,
          });
        }

        const reviewLines = [
          `## Factory v2 Independent Review (head \`${headSha}\`, base \`${baseSha}\`)`,
          '',
          ...reviewLenses.map((lens, i) => `- **${lens}**: ${reviewResults[i].clean ? 'Clean' : 'Actionable findings'} — ${reviewResults[i].summary}`),
        ];
        const actionableSections = reviewLenses
          .map((lens, i) => ({ lens, res: reviewResults[i] }))
          .filter(({ res }) => !res.clean);

        if (actionableSections.length) {
          reviewLines.push('', '### Findings');
          for (const { lens, res } of actionableSections) {
            reviewLines.push('', `#### ${lens}`, res.findings || res.summary);
          }
        } else {
          reviewLines.push('', 'No actionable findings.');
        }

        const postedReview = await reality.postReviewIdempotent({
          pr: pr.number,
          headSha,
          marker: `<!-- workloom:v2-review:${headSha.slice(0, 12)} -->`,
          body: reviewLines.join('\n'),
          signal: ctx.signal,
        });
        reviewUrl = postedReview.url;

        if (actionableSections.length) {
          nextTask = 'fix-review';
          taskDetails = actionableSections
            .map(({ lens, res }) => `### ${lens} findings\n${res.findings || res.summary}`)
            .join('\n\n');
          lastBlocker = `Independent review found unresolved issues (${actionableSections.map(({ lens }) => lens).join(', ')}).`;
          continue;
        }

        // 3g. Idempotent Delivery Proof Comment
        const proofBody = [
          `## Delivery proof (Factory v2)`,
          '',
          `- **Candidate:** \`${headSha}\` against base \`${baseSha}\``,
          `- **Independent review:** ${reviewUrl}`,
          `- **Validation passed:** ${validation.passed.map((cmd) => `\`${cmd}\``).join(', ')}`,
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

        // 4. Deliver: CI check & self-healing, base freshness, ready/merge gates
        ctx.phase('Deliver');
        const maxCiPauses = Number.isSafeInteger(args.maxCiPauses) && args.maxCiPauses > 0 ? args.maxCiPauses : 3;
        let ci = await reality.inspectCi({ headSha, signal: ctx.signal });
        let ciPauseCount = 0;
        while (ci.status === 'pending') {
          for (let poll = 0; ci.status === 'pending' && poll < ciMaxPolls; poll++) {
            ctx.log(`[v2] Waiting for CI checks on ${headSha.slice(0, 12)} (${poll + 1}/${ciMaxPolls})`);
            await sleep(ciPollMs, ctx.signal);
            ci = await reality.inspectCi({ headSha, signal: ctx.signal });
          }
          if (ci.status !== 'pending') break;
          if (typeof ctx.pause === 'function' && ciPauseCount < maxCiPauses) {
            ciPauseCount++;
            ctx.log(`[v2] Pausing (${ciPauseCount}/${maxCiPauses}) while CI checks remain pending on ${headSha.slice(0, 12)}.`);
            await ctx.pause(`pending-ci:${headSha.slice(0, 12)}:iter-${iter}:pause-${ciPauseCount}`);
            ci = await reality.inspectCi({ headSha, signal: ctx.signal });
          } else {
            break;
          }
        }
        if (ci.status === 'failed') {
          nextTask = 'fix-ci';
          taskDetails = `Failed CI checks: ${ci.failedChecks.map((c) => `${c.name} (${c.conclusion})`).join(', ')}\n\n${ci.logTail}`;
          lastBlocker = `CI failed (${ci.failedChecks.map((c) => c.name).join(', ')}).`;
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
          ctx.log(`[v2] Base ${scope.base} advanced to ${liveBase.slice(0, 12)} during CI; syncing and re-verifying.`);
          lastBlocker = `Base branch ${scope.base} kept advancing during delivery.`;
          continue;
        }

        if (endpoint === 'ready') {
          await reality.markReady({ pr: pr.number, nodeId: pr.nodeId, headSha, signal: ctx.signal });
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
          ctx.log(`[v2] Base moved to ${gate.liveBase?.slice(0, 12)} at merge gate; syncing and re-verifying.`);
          lastBlocker = gate.reason;
          continue;
        }
        if (!gate.eligible) {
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
          ctx.log(`[v2] Base moved to ${mergeOutcome.liveBase?.slice(0, 12)} right before merge; syncing and re-verifying.`);
          lastBlocker = `Base ${scope.base} moved before merge submission.`;
          continue;
        }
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
