import assert from 'node:assert/strict';
import { githubHost } from '../../../skills/setup-repo/scripts/github-target.mjs';
import { digest } from './journal.mjs';
import { exactAgentEvents, reviewerActivity } from './private-critique.mjs';
import { checkedPhaseEntry, workerStartFailure } from './phase-start.mjs';

export const workerRecoveryVersion = 1;
const budget = 2;
export const recoveryHold = 'The original worker outcome could not be verified; no additional write was authorized.';
export const recoveryPending = 'A worker correction is already reserved; no duplicate correction was started.';
export const recoveryExhausted = 'The worker correction budget is exhausted; no additional action was started.';

const phaseInputs = {
  triage: [],
  'draft-plan': ['triage', 'privatePlanning'],
  'draft-critique': ['triage', 'draft-plan', 'privatePlanning'],
  'revalidate-base': ['triage', 'movement'],
  plan: ['triage', 'draft-plan', 'draft-critique', 'privatePlanning'],
  critique: ['triage', 'plan'],
  'verify-recovered-plan': ['triage', 'plan', 'critique'],
  implement: ['triage', 'plan', 'draft-critique', 'critique', 'verify-recovered-plan'],
  validate: ['triage', 'implement'],
  revalidate: ['triage', 'correct'],
  review: ['triage', 'plan', 'implement', 'validate'],
  're-review': ['triage', 'plan', 'correct', 'revalidate', 'correction'],
  'publish-review': ['triage', 'plan', 'implement', 'validate', 'review'],
  'publish-re-review': ['triage', 'plan', 'correct', 'revalidate', 're-review'],
  correct: ['triage', 'plan', 'implement', 'correct', 'correction'],
  proof: ['triage', 'plan', 'implement', 'correct', 'validate', 'revalidate', 'publish-review', 'publish-re-review'],
  assess: ['triage', 'plan', 'implement', 'correct', 'validate', 'revalidate', 'publish-review', 'publish-re-review', 'proof'],
  'ready-check': ['triage', 'plan', 'implement', 'correct', 'validate', 'revalidate', 'publish-review', 'publish-re-review', 'proof', 'assess'],
  ready: ['triage', 'plan', 'implement', 'correct', 'validate', 'revalidate', 'publish-review', 'publish-re-review', 'proof', 'ready-check'],
  'verify-ready': ['plan', 'implement', 'correct', 'ready'],
  'merge-check': ['triage', 'plan', 'implement', 'correct', 'validate', 'revalidate', 'publish-review', 'publish-re-review', 'proof', 'assess'],
  ship: ['triage', 'plan', 'implement', 'correct', 'validate', 'revalidate', 'publish-review', 'publish-re-review', 'proof', 'merge-check'],
  'verify-merge': ['plan', 'implement', 'correct', 'proof', 'ship'],
};

export function projectWorkerTask(attempt, mode) {
  const { attemptId, phase, scope, binding, planMarker, privateRecovery, implementRecovery } = attempt;
  assert(phaseInputs[phase], 'Worker phase has no scoped input projection');
  const keys = new Set([...phaseInputs[phase], ...(attempt.capabilityProtocol ? ['plan'] : []),
    ...(phase === 'draft-plan' && attempt.critiqueRounds ? ['draft-plan'] : [])]);
  const inputs = Object.fromEntries([...keys].filter((key) => Object.hasOwn(attempt.inputs, key))
    .map((key) => [key, attempt.inputs[key]]));
  if (phase === 'plan' && mode === 'reconcile' && inputs['draft-plan']) {
    const { body, ...evidence } = inputs['draft-plan'];
    inputs['draft-plan'] = evidence;
  }
  return { attemptId, phase, scope, inputs, binding, ...(planMarker && { planMarker }),
    ...(privateRecovery && { privateRecovery }), ...(implementRecovery && { implementRecovery }),
    ...(attempt.coordination ? { coordination: attempt.coordination } : {}),
    ...(attempt.capabilityProtocol ? { capabilityProtocol: attempt.capabilityProtocol } : {}) };
}

