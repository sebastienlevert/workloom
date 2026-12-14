import { githubRoot } from '../../../skills/setup-repo/scripts/github-target.mjs';
import { isPanelHoldReason } from '../../../skills/factory/scripts/review-panel.mjs';
import { unresolvedReviewFinding } from './runner.mjs';
import { phaseDiagnostics } from './phase-start.mjs';
import { privateCritiqueDiagnostics } from './private-critique.mjs';
import { roundAccess, roundBudget, roundExternal, roundStalled, roundUnavailable, writerBlocked } from './critique-rounds.mjs';
import { recoveryExhausted, recoveryHold, recoveryPending } from './worker-recovery.mjs';
import { capabilityHold, projectDiagnostic, unavailableHold, unresolvedCapability } from './capability-holds.mjs';
import { coordinationStale, coordinatorRejection, developerPending } from './coordination.mjs';
import { reportedHoldAction, reportedHoldText } from './reported-hold.mjs';
import { reservedCheckout } from './hold-checkout.mjs';
import { checkpointHold } from './checkpoint.mjs';
import { promotionHold } from './promotion.mjs';
import { boundedReportRead } from './reporting-budget.mjs';

const narrative = {
  triage: ['Check the exact issue, ownership, and checkout prerequisites before planning.',
    'The issue and its prerequisites passed the readiness check.'],
  plan: ['Publish a plan on the original issue before any implementation writes.',
    'The planning worker published and read back the original-issue plan.'],
  'draft-plan': ['Draft or revise the plan privately, without a GitHub write.',
    'The private plan revision was recorded.'],
  'draft-critique': ['Challenge the exact private plan revision independently.',
    'A separate reviewer accepted this exact plan revision.'],
  'revalidate-base': ['Independently verify the target advance and unchanged planning requirements.',
    'Triage verified the exact fast-forward and unchanged requirements.'],
  critique: ['The pinned process policy requires a separate plan review for the recorded risks.',
    'A separate reviewer accepted the exact plan and its verification coverage.'],
  'verify-recovered-plan': ['Recheck the recovered plan, issue and destination before Implement.',
    'The plan, issue and destination still match the accepted recovery.'],
  checkpoint: ['Verify the original issue, plan, checkout and saved draft read-only.',
    'Verified the saved draft read-only.'],
  implement: ['Implement only the bound plan in the reserved worktree; validate and push one draft.',
    'The implementation worker validated the candidate and published a draft. Review and proof are still required.'],
  validate: ['Run the repository gate on the frozen draft.', 'The exact draft passed the repository gate.'],
  review: ['Review the exact draft candidate before investing in proof or accepting delivery.',
    'The review found no actionable findings on the bound candidate.'],
  'publish-review': ['Publish one exact-head panel COMMENT.', 'Verified one consolidated native COMMENT.'],
  correct: ['Fix the in-scope finding on the existing draft and validate the new head.',
    'The correction was validated and pushed to the same draft. Its new head needs fresh review and proof.'],
  revalidate: ['Run the repository gate on the corrected draft.', 'The exact corrected draft passed the repository gate.'],
  're-review': ['Check that the correction resolves the finding without introducing regressions.',
    'The corrected candidate passed review. Proof can now run at the new head.'],
  'publish-re-review': ['Publish the corrected-head panel COMMENT.', 'Verified the corrected revision’s consolidated COMMENT.'],
  proof: ['Verify the requested outcome and publish evidence on the same draft.',
    'The proof worker published and verified delivery evidence for the bound candidate.'],
  assess: ['Independently verify the draft state, issue linkage, and current review and proof.',
    'The draft, original issue linkage, and required evidence passed assessment.'],
  'merge-check': ['Check current CI, review, proof and trusted policy before Ship can act.',
    'The independent readiness check passed. Ship still rechecks all merge gates before acting.'],
  ship: ['Use the explicitly authorized Ship endpoint on the exact candidate; never bypass a merge gate.',
    'Ship reported the merge commit. The runner will independently verify the PR and issue closure.'],
  'verify-merge': ['Independently verify the recorded merge and original issue closure on GitHub.',
    'The merged PR and original issue closure were independently verified.'],
  'ready-check': ['Check current validation, review, proof and policy before readying.',
    'The bound draft is eligible to be marked ready for review.'],
  ready: ['Mark this exact PR ready; no approval or merge.',
    'The PR owner reported the ready transition; final readback is still required.'],
  'verify-ready': ['Verify the same open, non-draft PR and open original issue.',
    'The PR is ready for review, not merged. The original issue is still open.'],
};

export function localTimestamp(value) {
  if (!Number.isSafeInteger(value) || value <= 0 || value > 8.64e15) return null;
  const minutes = -new Date(value).getTimezoneOffset();
  const wallClock = new Date(value + minutes * 60_000);
  if (!Number.isFinite(wallClock.getTime())) return null;
  const pad = (part) => String(part).padStart(2, '0');
  const offset = `${minutes < 0 ? '-' : '+'}${pad(Math.floor(Math.abs(minutes) / 60))}:${pad(Math.abs(minutes) % 60)}`;
  return `${wallClock.toISOString().slice(0, -1)}${offset}`;
}

export async function readUsage(workflow, runId) {
  const labels = new Map();
  try {
    const detail = await boundedReportRead(() => workflow.getRunDetail(runId));
    if (detail?.runId !== runId || !Array.isArray(detail.agents)) return labels;
    const agentIds = new Map(), callIds = new Map();
    for (const agent of detail.agents) {
      if (agent.runId !== runId || typeof agent.label !== 'string') continue;
      // Ambiguous attribution must not be reported as a measured charge.
      labels.set(agent.label, labels.has(agent.label) ? null : agent);
      for (const [key, seen] of [[agent.agentId, agentIds], [agent.toolCallId, callIds]]) {
        if (!key) continue;
        if (seen.has(key)) {
          labels.set(seen.get(key), null);
          labels.set(agent.label, null);
        } else seen.set(key, agent.label);
      }
    }
  } catch { /* Older or unavailable runtimes have no attributable observations. */ }
  return labels;
}

