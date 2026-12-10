import assert from 'node:assert/strict';
import { digest } from './journal.mjs';
import { baseObservation } from './private-base.mjs';
import { bindWorkerDiagnostic, capabilityHold, unavailableHold } from './capability-holds.mjs';
import { bindReportedHold } from './reported-hold.mjs';

export const phaseStartFailure = 'phase-start-controller: The reserved phase or its producing evidence could not be verified.';
export const phaseResultFailure = 'phase-start-result: The exact native phase outcome could not be verified.';
export const workerStartFailure = 'phase-start-worker: The checked start was unusable before phase work.';
export const workerAccessFailure = 'phase-start-access: A required native capability or permission was unavailable.';
const phaseHolds = {
  'start-unusable': workerStartFailure,
  'access-unavailable': workerAccessFailure,
  'scope-changed': 'phase-scope-changed: Recheck the original issue, accepted plan, actor and live base.',
  'candidate-changed': 'phase-candidate-changed: Reconcile the reserved checkout, branch and draft without writing.',
  'gate-blocked': 'phase-gate-blocked: Resolve the applicable policy, validation or review requirement before advancement.',
};
const ownerHold = 'phase-owner-hold: The owning skill could not establish a required live prerequisite.';
export const phaseDiagnostics = [phaseStartFailure, phaseResultFailure, ownerHold, ...Object.values(phaseHolds)];
export const phaseHoldKinds = Object.keys(phaseHolds);
export class PhaseStartError extends Error {}
export const nativeAssessmentVersion = 1;
export const assessmentUnattributed = Symbol('Unattributed draft assessment');
export const usesNativeAssessment = (attempt, mode) =>
  attempt.nativeAssessment === nativeAssessmentVersion && attempt.phase === 'assess' &&
  attempt.scope.endpoint === 'draft' && mode === 'execute';
export const usesPhaseStart = (attempt) => attempt.phaseStartProtocol === 1 && !attempt.privateCritiqueProtocol &&
  !(attempt.panelProtocol && ['review', 're-review'].includes(attempt.phase));
export const phaseStartKey = (id, mode) => `${id}:phase-start:${mode}`;

export const checkedPhaseEntry = (journal, key, valueHash) => {
  const entry = journal.readEntry(key);
  assert(entry?.version === 1 && entry.key === key && entry.hash === valueHash && entry.hash === digest(entry.value));
  return entry;
};

export function phaseStart(journal, attempt, mode, itemId, producing) {
  const { binding, ...data } = attempt;
  const { attemptId, inputs, phase } = attempt;
  const phaseKey = `${itemId}:${phase}`;
  assert(usesPhaseStart(attempt) && digest(data) === binding && (attemptId === phaseKey ||
    attemptId.startsWith(`${phaseKey}-`) && /^(?:\d+|refresh-\d+)$/.test(attemptId.slice(phaseKey.length + 1))));
  assert(mode === 'execute' || mode === 'reconcile');
  const intent = checkedPhaseEntry(journal, `${attemptId}:intent`, digest(binding));
  const reconcile = mode === 'reconcile' ? checkedPhaseEntry(journal, `${attemptId}:reconcile`, digest(binding)) : undefined;
  if (mode === 'execute') assert(journal.readEntry(`${attemptId}:reconcile`) === undefined);
  const receipts = Object.entries(inputs).flatMap(([name, receipt]) => {
    // These values are computed by the same controller, not returned by a worker.
    if (name === 'correction' || name === 'mergeReadinessAttemptId' || name === 'privatePlanning') return [];
    const source = producing.get(name);
    assert(source && source.receiptHash === digest(receipt));
    for (const record of source.entries) {
      if (record.fingerprint) {
        const entry = journal.readEntry(record.key);
        const { fingerprint, ...payload } = entry?.value ?? {};
        assert(entry?.version === 1 && entry.key === record.key && entry.hash === digest(entry.value) &&
          fingerprint === record.fingerprint && fingerprint === digest(payload));
      } else checkedPhaseEntry(journal, record.key, record.hash);
    }
    return [{ name, evidence: source.entries }];
  });
  const packet = {
    version: 1, runId: itemId.replace(/:item-[1-9]\d*$/, ''), itemId, label: `${attemptId}:${mode}`,
    phase, attemptId, mode, binding, inputsFingerprint: digest(inputs), intentHash: intent.hash,
    reservationHash: (reconcile ?? intent).hash, receipts,
  };
  assert(Buffer.byteLength(JSON.stringify(packet)) <= 16384);
  return { ...packet, fingerprint: digest(packet) };
}

export function verifyPhaseStart(journal, attempt, mode, itemId, producing) {
  const packet = phaseStart(journal, attempt, mode, itemId, producing);
  checkedPhaseEntry(journal, phaseStartKey(attempt.attemptId, mode), digest(packet));
  return packet;
}