const discrepancies = {
  'missing-reply': 'Return the complete structured outcome for this call.',
  'missing-correlation': 'Echo all three correlation fields provided in this handoff.',
  'invalid-status': 'Return a supported status and its corresponding fields.',
  'invalid-shape': 'Return only the fields allowed for this phase and status.',
  'invalid-receipt': 'Return all and only the required evidence for the exact current candidate.',
  'false-start-veto': 'The controller already checked the start. Do not recompute it; verify the live owner gates.',
};
export const recoveryInstruction = (code) => discrepancies[code];
export const reviewPublication = (phase) => ['publish-review', 'publish-re-review'].includes(phase);
export const readOnlyRecovery = (phase) => [
  'triage', 'draft-plan', 'draft-critique', 'revalidate-base', 'critique', 'verify-recovered-plan',
  'review', 're-review', 'assess', 'ready-check', 'verify-ready', 'merge-check', 'verify-merge',
].includes(phase);

export function replyDiscrepancy(attempt, packet, response, check, validate) {
  if (response == null) return 'missing-reply';
  if (typeof response !== 'object' || Array.isArray(response)) return 'invalid-shape';
  const correlation = { attemptId: attempt.attemptId, binding: attempt.binding, phaseStartFingerprint: packet.fingerprint };
  if (Object.entries(correlation).some(([key, value]) => response[key] !== undefined && response[key] !== value)) return;
  if (response.status === 'blocked' || response.status === 'unknown' || response.disposition !== undefined) {
    if (response.status === 'blocked' && response.disposition === 'start-unusable' &&
      response.reason === workerStartFailure && check(response)?.reason === workerStartFailure) return 'false-start-veto';
    return;
  }
  if (Object.keys(correlation).some((key) => response[key] === undefined)) return 'missing-correlation';
  if (response.status !== 'passed') return 'invalid-status';
  const current = attempt.inputs.correct ?? attempt.inputs.implement;
  const receipt = response.receipt;
  if (response.reason !== undefined ||
    receipt?.baseSha !== undefined && receipt.baseSha !== attempt.scope.baseSha ||
    current && (receipt?.pr !== undefined && receipt.pr !== current.pr ||
      receipt?.head !== undefined && receipt.head !== current.head && attempt.phase !== 'correct')) return;
  const checked = check(response);
  if (!checked) return 'invalid-shape';
  try { validate(checked); } catch { return 'invalid-receipt'; }
}

const noTools = (tools) => tools === undefined || Array.isArray(tools) && tools.length === 0;
const hasId = (id) => typeof id === 'string' && id.length > 0 && id.length <= 256;
const toolKey = (id) => hasId(id) && id;

function readOnlyActivity(events, attempt) {
  const active = new Map(), pending = new Map(), used = new Set();
  const { scope, inputs } = attempt;
  const subject = inputs.correct ?? inputs.implement;
  const api = `gh api --hostname ${githubHost(scope.host)}`;
  const repo = `repos/${scope.repository}`;
  const safeCommands = new Set([
    `${api} user`, `${api} user --jq .login`, `${api} ${repo}/git/ref/heads/${scope.base}`,
    `${api} ${repo}/git/ref/heads/${scope.base} --jq .object.sha`,
    `${api} ${repo}/issues/${scope.issue}`, `${api} ${repo}/issues/comments/${inputs.plan?.commentId}`,
    `${api} ${repo}/pulls/${subject?.pr}`, `${api} ${repo}/rules/branches/${scope.base}`,
    `${api} --paginate ${repo}/pulls/${subject?.pr}/reviews`,
    `${api} --paginate --slurp ${repo}/pulls/${subject?.pr}/reviews`,
  ]);
  for (const { type, data } of events) {
    if (type === 'assistant.message') {
      if (data?.content !== '' || !noTools(data.serverTools) || !data.toolRequests?.length ||
        !Array.isArray(data.toolRequests)) return false;
      for (const request of data.toolRequests) {
        const key = toolKey(request.toolCallId);
        if (!key || used.has(key) || request.type !== 'function') return false;
        used.add(key);
        pending.set(key, request);
      }
    } else if (type === 'tool.execution_start') {
      const key = data?.toolCallId;
      const request = pending.get(key);
      if (!request || data.mcpServerName || data.toolName !== request.name ||
        digest(data.arguments) !== digest(request.arguments)) return false;
      const { toolName, arguments: args } = data;
      if (!(toolName === 'skill' && args?.skill === 'post' && Object.keys(args).length === 1) &&
        !(data.readOnly === true && (['view', 'rg', 'glob'].includes(toolName) ||
        toolName === 'powershell' && safeCommands.has(args?.command?.trim()) &&
        Object.keys(args).every((field) => ['command', 'description', 'mode', 'initial_wait'].includes(field)) &&
        (args.mode === undefined || args.mode === 'sync')))) return false;
      pending.delete(key);
      active.set(key, request);
    } else if (type === 'tool.execution_complete') {
      if (!active.delete(data?.toolCallId) || data.success !== true || data.error) return false;
    } else if (type !== 'skill.invoked' || data?.name !== 'post') return false;
  }
  return active.size === 0 && pending.size === 0;
}

