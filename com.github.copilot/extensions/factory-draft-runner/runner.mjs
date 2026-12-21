import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { isAbsolute, win32 } from 'node:path';
import { evaluateFactoryProcess } from '../../../skills/factory/scripts/process-gates.mjs';
import { githubRoot, isCanonicalGitHubRepository, storedGitHubHost } from '../../../skills/setup-repo/scripts/github-target.mjs';
import { panelBodyLimit, panelIntakeVersion, reviewPanelAttempts, verifyPanelPublication } from '../../../skills/factory/scripts/review-panel.mjs';
import { digest } from './journal.mjs';
import { OwnerContextHold } from './owner-context.mjs';
import { coordinationSnapshot, coordinationStale, decisionBalance, decisionRecord, developerPending, isCoordinatorRejection,
  usesWorkflowCoordinator, verifyCoordinationPin } from './coordination.mjs';
import { handoffFailure, privateRetryKey, verifyPrivateOutcome } from './private-critique.mjs';
import { assertPrivateDraft, critiqueRoundsVersion, recordRound, reviewAccounting, roundBudget, roundExternal, roundStalled, roundUnavailable,
  writerBlocked, writerCondition } from './critique-rounds.mjs';
import { baseObservation, baseRevalidation, baseTransitionKey, recordBaseTransition, sameBaseBaseline, sameTriageRequirements,
  scopeAtBase, validBaseBaseline, verifyTransitionFrontier } from './private-base.mjs';
import { assessmentUnattributed, checkedPhaseEntry, checkPhaseReply, PhaseStartError, phaseResultFailure, phaseStart, phaseStartFailure,
  phaseStartKey, rememberProducer, usesNativeAssessment, usesPhaseStart, verifyPhaseStart, workerStartFailure } from './phase-start.mjs';
import { checkWorkerReservation, readOnlyRecovery, recoveryExhausted, recoveryHold, recoveryPacket, recoveryPending,
  replyDiscrepancy, reserveWorkerRecovery, reviewPublication, verifiedRecoveryKeys, verifyRecoveredOutcome } from './worker-recovery.mjs';
import { capabilityHold, inventoryDiagnostic, missingInventory, projectDiagnostic, publicationCapabilityDiagnostic,
  runtimeCapabilityDiagnostic, unavailablePathDiagnostic,
  unresolvedCapability, validAssessment, verifyWorkerDiagnostic } from './capability-holds.mjs';
import { readReportedHold, saveReportedHold, verifyReportedHold } from './reported-hold.mjs';

export const dispatchCapabilityHold = Symbol('dispatch capability hold');
export const dispatchDeveloperInput = Symbol('dispatch developer choice');
export const unresolvedReviewFinding = 'A previous finding lacks an explicit current-head disposition from an independent reviewer.';

const sha = (value) => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const fingerprint = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const bounded = (value, max = 160) => typeof value === 'string' && value.trim().length > 0 &&
  value.length <= max && !/[\x00-\x1f]/.test(value);
const positive = (value) => Number.isSafeInteger(value) && value > 0;
const distinct = (from, to) => from !== to;
const likelyRef = (value) => bounded(value) && /^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/.test(value) &&
  !value.includes('..') && value.split('/').every((part) => part && !part.startsWith('.') && !part.endsWith('.lock')) &&
  !value.endsWith('.');

export function bindScope(input) {
  const host = storedGitHubHost(input?.host);
  const { deliveryPolicy: policy, endpoint: requested } = input ?? {};
  const endpoint = requested ?? policy?.defaultEndpoint;
  const selection = policy?.selection ?? (requested === undefined ? 'default' : 'explicit');
  const deliveryPolicy = policy && { baseSha: policy.baseSha, sha256: policy.sha256,
    defaultEndpoint: policy.defaultEndpoint, selection };
  assert(policy === undefined || policy && typeof policy === 'object' && !Array.isArray(policy) &&
    Object.keys(policy).every((key) => ['baseSha', 'sha256', 'defaultEndpoint', 'selection'].includes(key)) &&
    policy.baseSha === input.baseSha && ['draft', 'ready'].includes(policy.defaultEndpoint) &&
    (fingerprint(policy.sha256) || policy.sha256 === null && policy.defaultEndpoint === 'draft') &&
    (selection === 'explicit' && requested !== undefined || selection === 'default' && endpoint === policy.defaultEndpoint),
  'Delivery policy must bind a valid non-merge default to the exact base');
  assert((requested === undefined || requested === endpoint) &&
    (['draft', 'ready'].includes(endpoint) && input.mergeConsent === undefined ||
    endpoint === 'merge' && requested === 'merge' && input.mergeConsent === '--runner --merge') &&
    (endpoint !== 'ready' || deliveryPolicy) && input.backend === 'subagent' &&
    isCanonicalGitHubRepository(input.repository) &&
    positive(input.issue) && bounded(input.actor) && /^[a-zA-Z0-9_-]+$/.test(input.actor) &&
    bounded(input.authorityRef) && likelyRef(input.base) && sha(input.baseSha) &&
    likelyRef(input.branch) && distinct(input.branch, input.base) &&
    bounded(input.worktree, 1024) && (isAbsolute(input.worktree) || /^[a-zA-Z]:[\\/]/.test(input.worktree) &&
      win32.isAbsolute(input.worktree)), 'One bound GitHub issue, base, isolated checkout and explicit endpoint authority are required');
  const { repository, issue, actor, authorityRef, base, baseSha, branch, worktree, backend } = input;
  return { repository, issue, actor, authorityRef, base, baseSha, branch, worktree, endpoint, backend,
    ...(endpoint === 'merge' ? { mergeConsent: input.mergeConsent } : {}), ...(deliveryPolicy ? { deliveryPolicy } : {}),
    ...(host ? { host } : {}) };
}

export const issueKey = ({ host, repository, issue }) => {
  const stored = storedGitHubHost(host);
  return `kickoff:${stored ? `host-${digest([stored, repository])}` : repository}#${issue}`;
};
export const implementRetryKey = (scope) => `${issueKey(scope)}:retry-implement`;
export const phases = [
  { id: 'triage', title: 'Triage', profile: 'planning', skill: 'triage',
    work: 'Assess this exact issue for readiness; read GitHub and verify actor/base/acceptance, ownership and checkout prereqs. Do not select another issue or mutate anything.' },
  { id: 'plan', title: 'Plan', profile: 'planning', skill: 'plan-issue',
    work: 'Publish and verify the full plan on the original issue with planId equal to attemptId. Return its canonical comment URL, ID, SHA-256 body fingerprint and explicit list of process risk signals.' },
  { id: 'critique', title: 'Plan critique', profile: 'review', skill: 'review',
    work: 'Read the exact plan and challenge its invariants and coverage using the Factory process contract. No GitHub writes. Pass only if accepted; otherwise return blocked.' },
  { id: 'verify-recovered-plan', title: 'Verify recovered plan', profile: 'planning', skill: 'plan-issue',
    work: 'Recheck the recovered plan and live kickoff prerequisites read-only, immediately before Implement.' },
  { id: 'implement', title: 'Implement', profile: 'implementation', skill: 'implement',
    work: 'Use the exact prepared branch/worktree destination, verified original plan and any accepted critique. Create or recover only this worktree, implement, validate, push and publish one draft. Return its canonical number, head and complete validation receipt reference; return blocked if a prerequisite changed. Do not repair via another attempt.' },
  { id: 'validate', title: 'Validate PR', profile: 'delivery', skill: 'candidate-validation',
    work: 'As a separate visible validation-only worker, run the trusted repository gate attached on the exact frozen draft. Verify the completed receipt and recheck the candidate.' },
  { id: 'review', title: 'Review', profile: 'review', skill: 'review',
    work: 'Review the bound draft and required checks at the exact head/base. Advisory only; pass only when no actionable findings remain. Return the stable review evidence reference.' },
  { id: 'publish-review', title: 'Publish panel review', profile: 'delivery', skill: 'post',
    work: 'Publish the exact consolidated panel as one revision-bound COMMENT. Do not approve or edit source.' },
  { id: 'correct', title: 'Correct the draft', profile: 'implementation', skill: 'address',
    work: 'Address exactly the attached Review finding in one correction batch. Verify the existing plan covers it, preserve the same PR, draft state, branch and base, validate and push normally. No reply to a nonexistent thread, no unrelated changes, no new attempt.' },
  { id: 'revalidate', title: 'Validate corrected PR', profile: 'delivery', skill: 'candidate-validation',
    work: 'Run the same attached repository gate on the corrected exact draft. Never reuse old-head validation.' },
  { id: 're-review', title: 'Re-review the corrected draft', profile: 'review', skill: 'review',
    work: 'Review the corrected candidate and verify the finding no longer applies and the fix introduced no consequential regressions. Return blocked if more work is needed; do not edit.' },
  { id: 'publish-re-review', title: 'Publish corrected panel review', profile: 'delivery', skill: 'post',
    work: 'Publish the exact corrected-head panel as one revision-bound COMMENT. Do not approve or edit source.' },
  { id: 'proof', title: 'Prove', profile: 'proof', skill: 'prove',
    work: 'Run Prove on the exact candidate and verify its published delivery proof with the existing checker. Proof marker uses attemptId. Return the canonical verified proof comment and result proven. No source changes.' },
  { id: 'assess', title: 'Verify draft', profile: 'delivery', skill: 'pr',
    work: 'Use PR assessment only. Independently re-read GitHub for the exact draft, head/base, original issue closing link and actual validation and current proof receipts. Verify review evidence and no pending owned effects; no writes or readying. Pass only for the verified draft checkpoint.' },
  { id: 'merge-check', title: 'Check merge readiness', profile: 'review', skill: 'review',
    work: 'Read the exact draft, current target, trusted base policy, required CI, review discussions, proof and native requirements. Return passed only if current checks, review and proof are positive and the candidate is eligible for the existing Ship policy gate. Do not ready, approve, repair or merge. If an independent approval, check or policy decision is outstanding, name the hold.' },
  { id: 'ship', title: 'Ship the verified candidate', profile: 'delivery', skill: 'ship',
    work: 'Run the existing Ship --merge owner with the recorded original --runner --merge consent. Reuse the exact review, proof and merge-readiness evidence. Recheck actual head and base immediately before any ready, approval or merge action. Use normal Ship and Merge policy/native gates, including exact-head guard and native queue where required. No source repairs, target integration, nested workers or scheduled watch in this runner version; changed head or target is a hold. Return passed only on verified merged state. If admitted to a queue but not merged, or the result is uncertain, return unknown with precise reason; never report a queue entry as merged.' },
  { id: 'verify-merge', title: 'Verify merged outcome', profile: 'proof', skill: 'pr',
    work: 'Read-only final delivery verification. Re-read GitHub to verify this exact PR was merged with the recorded commit and candidate, and that it closed the original issue. Do not close it yourself or make any other writes.' },
  { id: 'ready-check', title: 'Check ready eligibility', profile: 'review', skill: 'review',
    work: 'Read-only: verify the exact open draft, current target and ancestry, trusted base policy, validated and reviewed head, required checks, open issue linkage, proof and every applicable ready transition requirement. Hold on drift, unresolved actionable feedback or competing effects. Do not require merge-only approvals, and do not publish, ready, approve, repair or merge.' },
  { id: 'ready', title: 'Mark PR ready for review', profile: 'delivery', skill: 'pr',
    work: 'Run the PR owner in ready-only mode using the verified ready-check and original pinned scope/authority. Immediately recheck original actor, exact PR/head/base, current target, policy, validation and published proof before transitioning this draft. Do not publish source, approve, merge, queue, close the issue or create jobs. Return passed only after verifying the exact PR is open and non-draft.' },
  { id: 'verify-ready', title: 'Verify ready outcome', profile: 'proof', skill: 'pr',
    work: 'Read-only final delivery verification: independently re-read the exact head/base and canonical PR, confirm it is open, non-draft, unmerged and not queued or set to auto-merge, and verify the same original issue linkage and that the issue is open. No writes.' },
];

const finalDraftPhase = phases.findIndex(({ id }) => id === 'assess');
const readyPhases = phases.slice(phases.findIndex(({ id }) => id === 'ready-check'));
export const feedbackPhases = [
  { id: 'draft-plan', title: 'Draft the plan', profile: 'planning', skill: 'plan-issue',
    work: 'Draft or revise the complete original-issue plan in memory only. Do not post or edit any comment. Address only the bound critique, if present. Keep the original authority and acceptance. Include the exact stable plan marker for the future publication.' },
  { id: 'draft-critique', title: 'Critique the plan draft', profile: 'review', skill: 'review',
    work: 'Independently critique the exact bound private plan draft. Do not write to GitHub. Accept only the exact revision, or return evidenced correctable feedback; hold on a material decision, changed scope or inaccessible evidence.' },
];
const shipPhase = phases.find(({ id }) => id === 'ship');
const validationPhase = (id) => id === 'validate' || id === 'revalidate';
const publicationPhase = (id) => id === 'publish-review' || id === 'publish-re-review';
export const phasesFor = (scope, separateValidation, critiqueRecovery, panelProtocol) =>
  (scope.endpoint === 'merge' ? phases.slice(0, -readyPhases.length)
    : [...phases.slice(0, finalDraftPhase + 1), ...(scope.endpoint === 'ready' ? readyPhases : [])])
    .filter(({ id }) => (separateValidation || !validationPhase(id)) && (critiqueRecovery || id !== 'verify-recovered-plan') &&
      (panelProtocol || !publicationPhase(id)));
const repairPhase = (id) => id === 'correct' || id === 're-review' || id === 'revalidate' || id === 'publish-re-review';
const candidate = (inputs) => inputs.correct ?? inputs.implement;
const repairAllowed = (binding, config, inputs) =>
  binding.feedback === true && config.limits?.correctionCycles > 0 && inputs.review?.clean === false;

const commentLink = (scope, path, receipt) =>
  positive(receipt.commentId) &&
  receipt.url === `${githubRoot(scope)}/${path}#issuecomment-${receipt.commentId}`;
const keysAre = (value, keys) => Object.keys(value).every((key) => keys.includes(key));
const postMergeChecks = (value) => Array.isArray(value) && value.length > 0 && value.length <= 5 &&
  value.every((check) => bounded(check, 300)) && new Set(value).size === value.length;
const bodyHash = (body) => createHash('sha256').update(body).digest('hex');
const actionable = (value) => value && typeof value === 'object' && !Array.isArray(value) &&
  keysAre(value, ['cause', 'observation', 'expected', 'correction', 'source']) &&
  typeof value.cause === 'string' && /^[a-z0-9][a-z0-9.-]{0,79}$/.test(value.cause) &&
  ['observation', 'expected', 'correction', 'source'].every((key) => bounded(value[key], 512));

