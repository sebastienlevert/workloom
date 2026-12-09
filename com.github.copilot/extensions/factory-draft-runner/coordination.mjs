import assert from 'node:assert/strict';
import { digest } from './journal.mjs';

const legacyPin = Object.freeze({ version: 1, decisions: 8, lensRepeats: 3 });
const developerPin = Object.freeze({ ...legacyPin, version: 2 });
export const coordinationPin = Object.freeze({ ...legacyPin, version: 3 });
export const coordinatorRole = 'workloom-coordinator-v1';
export const coordinationUnavailable = 'Decision-only execution could not be independently verified for this host route.';
export const coordinationPending = 'The original coordinator call is unresolved; it was not repeated.';
export const developerPending = 'A developer choice is needed. Resume the same Factory run to answer.';
export const coordinationStale = 'Current scope or candidate evidence is unavailable or changed.';
export const developerPausePrefix = 'developer-choice-v2:';

const token = (value) => typeof value === 'string' && /^[a-z0-9][a-z0-9.-]{0,95}$/.test(value);
const line = (value, limit) => typeof value === 'string' && value.length <= limit &&
  value === value.trim() && value.length > 0 && !/[\x00-\x1f\x7f<>]/.test(value);
const dispositions = ['dispatch', 'wait', 'hold'];