function stepUsage({ attempt, mode, status }, labels) {
  if (!attempt || ['skipped', 'pending'].includes(status)) return [];
  const panel = attempt.panelProtocol && ['review', 're-review'].includes(attempt.phase);
  const keys = panel ? [...labels.keys()].filter((key) => key.startsWith(`${attempt.attemptId}:lens:`))
    : (mode === 'reconcile' ? ['execute', 'reconcile'] : ['execute']).map((kind) => `${attempt.attemptId}:${kind}`);
  return keys.map((key) => {
    const parts = key.split(':');
    const kind = parts.at(-1);
    const lens = panel && /^[a-z][a-z0-9-]{0,31}$/.test(parts.at(-2)) ? parts.at(-2) : undefined;
    const agent = labels.get(key);
    const startedAt = localTimestamp(agent?.startedAt);
    const end = localTimestamp(agent?.completedAt);
    const endedAt = end && (!startedAt || agent.completedAt >= agent.startedAt) ? end : null;
    const nanoAiu = Number.isSafeInteger(agent?.consumedNanoAiu) && agent.consumedNanoAiu >= 0
      ? agent.consumedNanoAiu : null;
    const observed = (value) => typeof value === 'string' && /^[a-zA-Z0-9._:/-]{1,100}$/.test(value) ? value : null;
    return { attempt: kind, ...(lens ? { lens } : {}), startedAt, endedAt, nanoAiu,
      model: { requested: attempt.selection.model, resolved: observed(agent?.model?.resolved) },
      reasoningEffort: { requested: attempt.selection.reasoningEffort, resolved: observed(agent?.reasoningEffort?.resolved) },
      aiCredits: nanoAiu === null ? null : nanoAiu / 1_000_000_000,
      coverage: nanoAiu === null ? 'unavailable' : endedAt ? 'reported' : 'so-far' };
  });
}

const proseLimit = 180;
const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '[': '&#91;', ']': '&#93;', '|': '&#124;',
  '`': '&#96;', '*': '&#42;', '_': '&#95;', '~': '&#126;', '@': '&#64;', '#': '&#35;' };
