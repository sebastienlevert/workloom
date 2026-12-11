import assert from 'node:assert/strict';
import { digest } from '../journal.mjs';
import { assessPlan, canonicalPlan, PlanEvidenceOverflow, planDraftResponses, planImpediment, planLensResult, planRevision } from './evidence.mjs';
import { plannerPrompt, plannerSchema, planReviewerSchema, reviewPrompt } from './prompts.mjs';
import { sanitizeText } from './sanitize.mjs';

const nextActions = {
  decision: 'Use Clarify in the original parent session, then explicitly start and confirm the answer to the bound question.',
  external: 'Supply the named prerequisite through its owner, then explicitly start with verified changed evidence.',
  incomplete: 'Restore the missing Plan worker response, then explicitly start a fresh panel.',
  invalid: 'Correct the unusable Plan evidence before explicitly starting a fresh panel.',
  overflow: 'Reconcile the private Plan evidence bound before starting a fresh panel.',
  planner: 'Resolve the private planner impediment before explicitly starting.',
  unchanged: 'Identify a concrete correction or newly verified fact before explicitly starting.',
  exhausted: 'Identify a concrete correction or newly verified fact before explicitly starting.',
  stale: 'Reverify current issue acceptance and base, then explicitly start a fresh Plan review.',
  checkout: 'Reconcile the checkout before the first Build. No Address worker has been dispatched.',
};

export function planHold(kind, progress = {}, finding) {
  return { kind, ...progress, ...(finding && { finding: finding.id, lens: finding.lens }), next: nextActions[kind] };
}

export function planProgress(round, assessment) {
  return {
    round, lenses: assessment.panel.map(({ lens, verdict }) => ({ lens, verdict })),
    new: assessment.added, open: assessment.outstanding.map(({ id }) => id),
    closed: assessment.closed.map(({ id }) => id),
  };
}

export const planProgressText = ({ round, new: added, open, closed }) =>
  `Plan round ${round}: new ${added.join(', ') || 'none'}; open ${open.join(', ') || 'none'}; closed ${closed.join(', ') || 'none'}.`;

export async function reviewPlan({ ctx, issue, scope, context, lenses, maximum, planner, reviewer, reporter,
  readAgent, store, inherited, clarification }) {
  let priorPlan = '';
  const reviewed = new Set(inherited?.kind === 'incomplete' ? [] : inherited?.reviewed ?? []);
  let outstanding = inherited?.outstanding ?? [];
  let progress;
  const prompt = { issue, repository: scope.repository, worktree: scope.worktree, base: scope.base,
    ...context, endpoint: scope.endpoint ?? 'draft', clarification };
  const stop = (kind, round, reason, finding) => {
    const hold = planHold(kind, { ...progress, round }, finding);
    store('settled', { kind, round, context, outstanding, reviewed: [...reviewed].slice(-maximum),
      ...(reason && { reason }), ...(finding && { finding }) });
    reporter.logPhase('Plan', 'blocked', hold.next);
    return { accepted: false, hold };
  };
  for (let round = 1; round <= maximum; round++) {
    ctx.phase('Plan');
    reporter.logPhase('Plan', 'started', `Drafting plan (round ${round}/${maximum}).`, { ...planner.modelOpts, record: false });
    const draft = await readAgent(ctx, `v2:plan:r${round}`, plannerPrompt({
      ...prompt, round, priorPlan, outstanding, guidance: planner.guidance,
    }), { schema: plannerSchema, ...planner.modelOpts }, 2, true);
    if (!draft || draft.__failed) return stop('incomplete', round, 'The planner did not respond after read-only retries.');
    if (draft.blocked === true && typeof draft.reason === 'string' && draft.reason.trim()) {
      return stop('planner', round, sanitizeText(draft.reason).slice(0, 4_000));
    }
    const plan = canonicalPlan(draft.plan);
    if (!plan) return stop('invalid', round, 'Plan text is empty or exceeds its bound.');
    const revision = planRevision(context, plan);
    if (reviewed.has(revision)) return stop('unchanged', round);
    reviewed.add(revision);
    let responses;
    try { responses = planDraftResponses(draft, outstanding, plan, priorPlan); }
    catch (error) { return stop('invalid', round, error.message); }

    store(`panel:${round}`, { context, lenses, revision, outstanding, responses });
    ctx.phase('Review');
    reporter.logPhase('Review (plan)', 'started', `Plan round ${round}: launching ${lenses.join(', ')}.`, { record: false });
    const results = await ctx.parallel(lenses.map((lens) => async () => {
      const raw = await readAgent(ctx, `v2:plan-review:r${round}:${lens}`, reviewPrompt({
        ...prompt, subject: 'plan', lens, plan, revision, outstanding, responses, guidance: reviewer.guidance,
      }), { schema: planReviewerSchema, ...reviewer.modelOpts }, 2, true);
      let result;
      try { result = planLensResult(raw, lens, revision, outstanding); }
      catch (error) {
        if (error instanceof PlanEvidenceOverflow) {
          const overflow = { overflow: true };
          store(`lens:${round}:${lens}`, overflow);
          return overflow;
        }
        reporter.logPhase(`Review (plan: ${lens})`, 'blocked', `Round ${round}: no valid bound response.`);
        return null;
      }
      store(`lens:${round}:${lens}`, result);
      reporter.logPhase(`Review (plan: ${lens})`, result.verdict, `Round ${round}: ${result.verdict}.`);
      return result;
    }));
    const complete = lenses.every((lens, index) => results[index]?.lens === lens);
    let assessment;
    try { assessment = assessPlan({ results: results.filter((result) => result && !result.overflow),
      outstanding, responses, revision, complete }); }
    catch (error) { return stop('overflow', round, error.message); }
    store(`assessment:${round}`, assessment);
    outstanding = assessment.outstanding;
    progress = planProgress(round, assessment);
    reporter.logPhase('Plan', complete ? 'observed' : 'blocked', planProgressText(progress));
    if (results.some((result) => result?.overflow)) return stop('overflow', round, 'A Plan lens exceeded the private evidence bound.');
    if (!complete) {
      return stop('incomplete', round, `Missing valid response: ${lenses.filter((_, i) => !results[i]).join(', ')}.`,
        planImpediment(outstanding));
    }
    // History from a different admission/revision is for reassessment, not itself a current verdict.
    const currentIds = new Set(results.flatMap(({ findings, dispositions }) => [
      ...findings.map(({ id }) => id), ...dispositions.filter(({ status }) => status === 'open').map(({ id }) => id),
    ]));
    const currentTerminal = planImpediment(outstanding.filter(({ id }) => currentIds.has(id)));
    if (currentTerminal) return stop(currentTerminal.kind, round, undefined, currentTerminal);
    if (!outstanding.length && assessment.panel.every(({ verdict }) => verdict === 'clean')) {
      reporter.logPhase('Plan', 'passed', 'Every configured lens accepted the same complete draft.');
      return { accepted: true, version: 2, context, revision, plan, round, panel: assessment.panel, progress };
    }
    priorPlan = plan;
    if (round < maximum) reporter.logPhase('Plan', 'pending', 'Revise the open findings or verify the missing facts.');
  }
  assert(progress, 'Plan did not run.');
  return stop('exhausted', maximum);
}

export function putPlanEvidence(journal, key, value) {
  if (!journal || journal.claim(key, value)) return;
  assert(digest(journal.read(key)) === digest(value), 'Private Plan evidence differs from its immutable receipt.');
}