function validateReceipt(attempt, result) {
  const { phase, scope, inputs, critiqueRecovery, feedbackProtocol, panelProtocol, privateRecovery, privateCritiqueProtocol,
    checkpointAcceptanceSha256, baseMovement, planMarker, capabilityProtocol, seededCapability, critiqueRounds } = attempt;
  assert(result && result.attemptId === attempt.attemptId && result.binding === attempt.binding &&
    ['passed', 'blocked', 'unknown'].includes(result.status) &&
    keysAre(result, ['attemptId', 'binding', 'status', 'reason', 'receipt', ...(capabilityProtocol ? ['diagnostic'] : [])]),
  'Missing or foreign worker result');
  if (result.status !== 'passed') {
    assert(bounded(result.reason, 1024), 'A bounded blocker is required');
    const typed = phase === 'draft-critique' && privateCritiqueProtocol === 1 && result.status === 'blocked' &&
      result.reason === handoffFailure && result.receipt?.version === 1 &&
      result.receipt.disposition === 'handoff-unusable' && fingerprint(result.receipt.handoffFingerprint) &&
      keysAre(result.receipt, ['version', 'disposition', 'handoffFingerprint']);
    const movement = result.status === 'blocked' && baseObservation(attempt, result.receipt);
    const diagnostic = result.status === 'blocked' && !typed && !movement && result.reason === capabilityHold &&
      result.receipt === undefined && verifyWorkerDiagnostic(attempt, result.diagnostic);
    assert(result.diagnostic === undefined || diagnostic, 'Invalid diagnostic result');
    return { status: result.status, reason: result.reason, ...(typed || movement ? { receipt: result.receipt } : {}),
      ...(diagnostic ? { diagnostic } : {}) };
  }
  assert(result.diagnostic === undefined, 'A passing receipt cannot carry a blocker');
  const r = result.receipt;
  assert(r && typeof r === 'object' && !Array.isArray(r) && r.baseSha === scope.baseSha,
    'Receipt is stale, incomplete or has a different base');
  const exact = (keys) => keysAre(r, ['baseSha', ...keys]);
  if (phase === 'draft-plan' && critiqueRounds && r.writerHold !== undefined) {
    assert(inputs['draft-plan'] && inputs.privatePlanning?.open?.length && exact(['writerHold']), 'Unexpected writer hold');
    return { status: 'passed', receipt: { baseSha: r.baseSha, writerHold: writerCondition(r.writerHold, attempt) } };
  }
  if (phase === 'revalidate-base') {
    const { movement, triage } = inputs;
    const observedSha = movement.observation.observedSha;
    const needsHistoricalTitle = Boolean(movement.legacy) && triage.title === undefined;
    assert(baseMovement && exact(['observedSha', 'mergeBaseSha', 'triage', 'source',
      ...(needsHistoricalTitle ? ['historicalIssueTitle'] : [])]) &&
      sha(r.observedSha) && sha(r.mergeBaseSha) && bounded(r.source, 512) && r.triage, 'Invalid base revalidation receipt');
    const hold = (reason) => ({ status: 'blocked', reason });
    if (r.observedSha !== observedSha) return hold('The independently observed target tip no longer matches the proposed advance.');
    if (r.mergeBaseSha !== scope.baseSha) return hold('The proposed target tip is not a verified fast-forward of the bound base.');
    if (needsHistoricalTitle && (!positive(movement.legacy.originalRunStartedAt) || !bounded(r.historicalIssueTitle, 180))) {
      return hold('The original issue title is missing from legacy Triage and could not be corroborated by native history.');
    }
    if ((needsHistoricalTitle ? r.historicalIssueTitle : triage.title) !== r.triage.title) {
      return hold('The original issue title changed or could not be verified.');
    }
    if (Boolean(r.triage.deliveryPolicy) !== Boolean(scope.deliveryPolicy) || !sameTriageRequirements(triage, r.triage)) {
      return hold('The target advance changed effective delivery, validation or panel requirements.');
    }
    const nextScope = bindScope(scopeAtBase(scope, observedSha, r.triage.deliveryPolicy));
    validateReceipt({ ...attempt, phase: 'triage', scope: nextScope }, { attemptId: attempt.attemptId,
      binding: attempt.binding, status: 'passed', receipt: r.triage });
    if (movement.legacy ? r.triage.privateBase.acceptance !== movement.legacy.issueBodySha256
      : !sameBaseBaseline(triage.privateBase, r.triage.privateBase)) {
      const changed = Object.keys(r.triage.privateBase)
        .filter((key) => r.triage.privateBase[key] !== triage.privateBase?.[key]);
      return hold(`The proposed advance changed verified private-planning evidence (${changed.join(', ')}).`);
    }
    return { status: 'passed', receipt: r };
  }
  const current = () => r.pr === candidate(inputs).pr && r.head === candidate(inputs).head;
  const deferred = inputs.plan?.postMergeChecks;
  const validationState = inputs.triage?.validationMode === 'separate' ? 'pending' : undefined;
  const verifyPanelPolicy = () => {
    if (!panelProtocol) return r.panelPolicy === undefined;
    reviewPanelAttempts({ panel: r.panelPolicy, candidate: { repository: scope.repository, pr: 1,
      head: scope.baseSha, baseSha: scope.baseSha }, attempt: attempt.attemptId });
    return true;
  };
  const panelCandidate = { repository: scope.repository, pr: r.pr, head: r.head, baseSha: r.baseSha,
    ...(scope.host ? { host: scope.host } : {}) };
  const reviewState = () => panelProtocol
    ? r.panel?.version === panelProtocol && fingerprint(r.panel.bodySha256) && typeof r.panel.body === 'string' &&
      Buffer.byteLength(r.panel.body) <= panelBodyLimit && digest(r.panel.candidate) === digest(panelCandidate)
    : r.panel === undefined;
  const publication = (evaluation) => exact(['pr', 'head', 'publication']) && current() &&
    Boolean(verifyPanelPublication(evaluation.panel, r.publication, scope.actor));
  const advisory = () => r.advisory === undefined || feedbackProtocol && bounded(r.advisory, 512);
  const defect = () => feedbackProtocol && current() && actionable(r.feedback) &&
    (validationPhase(phase)
      ? exact(['pr', 'head', 'feedback', 'validationPolicySha256']) &&
        r.validationPolicySha256 === inputs.triage.validationPolicySha256
      : exact(['pr', 'head', 'feedback']));
  const reviewResult = () => current() && bounded(r.source, 512) && advisory() && reviewState() &&
    (feedbackProtocol ? r.finding === undefined &&
      (r.clean === true && r.feedback === undefined || r.clean === false && actionable(r.feedback))
      : r.feedback === undefined && (r.clean === true && r.finding === undefined ||
        (phase === 'review' || panelProtocol) && r.clean === false && bounded(r.finding, 1024)));
  const validated = () => exact(['pr', 'head', 'exitCode', 'terminalReceipt', 'validationPolicySha256']) && current() &&
    r.exitCode === 0 && bounded(r.terminalReceipt, 512) &&
    fingerprint(r.validationPolicySha256) && r.validationPolicySha256 === inputs.triage.validationPolicySha256;
  const withCapabilities = (key) => capabilityProtocol ? [key] : [];
  const assessment = inputs['draft-plan']?.capabilityAssessment ?? (seededCapability ? r.capabilityAssessment : undefined);
  const matchesAssessment = () => validAssessment(assessment,
    { draft: true, acceptance: inputs.triage.capabilityAssessment.acceptanceSha256 }) &&
    !missingInventory(inputs.triage.capabilityAssessment, assessment) && r.capabilityCheck === digest(assessment);
  const validRepairOptions = () => r.repairOptions === undefined || attempt.coordination && panelProtocol && !r.clean &&
    Array.isArray(r.repairOptions) && r.repairOptions.length > 0 && r.repairOptions.length <= 6 &&
    r.repairOptions.every(actionable) && new Set(r.repairOptions.map(repairIdentity)).size === r.repairOptions.length &&
    digest(r.repairOptions[0]) === digest(r.feedback);
  const validFindingLinks = () => {
    if (r.findingLinks === undefined) return true;
    if (!attempt.priorFindings || !r.repairOptions || !r.findingLinks || Array.isArray(r.findingLinks) || typeof r.findingLinks !== 'object') return false;
    const links = Object.entries(r.findingLinks);
    const current = new Set(r.repairOptions.map(repairIdentity));
    return links.length > 0 && new Set(links.map(([, prior]) => prior)).size === links.length &&
      links.every(([next, prior]) => current.has(next) && !current.has(prior) &&
        !attempt.priorFindings.some(({ id }) => id === next) && attempt.priorFindings.some(({ id }) => id === prior));
  };
  const checks = {
    triage: () => exact(['ready', 'title', 'validationMode', 'validationPolicySha256', 'validationInvocation', 'deliveryPolicy',
      'panelPolicy', ...withCapabilities('capabilityAssessment'), ...(baseMovement ? ['privateBase'] : [])]) &&
      (!baseMovement || validBaseBaseline(r.privateBase) && bounded(r.title, 180)) &&
      (!capabilityProtocol || validAssessment(r.capabilityAssessment, { acceptance: r.privateBase?.acceptance })) &&
      r.ready === true && verifyPanelPolicy() &&
      (scope.deliveryPolicy
        ? digest(r.deliveryPolicy ?? null) === digest(scope.deliveryPolicy)
        : r.deliveryPolicy === undefined) &&
      (attempt.validationProtocol && r.validationMode === 'separate'
        ? fingerprint(r.validationPolicySha256) && bounded(r.validationInvocation, 512)
        : r.validationMode === (attempt.validationProtocol ? 'inline' : undefined) &&
          r.validationPolicySha256 === undefined && r.validationInvocation === undefined),
    'draft-plan': () => exact(['body', 'fingerprint', 'riskSignals', 'postMergeChecks', ...(critiqueRounds ? ['accounting'] : []),
      ...withCapabilities('capabilityAssessment')]) &&
      feedbackProtocol && (!capabilityProtocol || validAssessment(r.capabilityAssessment,
        { draft: true, acceptance: inputs.triage.capabilityAssessment.acceptanceSha256 })) &&
      typeof r.body === 'string' && Buffer.byteLength(r.body) <= 24000 && r.body.trim().length > 0 &&
      r.body.split(`<!-- workloom:plan:${planMarker ?? (privateRecovery ? `${privateRecovery.runId}:plan` :
        attempt.attemptId.replace(/:draft-plan(?:-\d+)?$/, ':plan'))} -->`).length === 2 &&
      bodyHash(r.body) === r.fingerprint &&
      (r.fingerprint !== inputs['draft-plan']?.fingerprint || Boolean(baseMovement &&
        inputs.privatePlanning?.transition?.nextAttempt === attempt.attemptId)) &&
      (r.postMergeChecks === undefined || attempt.splitProof && scope.endpoint === 'merge' && postMergeChecks(r.postMergeChecks)) &&
      Array.isArray(r.riskSignals) && new Set(r.riskSignals).size === r.riskSignals.length &&
      r.riskSignals.every((value) => ['concurrency', 'lifecycle', 'process-boundary'].includes(value)),
    'draft-critique': () => exact(['planFingerprint', 'source', 'accepted', 'feedback', 'advisory', 'acceptanceSha256',
      ...(privateCritiqueProtocol === critiqueRoundsVersion ? ['review'] : []),
      ...withCapabilities('capabilityCheck')]) &&
      (!capabilityProtocol || matchesAssessment()) &&
      feedbackProtocol && r.planFingerprint === inputs['draft-plan'].fingerprint && bounded(r.source, 512) && advisory() &&
      r.acceptanceSha256 === privateRecovery?.issueBodySha256 &&
      (privateCritiqueProtocol === critiqueRoundsVersion
        ? r.review && r.accepted === (r.review.verdict === 'accepted') && r.feedback === undefined && r.advisory === undefined
        : r.accepted === true && r.feedback === undefined || r.accepted === false && actionable(r.feedback)),
    plan: () => exact(['commentId', 'url', 'fingerprint', 'riskSignals', 'postMergeChecks', 'acceptanceSha256',
      ...withCapabilities('capabilityCheck'), ...withCapabilities('capabilityAssessment')]) &&
      (!attempt.ownerPreviousPlan || r.commentId === attempt.ownerPreviousPlan.commentId && r.url === attempt.ownerPreviousPlan.url) &&
      (!capabilityProtocol || matchesAssessment() && (r.capabilityAssessment === undefined ||
        validAssessment(r.capabilityAssessment, { draft: true }) && digest(r.capabilityAssessment) === r.capabilityCheck)) &&
      (critiqueRecovery
        ? r.commentId === critiqueRecovery.plan.commentId && r.url === critiqueRecovery.plan.url &&
          r.fingerprint !== critiqueRecovery.plan.fingerprint && fingerprint(r.acceptanceSha256)
        : r.acceptanceSha256 === checkpointAcceptanceSha256) &&
      (!feedbackProtocol || r.fingerprint === inputs['draft-plan'].fingerprint &&
        digest(r.riskSignals) === digest(inputs['draft-plan'].riskSignals) &&
        digest(r.postMergeChecks ?? null) === digest(inputs['draft-plan'].postMergeChecks ?? null)) &&
      (r.postMergeChecks === undefined || attempt.splitProof === true && scope.endpoint === 'merge' && postMergeChecks(r.postMergeChecks)) &&
      commentLink(scope, `issues/${scope.issue}`, r) && fingerprint(r.fingerprint) && Array.isArray(r.riskSignals) &&
      r.riskSignals.length <= 3 && r.riskSignals.every((value) => ['concurrency', 'lifecycle', 'process-boundary'].includes(value)) &&
      new Set(r.riskSignals).size === r.riskSignals.length,
    critique: () => exact(['planFingerprint', 'source', 'accepted']) &&
      r.planFingerprint === inputs.plan.fingerprint && bounded(r.source, 512) && r.accepted === true,
    'verify-recovered-plan': () => exact(['commentId', 'fingerprint', 'acceptanceSha256']) &&
      r.commentId === inputs.plan.commentId && r.fingerprint === inputs.plan.fingerprint &&
      r.acceptanceSha256 === inputs.plan.acceptanceSha256,
    implement: () => exact(['pr', 'url', 'head', 'planFingerprint', 'branch', 'draft', 'validation', 'validationState', 'summary',
      ...(attempt.ownerPreviousCandidate ? ['sourceAssessment'] : [])]) &&
      positive(r.pr) && r.url === `${githubRoot(scope)}/pull/${r.pr}` &&
      sha(r.head) && r.planFingerprint === inputs.plan.fingerprint && r.branch === scope.branch &&
      r.draft === true && bounded(r.validation, 512) && r.validationState === validationState &&
      (!attempt.ownerPreviousCandidate || (
        r.pr === attempt.ownerPreviousCandidate.pr && r.url === attempt.ownerPreviousCandidate.url &&
        r.sourceAssessment === (r.head === attempt.ownerPreviousCandidate.head ? 'unchanged' : 'updated'))),
    validate: () => validated() || defect(),
    review: () => exact(['pr', 'head', 'source', 'clean', 'finding', 'feedback', 'advisory', 'panel',
      ...(attempt.coordination ? ['repairOptions'] : [])]) && reviewResult() && validRepairOptions(),
    'publish-review': () => publication(inputs.review),
    correct: () => exact(['pr', 'url', 'head', 'previousHead', 'branch', 'draft', 'validation', 'validationState', 'summary']) &&
      r.pr === inputs.implement.pr && r.url === inputs.implement.url &&
      sha(r.head) && r.head !== candidate(inputs).head && r.previousHead === candidate(inputs).head &&
      r.branch === scope.branch && r.draft === true && bounded(r.validation, 512) && r.validationState === validationState &&
      (r.summary === undefined || bounded(r.summary, 500)),
    revalidate: () => validated() || defect(),
    're-review': () => exact(['pr', 'head', 'source', 'clean', 'finding', 'feedback', 'advisory', 'panel',
      ...(attempt.coordination ? ['repairOptions'] : []), ...(attempt.priorFindings ? ['findingLinks'] : [])]) &&
      reviewResult() && validRepairOptions() && validFindingLinks(),
    'publish-re-review': () => publication(inputs['re-review']),
    proof: () => defect() || exact(['pr', 'head', 'commentId', 'url', 'result', 'postMergeChecks']) && current() &&
      commentLink(scope, `pull/${r.pr}`, r) && r.result === 'proven' &&
      (deferred ? digest(r.postMergeChecks ?? null) === digest(deferred) : r.postMergeChecks === undefined),
    assess: () => exact(['pr', 'head', 'closingIssue', 'draft', 'planFingerprint', 'proofCommentId', 'verified']) &&
      current() && r.closingIssue === scope.issue && r.draft === true && r.verified === true &&
      r.planFingerprint === inputs.plan.fingerprint && r.proofCommentId === inputs.proof.commentId,
    'ready-check': () => exact(['pr', 'head', 'checksPassed', 'reviewVerified', 'proofCommentId', 'policyVerified', 'source']) &&
      current() && r.checksPassed === true && r.reviewVerified === true && r.policyVerified === true &&
      r.proofCommentId === inputs.proof.commentId && bounded(r.source, 512),
    ready: () => exact(['pr', 'head', 'open', 'draft', 'merged']) && current() &&
      r.open === true && r.draft === false && r.merged === false,
    'verify-ready': () => exact(['pr', 'head', 'open', 'draft', 'merged', 'closingIssue', 'issueOpen', 'queued', 'autoMerge']) &&
      current() && r.open === true && r.draft === false && r.merged === false && r.queued === false && r.autoMerge === false &&
      r.closingIssue === scope.issue && r.issueOpen === true,
    'merge-check': () => exact(['pr', 'head', 'checksPassed', 'reviewVerified', 'proofCommentId', 'policyVerified', 'source']) &&
      current() && r.checksPassed === true && r.reviewVerified === true && r.policyVerified === true &&
      r.proofCommentId === inputs.proof.commentId && bounded(r.source, 512),
    ship: () => exact(['pr', 'head', 'mergeCommit', 'merged']) && current() && r.merged === true && sha(r.mergeCommit),
    'verify-merge': () => exact(['pr', 'head', 'mergeCommit', 'merged', 'closedIssue', 'issueClosed', 'postMergeEvidence']) &&
      current() && r.merged === true && r.mergeCommit === inputs.ship.mergeCommit &&
      r.closedIssue === scope.issue && r.issueClosed === true &&
      (deferred ? Array.isArray(r.postMergeEvidence) && r.postMergeEvidence.length === deferred.length &&
        deferred.every((check, index) => {
          const evidence = r.postMergeEvidence[index];
          return evidence && keysAre(evidence, ['check', 'source']) && evidence.check === check && bounded(evidence.source, 512);
        }) : r.postMergeEvidence === undefined),
  };
  assert(checks[phase](), `Incomplete or mismatched ${phase} receipt`);
  if (phase === 'draft-plan' && critiqueRounds) {
    assertPrivateDraft(r.body, attempt);
    const accounting = reviewAccounting(r.accounting, attempt);
    return { status: 'passed', receipt: { ...r, accounting } };
  }
  if (phase === 'triage' && !bounded(r.title, 180)) {
    const { title, ...receipt } = r;
    return { status: 'passed', receipt };
  }
  if (phase === 'implement' && !bounded(r.summary, 500)) {
    const { summary, ...receipt } = r;
    return { status: 'passed', receipt };
  }
  if (phase === 'plan' && capabilityProtocol) {
    return { status: 'passed', receipt: { ...r, capabilityAssessment: assessment } };
  }
  return { status: 'passed', receipt: r };
}