export function verifyCoordinationPin(pin) {
  assert(pin === undefined || [legacyPin, developerPin, coordinationPin].some((known) => digest(pin) === digest(known)),
    'Unknown Factory coordination protocol or budget');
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
const settledCoordinator = (native) => native && ['completed', 'failed', 'cancelled'].includes(native.status) &&
  typeof native.agentId === 'string' && native.agentId && typeof native.toolCallId === 'string' && native.toolCallId;

export function decisionRecord(journal, key, snapshot) {
  const claim = journal.read(key);
  const result = journal.read(`${key}:verdict`);
  const escalation = snapshot.version === 3 && journal.read(`${key}:escalation`);
  if (claim === undefined && result === undefined && !escalation) return;
  assert(same(claim?.snapshot, snapshot) && Number.isSafeInteger(claim.slot) &&
    claim.slot >= 1 && claim.slot <= coordinationPin.decisions,
  'Coordinator reservation no longer matches verified evidence');
  if (escalation) assert(claim.source === undefined && escalation.snapshot === snapshot.fingerprint &&
    settledCoordinator(escalation.native) &&
    (escalation.proposal === undefined || ['hold', 'wait'].includes(checkProposal(snapshot, escalation.proposal)?.disposition)),
  'Invalid saved coordinator escalation');
  const developer = claim.source === 'developer' || Boolean(escalation);
  assert(claim.source === undefined || developer && snapshot.version >= 2, 'Unknown decision source');
  if (!result && !developer) return { disposition: 'wait', reason: coordinationPending };
  const charge = journal.read(`${claim.runId}:coordination-budget:${claim.slot}`);
  assert(charge === snapshot.fingerprint || charge === undefined && claim.source === 'developer' && !result,
    'Coordinator verdict has no matching budget charge');
  if (!result) return { disposition: 'wait', source: 'developer', reason: developerPending };
  assert(result.snapshot === snapshot.fingerprint && dispositions.includes(result.verdict?.disposition));
  if (developer) {
    const { action, activation } = result;
    assert(Number.isSafeInteger(activation) && activation > 0 &&
      same(journal.read(`${key}:developer:${activation}`), { snapshot: snapshot.fingerprint }) &&
      eligibleDeveloperAction(snapshot, action) && result.proposal === undefined &&
      same(result.verdict, result.verdict.disposition === 'dispatch' ? { disposition: 'dispatch', action } :
        { disposition: 'hold', reason: 'stale-evidence' }), 'Invalid saved developer decision');
    return { ...result.verdict, source: 'developer' };
  }
  if (result.proposal) assert(same(checkProposal(snapshot, result.proposal), result.verdict) &&
    (snapshot.version !== 3 || settledCoordinator(result.native) && result.native.status === 'completed' &&
      result.verdict.disposition === 'dispatch'), 'Invalid saved coordinator verdict');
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

const developerKinds = ['repair', 'retry-lens'];
const eligibleDeveloperAction = (snapshot, action) =>
  snapshot.actions.some((entry) => entry.id === action && developerKinds.includes(entry.kind));

export async function decide({ journal, key, runId, snapshot, boundary, prepare, reconcile, developer, check, signal }) {
  const saved = decisionRecord(journal, key, snapshot);
  const recovering = saved?.reason === coordinationPending && snapshot.version === 3 && reconcile;
  if (saved && !recovering && !(saved.disposition === 'wait' && saved.source === 'developer')) return saved;
  if (!saved && !snapshot.remaining.decisions) return { disposition: 'hold', reason: 'Factory decision budget exhausted.' };
  if (!saved && !prepare && !boundary && !developer) return { disposition: 'hold', reason: coordinationUnavailable };
  const stale = { disposition: 'hold', reason: coordinationStale };
  if (!await check()) return stale;
  let invoke = recovering ? reconcile : saved ? undefined : boundary;
  if (!saved && prepare) {
    try { invoke = await prepare(key); } catch { /* Observation failed before any model dispatch. */ }
  }
  let source = invoke ? undefined : 'developer';
  if (source && !developer) return { disposition: 'hold', reason: coordinationUnavailable };
  if (source && !snapshot.actions.some(({ kind }) => developerKinds.includes(kind))) return stale;
  if (prepare && !await check()) return stale;
  const slot = saved ? journal.read(key).slot : coordinationPin.decisions - snapshot.remaining.decisions + 1;
  const budgetKey = `${runId}:coordination-budget:${slot}`;
  signal?.throwIfAborted();
  if (!saved && !journal.claim(key, { snapshot, slot, runId, ...(source && { source }) }))
    return { disposition: 'wait', reason: coordinationPending };
  if (!journal.claim(budgetKey, snapshot.fingerprint) &&
    (!saved || journal.read(budgetKey) !== snapshot.fingerprint))
    return { disposition: 'wait', reason: coordinationPending };
  if (!source && snapshot.version === 3) {
    let outcome;
    try { outcome = await invoke(snapshot, key); } catch { /* Never repeat an uncertain call. */ }
    signal?.throwIfAborted();
    if (!settledCoordinator(outcome?.native) || outcome.unverified) return { disposition: 'wait', reason: coordinationPending };
    const proposal = outcome.matchesSelection ? outcome.proposal : undefined;
    const verdict = checkProposal(snapshot, proposal);
    if (await check()) {
      signal?.throwIfAborted();
      if (verdict?.disposition === 'dispatch') {
        assert(journal.claim(`${key}:verdict`, { snapshot: snapshot.fingerprint, verdict, proposal, native: outcome.native }));
        return decisionRecord(journal, key, snapshot);
      }
      if (proposal != null && !verdict) {
        assert(journal.claim(`${key}:verdict`, { snapshot: snapshot.fingerprint, verdict: { disposition: 'hold', reason: 'invalid-proposal' } }));
        return decisionRecord(journal, key, snapshot);
      }
      if (!developer) return { disposition: 'hold', reason: coordinationUnavailable };
      assert(journal.claim(`${key}:escalation`, { snapshot: snapshot.fingerprint, native: outcome.native,
        ...(verdict && { proposal }) }));
      source = 'developer';
    } else {
      signal?.throwIfAborted();
      assert(journal.claim(`${key}:verdict`, { snapshot: snapshot.fingerprint, verdict: { disposition: 'hold', reason: 'stale-evidence' } }));
      return decisionRecord(journal, key, snapshot);
    }
  }
  if (source) {
    const pending = { disposition: 'wait', source, reason: developerPending };
    const activation = await developer.activation();
    signal?.throwIfAborted();
    if (!Number.isSafeInteger(activation) || activation < 1) return pending;
    const action = await developer.choose(snapshot, async () => await check() && !signal?.aborted &&
      journal.claim(`${key}:developer:${activation}`, { snapshot: snapshot.fingerprint }));
    signal?.throwIfAborted();
    if (!eligibleDeveloperAction(snapshot, action)) return pending;
    const verdict = await check() ? { disposition: 'dispatch', action } : { disposition: 'hold', reason: 'stale-evidence' };
    signal?.throwIfAborted();
    assert(journal.claim(`${key}:verdict`, { snapshot: snapshot.fingerprint, activation, action, verdict }));
    return decisionRecord(journal, key, snapshot);
  }
  let proposal;
  try { proposal = await invoke(snapshot, key); } catch { /* Never repeat an uncertain call. */ }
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
