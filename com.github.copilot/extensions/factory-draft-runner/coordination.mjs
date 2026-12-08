import assert from 'node:assert/strict';
import { digest } from './journal.mjs';

export const coordinationPin = Object.freeze({ version: 1, decisions: 8, lensRepeats: 3 });
export const coordinatorRole = 'workloom-coordinator-v1';
export const coordinationUnavailable = 'Decision-only execution could not be independently verified for this host route.';
export const coordinationPending = 'The original coordinator call is unresolved; it was not repeated.';

const token = (value) => typeof value === 'string' && /^[a-z0-9][a-z0-9.-]{0,95}$/.test(value);
const line = (value, limit) => typeof value === 'string' && value.length <= limit &&
  value === value.trim() && value.length > 0 && !/[\x00-\x1f\x7f<>]/.test(value);
const dispositions = ['dispatch', 'wait', 'hold'];

export function verifyCoordinationPin(pin) {
  assert(pin === undefined || digest(pin) === digest(coordinationPin), 'Unknown Factory coordination protocol or budget');
}

export function coordinationSnapshot({ pin, runId, scope, inputs, producing, boundary, actions, remaining, predecessor }) {
  verifyCoordinationPin(pin);
  assert(pin && [boundary, ...actions.map(({ id }) => id)].every(token) && actions.length <= 16 &&
    new Set(actions.map(({ id }) => id)).size === actions.length && actions.every(({ kind }) =>
      ['repair', 'retry-lens', 'wait', 'hold'].includes(kind)), 'Unverified Factory action set');
  const draft = inputs.correct ?? inputs.implement;
  const payload = {
    version: pin.version, coordinator: digest([runId, coordinatorRole]), boundary,
    scope: { repository: scope.repository, host: scope.host ?? 'github.com', issue: scope.issue, actor: scope.actor,
      endpoint: scope.endpoint, authority: digest(scope.authorityRef), base: scope.base, baseSha: scope.baseSha },
    acceptance: inputs.triage?.capabilityAssessment?.acceptanceSha256 ?? inputs.triage?.privateBase?.acceptance ?? null,
    policy: inputs.triage?.privateBase?.policy ?? digest([scope.deliveryPolicy, inputs.triage?.panelPolicy]),
    plan: inputs.plan?.fingerprint ?? inputs['draft-plan']?.fingerprint ?? null,
    candidate: draft ? { pr: draft.pr, head: draft.head, baseSha: draft.baseSha } : null,
    receipts: [...producing].filter(([name]) => Object.hasOwn(inputs, name) || name.startsWith('lens-')).map(([name, source]) => ({
      name, fingerprint: source.receiptHash,
      evidence: source.entries.map(({ hash, fingerprint }) => hash ?? fingerprint),
    })),
    remaining, predecessor, actions,
  };
  return { ...payload, fingerprint: digest(payload) };
}

const textSchema = { type: 'string' };
export const decisionSchema = {
  type: 'object', additionalProperties: false,
  properties: Object.fromEntries(['snapshot', 'action', 'reason', 'evidenceNeeded'].map((field) => [field, textSchema])),
  required: ['snapshot', 'action', 'reason', 'evidenceNeeded'],
};

function checkProposal(snapshot, proposal) {
  if (!proposal || Object.keys(proposal).length !== 4 ||
    !decisionSchema.required.every((key) => Object.hasOwn(proposal, key)) ||
    proposal.snapshot !== snapshot.fingerprint || !line(proposal.reason, 240) ||
    !line(proposal.evidenceNeeded, 240)) return;
  const selected = snapshot.actions.find(({ id }) => id === proposal.action);
  if (!selected) return;
  const disposition = ['hold', 'wait'].includes(selected.kind) ? selected.kind : 'dispatch';
  return { disposition, action: selected.id, reason: proposal.reason, evidenceNeeded: proposal.evidenceNeeded };
}

const same = (a, b) => a !== undefined && digest(a) === digest(b);

export function decisionRecord(journal, key, snapshot) {
  const claim = journal.read(key);
  const result = journal.read(`${key}:verdict`);
  if (claim === undefined && result === undefined) return;
  assert(same(claim?.snapshot, snapshot) && Number.isSafeInteger(claim.slot) &&
    claim.slot >= 1 && claim.slot <= coordinationPin.decisions,
  'Coordinator reservation no longer matches verified evidence');
  if (!result) return { disposition: 'wait', reason: coordinationPending };
  assert(journal.read(`${claim.runId}:coordination-budget:${claim.slot}`) === snapshot.fingerprint,
    'Coordinator verdict has no matching budget charge');
  assert(result.snapshot === snapshot.fingerprint && dispositions.includes(result.verdict?.disposition));
  if (result.proposal) assert(same(checkProposal(snapshot, result.proposal), result.verdict), 'Invalid saved coordinator verdict');
  else assert(result.verdict.disposition === 'hold' && ['invalid-proposal', 'stale-evidence'].includes(result.verdict.reason));
  return result.verdict;
}

export function decisionBalance(journal, runId, key) {
  const saved = journal.read(key);
  if (saved) return coordinationPin.decisions - saved.slot + 1;
  let used = 0;
  for (let slot = 1; slot <= coordinationPin.decisions; slot++) {
    if (journal.read(`${runId}:coordination-budget:${slot}`) === undefined) break;
    used++;
  }
  return coordinationPin.decisions - used;
}

export async function decide({ journal, key, runId, snapshot, boundary, check, signal }) {
  const saved = decisionRecord(journal, key, snapshot);
  if (saved) return saved;
  if (!snapshot.remaining.decisions) return { disposition: 'hold', reason: 'Factory decision budget exhausted.' };
  if (!boundary) return { disposition: 'hold', reason: coordinationUnavailable };
  if (!await check()) return { disposition: 'hold', reason: 'Current scope or candidate evidence is unavailable or changed.' };
  const slot = coordinationPin.decisions - snapshot.remaining.decisions + 1;
  signal?.throwIfAborted();
  if (!journal.claim(key, { snapshot, slot, runId }) ||
    !journal.claim(`${runId}:coordination-budget:${slot}`, snapshot.fingerprint))
    return { disposition: 'wait', reason: coordinationPending };
  let proposal;
  try { proposal = await boundary(snapshot, key); } catch { /* Never repeat an uncertain call. */ }
  signal?.throwIfAborted();
  let verdict = checkProposal(snapshot, proposal);
  if (!verdict) {
    proposal = undefined;
    verdict = { disposition: 'hold', reason: 'invalid-proposal' };
  } else if (!await check()) {
    proposal = undefined;
    verdict = { disposition: 'hold', reason: 'stale-evidence' };
  }
  signal?.throwIfAborted();
  assert(journal.claim(`${key}:verdict`, { snapshot: snapshot.fingerprint, verdict, ...(proposal ? { proposal } : {}) }));
  return decisionRecord(journal, key, snapshot);
}