function planGate({ runId, critiqueRecovery, implementRecovery }, config, inputs) {
  runId = implementRecovery?.runId ?? runId;
  return evaluateFactoryProcess(config, {
    stage: 'plan', plannerId: `${critiqueRecovery?.runId ?? runId}:plan`, planFingerprint: inputs.plan.fingerprint,
    riskSignals: inputs.plan.riskSignals,
    ...(inputs.critique ? { critique: { planFingerprint: inputs.critique.planFingerprint,
      reviewerId: `${runId}:critique`, source: inputs.critique.source, outcome: 'accepted' } } : {}),
  });
}

const skipCritique = (binding, config, inputs) =>
  !binding.critiqueRecovery && planGate(binding, config, inputs).action === 'proceed';

export const selectPinnedPhase = (profile, phase) => profile.profileSource
  ? { ...profile.selections[phase], phase, profileSource: profile.profileSource }
  : profile.selections[phase];

function makeAttempt({ runId, scope, configFingerprint, splitProof, validationProtocol, critiqueRecovery, feedbackProtocol,
  panelProtocol, privateCritiqueProtocol, privateRecovery, checkpointAcceptanceSha256, baseMovement, movementRecovery,
  phaseStartProtocol, implementRecovery, workerRecoveryProtocol, capabilityProtocol, checkpointSeedFingerprint, coordination, panelIntake, nativeAssessment },
  phase, inputs, select,
  id = phase.attemptName ?? phase.id) {
  const attempt = { attemptId: `${runId}:${id}`, phase: phase.id, scope, configFingerprint,
    inputs: { ...inputs }, selection: select(phase.profile), ...(splitProof ? { splitProof: true } : {}),
    ...(validationProtocol ? { validationProtocol } : {}), ...(critiqueRecovery ? { critiqueRecovery } : {}),
    ...(feedbackProtocol ? { feedbackProtocol } : {}), ...(panelProtocol ? { panelProtocol } : {}),
    ...(privateCritiqueProtocol && phase.id === 'draft-critique' ? { privateCritiqueProtocol } : {}),
    ...(privateCritiqueProtocol === critiqueRoundsVersion && phase.id === 'draft-plan' ? { critiqueRounds: true } : {}),
    ...(privateRecovery ? { privateRecovery } : {}),
    ...(baseMovement ? { baseMovement, planMarker: `${movementRecovery?.runId ?? runId}:plan` } : {}),
    ...(checkpointAcceptanceSha256 && phase.id === 'plan' ? { checkpointAcceptanceSha256 } : {}),
    ...(phaseStartProtocol ? { phaseStartProtocol } : {}),
    ...(phase.id === 'assess' && nativeAssessment !== undefined ? { nativeAssessment } : {}),
    ...(workerRecoveryProtocol ? { workerRecoveryProtocol } : {}),
    ...(capabilityProtocol ? { capabilityProtocol } : {}),
    ...(capabilityProtocol && checkpointSeedFingerprint && phase.id === 'plan' ? { seededCapability: true } : {}),
    ...(implementRecovery ? { implementRecovery } : {}), ...(coordination ? { coordination } : {}) };
  if (phase.priorFindings?.length) attempt.priorFindings = phase.priorFindings;
  if (phase.ownerContext) attempt.ownerContext = phase.ownerContext;
  if (phase.ownerPreviousPlan) attempt.ownerPreviousPlan = phase.ownerPreviousPlan;
  if (phase.ownerPreviousCandidate) attempt.ownerPreviousCandidate = phase.ownerPreviousCandidate;
  if (panelIntake && ['review', 're-review'].includes(phase.id)) attempt.panelIntake = panelIntake;
  attempt.binding = digest(attempt);
  return attempt;
}

export function seedCheckpoint({ binding, config, select, journal, receipts, checkpoint }) {
  const inputs = {};
  const seeds = [];
  const through = receipts.assess ? finalDraftPhase : phases.findIndex(({ id }) => id === 'validate');
  for (const phase of phases.slice(0, through + 1)) {
    if (phase.id === 'verify-recovered-plan' || publicationPhase(phase.id)) continue;
    if (validationPhase(phase.id) && inputs.triage?.validationMode !== 'separate') continue;
    if (phase.id === 'critique' && skipCritique(binding, config, inputs)) continue;
    if (repairPhase(phase.id) && !repairAllowed(binding, config, inputs)) continue;
    const attempt = makeAttempt(binding, phase, inputs, select);
    const result = { attemptId: attempt.attemptId, binding: attempt.binding, status: 'passed', receipt: receipts[phase.id] };
    inputs[phase.id] = validateReceipt(attempt, result).receipt;
    if (binding.checkpointSeedFingerprint) {
      const entry = checkpointSeedEntry(journal, binding);
      assert(digest(entry.value[phase.id]) === digest(result.receipt));
      result.checkpointSeed = { key: entry.key, hash: entry.hash };
    }
    seeds.push([attempt, result]);
  }
  assert(inputs.plan.commentId === checkpoint.plan && inputs.plan.fingerprint === checkpoint.planHash &&
    inputs.implement.pr === checkpoint.pr &&
    inputs.implement.head === checkpoint.head, 'Recovery receipts do not match the checkpoint candidate');
  for (const [attempt, result] of seeds) {
    for (const [suffix, value] of [['intent', attempt.binding], ['result', result]]) {
      const key = `${attempt.attemptId}:${suffix}`;
      if (!journal.claim(key, value)) assert(digest(journal.read(key)) === digest(value), 'Recovered phase already differs');
    }
  }
}

const hasPublishedPlan = (history) => history.some(({ phase, status }) => phase.id === 'plan' && status === 'passed');
const historyReceipt = (phase, receipt, published) => phase === 'draft-critique' && receipt.review && published
  ? publicCritiqueReceipt(receipt) : receipt;
function historyInputs(history, promotion) {
  const published = hasPublishedPlan(history);
  return {
    ...Object.fromEntries(history.filter(({ phase, status }) => status === 'passed' && phase.id !== 'draft-plan')
      .map(({ phase, receipt }) => [phase.id, historyReceipt(phase.id, receipt, published)])),
    ...(promotion ? { promotion } : {}),
  };
}

function acceptReceipt(inputs, attempt, receipt) {
  if (attempt.phase !== 'draft-plan' || !receipt.writerHold) inputs[attempt.phase] = receipt;
  if (attempt.phase === 'merge-check' && !attempt.attemptId.endsWith(':merge-check')) {
    inputs.mergeReadinessAttemptId = attempt.attemptId;
  }
  return inputs;
}

const loopPhase = (id) => phases.find((phase) => phase.id === id) ??
  feedbackPhases.find((phase) => phase.id === id) ?? (id === baseRevalidation.id ? baseRevalidation : undefined);
const pass = (id, ordinal = 1) => ({ ...loopPhase(id), ...(ordinal > 1 ? { attemptName: `${id}-${ordinal}` } : {}) });
const loopHold = (id, holdReason, diagnostic, from) => ({ ...loopPhase(id), holdReason, diagnostic, from });
export const repairIdentity = (feedback) => digest([feedback.cause, feedback.observation, feedback.expected, feedback.correction]);
const blockedCapability = (diagnostic) => ({ status: 'blocked', reason: capabilityHold, diagnostic });

function projectPrivateProducer(producing, name, receipt) {
  const origin = producing.get(name);
  if (origin) producing.set(name, { ...origin, receiptHash: digest(receipt) });
}

function publicCritiqueReceipt({ review, ...receipt }) {
  return receipt;
}