export async function settledWorkerEvidence(session, attempt, packet, original, { write = false, afterLabel } = {}) {
  const detail = await session.workflow.getRunDetail(packet.runId);
  const matching = detail.agents.filter(({ label }) => label === packet.label);
  assert(detail.runId === packet.runId && detail.liveAgentCount === 0 && matching.length === 1);
  const [agent] = matching;
  assert(agent.runId === packet.runId && agent.status === 'completed' && hasId(agent.agentId) &&
    hasId(agent.toolCallId) && Number.isSafeInteger(agent.startedAt) &&
    Number.isSafeInteger(agent.completedAt) && agent.completedAt >= agent.startedAt);
  if (write) assert(detail.agents.every((other) => other === agent || other.runId === packet.runId &&
    Number.isSafeInteger(other.completedAt) && ['completed', 'failed', 'cancelled'].includes(other.status) &&
    (other.completedAt <= agent.startedAt || afterLabel && other.label === afterLabel && other.status === 'completed')) &&
    (!afterLabel || detail.agents.filter((other) => other.label === afterLabel).length === 1));
  const events = reviewerActivity(await exactAgentEvents(session, agent.agentId), agent.agentId);
  const final = events.pop();
  assert(final?.type === 'assistant.message' && noTools(final.data?.toolRequests) && noTools(final.data?.serverTools));
  const content = final.data.content;
  const reply = typeof content === 'string' && content.length <= 32_768
    ? parseReply(content) : undefined;
  const identity = digest([agent.runId, agent.agentId, agent.toolCallId, agent.completedAt, final.id]);
  return { identity, reply, noEffect: write && digest(reply ?? null) === digest(original ?? null) &&
    readOnlyActivity(events, attempt) };
}

function parseReply(content) {
  const block = /^```json\r?\n([\s\S]+?)\r?\n```\s*$/.exec(content);
  try { return JSON.parse(block?.[1] ?? content); } catch { return; }
}