const escapeProse = (value) => value.replace(/[&<>\[\]|`*_~@#]/g, (character) => entities[character]);
const clip = (value) => {
  const characters = [...value];
  return characters.length > proseLimit ? `${characters.slice(0, proseLimit - 1).join('').trimEnd()}…` : value;
};

function postMergeProse(value) {
  if (typeof value !== 'string' || value.length > 1024 ||
    /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\/\\]/u.test(value) ||
    /^\s*(?:\{|\[\s*["{\[]|(?:trace|debug|info|warn|error|fatal)\s*[:\[]|\$\s|\d{4}-\d{2}-\d{2}[T ])/i.test(value) ||
    /(?:^|\s)~(?:\s|$)|\b[\w.-]+@[\w.-]+\.\w+|\bwww\.|\b(?:file|data|javascript|mailto|https?|ssh|ftp):/i.test(value) ||
    /\b(?:bearer|basic)\s+\S+|\b(?:token|secret|password|passphrase|api[-_ ]?key|credential|authorization)s?\s*[:=]|\b(?:gh[pousr]_|github_pat_|sk-|xox[baprs]-|AKIA|ASIA|eyJ)[\w-]+|[A-Za-z0-9_+=-]{24,}/i.test(value)) return;
  return value.trim().replace(/\s+/gu, ' ') || undefined;
}

const unavailableReason = 'No safe blocker detail is available.';
export const controllerHolds = {
  'routing-pin': {
    title: 'Verify Factory routing',
    reason: 'The original Factory routing pin does not match the reserved scope and selections.',
    action: 'Verify the original routing source, reserved scope and model selections. Do not reroute or start another run on this reservation.',
  },
  'native-ownership': {
    title: 'Reconcile native worker ownership',
    reason: 'Cannot account for prior native workers under the original review scheduling pin.',
    action: 'Reconcile the prior native workers and their outcomes read-only. Do not replay any write or start another run on this reservation.',
  },
};
export const predecessorHolds = {
  'revalidate-base': 'The original settled base-drift evidence no longer matches the reserved successor.',
  implement: 'The settled original Implement preflight evidence changed or is unavailable.',
  'draft-critique': 'The settled legacy private critique evidence no longer matches the reservation.',
  critique: 'The original Plan Critique evidence no longer matches the reserved successor.',
};
// Match fixed controller messages only; worker prose is not display evidence.
const displayableHoldReasons = new Set([
  ...phaseDiagnostics,
  unresolvedReviewFinding,
  coordinationStale, developerPending,
  ...Object.values(coordinatorRejection),
  capabilityHold, unavailableHold, unresolvedCapability,
  recoveryExhausted, recoveryHold, recoveryPending,
  'The private critique retry is already reserved or its predecessor evidence changed.',
  'The private critique result lacks its verified handoff receipt.',
  'Plan feedback did not converge or the shared correction budget is exhausted.',
  roundAccess, roundBudget, roundExternal, roundStalled, roundUnavailable, writerBlocked,
  'Candidate feedback did not converge or the shared correction budget is exhausted.',
  'The finding requires correction before proof',
  'No current recovered-plan verification before a new Implement dispatch.',
  'Merge readiness did not pass in this activation; no Ship dispatch.',
  'An existing dispatch reserved the attempt; no duplicate worker was started.',
  'Previous reconciliation is unresolved; no write replay',
  'No verified outcome; original dispatch remains reserved',
  'Worker returned invalid or stale evidence; no write replay',
  'Prior draft revalidation did not settle; no delivery was started.',
  'Private base movement or shared correction budget is exhausted; no new revision was started.',
  'The private base transition journal is missing, corrupt or conflicts with this attempt.',
  'The independently observed target tip no longer matches the proposed advance.',
  'The proposed target tip is not a verified fast-forward of the bound base.',
  'The original issue title is missing from legacy Triage and could not be corroborated by native history.',
  'The original issue title changed or could not be verified.',
  'The target advance changed effective delivery, validation or panel requirements.',
]);
function holdReason(id, reason) {
  if (Object.hasOwn(controllerHolds, id) && controllerHolds[id].reason === reason) return reason;
  if (id === 'checkpoint') return checkpointHold(reason)?.reason;
  if (id === 'promotion') return promotionHold(reason) ? reason : undefined;
  if (typeof reason === 'string' && Object.hasOwn(predecessorHolds, id) && predecessorHolds[id] === reason) return reason;
  if (id === 'draft-critique' && privateCritiqueDiagnostics.includes(reason)) return reason;
  if (['review', 're-review'].includes(id) && isPanelHoldReason(reason)) return reason;
  if (displayableHoldReasons.has(reason)) return reason;
  if (id === 'revalidate-base' && typeof reason === 'string' &&
    /^The proposed advance changed verified private-planning evidence \((?:acceptance|dependencies|access|destination|policy)(?:, (?:acceptance|dependencies|access|destination|policy))*\)\.$/.test(reason)) return reason;
  if (['validate', 'revalidate', 'review', 're-review', 'proof'].includes(id) &&
    typeof reason === 'string' &&
    /^Replan required for [a-z0-9-]+\. The published plan has no verified atomic update guard; no further source write was started\.$/.test(reason)) {
    return 'Replan required. The published plan has no verified atomic update guard; no further source write was started.';
  }
}

export const displayHoldReason = (id, reason) => escapeProse(clip(holdReason(id, reason) ?? unavailableReason));

const holdNext = {
  triage: 'Resolve the missing decision, ownership, or dependency on the original issue.',
  'draft-plan': 'Resolve the planning prerequisite on the original issue.',
  'draft-critique': 'Resolve the design or coverage blocker before implementation.',
  plan: 'Verify the original issue and the accepted plan.',
  critique: 'Resolve the design or coverage blocker before implementation.',
  'revalidate-base': 'Recheck the bound target and the original issue before seeking continuation.',
  'verify-recovered-plan': 'Reconcile the recovered plan and destination without writing.',
  implement: 'Inspect the reserved checkout and resolve the reported prerequisite before seeking authorized continuation.',
  validate: 'Obtain the validator’s passing terminal receipt for the exact draft.',
  correct: 'Preserve the draft and resolve the reported correction or validation problem.',
  revalidate: 'Obtain the validator’s passing terminal receipt for the corrected head.',
  review: 'Obtain the required review for the exact candidate.',
  're-review': 'Resolve the remaining finding on the exact candidate.',
  proof: 'Recover proof for the exact candidate head.',
  assess: 'Verify the existing draft and reconcile the missing delivery evidence.',
  'ready-check': 'Verify the required checks, review and proof on the current draft.',
  'merge-check': 'Obtain the required review, policy clearance or passing checks on the current candidate.',
  ship: 'Check the existing PR, approvals and queue. Do not submit another merge.',
  'verify-merge': 'Check the existing PR merge commit and issue closure without writing.',
};

function holdGuidance(entry, scope, observation) {
  const checkout = observation ?? reservedCheckout(scope, entry.phase.id === 'triage' ? 'reserved' : 'not-verified');
  const attemptId = entry.attempt?.attemptId;
  const reference = !entry.reportedHold && (entry.attempt?.phaseStartProtocol || entry.attempt?.privateCritiqueProtocol) &&
    typeof attemptId === 'string' && /^[a-z0-9][a-z0-9:_-]{1,159}$/i.test(attemptId) &&
    `If available, inspect the native workflow history for the original phase attempt ${attemptId} read-only.`;
  const state = {
    reserved: 'reserved; not inspected',
    missing: 'checkout path missing; branch publication not inferred',
    present: 'checkout registration verified; ' + (checkout.untracked
      ? 'untracked entries observed; tracked changes not inspected' : 'local changes not verified'),
    'not-verified': 'local state not verified; inspect the reserved checkout',
  }[checkout.state];
  return {
    checkout: 'Reserved branch ' + escapeProse(checkout.branch) +
      (checkout.name ? ', worktree ' + escapeProse(checkout.name) : ', worktree identifier unavailable') + ': ' + state + '.',
    next: escapeProse([entry.phase.id === 'checkpoint' && checkpointHold(entry.reason)?.action,
      entry.phase.id === 'promotion' && promotionHold(entry.reason),
      Object.hasOwn(controllerHolds, entry.phase.id) && controllerHolds[entry.phase.id].action,
      Object.hasOwn(predecessorHolds, entry.phase.id) && entry.reason === predecessorHolds[entry.phase.id] &&
        'Reconcile the original run and reserved successor read-only; do not replay or start another write.',
      reportedHoldAction(entry.reportedHold), entry.diagnostic && projectDiagnostic(entry.diagnostic)?.action]
      .filter(Boolean).join(' ') || holdNext[entry.phase.id] || 'Inspect this run and resolve the verified prerequisite before continuing.') +
      (checkout.state === 'present' ? ' Use git worktree list in this repository to locate the exact branch.' : '') +
      (reference ? ' ' + escapeProse(reference) : ''),
  };
}

const shortRevision = (value) => typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(value)
  ? value.slice(0, 7) : null;

function evidenceText(value) {
  if (!postMergeProse(value) || !/^[\p{L}\p{M}\p{N} .,()'-]+$/u.test(value) ||
    /\b(?:passwords?|passphrases?|secrets?|tokens?|credentials?|authorization|(?:api|access|private)[ -]?keys?)\b/i.test(value)) return null;
  return value;
}

export function displayPostMergeEvidence(result) {
  const root = githubRoot(result);
  const actions = `${root}/actions/runs/`;
  const merge = shortRevision(result.mergeCommit) ? `${root}/commit/${result.mergeCommit}` : null;
  return result.postMergeEvidence.map(({ check, source }) => ({
    check: evidenceText(check),
    source: typeof source === 'string' && source === source.trim() &&
      (source === merge || source.startsWith(actions) &&
        /^[1-9]\d{0,19}(?:\/job\/[1-9]\d{0,19})?$/.test(source.slice(actions.length)))
      ? source : null,
  }));
}

function selectOutcome(entry, scope, nativeStatus, draft, diagnostic) {
  const { phase, attempt, status, receipt, reason, mode, historical, submission } = entry;
  const { id } = phase;
  const [purpose, passed] = attempt?.critiqueRecovery && id === 'plan'
    ? ['Read the revised original plan without publishing.', 'Recovered the revised original plan without publishing.']
    : attempt?.critiqueRecovery && id === 'critique'
      ? ['Independently review the recovered plan, regardless of its risk signals.', narrative.critique[1]]
      : Object.hasOwn(narrative, id) ? narrative[id] : ['Wait for verified phase evidence.', 'No further outcome detail is available.'];
  const prefix = historical ? 'Reused predecessor evidence. '
    : status === 'passed' && mode === 'reconcile' ? 'Recovered existing evidence read-only. ' : '';
  const head = shortRevision(draft?.head);
  const at = head ? ` on ${head}` : '';
  let detail;
  let note;
  if (status === 'passed') {
    if (id === 'draft-critique' && receipt?.review) {
      detail = `Private critique round ${receipt.review.revision}: ${receipt.review.verdict}. Full report in this run's critique pages.`;
    } else if (id === 'draft-plan' && receipt?.writerHold) {
      detail = writerBlocked;
    } else if (id === 'draft-critique' && receipt?.accepted === false && receipt.feedback) {
      detail = 'Actionable critique returned the private plan. A new revision and independent critique are needed before publication.';
    } else if (id === 'draft-plan' && attempt?.inputs['draft-critique']?.accepted === false) {
      detail = 'Recorded a revised private plan after actionable critique; it still needs independent acceptance.';
    } else if (id === 'plan' && shortRevision(receipt?.fingerprint)) {
      detail = attempt?.critiqueRecovery
        ? `Recovered public plan revision ${shortRevision(receipt.fingerprint)} without publishing.`
        : `Published and verified plan revision ${shortRevision(receipt.fingerprint)} on the original issue.`;
    } else if (['implement', 'correct'].includes(id) && receipt) {
      const previous = shortRevision(receipt.previousHead);
      const revision = previous && head ? ` (${previous} → ${head})` : at;
      detail = id === 'correct' ? `Updated the same draft${revision}.` : `Published a draft${revision}.`;
      detail += receipt.validationState === 'pending' ? ' Repository gate pending.' : ' Candidate validated; review and proof still required.';
      const from = attempt?.inputs.correction?.from;
      const origin = id === 'correct' && (['review', 're-review'].includes(from) ? 'review'
        : ['validate', 'revalidate'].includes(from) ? 'repository validation' : from === 'proof' ? 'proof' : null);
      if (origin) detail += ` Repair followed a ${origin} finding.`;
    } else if (['validate', 'revalidate', 'review', 're-review', 'proof'].includes(id) &&
      (receipt?.feedback || receipt?.clean === false)) {
      const source = ['validate', 'revalidate'].includes(id) ? 'The repository gate'
        : id === 'proof' ? 'Proof' : 'Review';
      detail = `${source} found a defect${at}; correction is required.`;
    } else if (['validate', 'revalidate'].includes(id) && receipt?.exitCode === 0) {
      detail = `The exact candidate${at} passed the repository gate.`;
    } else if (['review', 're-review'].includes(id) && receipt?.clean === true) {
      detail = `Review found no actionable findings${at}.`;
    } else if (id === 'proof' && receipt?.result === 'proven') {
      detail = `Verified published delivery proof for the exact candidate${at}. See the proof comment for what was exercised.`;
    } else if (id === 'assess') {
      detail = `Verified the draft${at}, original issue linkage, review and proof. ${{
        merge: 'Next: merge-readiness checks.', ready: 'Next: ready eligibility.', draft: 'Stops at draft.',
      }[scope.endpoint] ?? ''}`.trimEnd();
    } else {
      detail = passed;
    }
  } else if (status === 'retrying' && receipt?.disposition === 'base-moved') {
    detail = 'An observed target advance requires independent verification before a new private revision.';
  } else if (receipt?.disposition === 'handoff-unusable' && ['blocked', 'retrying'].includes(status)) {
    detail = 'Private plan handoff could not be used. No substantive critique was recorded; a fresh handoff is needed.';
  } else if (id === 'ship' && ['queued', 'submitted'].includes(submission?.state)) {
    detail = submission.state === 'queued' ? 'Native queue admission observed; merge is not verified.'
      : 'Native merge submission observed; merge is not verified.';
    detail += ' Check the existing outcome read-only.';
  } else if (status === 'blocked' || status === 'interrupted') {
    const reported = status === 'blocked' && reportedHoldText(entry.reportedHold, id === 'draft-critique' ? 'Private Plan Critique' : phase.title);
    note = [reported, diagnostic?.message].filter(Boolean).join(' ') || holdReason(id, reason);
    const state = status === 'blocked' ? 'On hold.' : 'No verified outcome; reconcile read-only.';
    detail = `${state} ${note ?? unavailableReason}${diagnostic ? ` ${diagnostic.action} Ref: ${diagnostic.reference.slice(0, 12)}.` : ''}`;
  } else if (id === 'draft-critique' && phase.privateRetry && ['started', 'awaiting-evidence'].includes(status)) {
    detail = 'Retry the same private plan revision after an unusable handoff.';
  } else {
    const pending = {
      started: mode === 'reconcile'
        ? 'The previous dispatch has no verified result. Check existing evidence read-only; do not repeat the write.'
        : purpose,
      skipped: id === 'critique' ? 'No recorded plan risk triggered a separate critique under the pinned policy.'
        : 'This phase was not dispatched.',
      pending: purpose,
      'capability-hold': 'The pinned model/effort is unavailable. Resume this run when the pair returns.',
      'awaiting-evidence': attempt?.panelProtocol && ['review', 're-review'].includes(id)
        ? 'Panel intent recorded. Resume uses verified lens receipts and recovers or starts only unfinished lenses.'
        : mode === 'reconcile' ? 'Read-only recovery intent recorded; no verified result is recorded yet.'
        : ['paused', 'halted', 'error'].includes(nativeStatus)
          ? 'Original intent has no verified outcome. On explicit resume, reconcile the existing effect without replay.'
          : 'Dispatch intent recorded; no verified result is recorded yet.',
    };
    detail = [unresolvedCapability, developerPending].includes(reason) ? reason :
      Object.hasOwn(pending, status) ? pending[status] : 'No verified outcome is available for this entry.';
  }
  return {
    detail: escapeProse(diagnostic || entry.reportedHold || id === 'checkpoint' ? `${prefix}${detail}` : clip(`${prefix}${detail}`)),
    ...(note ? { reason: escapeProse(entry.reportedHold ? note : clip(note)) } : reason ? { reason: unavailableReason } : {}),
  };
}