function* feedbackSequence(binding, config, inputs, privateState) {
  const maximum = config.limits.correctionCycles;
  let consumed = 0;
  const planFindings = new Set();
  const planGroups = new Map();
  const findingsHistory = [];
  const recovery = binding.privateRecovery;
  const movementRecovery = binding.movementRecovery;
  const rounds = binding.privateCritiqueProtocol === critiqueRoundsVersion;
  const reviewState = { open: new Map(), causes: new Map(), seen: new Set(), latest: null };
  const limit = config.process.replanAfterRelatedCorrections;
  const noteRound = (round) => recordRound(reviewState, round);
  const reserveRound = ({ causes, repeated }) => {
    if (consumed >= maximum) return roundBudget;
    if (repeated || causes.some((cause) => (planGroups.get(cause) ?? 0) >= limit)) return roundStalled;
    for (const cause of causes) planGroups.set(cause, (planGroups.get(cause) ?? 0) + 1);
    consumed++;
  };
  let revision = recovery?.revision ?? movementRecovery?.frontier.revision ?? 1;
  let publications = 0, movements = movementRecovery?.frontier.movements ?? 0;
  let charge = movementRecovery?.frontier.charge;
  let transition = movementRecovery?.frontier.transition;
  const recordFinding = (feedback) => {
    const finding = repairIdentity(feedback);
    const count = planGroups.get(feedback.cause) ?? 0;
    if (planFindings.has(finding) || consumed >= maximum || count >= config.process.replanAfterRelatedCorrections) return false;
    planFindings.add(finding);
    planGroups.set(feedback.cause, count + 1);
    consumed++;
    findingsHistory.push(feedback);
    return true;
  };
  const snapshot = () => ({ revision, movements, consumed, charge: charge ?? null, transition: transition ?? null,
    findings: [...findingsHistory],
    ...(rounds ? { open: [...reviewState.open.values()], latest: reviewState.latest } : {}) });
  const planInputs = () => {
    privateState.frontier = snapshot();
    if (binding.baseMovement || rounds) inputs.privatePlanning = privateState.frontier;
  };
  function* advance() {
    const { attempt, receipt: observation } = privateState.movement;
    privateState.movement = undefined;
    if (movements >= maximum || !charge && consumed >= maximum) {
      return yield loopHold(attempt.phase, 'Private base movement or shared correction budget is exhausted; no new revision was started.');
    }
    const predecessor = { attemptId: attempt.attemptId, binding: attempt.binding };
    inputs.movement = { predecessor, observation, ...(movementRecovery?.legacy && !privateState.transitions.size
      ? { legacy: movementRecovery.legacy } : {}) };
    if (binding.phaseStartProtocol) {
      const origin = privateState.producing.get('base-observation');
      assert(origin?.receiptHash === digest(observation), 'The base observation receipt changed.');
      privateState.producing.set('movement', { ...origin, receiptHash: digest(inputs.movement) });
    }
    const verify = pass('revalidate-base', movements + 1);
    yield verify;
    const revalidated = inputs['revalidate-base'];
    const nextRevision = revision + 1;
    const nextAttempt = `${binding.runId}:${pass('draft-plan', nextRevision).attemptName}`;
    const { attemptId: verifierId, binding: verifierBinding } = privateState.lastAttempt;
    const reservation = {
      version: 1, runId: binding.runId, predecessor, from: privateState.scope.baseSha, to: revalidated.observedSha,
      previous: transition?.fingerprint ?? null, observation: digest(observation), evidence: digest(revalidated),
      verifiedBy: { attemptId: verifierId, binding: verifierBinding }, nextAttempt, charge: charge ?? nextAttempt,
      carried: Boolean(charge), movements: movements + 1, consumed: consumed + (charge ? 0 : 1),
    };
    try {
      const recorded = recordBaseTransition(privateState.journal, binding.runId, reservation,
        privateState.write, privateState.transitions, privateState.historyKeys);
      if (!recorded) return yield { ...pass('draft-plan', nextRevision), transitionPending: true };
      transition = recorded;
    } catch {
      return yield loopHold(attempt.phase, 'The private base transition journal is missing, corrupt or conflicts with this attempt.');
    }
    charge = reservation.charge;
    movements = reservation.movements;
    consumed = reservation.consumed;
    revision = nextRevision;
    privateState.scope = scopeAtBase(privateState.scope, reservation.to, revalidated.triage.deliveryPolicy);
    inputs.triage = revalidated.triage;
    if (binding.phaseStartProtocol) {
      const { producing } = privateState;
      const verifier = producing.get('revalidate-base');
      assert(verifier?.receiptHash === digest(revalidated));
      const key = baseTransitionKey(binding.runId, predecessor);
      checkedPhaseEntry(privateState.journal, key, transition.fingerprint);
      producing.set('triage', { receiptHash: digest(inputs.triage), entries: [
        ...verifier.entries, { key, hash: transition.fingerprint },
      ] });
    }
    delete inputs['draft-critique'];
    delete inputs['revalidate-base'];
    delete inputs.movement;
    return true;
  }
  if (recovery || binding.implementRecovery) {
    for (const { phase, receipt } of privateState.history) {
      if (phase.id === 'draft-critique' && receipt?.feedback) {
        assert(recordFinding(receipt.feedback), 'Prior private plan feedback exceeded the pinned policy');
      }
      if (rounds && phase.id === 'draft-critique' && receipt?.review) {
        const record = noteRound(receipt.review);
        if (['revise', 'assess'].includes(receipt.review.verdict))
          assert(!reserveRound(record), 'Prior private review exceeded the pinned policy');
      }
    }
  } else if (movementRecovery) {
    if (rounds) {
      for (const { phase, receipt } of privateState.history) {
        if (phase.id !== 'draft-critique' || !receipt?.review) continue;
        const record = noteRound(receipt.review);
        if (['revise', 'assess'].includes(receipt.review.verdict)) {
          assert(!reserveRound(record), 'Prior private review exceeded the pinned policy');
        }
      }
      assert(digest([...reviewState.open.values()]) === digest(movementRecovery.frontier.open) &&
        digest(reviewState.latest) === digest(movementRecovery.frontier.latest), 'Prior private review frontier changed');
    }
    for (const finding of movementRecovery.frontier.findings) {
      assert(recordFinding(finding), 'Prior private feedback exceeded the pinned policy');
    }
    assert(consumed <= movementRecovery.frontier.consumed && movementRecovery.frontier.consumed <= maximum,
      'Prior private movement exceeded the pinned shared budget');
    consumed = movementRecovery.frontier.consumed;
    planInputs();
    if (!(yield* advance())) return;
  } else if (!binding.implementRecovery) yield pass('triage');
  function* reassessTriage() {
    if (consumed >= maximum) return yield loopHold('plan', 'The original correction budget cannot accommodate another owner-context Plan.');
    const gates = ({ validationMode, validationInvocation, validationPolicySha256, deliveryPolicy, panelPolicy, privateBase }) =>
      [validationMode, validationInvocation, validationPolicySha256, deliveryPolicy, panelPolicy,
        privateBase?.access, privateBase?.destination, privateBase?.policy, privateBase?.dependencies];
    const admitted = digest(gates(inputs.triage));
    consumed++;
    revision++;
    for (const key of ['draft-plan', 'draft-critique']) {
      delete inputs[key];
      privateState.producing.delete(key);
    }
    yield pass('triage', revision);
    if (digest(gates(inputs.triage)) !== admitted) {
      return yield loopHold('triage', 'Owner context cannot change the admitted validation, review, delivery policy, or base.');
    }
    return true;
  }

  function* planLoop() {
  while (!binding.implementRecovery) {
    planInputs();
    if (revision !== recovery?.revision) {
      if ((yield pass('draft-plan', revision)) === 'owner-context-replan') {
        if (!(yield* reassessTriage())) return;
        continue;
      }
      if (privateState.writerHold) {
        return yield loopHold('draft-plan', writerBlocked);
      }
      if (privateState.movement) {
        if (!(yield* advance())) return;
        continue;
      }
    }
    charge = null;
    planInputs();
    const draft = inputs['draft-plan'];
    const assessment = binding.capabilityProtocol && draft.capabilityAssessment;
    const omitted = assessment && missingInventory(inputs.triage.capabilityAssessment, assessment);
    if (omitted) {
      const source = privateState.lastAttempt;
      return yield loopHold('draft-plan', capabilityHold, inventoryDiagnostic(source, omitted.capability), source);
    }
    if (privateState.ownerDraft?.revision || recovery || revision > 1 || assessment?.prerequisites.length ||
        planGate(binding, config, { plan: draft }).action !== 'proceed') {
      yield pass('draft-critique', revision);
      if (privateState.failed) {
        yield { ...pass('draft-critique', revision), attemptName: `draft-critique-retry-${revision}`, privateRetry: true };
        privateState.failed = undefined;
      }
      if (privateState.movement) {
        if (!(yield* advance())) return;
        continue;
      }
      const critique = inputs['draft-critique'];
      if (rounds) {
        const record = noteRound(critique.review);
        const cause = { external: roundExternal, unavailable: roundUnavailable }[critique.review.verdict] ??
          (!critique.accepted ? reserveRound(record) : undefined);
        if (cause) {
          planInputs();
          return yield loopHold('draft-critique', cause);
        }
        if (!critique.accepted) {
          revision++;
          charge = `${binding.runId}:${pass('draft-plan', revision).attemptName}`;
          continue;
        }
      } else if (!critique.accepted) {
        if (!recordFinding(critique.feedback)) {
          return yield loopHold('draft-critique', 'Plan feedback did not converge or the shared correction budget is exhausted.');
        }
        revision++;
        charge = `${binding.runId}:${pass('draft-plan', revision).attemptName}`;
        continue;
      }
    }
    if (rounds) planInputs();
    const unavailable = assessment && assessment.prerequisites.find(({ path }) => path === 'unavailable');
    if (unavailable) {
      const source = privateState.lastAttempt;
      return yield loopHold('draft-critique', capabilityHold, unavailablePathDiagnostic(source, unavailable.capability), source);
    }
    const privateDraft = rounds ? inputs['draft-plan'] : undefined;
    if (rounds) {
      delete inputs.privatePlanning;
      const { accounting, ...draft } = inputs['draft-plan'];
      projectPrivateProducer(privateState.producing, 'draft-plan', draft);
      inputs['draft-plan'] = draft;
      if (inputs['draft-critique']?.review) {
        const receipt = publicCritiqueReceipt(inputs['draft-critique']);
        projectPrivateProducer(privateState.producing, 'draft-critique', receipt);
        inputs['draft-critique'] = receipt;
      }
    }
    const contextDecision = yield { ...pass('plan', ++publications),
      ...(privateState.ownerPreviousPlan && { ownerPreviousPlan: privateState.ownerPreviousPlan }) };
    if (contextDecision === 'owner-context-replan') {
      if (!(yield* reassessTriage())) return;
      continue;
    }
    if (!privateState.movement) break;
    if (privateDraft) {
      inputs['draft-plan'] = privateDraft;
      projectPrivateProducer(privateState.producing, 'draft-plan', privateDraft);
    }
    if (!(yield* advance())) return;
  }
  return true;
  }

  function* replanPublished() {
    privateState.ownerPreviousPlan = inputs.plan;
    return (yield* reassessTriage()) && (yield* planLoop());
  }

  if (!(yield* planLoop())) return;
  let implementOrdinal = 1;
  while (true) {
    delete inputs['draft-plan'];
    delete inputs.privatePlanning;
    if ((yield pass('implement', implementOrdinal++)) !== 'owner-context-replan') break;
    if (!(yield* replanPublished())) return;
  }

  // The same iterator drives execution and status; only journaled outcomes advance it.
  const groups = new Map();
  const findingGroups = new Map();
  const groupOf = (finding) => findingGroups.get(repairIdentity(finding)) ?? finding.cause;
  const findings = new Set();
  const outstanding = new Map();
  const separate = inputs.triage.validationMode === 'separate';
  const groupGate = (finding) => {
    const cause = groupOf(finding);
    const plan = inputs.plan;
    const critique = inputs['draft-critique'];
    return evaluateFactoryProcess(config, {
      stage: 'correction', plannerId: `${binding.implementRecovery?.runId ?? binding.runId}:plan`,
      planFingerprint: plan.fingerprint, riskSignals: plan.riskSignals,
      ...(critique ? { critique: { reviewerId: `${binding.implementRecovery?.runId ?? binding.runId}:draft-critique`, planFingerprint: plan.fingerprint,
        source: critique.source, outcome: 'accepted' } } : {}),
      budget: { maximum, consumed },
      invariants: [...new Set([...groups.keys(), cause])].map((id) => ({
        id, corrections: groups.get(id) ?? 0, unresolved: id === cause,
      })),
    });
  };
  let contextReplan = false, assessOrdinal = 1;
  candidateLoop: for (let ordinal = 1; ; ordinal++) {
    if (contextReplan) {
      if (!separate) return yield loopHold('validate', 'Owner context needs the deterministic runner’s separate fresh validation gate.');
      if (!(yield* replanPublished())) return;
      const { pr, url, head } = candidate(inputs);
      for (const key of ['draft-plan', 'privatePlanning', 'validate', 'revalidate', 'review', 're-review',
        'publish-review', 'publish-re-review', 'proof', 'correction']) {
        delete inputs[key];
        privateState.producing.delete(key);
      }
      if ((yield { ...pass('implement', implementOrdinal++), ownerPreviousCandidate: { pr, url, head } }) === 'owner-context-replan') continue;
      delete inputs.correct;
      privateState.producing.delete('correct');
      contextReplan = false;
    }
    let feedback, from;
    if (separate) {
      from = ordinal === 1 ? 'validate' : 'revalidate';
      if ((yield pass(from, ordinal)) === 'owner-context-replan') {
        contextReplan = true;
        continue;
      }
      feedback = inputs[from].feedback;
    }

    if (!feedback) {
      from = ordinal === 1 ? 'review' : 're-review';
      const priorFindings = usesWorkflowCoordinator(binding.coordination?.version) && ordinal > 1
        ? [...outstanding.values()].map(({ id, finding }) => ({ id, ...finding })) : [];
      if ((yield { ...pass(from, ordinal), ...(priorFindings.length && { priorFindings }) }) === 'owner-context-replan' ||
          binding.panelProtocol && (yield pass(ordinal === 1 ? 'publish-review' : 'publish-re-review', ordinal)) === 'owner-context-replan') {
        contextReplan = true;
        continue;
      }
      feedback = inputs[from].feedback;
      if (binding.coordination) {
        const current = new Map((inputs[from].repairOptions ?? (feedback ? [feedback] : []))
          .map((finding) => [repairIdentity(finding), finding]));
        const links = new Map(Object.entries(inputs[from].findingLinks ?? {}));
        const priorById = new Map([...outstanding.values()].map(({ id, finding }) => [id, finding]));
        const inherited = [...links].map(([next, prior]) => [next, groupOf(priorById.get(prior))]);
        for (const [next, group] of inherited) {
          if (findingGroups.has(next) && findingGroups.get(next) !== group) return yield loopHold(from, unresolvedReviewFinding);
        }
        for (const [next, group] of inherited) findingGroups.set(next, group);
        const linked = new Set(links.values());
        // Retain old evidence, but only current independent findings can authorize a repair.
        for (const [repair, { id, finding }] of outstanding) {
          if (!linked.has(id) && !current.has(repair) && !current.has(id) &&
            !privateState.recordDisposition(id, finding, inputs[from], ordinal)) {
            return yield loopHold(from, 'The preceding finding disposition could not be recorded.');
          }
        }
        outstanding.clear();
        for (const [repair, finding] of current) outstanding.set(repair, {
          id: binding.panelIntake === panelIntakeVersion ? links.get(repair) ?? repair : repair, finding,
        });
      }
    }
    if (!feedback) {
      from = 'proof';
      if ((yield pass(from, ordinal)) === 'owner-context-replan') {
        contextReplan = true;
        continue;
      }
      feedback = inputs[from].feedback;
    }
    if (!feedback) {
      const assess = pass('assess', assessOrdinal++);
      if ((yield assess) === 'owner-context-replan' || (yield { ...assess, ownerContextBoundary: true }) === 'owner-context-replan') {
        contextReplan = true;
        continue;
      }
      break;
    }
    if (binding.coordination && inputs[from].repairOptions?.length > 1) {
      const options = [...outstanding].map(([repair, { finding }]) => [repair, finding])
        .filter(([id, item]) => !findings.has(id) && groupGate(item).action === 'proceed');
      if (consumed >= maximum || !options.length) {
        return yield loopHold(from, 'No current panel repair is eligible within the shared correction budget.');
      }
      if (options.length === 1) feedback = options[0][1];
      else {
        const reported = yield { ...pass(from, ordinal), coordinationBoundary: {
          id: `repair-${ordinal}`, remaining: maximum - consumed,
          actions: [...options.map(([id, item]) => ({ id: `repair-${id}`, kind: 'repair', invariant: item.cause,
            ...(binding.coordination.version >= 2 && { title: item.expected.slice(0, 160) }),
            ...(usesWorkflowCoordinator(binding.coordination.version) && { impact: item.observation.slice(0, 240),
              correction: item.correction.slice(0, 240) }),
            priorCorrections: groups.get(groupOf(item)) ?? 0, evidence: digest(item.source) })),
            { id: 'hold', kind: 'hold' }],
          predecessor: digest([...outstanding.keys()]),
        } };
        if (reported === 'owner-context-replan') {
          contextReplan = true;
          continue;
        }
        const choice = options.find(([id]) => `repair-${id}` === reported);
        if (!choice) return;
        feedback = choice[1];
      }
    }
    const finding = repairIdentity(feedback);
    if (findings.has(finding) || consumed >= maximum) {
      return yield loopHold(from, 'Candidate feedback did not converge or the shared correction budget is exhausted.');
    }
    const gate = groupGate(feedback);
    if (gate.action !== 'proceed') {
      return yield loopHold(from, gate.action === 'replan'
        ? `Replan required for ${feedback.cause}. The published plan has no verified atomic update guard; no further source write was started.`
        : gate.reason);
    }
    const group = groupOf(feedback);
    inputs.correction = { feedback, from, cycle: consumed + 1, maximum, candidate: candidate(inputs).head };
    if ((yield pass('correct', ordinal)) === 'owner-context-replan') {
      contextReplan = true;
      continue candidateLoop;
    }
    consumed++;
    findings.add(finding);
    groups.set(group, (groups.get(group) ?? 0) + 1);
    delete inputs.correction;
    for (const key of ['validate', 'revalidate', 'review', 're-review', 'publish-review', 'publish-re-review', 'proof']) delete inputs[key];
  }
  yield* phasesFor(binding.scope, binding.validationProtocol).filter((phase) => phases.indexOf(phase) > finalDraftPhase);
}