export function rememberProducer(producing, attempt, stored, receipt, mode, name = attempt.phase, recovery = []) {
  producing.set(name, { receiptHash: digest(receipt), entries: [
    { key: `${attempt.attemptId}:intent`, hash: digest(attempt.binding) },
    { key: `${attempt.attemptId}:result`, hash: digest(stored) },
    ...(stored.phaseStartFingerprint ? [{ key: phaseStartKey(attempt.attemptId, mode), fingerprint: stored.phaseStartFingerprint }] : []),
    ...recovery,
    ...(stored.checkpointSeed ? [stored.checkpointSeed] : []),
  ] });
}

export function checkPhaseReply(attempt, packet, response) {
  if (response?.phaseStartFingerprint !== packet.fingerprint ||
    response.attemptId !== attempt.attemptId || response.binding !== attempt.binding) return;
  const { phaseStartFingerprint, disposition, holdDiagnostic, currentBlocker, ...result } = response;
  if (!attempt.capabilityProtocol && Object.hasOwn(response, 'holdDiagnostic')) return;
  if (!Object.keys(result).every((key) => ['attemptId', 'binding', 'status', 'reason', 'receipt'].includes(key))) return;
  if (disposition !== undefined && (result.status !== 'blocked' || result.receipt !== undefined ||
    !Object.hasOwn(phaseHolds, disposition))) return;
  if (attempt.workerRecoveryProtocol && result.status === 'passed' && result.reason !== undefined) return;
  if (result.status === 'blocked' || result.status === 'unknown') {
    const shipSubmission = attempt.phase === 'ship' && attempt.inputs.promotion && packet.mode === 'execute' &&
      result.status === 'unknown';
    const movement = packet.mode === 'execute' && result.status === 'blocked' && baseObservation(attempt, result.receipt);
    if (!shipSubmission && !movement && result.receipt !== undefined || typeof result.reason !== 'string') return;
    const reportedReason = result.reason;
    result.reason = movement ? 'The target moved before any write; independently verify the new base.'
      : phaseHolds[disposition] ?? (result.status === 'unknown' ? phaseResultFailure : ownerHold);
    if (attempt.capabilityProtocol && result.status === 'blocked' && !movement) {
      const diagnostic = ['execute', 'reconcile', 'reread'].includes(packet.mode)
        ? bindWorkerDiagnostic(attempt, packet.fingerprint, holdDiagnostic, disposition) : undefined;
      if (diagnostic) Object.assign(result, { diagnostic, reason: capabilityHold });
      else if (disposition === 'gate-blocked' || disposition === 'access-unavailable' || Object.hasOwn(response, 'holdDiagnostic'))
        result.reason = unavailableHold;
    }
    if (result.status === 'blocked' && !movement && ['execute', 'reconcile', 'reread'].includes(packet.mode) &&
      [undefined, 'gate-blocked', 'access-unavailable'].includes(disposition) &&
      (!Object.hasOwn(response, 'holdDiagnostic') || result.diagnostic)) {
      const detail = bindReportedHold(attempt, packet.fingerprint, reportedReason, result.diagnostic, currentBlocker);
      if (detail) result.reportedHold = detail;
    }
  } else if (Object.hasOwn(response, 'holdDiagnostic')) {
    return;
  }
  return result;
}

// Only the adapter's settled, direct SDK call return may enter here, never a history read.
export function bindAssessmentReply(attempt, packet, response) {
  assert(usesNativeAssessment(attempt, packet.mode));
  if (!response || typeof response !== 'object' || Array.isArray(response)) return response;
  const identity = { attemptId: attempt.attemptId, binding: attempt.binding, phaseStartFingerprint: packet.fingerprint };
  if (Object.entries(identity).some(([key, value]) => Object.hasOwn(response, key) && response[key] !== value))
    return assessmentUnattributed;
  const { status, receipt, disposition, holdDiagnostic, currentBlocker, reason } = response;
  if (Object.keys(response).some((key) => !Object.hasOwn(identity, key) &&
    !['status', 'receipt', 'disposition', 'holdDiagnostic', 'currentBlocker', 'reason', 'advisory', 'explanation'].includes(key)) ||
    ['reason', 'advisory', 'explanation'].some((key) => Object.hasOwn(response, key) && typeof response[key] !== 'string'))
    return response;
  return { ...identity, status,
    ...(Object.hasOwn(response, 'receipt') && { receipt }),
    ...(Object.hasOwn(response, 'disposition') && { disposition }),
    ...(Object.hasOwn(response, 'holdDiagnostic') && { holdDiagnostic }),
    ...(status === 'blocked' && Object.hasOwn(response, 'currentBlocker') && { currentBlocker }),
    ...(status !== 'passed' && reason !== undefined && { reason }) };
}