export function describeProgress(entry, scope, nativeStatus, labels, checkout) {
  const { phase, attempt, candidate, status, receipt, mode, historical } = entry;
  const { id, title } = phase;
  const root = githubRoot(scope);
  const bound = status === 'passed' && receipt?.pr && receipt?.head ? receipt
    : attempt?.inputs.correct ?? attempt?.inputs.implement ?? candidate;
  const draft = Number.isSafeInteger(bound?.pr) && bound.pr > 0 && shortRevision(bound.head)
    ? { number: bound.pr, head: bound.head, url: `${root}/pull/${bound.pr}` } : null;
  const links = [];
  const add = (label, url) => links.push({ label, url });
  const comment = receipt?.commentId;
  const publication = receipt?.publication?.id;
  if (status === 'passed') {
    if (id === 'plan' && Number.isSafeInteger(comment) && comment > 0)
      add('Plan comment', `${root}/issues/${scope.issue}#issuecomment-${comment}`);
    if (draft) {
      const label = { implement: 'Draft PR', correct: 'Corrected draft', assess: 'Verified draft', 'verify-ready': 'Ready PR' }[id];
      if (label) add(label, draft.url);
      if (id === 'proof' && receipt?.result === 'proven' && Number.isSafeInteger(comment) && comment > 0)
        add('Proof comment', `${draft.url}#issuecomment-${comment}`);
      if (['publish-review', 'publish-re-review'].includes(id) && Number.isSafeInteger(publication) && publication > 0)
        add('Panel review', `${draft.url}#pullrequestreview-${publication}`);
    }
    if (id === 'verify-merge' && shortRevision(receipt?.mergeCommit))
      add('Verified merge commit', `${root}/commit/${receipt.mergeCommit}`);
  }
  const diagnostic = status === 'blocked' && projectDiagnostic(entry.diagnostic);
  const outcome = selectOutcome(entry, scope, nativeStatus, draft, diagnostic);
  const correction = recoveryDetail(entry.recovery, status);
  const detail = correction && `${escapeProse(correction)} ${status === 'retrying' ? '' : outcome.detail}`.trim();
  return {
    issue: { number: scope.issue, url: `${root}/issues/${scope.issue}` },
    pr: draft, phase: title, status, ...outcome,
    ...(diagnostic ? { phaseId: id, diagnostic } : {}),
    ...(status === 'blocked' ? { phaseId: id, ...holdGuidance(entry, scope, checkout),
      ...(entry.reportedHold ? { reportedHoldRef: entry.reportedHold.reference } : {}) } : {}),
    ...(detail ? { detail: diagnostic || entry.reportedHold ? detail : clip(detail) } : {}),
    ...(attempt?.baseMovement ? { baseSha: attempt.scope.baseSha } : {}),
    ...(links.length ? { links } : {}),
    ...(attempt && ['started', 'awaiting-evidence', 'passed', 'blocked'].includes(status)
      ? { requestedModel: attempt.selection.model, requestedEffort: attempt.selection.reasoningEffort } : {}),
    ...(status === 'awaiting-evidence' && nativeStatus ? { nativeStatus } : {}),
    ...(labels ? { usage: historical ? [] : stepUsage({ attempt, mode, status }, labels) } : {}),
  };
}