function privateSequenceState(binding, inputs, history, journal, write, producing) {
  verifyCoordinationPin(binding.coordination);
  const original = binding.privateRecovery && history.findLast(({ phase }) => phase.id === 'draft-plan');
  if (binding.privateRecovery) {
    assert(original?.receipt.fingerprint === binding.privateRecovery.planFingerprint, 'Recovered private plan revision differs');
    inputs['draft-plan'] = original.receipt;
    delete inputs['draft-critique'];
  }

  const movement = binding.movementRecovery;
  if (movement) {
    inputs.triage = movement.triage;
    if (movement.draft) inputs['draft-plan'] = movement.draft;
    if (binding.phaseStartProtocol && movement.frontier.transition) {
      const previous = movement.frontier.transition;
      const verifier = producing.get('revalidate-base');
      assert(verifier?.receiptHash === previous.evidence);
      const key = baseTransitionKey(movement.runId, previous.predecessor);
      checkedPhaseEntry(journal, key, previous.fingerprint);
      producing.set('triage', { receiptHash: digest(inputs.triage), entries: [
        ...verifier.entries, { key, hash: previous.fingerprint },
      ] });
    }
  }
  return { history, draftAttempt: original?.attempt,
    scope: movement ? scopeAtBase(binding.scope, movement.observation.baseSha, movement.triage.deliveryPolicy) : binding.scope,
    ...(movement ? { movement: { attempt: movement.predecessor, receipt: movement.observation } } : {}),
    journal, write, producing, transitions: new Set(), historyKeys: [] };
}

function coordinationFrontier(binding, state, inputs, producing, journal) {
  const { runId, coordination: pin } = binding;
  state.recordDisposition = (id, prior, review, ordinal) => {
    const key = `${runId}:finding-disposition:${ordinal}:${id}`;
    const proof = { finding: digest(prior), head: review.head, evidence: digest(review),
      disposition: usesWorkflowCoordinator(pin?.version) ? 'resolved-by-current-review' : 'not-reported-on-current-review' };
    const saved = journal.read(key);
    if (saved === undefined && state.write && journal.claim(key, proof)) return true;
    return journal.read(key) !== undefined && digest(journal.read(key)) === digest(proof) || saved === undefined && !state.write;
  };
  return ({ id, actions, remaining, predecessor }) => {
    const key = `${runId}:coordination:${id}`;
    const snapshot = coordinationSnapshot({ pin, runId, scope: state.scope, inputs, producing, boundary: id, actions,
      remaining: { corrections: remaining, decisions: decisionBalance(journal, runId, key) }, predecessor });
    return { key, snapshot };
  };
}

function privateFailureCanRetry(binding, journal, phase, attempt, result, state) {
  if (binding.privateCritiqueProtocol !== 1 || binding.privateRecovery || phase.privateRetry ||
    phase.id !== 'draft-critique' || result.receipt?.disposition !== 'handoff-unusable') return false;
  const failed = verifyPrivateOutcome(journal, attempt, result);
  if (!failed) return false;
  const reserved = journal.read(privateRetryKey(binding.runId));
  if (reserved !== undefined && digest(reserved) !== digest(failed)) return false;
  state.failed = failed;
  return true;
}

function reservePrivateRetry(binding, journal, phase, state, existing) {
  if (!phase.privateRetry) return true;
  if (binding.privateCritiqueProtocol !== 1) return false;
  const key = privateRetryKey(binding.runId);
  const reserved = journal.read(key);
  const retry = state.failed;
  if (reserved !== undefined && digest(reserved) !== digest(retry) || reserved === undefined && existing !== undefined) return false;
  if (reserved !== undefined) return true;
  const predecessorKeys = new Set([...state.historyKeys, ...state.transitions]);
  predecessorKeys.add(`${retry.attemptId}:handoff`);
  predecessorKeys.add(`${retry.attemptId}:handoff-result`);
  try {
    const runKeys = journal.keysWithPrefix(`${binding.runId}:`);
    if (runKeys.some((record) => !predecessorKeys.has(record) &&
      ![`${binding.runId}:entered`, `${binding.runId}:report-start`].includes(record))) return false;
    return journal.claim(key, retry);
  } catch { return false; }
}

function phaseAttempt(binding, phase, inputs, select, journal, producing, refresh = false) {
  let attempt = makeAttempt(binding, phase, inputs, select);
  if (!inputs.promotion || phase.id !== 'merge-check') return attempt;

  const shipIntent = journal.read(`${binding.runId}:ship:intent`);
  // Before Ship, reconcile unfinished readiness before taking a new observation.
  // Once Ship is reserved, its exact input binding selects the saved receipt.
  for (let number = 1; ; number++) {
    const stored = journal.read(`${attempt.attemptId}:result`);
    if (stored === undefined) {
      assert(shipIntent === undefined, 'Ship intent does not match journaled merge readiness');
      return attempt;
    }
    assert(journal.read(`${attempt.attemptId}:intent`) === attempt.binding, 'Readiness result has no original intent');
    const mode = journal.read(`${attempt.attemptId}:reconcile`) ? 'reconcile' : 'execute';
    const checked = checkedOutcome(journal, attempt, stored, mode, binding, producing);
    if (checked.status === 'blocked' || (number === 1 && checked.status !== 'passed')) return attempt;
    if (shipIntent !== undefined && checked.status === 'passed' && shipIntent ===
      makeAttempt(binding, shipPhase, acceptReceipt({ ...inputs }, attempt, checked.receipt), select).binding) {
      return attempt;
    }
    const next = makeAttempt(binding, phase, inputs, select, `merge-check-refresh-${number}`);
    const intent = journal.read(`${next.attemptId}:intent`);
    if (intent === undefined) {
      assert(shipIntent === undefined, 'Ship intent does not match journaled merge readiness');
      return refresh ? next : attempt;
    }
    assert(intent === next.binding, 'Readiness refresh inputs changed');
    attempt = next;
  }
}

export function readSubmission(journal, attemptId) {
  const saved = journal.read(`${attemptId}:submission`);
  if (saved === undefined) return;
  assert(fingerprint(saved.binding) && saved.binding === journal.read(`${attemptId}:intent`),
    'Submission evidence differs from the Ship intent');
  const start = journal.read(phaseStartKey(attemptId, 'execute'));
  if (start || saved.phaseStartFingerprint) {
    const { fingerprint: observed, ...payload } = start ?? {};
    assert(observed && observed === digest(payload) && saved.phaseStartFingerprint === observed &&
      payload.mode === 'execute' && payload.attemptId === attemptId && payload.binding === saved.binding,
    'Submission evidence differs from the checked Ship start');
  }
  return saved.receipt;
}

function rememberVerifiedProducer(journal, producing, attempt, stored, receipt, mode, name) {
  const recovery = verifiedRecoveryKeys(journal, stored).map((key) => {
    const entry = journal.readEntry(key);
    assert(entry, 'Worker recovery evidence is incomplete');
    return { key, hash: entry.hash };
  });
  rememberProducer(producing, attempt, stored, receipt, mode, name, recovery);
}

function phaseProducers(history, journal, binding, promotion) {
  const producing = new Map();
  const published = hasPublishedPlan(history);
  for (const { attempt, stored, receipt, mode, status } of history) {
    if (attempt && stored && receipt && (status === 'passed' || baseObservation(attempt, receipt))) {
      const projected = historyReceipt(attempt.phase, receipt, published);
      rememberVerifiedProducer(journal, producing, attempt, stored, projected, mode,
        status === 'passed' ? attempt.phase : 'base-observation');
    }

  }
  if (binding.phaseStartProtocol && promotion) {
    const key = `${binding.runId}:promotion-recovery-v1:result`;
    const entry = journal.readEntry(key);
    assert(entry?.key === key && entry.version === 1 && entry.hash === digest(entry.value) &&
      entry.value.binding === promotion.binding && entry.value.proofFingerprint === promotion.proofFingerprint);
    producing.set('promotion', { receiptHash: digest(promotion), entries: [
      { key: key.slice(0, -':result'.length), hash: digest(promotion.binding) },
      { key, hash: entry.hash },
    ] });
  }
  return producing;
}

function checkpointSeedEntry(journal, binding) {
  const key = `${binding.runId}:checkpoint-recovery`;
  checkedPhaseEntry(journal, key, digest(binding.checkpointSeedFingerprint));
  const result = journal.readEntry(`${key}:result`);
  assert(result?.version === 1 && result.key === `${key}:result` && result.hash === digest(result.value));
  return result;
}

const reconcilingWrite = (attempt, mode) =>
  attempt.capabilityProtocol && mode === 'reconcile' && !readOnlyRecovery(attempt.phase);

function checkedOutcome(journal, attempt, stored, mode, binding, producing) {
  if (!usesPhaseStart(attempt)) {
    const { reportedHold: legacyDetail, ...control } = stored;
    const result = validateReceipt(attempt, control);
    if (result.diagnostic || attempt.privateCritiqueProtocol === critiqueRoundsVersion && result.receipt?.review) {
      assert(attempt.privateCritiqueProtocol);
      verifyPrivateOutcome(journal, attempt, control);
    }
    if (attempt.privateCritiqueProtocol && result.status === 'blocked' && !result.receipt) {
      try {
        const detail = verifyPrivateOutcome(journal, attempt, control, { displayOnly: true, legacyDetail });
        if (detail) return { ...result, reportedHold: detail };
      } catch { /* Display evidence is optional; it must not change the hold. */ }
    }
    return result;
  }
  checkedPhaseEntry(journal, `${attempt.attemptId}:result`, digest(stored));
  if (binding.checkpointSeedFingerprint && stored.checkpointSeed) {
    const entry = checkpointSeedEntry(journal, binding);
    const { checkpointSeed, ...result } = stored;
    assert(mode === 'execute' && !journal.readEntry(phaseStartKey(attempt.attemptId, 'execute')) &&
      checkpointSeed.key === entry.key && checkpointSeed.hash === entry.hash && result.status === 'passed' &&
      digest(entry.value[attempt.phase]) === digest(result.receipt), 'Checkpoint seed changed');
    return validateReceipt(attempt, result);
  }
  const packet = verifyPhaseStart(journal, attempt, mode, binding.runId, producing);
  const { value, diagnosticToken } = stored.recoveryFingerprint
    ? verifyRecoveredOutcome(journal, attempt, packet, stored)
    : { value: stored, diagnosticToken: packet.fingerprint };
  const { phaseStartFingerprint, reportedHold: legacyDetail, ...result } = value;
  assert(phaseStartFingerprint === packet.fingerprint, phaseResultFailure);
  if (result.diagnostic) assert(verifyWorkerDiagnostic(attempt, result.diagnostic, diagnosticToken), phaseResultFailure);
  const outcome = validateReceipt(attempt, result);
  const detail = readReportedHold(journal, attempt, stored, diagnosticToken) ??
    (outcome.status === 'blocked' && !outcome.receipt
      ? verifyReportedHold(attempt, legacyDetail, outcome.diagnostic, diagnosticToken) : undefined);
  return detail ? { ...outcome, reportedHold: detail } : outcome;
}

function validateReply(attempt, response) {
  const { reportedHold, ...control } = response ?? {};
  return validateReceipt(attempt, control);
}

export function privatePredecessor(journal, scope, runId, kickoffFingerprint) {
  const key = issueKey(scope);
  const original = journal.read(key);
  const native = journal.read(`${key}:native`);
  assert(original?.version === 1 && original.fingerprint === kickoffFingerprint &&
    digest(original.binding) === kickoffFingerprint && native?.runId === runId && native.fingerprint === kickoffFingerprint,
  'Private critique recovery predecessor no longer matches');
  const { scope: originalScope, profile, feedback, splitProof, validationProtocol, panelProtocol, feedbackProtocol,
    privateCritiqueProtocol, phaseStartProtocol, workerRecoveryProtocol, capabilityProtocol, coordination, panelIntake } = original.binding;
  assert(feedback && feedbackProtocol === 1 && !original.binding.batch && !original.binding.retryOf &&
    !original.binding.privateRecovery && !original.binding.checkpoint && !original.binding.promotion &&
    digest({ ...originalScope, authorityRef: scope.authorityRef }) === digest(scope) &&
    originalScope.authorityRef !== scope.authorityRef && typeof runId === 'string' && /^[a-zA-Z0-9_-]{1,160}$/.test(runId),
  'Private critique recovery does not match the exact original scope and new authority');
  const timeline = readTimeline({
    binding: { runId, scope: originalScope, configFingerprint: profile.configFingerprint, feedback, splitProof,
      validationProtocol, feedbackProtocol, panelProtocol, privateCritiqueProtocol, phaseStartProtocol, workerRecoveryProtocol,
      capabilityProtocol, coordination, panelIntake },
    config: profile.config, select: (phase) => selectPinnedPhase(profile, phase), journal,
  });
  const hold = timeline.at(-1);
  const history = timeline.slice(0, -1);
  const draft = history.at(-1);
  assert(history[0]?.phase.id === 'triage' && history.every(({ status }) => status === 'passed') &&
    draft?.phase.id === 'draft-plan' && hold?.phase.id === 'draft-critique' && hold.status === 'blocked' &&
    hold.mode === 'execute' && hold.attempt?.inputs['draft-plan'].fingerprint === draft.receipt.fingerprint &&
    journal.read(privateRetryKey(runId)) === undefined, 'No eligible settled private critique on the current revision');
  const expected = new Set([`${runId}:entered`, `${runId}:report-start`,
    `${runId}:human-input:blocked`, `${runId}:human-input:blocked:settled`]);
  for (const { attempt, mode, stored } of [...history, hold]) {
    for (const suffix of ['intent', 'result', 'handoff', 'handoff-result', 'phase-start:execute',
      ...(mode === 'reconcile' ? ['reconcile', 'phase-start:reconcile'] : [])]) {
      expected.add(`${attempt.attemptId}:${suffix}`);
    }
    for (const key of verifiedRecoveryKeys(journal, stored)) expected.add(key);
  }
  assert(journal.keysWithPrefix(`${runId}:`).every((key) => expected.has(key)), 'A downstream or unexplained journal record exists');
  return { original, timeline, history, draft, hold };
}