export async function observeCoordinatorResult(session, native, { classifyReply = false } = {}) {
  const events = await exactAgentEvents(session, native.agentId, { classifyForeign: true });
  const [start] = events;
  const end = events.at(-1);
  const dialogue = new Set(['assistant.message', 'assistant.message_start', 'assistant.message_delta',
    'assistant.reasoning', 'assistant.reasoning_delta', 'assistant.streaming_delta', 'assistant.usage']);
  const expectedEnd = native.status === 'failed' ? 'subagent.failed' : 'subagent.completed';
  assert(start?.type === 'subagent.started' && start.data?.toolCallId === native.toolCallId &&
    end?.type === expectedEnd && end.data?.toolCallId === native.toolCallId &&
    end.data.totalToolCalls === 0 &&
    (native.status === 'cancelled' ? end.data.cancelled === true : [undefined, false].includes(end.data.cancelled)) &&
    events.every(({ id, data, type }) => hasId(id) && (data?.parentToolCallId === undefined ||
      data.parentToolCallId === native.toolCallId) &&
      (type !== 'assistant.message' || noTools(data?.toolRequests) &&
        (noTools(data?.serverTools) || data.serverTools?.provider === 'openai-responses' && Object.keys(data.serverTools).length === 1))) &&
    new Set(events.map(({ id }) => id)).size === events.length, 'Coordinator history is not attributable');
  const body = events.slice(1, -1);
  if (body[0]?.type === 'subagent.configured') {
    const { model, reasoningEffort, contextTier, multiTurn } = body.shift().data ?? {};
    assert(typeof model === 'string' && model === native.model &&
      (reasoningEffort === undefined || reasoningEffort === native.reasoningEffort) && typeof multiTurn === 'boolean' &&
      (contextTier === undefined || hasId(contextTier)));
    if (body[0]?.type === 'session.model_change') {
      const selection = body.shift().data;
      assert(selection?.source === 'agent' && selection.cause === undefined && selection.newModel === model &&
        (start.data.model === undefined || start.data.model === model) && reasoningEffort === native.reasoningEffort &&
        selection.reasoningEffort === reasoningEffort && selection.contextTier === contextTier,
      'Coordinator startup model does not match its configuration');
    }
  }
  let turn, content;
  const completedTurns = new Set();
  for (const { type, data } of body) {
    if (type === 'assistant.turn_start') {
      assert(!turn && hasId(data?.turnId) && !completedTurns.has(data.turnId) &&
        (data.model === undefined || data.model === native.model));
      turn = data.turnId;
    } else if (type === 'assistant.turn_end') {
      assert(turn && data?.turnId === turn && (data.model === undefined || data.model === native.model));
      completedTurns.add(turn);
      turn = undefined;
    } else {
      assert(dialogue.has(type));
      if (type === 'assistant.message') {
        assert(data?.turnId === undefined || turn && data.turnId === turn, 'Coordinator reply names a different turn');
        content = data?.content;
      }
    }
  }
  assert(!turn, 'Coordinator turn did not settle');
  if (native.status !== 'completed') return;
  if (classifyReply && content !== undefined) {
    if (typeof content === 'string' && content.length > 32768) return { inputTooLarge: true };
    return { replyPresent: true, proposal: typeof content === 'string' ? parseReply(content) : undefined };
  }
  if (typeof content === 'string' && content.length <= 32768) return parseReply(content);
}

export async function observedLensReply(session, { runId, label, observed }) {
  const events = await exactAgentEvents(session, observed.agentId, { classifyForeign: true });
  const [start] = events;
  const end = events.at(-1);
  assert(start?.type === 'subagent.started' && start.data?.toolCallId === observed.toolCallId &&
    end?.type === 'subagent.completed' && end.data?.toolCallId === observed.toolCallId && end.data.cancelled !== true &&
    events.every(({ id, data }) => hasId(id) && (data?.parentToolCallId === undefined ||
      data.parentToolCallId === observed.toolCallId)) && new Set(events.map(({ id }) => id)).size === events.length);
  const final = events.findLast(({ type }) => type === 'assistant.message');
  const content = final?.data?.content;
  if (!noTools(final?.data?.toolRequests) || !noTools(final?.data?.serverTools) ||
    typeof content !== 'string' || content.length > 32768) return;
  const reply = parseReply(content);
  if (reply?.binding === undefined) return;
  // A positive attributed reply is recoverable; this API cannot certify that
  // ephemeral permission/tool events were not pruned from a negative history.
  return { identity: digest([runId, label, observed.agentId, observed.toolCallId, final.id]), reply,
    agentId: observed.agentId, toolCallId: observed.toolCallId, positiveReply: true };
}

export function reserveWorkerRecovery(journal, attempt, packet, discrepancy, action, predecessor, original) {
  assert(Object.hasOwn(discrepancies, discrepancy) && ['recover-reply', 'reread', 'recheck-publication'].includes(action));
  const key = `${attempt.attemptId}:worker-recovery`;
  const record = { version: workerRecoveryVersion, attemptId: attempt.attemptId, phase: attempt.phase,
    mode: packet.mode, binding: attempt.binding, start: packet.fingerprint, predecessor,
    original: digest(original ?? null), discrepancy, action };
  if (!journal.claim(key, record)) return;
  for (let slot = 1; slot <= budget; ++slot) {
    if (journal.claim(`${packet.runId}:worker-recovery-budget:${slot}`, digest(record))) {
      return { key, record, slot, runId: packet.runId };
    }
  }
  return null;
}