const recoveryDetails = {
  'missing-reply': 'No structured reply',
  'missing-correlation': 'Missing reply identity',
  'invalid-status': 'Invalid reply status',
  'invalid-shape': 'Invalid reply fields',
  'invalid-receipt': 'Incomplete phase evidence',
  'false-start-veto': 'Worker rejected a controller-verified start',
};
const recoveryActions = {
  'recover-reply': 'reuse verified evidence from the same native call',
  reread: 'repeat only the affected read-only check',
  'recheck-publication': 'independently check the existing publication',
  'verify-no-effect': 'check current publication and live gates read-only',
  redispatch: 'allow one corrected publication after verified no-effect evidence',
  'observe-effect': 'observe the existing publication without another write',
};
function recoveryDetail(recovery, status) {
  if (!recovery || !Object.hasOwn(recoveryDetails, recovery.discrepancy) ||
    !Object.hasOwn(recoveryActions, recovery.action)) return;
  const state = status === 'passed' ? 'Verified action' : status === 'blocked' ? 'Attempted action' : 'Recovery action';
  return `${recoveryDetails[recovery.discrepancy]}. ${state}: ${recoveryActions[recovery.action]}.`;
}

const displayTime = (value) => value?.slice(0, 19) ?? 'unavailable';
const logStamp = () => `[${displayTime(localTimestamp(Date.now()))}]`;
const link = (label, url) => `[${label}](${url})`;

export function logEntry(ctx, scope, action, phase, pr) {
  try {
    const root = githubRoot(scope);
    const issue = link(`Issue #${scope.issue}`, `${root}/issues/${scope.issue}`);
    const candidate = pr ? link(`PR #${pr}`, `${root}/pull/${pr}`) : 'PR not yet published';
    ctx.log(`${logStamp()} ${issue} | ${candidate} | Factory: ${action}. Endpoint: ${scope.endpoint}. ${phase}.`);
  } catch { /* Entry visibility must not change execution. */ }
}

function formatCredits(step) {
  return step.aiCredits === null ? 'AI Credits unavailable'
    : `${step.aiCredits} AI Credits${step.coverage === 'so-far' ? ' so far' : ''}`;
}

const thinking = { none: 'None', minimal: 'Minimal', low: 'Low', medium: 'Medium',
  high: 'High', xhigh: 'Extra high', max: 'Maximum' };
const modelName = (id, names) => id == null ? 'unreported'
  : names && Object.hasOwn(names, id) ? names[id] : 'display name unavailable';
const thinkingName = (id) => Object.hasOwn(thinking, id) ? thinking[id] : 'unreported';
const capitalize = (status) => status[0].toUpperCase() + status.slice(1);

function formatModel(model, effort, step, names) {
  const requested = `${modelName(model, names)} / ${thinkingName(effort)}`;
  if (!step) return `Model / thinking requested: ${requested}`;
  const actual = `${modelName(step.model.resolved, names)} / ${thinkingName(step.reasoningEffort.resolved)}`;
  const matches = step.model.resolved === model && step.reasoningEffort.resolved === effort;
  return `Model / thinking used: ${actual}${matches ? '' : ` (requested: ${requested})`}`;
}

export function logProgress(ctx, scope, entry, usage, modelNames) {
  const item = describeProgress(entry, scope, undefined, usage);
  const links = item.links?.filter(({ url }) => url !== item.pr?.url)
    .map(({ label, url }) => link(label, url)).join(' | ');
  const issue = link(`Issue #${item.issue.number}`, item.issue.url);
  const pr = item.pr ? `${link(`PR #${item.pr.number}`, item.pr.url)} (\`${item.pr.head.slice(0, 7)}\`)` : 'PR not yet published';
  const step = item.usage?.find((record) => record.attempt === entry.mode);
  const model = entry.attempt
    ? ` ${formatModel(entry.attempt.selection.model, entry.attempt.selection.reasoningEffort,
      item.status === 'started' ? undefined : step ?? { model: {}, reasoningEffort: {} }, modelNames)}.` : '';
  const usageLabel = [step?.lens && `${step.lens} lens`, step?.attempt === 'reconcile' && 'recovery'].filter(Boolean).join(', ');
  const measurement = step ? ` Usage${usageLabel ? ` (${usageLabel})` : ''}: ${formatCredits(step)}.` : '';
  // A visibility failure must not change execution or receipt handling.
  try {
    ctx.log(`${logStamp()} ${issue} | ${pr} | ${item.phase}: ${capitalize(item.status)}. ${item.detail}${model}${measurement}${links ? ` ${links}` : ''}`);
    const review = critiquePageEntry(entry);
    if (review) for (const line of critiquePageLines(review)) ctx.log(line);
  } catch { /* The native run and local journal remain authoritative. */ }
}