export function readPrivateRecovery(journal, scope, recovery) {
  const predecessor = privatePredecessor(journal, scope, recovery.runId, recovery.kickoffFingerprint);
  assert(digest(predecessor.timeline) === recovery.timelineFingerprint &&
    predecessor.hold.attempt.attemptId === recovery.attemptId &&
    predecessor.draft.receipt.fingerprint === recovery.planFingerprint,
  'Private critique predecessor history changed');
  return predecessor;
}

export function implementPredecessor(journal, scope, runId, kickoffFingerprint) {
  const prior = inspectImplementPredecessor(journal, scope, runId, kickoffFingerprint);
  assert(prior.original.binding.scope.authorityRef !== scope.authorityRef,
    'The Implement retry must have fresh authority.');
  return prior;
}

export function inspectImplementPredecessor(journal, scope, runId, kickoffFingerprint) {
  const root = issueKey(scope);
  const key = journal.read(`${root}:retry:native`)?.runId === runId ? `${root}:retry` : root;
  const original = journal.read(key);
  const admitted = journal.read(`${key}:native`);
  const { binding } = original ?? {};
  const initial = key === root ? undefined : journal.read(root);
  const initialAdmission = key === root ? undefined : journal.read(`${root}:native`);
  const triageReplacement = initial?.version === 1 && initial.fingerprint === digest(initial.binding) &&
    initialAdmission?.fingerprint === initial.fingerprint && initialAdmission.runId === binding?.retryOf &&
    !initial.binding.retryOf && !binding?.critiqueRecovery && !binding?.privateRecovery && !binding?.movementRecovery &&
    digest({ ...initial.binding.scope, authorityRef: scope.authorityRef }) === digest(scope);
  assert(/^[A-Za-z0-9_-]{1,160}$/.test(runId) && original?.version === 1 &&
    original.fingerprint === kickoffFingerprint && admitted?.runId === runId && admitted.fingerprint === kickoffFingerprint &&
    digest(binding) === kickoffFingerprint && binding.scope && !binding.batch && !binding.implementRecovery &&
    (key === root ? !binding.retryOf : triageReplacement) &&
    !binding.checkpoint && !binding.promotion &&
    digest({ ...binding.scope, authorityRef: scope.authorityRef }) === digest(scope),
  'The original Implement scope, base, authority or admission does not match.');
  const { profile, scope: originalScope, feedback, splitProof, validationProtocol, feedbackProtocol, panelProtocol,
    privateCritiqueProtocol, phaseStartProtocol, workerRecoveryProtocol, baseMovement, capabilityProtocol, coordination, panelIntake } = binding;
  const timeline = readTimeline({
    binding: { runId, scope: originalScope, configFingerprint: profile.configFingerprint, feedback, splitProof,
      validationProtocol, feedbackProtocol, panelProtocol, privateCritiqueProtocol, phaseStartProtocol, workerRecoveryProtocol,
      baseMovement, capabilityProtocol, coordination, panelIntake },
    config: profile.config, select: (phase) => selectPinnedPhase(profile, phase), journal,
  });
  const frontier = timeline.findIndex(({ phase }) => phase.id === 'implement');
  const hold = timeline[frontier];
  const history = timeline.slice(0, frontier);
  const plan = history.find(({ phase }) => phase.id === 'plan');
  const critique = history.findLast(({ phase }) => ['critique', 'draft-critique'].includes(phase.id));
  assert(hold?.status === 'blocked' && hold.mode === 'execute' && hold.attempt &&
    history[0]?.phase.id === 'triage' && history.every(({ status }) => ['passed', 'skipped', 'retrying'].includes(status)) &&
    plan?.attempt.attemptId === `${runId}:plan` && plan.receipt &&
    (!critique?.receipt || critique.receipt.accepted && critique.receipt.planFingerprint === plan.receipt.fingerprint),
  'No eligible settled Implement frontier with the original accepted plan.');
  const expected = new Set([`${runId}:entered`, `${runId}:report-start`,
    `${runId}:human-input:blocked`, `${runId}:human-input:blocked:settled`]);
  for (const { attempt, mode, stored } of [...history, hold]) {
    if (!attempt) continue;
    for (const suffix of ['intent', 'result', 'handoff', 'handoff-result', 'phase-start:execute',
      ...(mode === 'reconcile' ? ['reconcile', 'phase-start:reconcile'] : [])]) {
      expected.add(`${attempt.attemptId}:${suffix}`);
    }
    for (const key of verifiedRecoveryKeys(journal, stored)) expected.add(key);
  }
  if (history.some(({ status }) => status === 'retrying')) expected.add(privateRetryKey(runId));
  assert(journal.keysWithPrefix(`${runId}:`).every((record) => expected.has(record)),
    'A later or unexplained operation exists after the original Implement start.');
  return { original, timeline: [...history, hold], history, hold, plan, triageReplacement: key !== root };
}

export function readImplementRecovery(journal, scope, recovery) {
  const predecessor = implementPredecessor(journal, scope, recovery.runId, recovery.kickoffFingerprint);
  assert(digest(predecessor.timeline) === recovery.timelineFingerprint &&
    predecessor.hold.attempt.attemptId === recovery.attemptId &&
    predecessor.plan.attempt.attemptId === recovery.planAttemptId &&
    digest(predecessor.plan.receipt) === digest(recovery.plan), 'The reserved Implement predecessor changed.');
  return predecessor;
}

async function correctWorker({ journal, attempt, packet, raw, observeWorker, invoke, signal, progress }) {
  const check = (reply) => checkPhaseReply(attempt, packet, reply);
  const validate = (reply) => validateReply(attempt, reply);
  const usable = (reply) => {
    if (reply?.reason === workerStartFailure) return false;
    try { return validate(reply).status !== 'unknown'; } catch { return false; }
  };
  const discrepancy = replyDiscrepancy(attempt, packet, raw, check, validate);
  const reader = readOnlyRecovery(attempt.phase);
  const publisher = reviewPublication(attempt.phase);
  if (!discrepancy || !reader && !publisher || !observeWorker) return;
  let evidence;
  try { evidence = await observeWorker(attempt, packet, raw, { write: publisher }); } catch { return; }
  signal?.throwIfAborted();
  let recovered;
  if (reader) {
    const candidate = check(evidence.reply);
    if (usable(candidate)) recovered = candidate;
  } else if (!evidence.noEffect) {
    return;
  }

  const action = recovered ? 'recover-reply' : reader ? 'reread' : 'recheck-publication';
  const reservation = reserveWorkerRecovery(journal, attempt, packet, discrepancy, action, evidence.identity, raw);
  if (reservation === undefined) return { stop: recoveryPending };
  if (reservation === null) return { stop: recoveryExhausted };
  const emit = (performed) => progress({ discrepancy, action: performed });
  const finish = (response, performed) => {
    checkWorkerReservation(journal, reservation);
    const value = { attemptId: attempt.attemptId, binding: attempt.binding, ...validate(response),
      phaseStartFingerprint: packet.fingerprint };
    const result = { reservation, action: performed, value };
    const stored = { ...value, recoveryFingerprint: digest(result) };
    saveReportedHold(journal, stored, response.reportedHold);
    assert(journal.claim(`${reservation.key}:result`, result), 'Worker recovery outcome was already recorded');
    return { result: stored };
  };
  if (recovered) return finish(recovered, action);
  const run = async (step) => {
    checkWorkerReservation(journal, reservation);
    const start = recoveryPacket(reservation, step);
    assert(journal.claim(`${reservation.key}:${step}`, start), 'Worker correction dispatch already reserved');
    const verify = () => {
      checkWorkerReservation(journal, reservation);
      checkedPhaseEntry(journal, `${reservation.key}:${step}`, digest(start));
    };
    verify();
    emit(step);
    const output = await invoke({ ...start, discrepancy }, verify);
    signal?.throwIfAborted();
    verify();
    return { output, checked: checkPhaseReply(attempt, start, output), start };
  };
  if (reader) {
    const { checked } = await run('reread');
    if (usable(checked)) return finish(checked, action);
    return finish({ attemptId: attempt.attemptId, binding: attempt.binding, status: 'blocked', reason: recoveryHold }, action);
  }

  const { checked: gate, start } = await run('verify-no-effect');
  if (gate?.status === 'blocked' && gate.reason !== workerStartFailure) return finish(gate, 'verify-no-effect');
  if (gate?.status !== 'passed') return { stop: recoveryHold };
  if (gate.receipt?.publication) return usable(gate) ? finish(gate, 'observe-effect') : { stop: recoveryHold };
  const { pr, head, baseSha } = candidate(attempt.inputs);
  const panel = attempt.inputs[attempt.phase === 'publish-review' ? 'review' : 're-review'].panel;
  const expected = { baseSha, pr, head, actor: attempt.scope.actor, bodySha256: panel.bodySha256, noPublication: true };
  if (Object.keys(gate.receipt ?? {}).length !== Object.keys(expected).length ||
    !Object.entries(expected).every(([field, value]) => gate.receipt[field] === value)) return { stop: recoveryHold };
  let latest;
  try { latest = await observeWorker(attempt, packet, raw, { write: true, afterLabel: start.label }); }
  catch { return { stop: recoveryHold }; }
  signal?.throwIfAborted();
  if (!latest.noEffect || latest.identity !== evidence.identity) return { stop: recoveryHold };
  const gateEvidence = { start, receiptHash: digest(expected), predecessor: latest.identity };
  assert(journal.claim(`${reservation.key}:effect-gate`, gateEvidence), 'Review effect gate was already recorded');
  const { checked } = await run('redispatch');
  if (checked?.status === 'passed' && usable(checked)) return finish(checked, 'redispatch');
  const { checked: observed } = await run('observe-effect');
  if (observed?.status === 'passed' && usable(observed)) return finish(observed, 'observe-effect');
  return { stop: recoveryHold };
}

const contextAttemptId = (runId, phase) => `${runId}:${phase.attemptName ?? phase.id}`;
const contextFrameKey = (runId, phase) => `owner-draft-context:${contextAttemptId(runId, phase)}`;
const contextTransitionKey = (runId, phase) => `owner-replan:${contextAttemptId(runId, phase)}`;
const observesNewContext = new Set(['draft-plan', 'plan', 'implement', 'validate', 'revalidate', 'review', 're-review', 'publish-review',
  'publish-re-review', 'proof', 'assess', 'correct']);
function bindOwnerDraft(journal, runId, phase, state) {
  if (phase.id === 'triage') {
    state.ownerTriage = journal.read(contextFrameKey(runId, phase));
    return state.ownerTriage?.revision ? { ...phase, ownerContext: state.ownerTriage } : phase;
  }
  if (phase.id === 'draft-plan') state.ownerDraft = journal.read(contextFrameKey(runId, phase));
  return (['draft-plan', 'draft-critique'].includes(phase.id) || phase.ownerPreviousCandidate) && state.ownerDraft?.revision
    ? { ...phase, ownerContext: state.ownerDraft } : phase;
}