export function checkWorkerReservation(journal, reservation) {
  const { key, record, slot, runId } = reservation;
  assert(Number.isSafeInteger(slot) && slot >= 1 && slot <= budget &&
    key === `${record.attemptId}:worker-recovery` && record.attemptId.startsWith(`${runId}:`));
  checkedPhaseEntry(journal, key, digest(record));
  checkedPhaseEntry(journal, `${runId}:worker-recovery-budget:${slot}`, digest(digest(record)));
}

export function recoveryPacket(reservation, mode) {
  const { record } = reservation;
  const label = `${record.attemptId}:worker-recovery:${mode}`;
  return { mode, label, fingerprint: digest({ reservation, mode, label }) };
}

export function verifyRecoveredOutcome(journal, attempt, phasePacket, result) {
  const { recoveryFingerprint, ...value } = result;
  const key = `${attempt.attemptId}:worker-recovery:result`;
  const recovered = checkedPhaseEntry(journal, key, recoveryFingerprint).value;
  const { reservation } = recovered;
  checkWorkerReservation(journal, reservation);
  assert(reservation.runId === phasePacket.runId && reservation.record.phase === attempt.phase &&
    reservation.record.mode === phasePacket.mode && reservation.record.binding === attempt.binding &&
    reservation.record.start === phasePacket.fingerprint &&
    digest(recovered.value) === digest(value));
  const start = (mode) => {
    const packet = recoveryPacket(reservation, mode);
    checkedPhaseEntry(journal, `${reservation.key}:${mode}`, digest(packet));
    return packet;
  };
  let diagnosticToken = phasePacket.fingerprint;
  if (reservation.record.action === 'reread') {
    assert(recovered.action === 'reread');
    diagnosticToken = start('reread').fingerprint;
  }
  else if (reservation.record.action === 'recheck-publication') {
    const gateStart = start('verify-no-effect');
    assert(['verify-no-effect', 'observe-effect', 'redispatch'].includes(recovered.action));
    const evidence = journal.read(`${reservation.key}:effect-gate`);
    if (recovered.action === 'redispatch' || recovered.action === 'observe-effect' && evidence) {
      const subject = attempt.inputs.correct ?? attempt.inputs.implement;
      const { baseSha, pr, head } = subject;
      const bodySha256 = attempt.inputs[attempt.phase === 'publish-review' ? 'review' : 're-review'].panel.bodySha256;
      assert(evidence && digest(evidence.start) === digest(gateStart) && evidence.predecessor === reservation.record.predecessor &&
        evidence.receiptHash === digest({ baseSha, pr, head, actor: attempt.scope.actor, bodySha256, noPublication: true }));
      start('redispatch');
      if (recovered.action === 'observe-effect') start('observe-effect');
    }
  } else assert(reservation.record.action === 'recover-reply' && recovered.action === 'recover-reply');
  return { value, diagnosticToken };
}

export function verifiedRecoveryKeys(journal, stored) {
  if (!stored?.recoveryFingerprint) return [];
  const resultKey = `${stored.attemptId}:worker-recovery:result`;
  const { reservation, action } = checkedPhaseEntry(journal, resultKey, stored.recoveryFingerprint).value;
  const { key, runId, slot } = reservation;
  const keys = [key, resultKey, `${runId}:worker-recovery-budget:${slot}`];
  if (action === 'reread') keys.push(`${key}:reread`);
  if (reservation.record.action === 'recheck-publication') {
    keys.push(`${key}:verify-no-effect`);
    if (journal.read(`${key}:effect-gate`)) {
      keys.push(`${key}:effect-gate`, `${key}:redispatch`);
      if (action === 'observe-effect') keys.push(`${key}:observe-effect`);
    }
  }
  return keys;
}