export function critiquePageEntry({ attempt, phase, receipt }) {
  if (phase.id === 'draft-critique') return receipt?.review;
  if (!receipt?.writerHold) return;
  return { attemptId: attempt.attemptId, binding: attempt.binding, issue: attempt.scope.issue, baseSha: attempt.scope.baseSha,
    revision: attempt.inputs.privatePlanning.revision, planFingerprint: attempt.inputs['draft-plan'].fingerprint,
    verdict: 'writer-hold', ...receipt.writerHold, findings: [], advisories: [], dispositions: [],
    outstanding: attempt.inputs.privatePlanning.open.map(({ id }) => id) };
}

export function formatCritiquePage(status, page) {
  const { privateReviewPages: pages, ...view } = status;
  const item = pages?.[page - 1];
  return { runId: view.runId, issue: view.issue, page, totalPages: pages?.length ?? 0,
    ...(item ? { report: critiquePageLines(item).join('\n') } :
      { report: view.timelineStatus ?? 'No verified private critique at this page.' }) };
}

function critiquePageLines(item) {
  const { revision, planFingerprint, verdict, attemptId, issue, baseSha, binding, handoffFingerprint, findings, advisories,
    dispositions, condition, nextStep, outstanding } = item;
  const plain = (value) => escapeProse(value).replace(/https?:\/\//gi, (prefix) => prefix.replace(':', '&#58;'));
  return [
    `Issue #${issue} · private plan revision ${revision} (${planFingerprint}) · ${verdict}`,
    `Attempt: ${escapeProse(attemptId)}; base: ${baseSha}; binding: ${binding}${handoffFingerprint ? `; handoff: ${handoffFingerprint}` : ''}`,
    ...[[findings, 'Finding'], [advisories, 'Advisory']].flatMap(([items, label]) => items.flatMap(
      ({ id, cause, observation, impact, resolution, evidence }) => [
        `${label} ${escapeProse(cause)} (${id})`,
        `  Observation: ${plain(observation)}`,
        `  Impact: ${plain(impact)}`,
        `  Resolution: ${plain(resolution)}`,
        `  Evidence: ${plain(evidence)}`,
      ])),
    ...dispositions.map(({ id, state, evidence }) => `Finding ${id}: ${state}. Evidence: ${plain(evidence)}`),
    ...(outstanding.length ? [`Outstanding finding IDs: ${outstanding.join(', ')}`] : []),
    ...(condition ? [`Unmet condition: ${plain(condition)}`] : []),
    ...(nextStep ? [`Next step: ${plain(nextStep)}`] : []),
  ];
}

const outcomeLabel = {
  'verified-draft': 'Verified draft PR',
  'verified-ready': 'Verified ready PR',
  'verified-merge': 'Merged and issue closure verified',
  blocked: 'On hold',
  retrying: 'Handoff failed',
  pending: 'Not started',
  interrupted: 'Interrupted; awaiting reconciliation',
};

const duration = (milliseconds) => {
  if (!Number.isSafeInteger(milliseconds) || milliseconds < 0) return 'Unavailable';
  if (milliseconds > 0 && milliseconds < 1000) return `${milliseconds}ms`;
  const seconds = Math.floor(milliseconds / 1000);
  const parts = [Math.floor(seconds / 3600) && `${Math.floor(seconds / 3600)}h`,
    Math.floor(seconds / 60) % 60 && `${Math.floor(seconds / 60) % 60}m`, `${seconds % 60}s`];
  return parts.filter(Boolean).join(' ');
};
const row = (...cells) => `| ${cells.map((cell) => cell.replaceAll('|', '\\|').replace(/\s+/g, ' ').trim()).join(' | ')} |`;
const columns = '| Phase | Status | Summary | Elapsed | AIC | Model | Thinking |\n| --- | --- | --- | ---: | ---: | --- | --- |';
const missing = '—';
const measurable = (value) => Number.isSafeInteger(value) && value >= 0;
const formatNanoAiu = (value) => `${value / 1_000_000_000n}${`.${String(value % 1_000_000_000n).padStart(9, '0')}`.replace(/\.?0+$/, '')}`;
const setting = (requested, resolved, name) => resolved === requested ? name(resolved)
  : `${name(resolved)} (requested: ${name(requested)})`;

function phaseRows(item, names, { reconciled = false, asOf, prefix = [] } = {}) {
  const { phase, status, usage, detail } = item;
  const links = item.links?.map(({ label, url }) => link(label, url)) ?? [];
  const description = [detail, ...links].join(' ');
  const label = status === 'pending' ? 'Not started'
    : status === 'awaiting-evidence' && item.nativeStatus === 'running' ? 'Running'
      : capitalize(status.replaceAll('-', ' '));
  if (!usage.length) return [row(...prefix, phase, label, description, missing, missing, missing, missing)];
  if (usage.every((step) => step.lens)) {
    return [
      row(...prefix, phase, label, description, missing, missing, missing, missing),
      ...usage.map((step) => row(...prefix,
        `${phase} (${step.lens} lens${step.attempt === 'reconcile' ? ', recovery' : ''})`, missing,
        'Worker usage only; see the panel outcome above.',
        duration(Date.parse(step.endedAt ?? (label === 'Running' ? asOf : null)) - Date.parse(step.startedAt)),
        step.aiCredits === null ? 'Unavailable' : `${step.aiCredits}${step.coverage === 'so-far' ? ' so far' : ''}`,
        setting(step.model.requested, step.model.resolved, (id) => modelName(id, names)),
        setting(step.reasoningEffort.requested, step.reasoningEffort.resolved, thinkingName))),
    ];
  }
  const outcomeIndex = reconciled ? Math.max(0, usage.findIndex((step) => step.attempt === 'reconcile' && !step.lens)) : 0;
  return usage.map((step, index) => {
    const recovery = step.attempt === 'reconcile';
    const superseded = reconciled && !recovery && !step.lens && outcomeIndex !== index;
    const qualifier = [step.lens && `${step.lens} lens`, recovery && 'recovery'].filter(Boolean).join(', ');
    const end = step.endedAt ?? (label === 'Running' && !superseded ? asOf : null);
    return row(...prefix, `${phase}${qualifier ? ` (${qualifier})` : ''}`, superseded ? 'Reconciled' : label,
      superseded ? 'Original attempt; see read-only recovery below.'
        : index === outcomeIndex ? description : 'See the phase outcome above.',
      duration(Date.parse(end) - Date.parse(step.startedAt)),
      step.aiCredits === null ? 'Unavailable' : `${step.aiCredits}${step.coverage === 'so-far' ? ' so far' : ''}`,
      setting(step.model.requested, step.model.resolved, (id) => modelName(id, names)),
      setting(step.reasoningEffort.requested, step.reasoningEffort.resolved, thinkingName));
  });
}

export function formatStatus(status, modelNames) {
  const guidance = [];
  const rows = (status.items ?? [status]).map(({ issue, endpoint, timeline, current, timelineStatus }, index) => {
    const number = issue.split('/').at(-1);
    const pr = timeline?.findLast((entry) => entry.pr)?.pr;
    const prefix = [link(`Issue #${number}`, issue), pr ? link(`PR #${pr.number}`, pr.url) : missing, endpoint];
    const result = status.items ? status.result?.items?.[index] : status.result;
    const phase = current ?? timeline?.findLast((entry) => entry.status === 'passed');
    if (phase?.status === 'blocked' && phase.checkout) {
      guidance.push(`${prefix[0]} — ${phase.checkout} Next: ${phase.next}${phase.followUp ? ' ' + phase.followUp : ''}`);
    } else if (phase?.next) {
      guidance.push(`${prefix[0]} — Next: ${phase.next}`);
    }
    if (!phase || (result?.phase && phase.status === 'pending')) {
      return row(...prefix, result?.phase ?? missing, outcomeLabel[result?.status] ?? 'Unavailable',
        result?.reason ?? (timelineStatus ? `Timeline ${timelineStatus}.` : 'No verified phase.'), missing, missing, missing, missing);
    }
    return phaseRows({ ...phase, usage: phase.usage.slice(-1) }, modelNames, { asOf: status.asOf, prefix })[0];
  });
  const header = columns.split('\n').map((line, index) => index === 0
    ? `| Issue | PR | Endpoint ${line}` : `| --- | --- | --- ${line}`);
  const mergeState = {
    'not-submitted': 'Not submitted by this continuation',
    'submitted-unverified': 'Submission observed; merge not verified',
    'queued-unverified': 'Queue admission observed; merge not verified',
    'merged-unverified': 'Ship recorded a merge; final verification is incomplete',
    'verified-merged': 'Merge and original issue closure verified',
    unknown: 'Submission outcome unknown; read-only reconciliation only',
  }[status.mergeState];
  return [`Factory status: ${capitalize(status.nativeStatus)}${status.result?.status ? ` — ${outcomeLabel[status.result.status] ?? status.result.status}` : ''}${status.attention === 'input-required' ? ' — Input required' : ''}`,
    ...(mergeState ? [`Merge: ${mergeState}.`] : []),
    ...(status.items ?? [status]).flatMap(({ issue, critiquePages }) => critiquePages
      ? [`Issue #${issue.split('/').at(-1)} has ${critiquePages} private critique page(s). Read via this issue's exact-run status with critiquePage (starting at 1).`] : []),
    '', ...header, ...rows, ...(guidance.length ? ['', ...guidance] : [])].join('\n');
}

function overviewCredits(native, workers) {
  const total = native.consumed?.nanoAiu;
  if (measurable(total)) return `${formatNanoAiu(BigInt(total))} (native total)`;
  if (!Array.isArray(workers)) return 'Unavailable';
  const attempts = new Map();
  const calls = new Map();
  let partial = !measurable(native.totalSpawnedAgentCount);
  for (const agent of workers) {
    if (agent?.runId !== native.runId || typeof agent.agentId !== 'string' || !agent.agentId ||
      typeof agent.toolCallId !== 'string' || !agent.toolCallId) {
      partial = true;
      continue;
    }
    const credit = measurable(agent.consumedNanoAiu) ? agent.consumedNanoAiu : null;
    const previous = attempts.get(agent.agentId);
    attempts.set(agent.agentId, previous === undefined ? { call: agent.toolCallId, credit } :
      previous?.call === agent.toolCallId && previous.credit === credit ? previous : null);
    const owner = calls.get(agent.toolCallId);
    calls.set(agent.toolCallId, owner === undefined || owner === agent.agentId ? agent.agentId : null);
  }
  let sum = 0n, measured = 0;
  for (const [id, attempt] of attempts) {
    if (!attempt || attempt.credit === null || calls.get(attempt.call) !== id) {
      partial = true;
      continue;
    }
    sum += BigInt(attempt.credit);
    measured++;
  }
  partial ||= attempts.size !== native.totalSpawnedAgentCount;
  return measured ? `${formatNanoAiu(sum)} (${partial ? 'partial workers' : 'workers only'})` : 'Unavailable';
}

const overviewText = (value) => typeof value === 'string' && value.trim()
  ? value.trim().replace(/\s+/g, ' ').slice(0, 96).replace(/[!"#&'()*<>[\\\]_`{|}~]/g, (char) => `&#${char.charCodeAt(0)};`)
  : missing;

function overviewRow({ native, scopes, items, attention, observedAt, workers }) {
  const status = {
    pending: 'Awaiting approval',
    running: attention === 'input-required' ? 'Waiting for input' : 'Running',
    paused: 'Paused (resumable)',
    halted: 'Halted (resumable)',
    error: 'Error (resumable)',
  }[native.status];
  const issueLink = (scope) => link(`#${scope.issue}`, `${githubRoot(scope)}/issues/${scope.issue}`);
  const show = (scope, item, batch) => {
    const root = githubRoot(scope);
    const pr = item.current?.pr ?? item.timeline?.findLast((entry) => entry.pr)?.pr;
    const step = overviewText(native.status === 'pending' && item.current?.status === 'pending'
      ? undefined : item.current?.phase);
    return [
      issueLink(scope),
      Number.isSafeInteger(pr?.number) && pr.number > 0 ? link(`#${pr.number}`, `${root}/pull/${pr.number}`) : missing,
      batch ? `#${scope.issue}: ${step}` : step,
    ];
  };
  let cells;
  let label = status;
  if (scopes.length === 1) {
    cells = show(scopes[0], items[0], false);
  } else {
    const running = [];
    const queued = [];
    let unknown = 0;
    for (const [ordinal, item] of items.entries()) {
      if (item.timelineStatus) unknown++;
      else if (item.current && (item.current.status !== 'pending' || item.timeline?.some(({ status }) => status === 'passed'))) {
        running.push(show(scopes[ordinal], item, true));
      } else if (item.current?.status === 'pending') queued.push(scopes[ordinal]);
    }
    const limit = 3;
    const visible = running.slice(0, limit);
    if (visible.length) {
      cells = [0, 1, 2].map((index) => visible.map((item) => item[index]).join('; '));
    } else {
      const members = queued.length ? queued : scopes;
      const issues = members.slice(0, limit).map(issueLink);
      if (members.length > limit) issues.push(`+${members.length - limit} more`);
      cells = [issues.join('; ') || missing, missing,
        unknown ? 'No active item verified' : queued.length === items.length ? 'No item started' : 'No active item'];
    }
    if (running.length > visible.length) label += `; +${running.length - visible.length} more active`;
    label += `; ${queued.length} queued`;
    if (unknown) label += `; ${unknown} item status unavailable`;
  }
  const startedAt = native.startedAt;
  const elapsed = localTimestamp(startedAt) && localTimestamp(observedAt) ? duration(observedAt - startedAt) : 'Unavailable';
  return row(...cells, label, overviewCredits(native, workers), elapsed);
}

export function formatOverview(rows, coverage, asOf) {
  const heading = `Factory workflows in this CLI session (as of ${localTimestamp(asOf) ?? 'unavailable'})`;
  if (coverage === 'unavailable') return `${heading}\n\nNative workflow listing is unavailable.`;
  const caveat = coverage === 'incomplete' ? '\n\nCoverage is incomplete; only verified workflows are shown.' : '';
  if (!rows.length) return `${heading}${caveat}\n\n${coverage === 'complete'
    ? 'No active Factory workflows were found.' : 'No active Factory workflow could be verified in this snapshot.'}`;
  return [heading + caveat, '',
    '| Issue | PR | Current step | Status | AI credits used so far | Elapsed |',
    '| --- | --- | --- | --- | ---: | ---: |',
    ...rows.map(overviewRow), '',
    'Credits show the native run total or measured direct workers only, at the run observation. Elapsed is wall-clock time from run start.',
  ].join('\n');
}

export function formatFinish(items, labels, modelNames, startedAt, endedAt = Date.now()) {
  const counts = new Map();
  const observed = [];
  const details = items.map(({ scope, result, timeline, checkout, followUp }) => {
    const label = outcomeLabel[result.status] ?? 'Outcome unavailable';
    counts.set(label, (counts.get(label) ?? 0) + 1);
    const issue = link(`Issue #${scope.issue}`, `${githubRoot(scope)}/issues/${scope.issue}`);
    const plan = timeline.find(({ phase, status }) => phase.id === 'plan' && status === 'passed')?.receipt;
    const evidence = timeline.map((entry) => describeProgress(entry, scope, undefined, labels, checkout));
    const pr = evidence.findLast((item) => item.pr)?.pr;
    const phase = Object.hasOwn(narrative, result.phase) || Object.hasOwn(controllerHolds, result.phase) ||
      ['checkpoint', 'promotion'].includes(result.phase)
      ? result.phase : null;
    const displayedHold = displayHoldReason(result.phase, result.reason);
    const holdInRow = timeline.findLastIndex((entry) => entry.phase.id === result.phase && entry.status === result.status &&
      entry.reason === result.reason && (!entry.reportedHold || entry.reportedHold.reference === result.reportedHoldRef));
    const callableDiagnostic = result.diagnostic?.reference && evidence.findLast((item) =>
      item.phaseId === result.phase && item.diagnostic?.reference === result.diagnostic.reference)?.diagnostic;
    const guidance = result.status === 'blocked' && (evidence[holdInRow] ??
      holdGuidance({ phase: { id: phase } }, scope, checkout));
    const outcome = [
      issue,
      `Outcome: ${label}${phase ? ` (${phase})` : ''}`,
      ...(result.status !== 'verified-merge' && timeline.some(({ phase, status }) => phase.id === 'ship' && status === 'passed')
        ? ['Ship recorded a merge; final acceptance is not verified.'] : []),
      ...(plan?.postMergeChecks ? [`Post-merge checks: ${result.status === 'verified-merge' ? 'Verified' : 'Not yet verified'} (${plan.postMergeChecks.length}).`] : []),
      ...(result.reason && holdInRow < 0 ? [`Why: ${displayedHold}`] : []),
      ...(result.reviewMetrics ? [
        `Review corrections: ${result.reviewMetrics.sourceCorrections} source batches, ${result.reviewMetrics.fullPanels} full panels.`,
        `Council dispositions: ${Object.entries(result.reviewMetrics.dispositions)
          .map(([kind, count]) => `${kind}: ${count}`).join(', ') || 'none'}.`,
        ...(result.deferredTracking ?? []).map(({ finding, url, gap }) =>
          `Deferred ${escapeProse(finding)}: ${url ? link('Issue', url) : `tracking unavailable (${escapeProse(gap)})`}.`),
      ] : []),
      pr ? link(`PR #${pr.number}`, pr.url) : 'PR: No verified PR receipt',
      ...(guidance ? [guidance.checkout, `Next: ${holdInRow < 0 && callableDiagnostic ? escapeProse(callableDiagnostic.action) : guidance.next}${followUp ? ' ' + followUp : ''}`] : []),
    ];
    const rows = evidence.flatMap((item, index) => {
      observed.push(...item.usage);
      return phaseRows(item, modelNames, { reconciled: timeline[index].mode === 'reconcile' });
    });
    return { outcome: outcome.join('\n'), rows };
  });
  const summary = items.length === 1 ? [...counts.keys()][0]
    : [...counts].map(([label, count]) => `${count} ${label.toLowerCase()}`).join('; ');
  const measured = observed.filter((step) => step.nanoAiu !== null);
  const nanoAiu = measured.reduce((sum, step) => sum + BigInt(step.nanoAiu), 0n);
  const credits = formatNanoAiu(nanoAiu);
  const coverage = [
    measured.length !== observed.length && 'partial',
    measured.some(({ coverage }) => coverage === 'so-far') && 'so far',
  ].filter(Boolean).join(', ');
  const total = row('**Total**', '—', 'Run wall-clock time; measured worker AIC.',
    Number.isSafeInteger(startedAt) && startedAt > 0 ? duration(endedAt - startedAt) : 'Unavailable',
    measured.length ? `${credits}${coverage ? ` (${coverage})` : ''}` : observed.length ? 'Unavailable' : missing,
    missing, missing);
  return [`${logStamp()} Factory summary: ${summary}`, ...details.map(({ outcome, rows }, i) =>
    `${outcome}\n\n${[columns, ...rows, ...(i === details.length - 1 ? [total] : [])].join('\n')}`)].join('\n\n');
}