export async function runFactory({ binding, config, select, journal, checkDispatch, dispatch, observeWorker, decideAt,
  checkCoordination, signal, progress = () => {},
  history = [], promotion, ownerContext, ownerContextIo, ownerContextAcceptance, requireOwnerContextAcceptance }) {
  const { runId, scope, critiqueRecovery } = binding;
  const inputs = historyInputs(history, promotion);
  const producing = phaseProducers(history, journal, binding, promotion);
  const privateState = privateSequenceState(binding, inputs, history, journal, true, producing);
  const frontier = coordinationFrontier(binding, privateState, inputs, producing, journal);
  const looping = binding.feedbackProtocol === 1;
  let checkedReadiness = false;
  let verifiedBeforeDispatch = false;
  const sequence = looping ? feedbackSequence(binding, config, inputs, privateState)
    : phasesFor(scope, binding.validationProtocol, critiqueRecovery, binding.panelProtocol).values();
  const observeContext = (planCommentId = inputs.plan?.commentId) => ownerContext.observe(ownerContextIo, signal, {
    initialAcceptance: ownerContextAcceptance, requireInitialAcceptance: requireOwnerContextAcceptance, planCommentId,
  });
  const currentPlanApplied = (projection) => {
    if (!projection.revision) return;
    const plan = inputs.plan;
    const applied = plan && ownerContext.appliedPlan(projection.revision, plan.fingerprint);
    if (!applied?.publication || applied.publication.id !== plan.commentId || applied.publication.url !== plan.url ||
        !projection.comments.some((comment) => comment.databaseId === plan.commentId &&
          comment.author?.toLowerCase() === scope.actor.toLowerCase() &&
          comment.revisionAuthor?.toLowerCase() === scope.actor.toLowerCase() &&
          digest(comment.body) === applied.publication.hash && bodyHash(comment.body) === plan.fingerprint)) {
      throw new OwnerContextHold('The exact context and original Plan application are not verified; no dependent work may start.');
    }
  };
  let selection;
  for (let step; !(step = sequence.next(selection)).done;) {
    let phase = step.value;
    selection = undefined;
    const decision = phase.coordinationBoundary && frontier(phase.coordinationBoundary);
    // An existing decision can have a reserved correction behind it. Reconcile that attempt first.
    if (ownerContext && (phase.ownerContextBoundary || decision && !journal.read(decision.key))) {
      const key = `${contextTransitionKey(runId, phase)}:${phase.coordinationBoundary?.id ?? 'settled'}`;
      if (journal.read(key)) {
        selection = 'owner-context-replan';
        continue;
      }
      try {
        const current = await observeContext();
        if (current.revision !== (privateState.ownerDraft?.revision ?? null)) {
          assert(journal.claim(key, { revision: current.revision }), 'The owner-context boundary transition already exists.');
          selection = 'owner-context-replan';
          continue;
        } else currentPlanApplied(current);
      } catch (error) {
        signal?.throwIfAborted();
        return { status: 'owner-context-hold', phase: phase.id,
          reason: error instanceof OwnerContextHold ? error.message : 'Could not verify final owner context; delivery remains pending.' };
      }
    }
    if (phase.ownerContextBoundary) continue;
    if (phase.coordinationBoundary) {
      const { key, snapshot } = decision;
      const check = () => checkCoordination?.(snapshot, privateState.scope, inputs);
      const verdict = await decideAt(key, snapshot, check);
      if (verdict.disposition === 'wait' && verdict.source === 'developer') {
        return { status: 'developer-input', phase: phase.id, reason: developerPending };
      }
      if (verdict.disposition !== 'dispatch') {
        return { status: verdict.disposition === 'wait' ? 'interrupted' : 'blocked', phase: phase.id,
          coordinationHold: true, reason: verdict.action ? 'Coordinator withheld dispatch pending additional evidence.' : verdict.reason };
      }
      signal?.throwIfAborted();
      progress({ phase, coordination: { action: verdict.action, remaining: snapshot.remaining.decisions - 1,
        ...(verdict.source && { source: verdict.source }) } });
      selection = verdict.action;
      continue;
    }
    if (phase.holdReason) {
      if (phase.diagnostic) progress({ phase, attempt: phase.from, status: 'blocked', reason: phase.holdReason, diagnostic: phase.diagnostic });
      return { status: 'blocked', phase: phase.id, reason: phase.holdReason,
        ...(phase.diagnostic ? { diagnostic: projectDiagnostic(phase.diagnostic) } : {}) };
    }
    if (promotion && phases.indexOf(phase) <= finalDraftPhase) continue;
    if (!looping && binding.implementRecovery &&
      phases.indexOf(phase) < phases.findIndex(({ id }) => id === 'implement')) continue;
    if (validationPhase(phase.id) && inputs.triage?.validationMode !== 'separate') continue;
    signal?.throwIfAborted();
    if (!looping && repairPhase(phase.id) && !repairAllowed(binding, config, inputs)) continue;
    if (!looping && phase.id === 'proof' && (inputs['re-review'] ?? inputs.review)?.clean === false) {
      return { status: 'blocked', phase: inputs['re-review'] ? 're-review' : 'review', reason: 'The finding requires correction before proof' };
    }
    if (!looping && ['critique', 'implement'].includes(phase.id)) {
      const gate = planGate(binding, config, inputs);
      const reviewing = phase.id === 'critique';
      if (reviewing && gate.action === 'proceed' && !critiqueRecovery) continue;
      if (gate.action !== 'proceed' && (!reviewing || gate.action !== 'critique')) {
        return { status: 'blocked', phase: phase.id, reason: gate.reason };
      }
    }
    const phaseId = contextAttemptId(runId, phase);
    const isNewPhase = !journal.read(`${phaseId}:intent`);
    const contextTransition = observesNewContext.has(phase.id) && journal.read(contextTransitionKey(runId, phase));
    if (contextTransition) {
      assert(isNewPhase, 'An owner-context transition cannot replay a worker.');
      selection = 'owner-context-replan';
      continue;
    }
    if (ownerContext && isNewPhase) {
      try {
        const projection = await observeContext();
        if (!looping && projection.revision) throw new OwnerContextHold('This legacy Plan route cannot safely revise the original published Plan.');
        const boundContext = phase.id === 'draft-plan' ? privateState.ownerTriage : privateState.ownerDraft;
        if (looping && observesNewContext.has(phase.id) && projection.revision !== (boundContext?.revision ?? null)) {
          assert(journal.claim(contextTransitionKey(runId, phase), { revision: projection.revision }),
            'An owner-context Plan transition already exists.');
          selection = 'owner-context-replan';
          continue;
        }
        if (looping && ['triage', 'draft-plan'].includes(phase.id)) {
          const key = contextFrameKey(runId, phase);
          const retained = journal.read(key);
          if (retained && retained.revision !== projection.revision) {
            throw new OwnerContextHold('Owner context changed after reserving this attempt. Reconcile the saved binding before dispatch.');
          }
          if (!retained && projection.revision) {
            const { revision, acceptance, ids, text } = projection;
            assert(journal.claim(key, { revision, acceptance, ids, text }), 'Owner context draft binding already exists.');
          }
        }
        if (phase.ownerPreviousPlan) {
          const original = phase.ownerPreviousPlan;
          const draft = inputs['draft-plan'];
          const id = original.commentId;
          const expected = { id, url: original.url, hash: digest(draft.body) };
          const comment = projection.comments.find(({ databaseId }) => databaseId === id);
          if (comment?.author?.toLowerCase() !== scope.actor.toLowerCase() ||
              comment.revisionAuthor?.toLowerCase() !== scope.actor.toLowerCase() || comment.body !== draft.body) {
            ownerContext.requirePlanEdit(projection, expected, draft.body);
            throw new OwnerContextHold('The original published Plan requires the exact owner edit before dependent work; no Plan writer was replayed.');
          }
        }
        if (observesNewContext.has(phase.id) && !['draft-plan', 'plan'].includes(phase.id)) currentPlanApplied(projection);
      } catch (error) {
        signal?.throwIfAborted();
        return { status: 'owner-context-hold', phase: phase.id,
          reason: error instanceof OwnerContextHold ? error.message : 'Could not verify original issue context; no dependent worker was launched.' };
      }
    }
    phase = bindOwnerDraft(journal, runId, phase, privateState);
    let attempt;
    try { attempt = phaseAttempt({ ...binding, scope: privateState.scope }, phase, inputs, select, journal, producing, true); }
    catch (error) {
      if (!binding.phaseStartProtocol) throw error;
      return { status: 'blocked', phase: phase.id, reason: phaseStartFailure };
    }
    const key = attempt.attemptId;
    const packetBound = usesPhaseStart(attempt);
    const panel = binding.panelProtocol && ['review', 're-review'].includes(phase.id);
    const runtimeRequirement = runtimeCapabilityDiagnostic(attempt);
    const stopForMissingEvidence = (diagnostic) => {
      const hold = blockedCapability(diagnostic);
      progress({ phase, attempt, ...hold });
      return { ...hold, phase: phase.id, diagnostic: projectDiagnostic(diagnostic) };
    };
    let cached, existing;
    try {
      cached = journal.read(`${key}:result`);
      existing = journal.read(`${key}:intent`);
      assert(existing === undefined && cached === undefined || existing === attempt.binding, 'Attempt inputs changed');
      if (existing === undefined) {
        const feasibility = publicationCapabilityDiagnostic(attempt);
        if (feasibility) return stopForMissingEvidence(feasibility);
      }
      if (runtimeRequirement && cached === undefined) {
        if (existing === undefined) return stopForMissingEvidence(runtimeRequirement);
        progress({ phase, attempt, status: 'interrupted', reason: unresolvedCapability });
        return { status: 'interrupted', phase: phase.id, reason: unresolvedCapability };
      }
      const recovered = attempt.workerRecoveryProtocol && cached === undefined && existing !== undefined &&
        journal.readEntry(`${key}:worker-recovery:result`);
      if (recovered) {
        const packet = verifyPhaseStart(journal, attempt, 'execute', runId, producing);
        cached = { ...recovered.value.value, recoveryFingerprint: recovered.hash };
        verifyRecoveredOutcome(journal, attempt, packet, cached);
        assert(journal.claim(`${key}:result`, cached) || digest(journal.read(`${key}:result`)) === digest(cached),
          'Outcome already recorded with different evidence');
      }
    } catch (error) {
      if (!packetBound) throw error;
      return { status: 'blocked', phase: phase.id, reason: phaseStartFailure };
    }
    if (phase.id === 'implement' && critiqueRecovery && existing === undefined && cached === undefined &&
      (!inputs.critique?.accepted || !verifiedBeforeDispatch)) {
      return { status: 'blocked', phase: phase.id, reason: 'No current recovered-plan verification before a new Implement dispatch.' };
    }
    if (binding.coordination && phase.id === 'correct' && existing === undefined && cached === undefined &&
      !await checkCoordination?.(undefined, privateState.scope, inputs)) {
      return { status: 'blocked', phase: phase.id, coordinationHold: true,
        reason: 'Current scope or candidate evidence is unavailable or changed.' };
    }
    if (promotion && phase.id === 'ship' && !checkedReadiness && existing === undefined) {
      return { status: 'blocked', phase: phase.id, reason: 'Merge readiness did not pass in this activation; no Ship dispatch.' };
    }
    const pauseForCapability = (reason, mode) => {
      progress({ phase, attempt, mode, status: 'capability-hold', reason });
      return { status: 'capability-hold', phase: phase.id, reason };
    };
    if (cached === undefined && checkDispatch && !(panel && existing !== undefined)) {
      const mode = existing === undefined ? 'execute' : 'reconcile';
      const reason = await checkDispatch(attempt, mode);
      signal?.throwIfAborted();
      if (reason) return pauseForCapability(reason, mode);
    }
    if (!reservePrivateRetry(binding, journal, phase, privateState, existing)) {
      return { status: 'blocked', phase: phase.id, reason: 'The private critique retry is already reserved or its predecessor evidence changed.' };
    }
    let result = cached;
    let mode = 'execute';
    if (cached === undefined) {
      if (binding.baseMovement) {
        try { verifyTransitionFrontier(journal, runId, privateState.transitions); }
        catch { return { status: 'blocked', phase: phase.id, reason: 'Unverified base transition beyond the current journal frontier.' }; }
      }
      const isNew = journal.claim(`${key}:intent`, attempt.binding);
      // A panel recovers its read-only workers one lens at a time from their own journal entries.
      mode = isNew || panel ? 'execute' : 'reconcile';
      const hold = (reason, status = mode === 'execute' || reconcilingWrite(attempt, mode) ? 'interrupted' : 'blocked', submission) => {
        progress({ phase, attempt, mode, status, reason, ...(submission ? { submission } : {}) });
        return { status, phase: phase.id, reason };
      };
      // Never let a second caller mistake an in-progress write for an absent operation.
      if (!isNew && existing === undefined) {
        return hold('An existing dispatch reserved the attempt; no duplicate worker was started.', 'interrupted');
      }
      const reconcileKey = `${key}:reconcile`;
      if (!isNew && !panel && !journal.claim(reconcileKey, attempt.binding)) {
        return hold('Previous reconciliation is unresolved; no write replay');
      }
      let packet, raw;
      const invoke = async () => {
        if (!packetBound) return dispatch(phase, attempt, mode, privateState.draftAttempt);
        try {
          packet = phaseStart(journal, attempt, mode, runId, producing);
          assert(journal.claim(phaseStartKey(key, mode), packet));
          packet = verifyPhaseStart(journal, attempt, mode, runId, producing);
        } catch {
          return { startFailure: true };
        }
        let response;
        try {
          response = await dispatch(phase, attempt, mode, privateState.draftAttempt, packet, () =>
            verifyPhaseStart(journal, attempt, mode, runId, producing));
        } catch (error) { return error instanceof PhaseStartError ? { startFailure: true } : undefined; }
        signal?.throwIfAborted();
        try { verifyPhaseStart(journal, attempt, mode, runId, producing); }
        catch { return attempt.workerRecoveryProtocol ? { startFailure: true } : undefined; }
        raw = response;
        if (response === assessmentUnattributed) return response;
        if (response == null) return;
        const checked = checkPhaseReply(attempt, packet, response);
        return checked ?? {
          attemptId: key, binding: attempt.binding, status: 'unknown', reason: phaseResultFailure,
        };
      };
      let response = await invoke();
      signal?.throwIfAborted();
      if (response === assessmentUnattributed) return hold(phaseResultFailure);
      if (packetBound && response?.startFailure) {
        return reconcilingWrite(attempt, mode) ? hold(unresolvedCapability) : hold(phaseStartFailure, 'blocked');
      }
      if (panel && response?.[dispatchCapabilityHold]) return pauseForCapability(response[dispatchCapabilityHold], mode);
      if (panel && response?.[dispatchDeveloperInput]) return { status: 'developer-input', phase: phase.id, reason: developerPending };
      let verifiedRecovery;
      if (attempt.workerRecoveryProtocol && packet && mode === 'execute' && !usesNativeAssessment(attempt, mode)) {
        const corrected = await correctWorker({ journal, attempt, packet, raw, observeWorker, signal,
          progress: (recovery) => progress({ phase, attempt, mode, status: 'retrying', recovery }),
          invoke: async (correction, verify) => {
            const verifyPacket = () => {
              verify();
              return verifyPhaseStart(journal, attempt, mode, runId, producing);
            };
            assert(digest(verifyPacket()) === digest(packet), phaseStartFailure);
            const capability = await checkDispatch?.(attempt, mode);
            signal?.throwIfAborted();
            if (capability) return;
            try {
              return await dispatch(phase, attempt, mode, privateState.draftAttempt, packet, verifyPacket, correction);
            } catch (error) { if (error instanceof PhaseStartError) throw error; }
            finally { assert(digest(verifyPacket()) === digest(packet), phaseStartFailure); }
          },
        });
        if (corrected?.stop) {
          if (readOnlyRecovery(phase.id) && corrected.stop === recoveryExhausted) {
            response = { attemptId: key, binding: attempt.binding, status: 'blocked', reason: corrected.stop };
          } else return hold(corrected.stop, 'interrupted');
        }
        verifiedRecovery = corrected?.result;
        if (!corrected) {
          if (readOnlyRecovery(phase.id)) {
            try {
              if (validateReply(attempt, response).status === 'unknown' || response.reason === workerStartFailure)
                throw new Error(phaseResultFailure);
            } catch {
              response = { attemptId: key, binding: attempt.binding, status: 'blocked', reason: phaseResultFailure };
            }
          } else if (response?.reason === workerStartFailure) {
            response = { ...response, status: 'unknown', reason: recoveryHold };
          }
        }
      }
      const reconcileUncertain = attempt.workerRecoveryProtocol && !readOnlyRecovery(phase.id);
      if (!verifiedRecovery && binding.feedback === true && !panel && mode === 'execute' &&
        (response != null || reconcileUncertain) && phase.id !== 'ship') {
        let valid;
        try { valid = validateReply(attempt, response); } catch { /* Only a new read can recover this. */ }
        if ((!attempt.workerRecoveryProtocol || reconcileUncertain) && (!valid || valid.status === 'unknown')) {
          if (checkDispatch) {
            const reason = await checkDispatch(attempt, 'reconcile');
            signal?.throwIfAborted();
            if (reason) return pauseForCapability(reason, 'reconcile');
          }
          assert(journal.claim(reconcileKey, attempt.binding), 'Reconciliation already reserved');
          mode = 'reconcile';
          response = await invoke();
          signal?.throwIfAborted();
          if (packetBound && response?.startFailure) {
            return reconcilingWrite(attempt, mode) ? hold(unresolvedCapability) : hold(phaseStartFailure, 'blocked');
          }
        }
      }
      if (verifiedRecovery) result = verifiedRecovery;
      else try {
        if (response == null) return hold(packetBound ? phaseResultFailure : 'No verified outcome; original dispatch remains reserved');
        const checked = validateReply(attempt, response);
        // An observer's hold binds its own prerequisites, not the outcome of the earlier write.
        if (reconcilingWrite(attempt, mode) && checked.status !== 'passed') return hold(unresolvedCapability);
        if (checked.status === 'unknown') {
          const submission = response.receipt;
          if (promotion && phase.id === 'ship' && submission && submission.pr === candidate(inputs).pr &&
            submission.head === candidate(inputs).head && submission.baseSha === attempt.scope.baseSha &&
            ['submitted', 'queued'].includes(submission.state) && bounded(submission.source, 512) &&
            readSubmission(journal, key) === undefined) {
            const { pr, head, baseSha, state, source } = submission;
            journal.claim(`${key}:submission`, { binding: attempt.binding, receipt: { pr, head, baseSha, state, source },
              ...(packetBound ? { phaseStartFingerprint: packet.fingerprint } : {}) });
            return hold(checked.reason, undefined, { state });
          }
          return hold(checked.reason);
        }
        result = { attemptId: attempt.attemptId, binding: attempt.binding, ...checked,
          ...(packetBound ? { phaseStartFingerprint: packet.fingerprint } : {}) };
        if (packetBound) saveReportedHold(journal, result, response.reportedHold);
      } catch {
        return hold(packetBound ? phaseResultFailure : 'Worker returned invalid or stale evidence; no write replay');
      }
      assert(journal.claim(`${key}:result`, result), 'Outcome already recorded; stop concurrent processing');
    }

    let checked;
    try {
      if (cached !== undefined && packetBound && journal.read(`${key}:reconcile`) !== undefined) mode = 'reconcile';
      checked = checkedOutcome(journal, attempt, result, mode, binding, producing);
    } catch (error) {
      if (!packetBound) throw error;
      return { status: 'blocked', phase: phase.id, reason: phaseResultFailure };
    }
    if (reconcilingWrite(attempt, mode) && checked.status !== 'passed') {
      progress({ phase, attempt, mode, status: 'interrupted', reason: unresolvedCapability });
      return { status: 'interrupted', phase: phase.id, reason: unresolvedCapability };
    }
    const unverified = checked.status === 'passed' && runtimeCapabilityDiagnostic(attempt, checked.receipt);
    if (unverified) return stopForMissingEvidence(unverified);
    if (cached === undefined) {
      if (phase.id === 'merge-check' && checked.status === 'passed') checkedReadiness = true;
      const recovered = result.recoveryFingerprint ? journal.read(`${key}:worker-recovery:result`) : undefined;
      const recovery = recovered && { discrepancy: recovered.reservation.record.discrepancy, action: recovered.action };
      progress({ phase, attempt, ...checked, mode, ...(recovery ? { recovery } : {}), ...(mode === 'execute' && baseObservation(attempt, checked.receipt)
        ? { status: 'retrying' } : {}) });
      if (!looping && phase.id === 'plan' && checked.status === 'passed' &&
        skipCritique(binding, config, { plan: checked.receipt })) {
        progress({ phase: phases.find(({ id }) => id === 'critique'), status: 'skipped' });
      }
      // A prior boundary read cannot authorize a new writer after a restart.
      if (phase.id === 'verify-recovered-plan' && checked.status === 'passed') verifiedBeforeDispatch = true;
    }
    if ((binding.privateCritiqueProtocol || binding.baseMovement) && !inputs.plan)
      recordPrivateKeys(journal, key, privateState, result);
    if (checked.status !== 'passed') {
      if (privateFailureCanRetry(binding, journal, phase, attempt, result, privateState)) continue;
      if (baseObservation(attempt, checked.receipt) && !journal.read(`${key}:reconcile`)) {
        if (attempt.privateCritiqueProtocol) verifyPrivateOutcome(journal, attempt, result);
        rememberVerifiedProducer(journal, producing, attempt, result, checked.receipt, mode, 'base-observation');
        privateState.movement = { attempt, receipt: checked.receipt };
        continue;
      }
      return { status: checked.status, reason: checked.reason, phase: phase.id,
        ...(checked.diagnostic ? { diagnostic: projectDiagnostic(checked.diagnostic) } : {}),
        ...(checked.reportedHold ? { reportedHoldRef: checked.reportedHold.reference } : {}) };
    }
    privateState.lastAttempt = attempt;
    if (attempt.privateCritiqueProtocol) {
      try { verifyPrivateOutcome(journal, attempt, result); }
      catch { return { status: 'blocked', phase: phase.id, reason: 'The private critique result lacks its verified handoff receipt.' }; }
    }
    if (phase.id === 'draft-plan') {
      privateState.draftAttempt = attempt;
      privateState.writerHold = checked.receipt.writerHold;
    }
    rememberVerifiedProducer(journal, producing, attempt, result, checked.receipt, mode);
    acceptReceipt(inputs, attempt, checked.receipt);
    const frame = privateState.ownerDraft;
    if (ownerContext && phase.id === 'plan' && !privateState.movement && frame?.revision &&
        !ownerContext.appliedPlan(frame.revision, checked.receipt.fingerprint)) {
      try {
        // Settle the cached Plan without replaying it; a newer projection must take the replan boundary.
        if (cached !== undefined && (await observeContext(checked.receipt.commentId)).revision !== frame.revision) continue;
        await ownerContext.apply(frame, { revision: checked.receipt.fingerprint,
          publication: { id: checked.receipt.commentId, url: checked.receipt.url,
            hash: digest(attempt.inputs['draft-plan'].body) } },
          ownerContextIo, signal, { planCommentId: checked.receipt.commentId });
      } catch (error) {
        signal?.throwIfAborted();
        return { status: 'owner-context-hold', phase: phase.id, reason: error instanceof OwnerContextHold ? error.message :
          'Published Plan context readback failed; no dependent worker was launched.' };
      }
    }
  }
  const merged = scope.endpoint === 'merge';
  return { status: `verified-${scope.endpoint}`, repository: scope.repository, issue: scope.issue,
    url: inputs.implement.url, head: inputs.assess.head, base: privateState.scope.baseSha,
    plan: inputs.plan.url, proof: inputs.proof.url, ...(scope.host ? { host: scope.host } : {}),
    ...(merged ? { mergeCommit: inputs['verify-merge'].mergeCommit,
      mergeUrl: `${githubRoot(scope)}/commit/${inputs['verify-merge'].mergeCommit}`,
      ...(inputs['verify-merge'].postMergeEvidence ? { postMergeEvidence: inputs['verify-merge'].postMergeEvidence } : {}) } : {}) };
}

export function readTimeline({ binding, config, select, journal, history = [], promotion, frontier }) {
  const inputs = historyInputs(history, promotion);
  const producing = phaseProducers(history, journal, binding, promotion);
  const privateState = privateSequenceState(binding, inputs, history, journal, false, producing);
  const nextDecision = coordinationFrontier(binding, privateState, inputs, producing, journal);
  const timeline = history.map((entry) => Object.defineProperty({ ...entry, historical: true }, 'stored', { value: entry.stored }));
  const looping = binding.feedbackProtocol === 1;
  let pastFrontier = false;
  const sequence = looping ? feedbackSequence(binding, config, inputs, privateState)
    : phasesFor(binding.scope, binding.validationProtocol, binding.critiqueRecovery, binding.panelProtocol).values();
  let selection;
  for (let step; !(step = sequence.next(selection)).done;) {
    let phase = step.value;
    selection = undefined;
    if (looping && pastFrontier) break;
    if (phase.ownerContextBoundary) {
      if (journal.read(`${contextTransitionKey(binding.runId, phase)}:settled`)) selection = 'owner-context-replan';
      continue;
    }
    if (phase.coordinationBoundary) {
      if (journal.read(`${contextTransitionKey(binding.runId, phase)}:${phase.coordinationBoundary.id}`)) {
        selection = 'owner-context-replan';
        continue;
      }
      const { key, snapshot } = nextDecision(phase.coordinationBoundary);
      const verdict = decisionRecord(journal, key, snapshot);
      if (verdict?.disposition === 'dispatch') {
        selection = verdict.action;
        if (frontier) frontier.coordination = { action: verdict.action, remaining: snapshot.remaining.decisions - 1,
          ...(verdict.source && { source: verdict.source }),
          evidenceNeeded: 'Current independent re-review after correction.' };
        continue;
      }
      if (frontier && verdict?.source === 'developer' && verdict.disposition === 'wait') {
        frontier.coordination = { source: 'developer', state: 'input-required' };
      }
      timeline.push({ phase, candidate: candidate(inputs), status: verdict?.disposition === 'hold' ? 'blocked' : 'awaiting-evidence',
        reason: verdict?.source === 'developer' && verdict.disposition === 'wait' ? developerPending :
          verdict?.reason === 'stale-evidence' ? coordinationStale :
          isCoordinatorRejection(verdict?.reason) ? verdict.reason :
          'A verified coordinator decision is required before selecting a repair.' });
      break;
    }
    if (phase.holdReason) {
      timeline.push({ phase, status: 'blocked', reason: phase.holdReason, candidate: candidate(inputs),
        ...(phase.diagnostic ? { diagnostic: phase.diagnostic } : {}) });
      break;
    }
    if (phase.transitionPending) {
      timeline.push({ phase, status: 'pending' });
      break;
    }
    if (!looping && history.length > 0 && phases.indexOf(phase) <= finalDraftPhase &&
      (!binding.implementRecovery || phases.indexOf(phase) < phases.findIndex(({ id }) => id === 'implement'))) continue;
    if (validationPhase(phase.id) && !pastFrontier && inputs.triage?.validationMode !== 'separate') continue;
    if (!looping && repairPhase(phase.id)) {
      if (binding.feedback !== true) continue;
      if (!pastFrontier && !repairAllowed(binding, config, inputs)) continue;
    }
    if (pastFrontier) {
      timeline.push({ phase, status: 'pending', candidate: candidate(inputs) });
      continue;
    }
    if (phase.id === 'critique' && skipCritique(binding, config, inputs)) {
      timeline.push({ phase, status: 'skipped' });
      continue;
    }
    if (observesNewContext.has(phase.id) && journal.read(contextTransitionKey(binding.runId, phase))) {
      assert(!journal.read(`${contextAttemptId(binding.runId, phase)}:intent`), 'Owner-context transition conflicts with a recorded phase intent.');
      selection = 'owner-context-replan';
      continue;
    }
    phase = bindOwnerDraft(journal, binding.runId, phase, privateState);
    const attempt = phaseAttempt({ ...binding, scope: privateState.scope }, phase, inputs, select, journal, producing);
    const key = attempt.attemptId;
    const intent = journal.read(`${key}:intent`);
    const stored = journal.read(`${key}:result`);
    if (intent !== undefined || stored !== undefined) {
      assert(intent === attempt.binding, 'Timeline receipt does not match its original attempt');
    }
    const mode = journal.read(`${key}:reconcile`) ? 'reconcile' : 'execute';
    if (stored !== undefined) {
      const outcome = checkedOutcome(journal, attempt, stored, mode, binding, producing);
      if (reconcilingWrite(attempt, mode) && outcome.status !== 'passed') {
        timeline.push({ phase, attempt, mode, status: 'awaiting-evidence', reason: unresolvedCapability });
        break;
      }
      const unverified = outcome.status === 'passed' && runtimeCapabilityDiagnostic(attempt, outcome.receipt);
      if (unverified) {
        timeline.push({ phase, attempt, mode, ...blockedCapability(unverified) });
        break;
      }
      if ((binding.privateCritiqueProtocol || binding.baseMovement) && !inputs.plan)
        recordPrivateKeys(journal, key, privateState, stored);
      const movement = mode === 'execute' && outcome.status === 'blocked' && baseObservation(attempt, outcome.receipt);
      if (attempt.privateCritiqueProtocol && (outcome.status === 'passed' || movement)) verifyPrivateOutcome(journal, attempt, stored);
      const retrying = outcome.status === 'blocked' && privateFailureCanRetry(binding, journal, phase, attempt, stored, privateState);
      const recovered = stored.recoveryFingerprint ? journal.read(`${key}:worker-recovery:result`) : undefined;
      const recovery = recovered && { discrepancy: recovered.reservation.record.discrepancy, action: recovered.action };
      const { reportedHold, ...control } = outcome;
      const entry = { phase, attempt, ...control, ...(retrying || movement ? { status: 'retrying' } : {}), mode,
        ...(recovery ? { recovery } : {}) };
      // The full result stays private, but can back a successor's inherited receipt.
      Object.defineProperty(entry, 'stored', { value: stored });
      // Display metadata must not affect a successor's timeline fingerprint.
      if (reportedHold) Object.defineProperty(entry, 'reportedHold', { value: reportedHold });
      timeline.push(entry);
      if (outcome.status === 'passed') {
        privateState.lastAttempt = attempt;
        if (phase.id === 'draft-plan') {
          privateState.draftAttempt = attempt;
          privateState.writerHold = outcome.receipt.writerHold;
        }
        rememberVerifiedProducer(journal, producing, attempt, stored, outcome.receipt, mode);
        acceptReceipt(inputs, attempt, outcome.receipt);
      } else if (movement) {
        rememberVerifiedProducer(journal, producing, attempt, stored, movement, mode, 'base-observation');
        privateState.movement = { attempt, receipt: movement };
      }
      else if (retrying) continue;
      else if (looping) break;
      else pastFrontier = true;
    } else {
      const unverified = publicationCapabilityDiagnostic(attempt) ?? runtimeCapabilityDiagnostic(attempt);
      if (unverified && intent === undefined) {
        timeline.push({ phase, attempt, mode, ...blockedCapability(unverified) });
        break;
      }
      const submission = intent && promotion && phase.id === 'ship' ? readSubmission(journal, key) : undefined;
      const recovery = attempt.workerRecoveryProtocol && intent && journal.read(`${key}:worker-recovery`);
      timeline.push({ phase, attempt, status: intent ? 'awaiting-evidence' : 'pending', mode,
        ...(unverified || intent && reconcilingWrite(attempt, mode) ? { reason: unresolvedCapability } : {}),
        ...(recovery ? { recovery: { discrepancy: recovery.discrepancy, action: recovery.action } } : {}),
        ...(submission ? { submission: { state: submission.state } } : {}) });
      if (looping) break;
      pastFrontier = true;
    }
  }
  if (binding.baseMovement) verifyTransitionFrontier(journal, binding.runId, privateState.transitions);
  if (frontier) Object.assign(frontier, privateState.frontier, { base: privateState.scope.baseSha });
  return timeline;
}

function recordPrivateKeys(journal, key, state, stored) {
  for (const suffix of ['intent', 'result', 'reconcile', 'handoff', 'handoff-result', 'phase-start:execute', 'phase-start:reconcile']) {
    if (journal.read(`${key}:${suffix}`) !== undefined) state.historyKeys.push(`${key}:${suffix}`);
  }
  state.historyKeys.push(...verifiedRecoveryKeys(journal, stored));
}
