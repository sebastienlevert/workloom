import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { digest } from './journal.mjs';

export const handoffFailure = 'The private Plan Critique start handoff was unusable before evaluation.';
export const privateRetryKey = (runId) => `${runId}:private-critique-retry-v1`;
const hashPlanBody = (body) => createHash('sha256').update(body, 'utf8').digest('hex');
const same = (a, b) => digest(a ?? null) === digest(b ?? null);
const block = (attempt, reason) => ({ attemptId: attempt.attemptId, binding: attempt.binding, status: 'blocked', reason });
const hasEventId = (id) => typeof id === 'string' && id.length > 0;
const noTools = (tools) => tools === undefined || Array.isArray(tools) && !tools.length;
const reviewSkillArgs = (args) => args?.skill === 'review' && Object.keys(args).length === 1;

function checkedEntry(journal, key, value) {
  const entry = journal.readEntry(key);
  assert(entry?.version === 1 && entry.key === key && entry.value === value && entry.hash === digest(value));
  return entry;
}

function checkedDraft(journal, attempt, draftAttempt) {
  const key = draftAttempt.attemptId;
  const intent = checkedEntry(journal, `${key}:intent`, draftAttempt.binding);
  const draft = journal.readEntry(`${key}:result`);
  const plan = attempt.inputs['draft-plan'];
  assert(draft?.value?.status === 'passed' && draft.value.attemptId === key &&
    draft.value.binding === intent.value && same(draft.value.receipt, plan) &&
    typeof plan.body === 'string' && hashPlanBody(plan.body) === plan.fingerprint);
  return plan;
}

async function settledCritic(workflow, runId, label, { completedRun = false } = {}) {
  const detail = await workflow.getRunDetail(runId);
  assert(detail.runId === runId && (!completedRun || detail.status === 'completed' && detail.liveAgentCount === 0));
  const matches = detail.agents.filter((agent) => agent.label === label);
  assert(matches.length === 1);
  const [agent] = matches;
  assert(agent.runId === runId && typeof agent.agentId === 'string' && agent.agentId &&
    typeof agent.toolCallId === 'string' && agent.toolCallId && agent.status === 'completed' &&
    Number.isSafeInteger(agent.startedAt) && Number.isSafeInteger(agent.completedAt) && agent.completedAt >= agent.startedAt);
  return { detail, agent };
}

function onlyReviewSkillLoad(events) {
  if (events.length === 0) return true;
  if (events.length !== 3 || !events.every(({ id }) => hasEventId(id))) return false;
  const [message, start, complete] = events;
  const { toolRequests, content, serverTools } = message.data ?? {};
  if (message.type !== 'assistant.message' || content !== '' || !noTools(serverTools) ||
    !Array.isArray(toolRequests) || toolRequests.length !== 1) return false;
  const [request] = toolRequests;
  return request?.name === 'skill' && request.type === 'function' && reviewSkillArgs(request.arguments) &&
    hasEventId(request.toolCallId) && start.type === 'tool.execution_start' &&
    start.data?.toolCallId === request.toolCallId && start.data.toolName === 'skill' &&
    !start.data.mcpServerName && reviewSkillArgs(start.data.arguments) &&
    complete.type === 'tool.execution_complete' && complete.data?.toolCallId === request.toolCallId &&
    complete.data.success === true && !complete.data.error;
}

async function settledHandoffFailure(session, attempt, handoff) {
  const { agent } = await settledCritic(session.workflow, handoff.runId, handoff.label);
  const events = await exactAgentEvents(session, agent.agentId, { strict: true });
  const final = events.pop();
  assert(onlyReviewSkillLoad(events) && final?.type === 'assistant.message' && hasEventId(final.id) &&
    typeof final.data?.content === 'string' && noTools(final.data.toolRequests) && noTools(final.data.serverTools));
  const reply = normalize(attempt, handoff, JSON.parse(final.data.content));
  assert(reply?.receipt?.disposition === 'handoff-unusable');
  return { agentId: agent.agentId, toolCallId: agent.toolCallId, preReviewEventId: final.id };
}

export async function dispatchPrivateCritique({ ctx, journal, attempt, draftAttempt, mode, dispatch }) {
  const key = attempt.attemptId;
  const label = `${key}:execute`;
  let handoff;
  try {
    const { binding, ...data } = attempt;
    assert(digest(data) === binding && attempt.privateCritiqueProtocol === 1 && draftAttempt.phase === 'draft-plan');
    const start = checkedEntry(journal, `${key}:intent`, binding);
    if (mode === 'reconcile') checkedEntry(journal, `${key}:reconcile`, binding);
    const plan = checkedDraft(journal, attempt, draftAttempt);
    const payload = { version: 1, runId: ctx.runId, label, mode: 'execute', attemptId: key, binding,
      baseSha: attempt.scope.baseSha, planFingerprint: plan.fingerprint, start };
    handoff = { ...payload, fingerprint: digest(payload) };
    if (mode === 'reconcile') {
      const saved = journal.read(`${key}:handoff-result`);
      if (!same(journal.read(`${key}:handoff`), handoff) || saved?.fingerprint !== handoff.fingerprint) return;
      if (saved.response?.disposition === 'handoff-unusable') {
        const observed = await settledHandoffFailure(ctx.session, attempt, handoff);
        if (saved.agentId !== observed.agentId || saved.toolCallId !== observed.toolCallId ||
          saved.preReviewEventId !== observed.preReviewEventId) return;
      }
      return normalize(attempt, handoff, saved.response);
    }
    assert(journal.claim(`${key}:handoff`, handoff));
    checkedEntry(journal, `${key}:intent`, binding);
    checkedDraft(journal, attempt, draftAttempt);
  } catch {
    return mode === 'execute' ? block(attempt, 'The controller could not verify the reserved private critique start or current draft.') : undefined;
  }
  const response = await dispatch(handoff, label);
  ctx.signal?.throwIfAborted();
  try {
    checkedEntry(journal, `${key}:intent`, attempt.binding);
    checkedDraft(journal, attempt, draftAttempt);
  } catch {
    return block(attempt, 'The reserved start or current private draft changed during critique.');
  }
  const checked = normalize(attempt, handoff, response);
  if (!checked || checked.status === 'unknown') return checked;
  let native;
  if (checked.receipt?.disposition === 'handoff-unusable') {
    try { native = await settledHandoffFailure(ctx.session, attempt, handoff); }
    catch { return block(attempt, 'Native evidence does not verify a matching handoff failure before review activity.'); }
  }
  assert(journal.claim(`${key}:handoff-result`, { fingerprint: handoff.fingerprint, response: {
    attemptId: response.attemptId, binding: response.binding, handoffFingerprint: response.handoffFingerprint,
    status: checked.status, ...(checked.reason ? { reason: checked.reason } : {}),
    ...(response.disposition ? { disposition: response.disposition } : {}),
    ...(checked.status === 'passed' ? { receipt: response.receipt } : {}),
  }, ...native }), 'Private critique outcome already recorded');
  return checked;
}

function normalize(attempt, handoff, response) {
  if (response?.attemptId !== attempt.attemptId || response.binding !== attempt.binding ||
    response.handoffFingerprint !== handoff.fingerprint ||
    !Object.keys(response).every((key) => ['attemptId', 'binding', 'handoffFingerprint', 'status', 'receipt', 'reason', 'disposition'].includes(key))) return;
  if (response.disposition !== undefined) {
    if (response.disposition !== 'handoff-unusable' || response.status !== 'blocked' ||
      response.reason !== handoffFailure || response.receipt !== undefined) return;
    return { ...block(attempt, handoffFailure), receipt: { version: 1, disposition: response.disposition,
      handoffFingerprint: handoff.fingerprint } };
  }
  if (response.status === 'passed') {
    if (response.receipt?.planFingerprint !== handoff.planFingerprint || response.receipt.baseSha !== handoff.baseSha) return;
    return { attemptId: attempt.attemptId, binding: attempt.binding, status: 'passed', receipt: response.receipt };
  }
  if (response.status === 'blocked') return block(attempt, 'Private Plan Critique reported a blocker, not a verified handoff failure.');
  if (response.status === 'unknown') return { ...block(attempt, 'The original private critique outcome could not be verified.'), status: 'unknown' };
}

export function verifyPrivateOutcome(journal, attempt, result) {
  const key = attempt.attemptId;
  const handoff = journal.read(`${key}:handoff`);
  const saved = journal.read(`${key}:handoff-result`);
  const { fingerprint, ...payload } = handoff ?? {};
  const runId = key.slice(0, key.lastIndexOf(':')).replace(/:item-[1-9]\d*$/, '');
  assert(fingerprint && fingerprint === digest(payload) && handoff.version === 1 &&
    handoff.runId === runId && handoff.binding === attempt.binding &&
    handoff.attemptId === key && handoff.label === `${key}:execute` && handoff.mode === 'execute' &&
    same(handoff.start, checkedEntry(journal, `${key}:intent`, attempt.binding)) &&
    handoff.planFingerprint === attempt.inputs['draft-plan'].fingerprint && handoff.baseSha === attempt.scope.baseSha &&
    saved?.fingerprint === fingerprint &&
    (result.status === 'passed' || saved.agentId && saved.toolCallId) &&
    same(normalize(attempt, handoff, saved.response), result), 'The native private critique result does not match its controller-verified handoff.');
  if (result.status === 'blocked' && !hasEventId(saved.preReviewEventId)) return;
  return { attemptId: key, binding: attempt.binding, handoffFingerprint: fingerprint,
    planFingerprint: handoff.planFingerprint };
}

async function exactAgentEvents(session, agentId, { strict = false } = {}) {
  const read = (query) => session.rpc.eventLog.read(query);
  const events = [];
  let cursor;
  for (let page = 0; page < 10; page++) {
    const next = await read({ agentIds: [agentId], includeEphemeral: strict, max: 100,
      types: ['tool.execution_start', 'tool.execution_complete', 'assistant.message'], ...(cursor ? { cursor } : {}) });
    assert(next.cursorStatus === 'ok' && Array.isArray(next.events));
    if (strict) assert(typeof next.hasMore === 'boolean' &&
      next.events.every((event) => event.agentId === agentId && !event.checkpoint));
    events.push(...next.events.filter((event) => event.agentId === agentId && !event.checkpoint));
    if (!next.hasMore) return events;
    assert(next.cursor && next.cursor !== cursor);
    cursor = next.cursor;
  }
  throw new Error('The exact reviewer evidence exceeded the bounded native read.');
}

export async function verifyLegacyPrivateFailure(session, journal, native, hold) {
  const { attempt } = hold;
  const label = `${attempt.attemptId}:execute`;
  const { detail, agent } = await settledCritic(session.workflow, native.runId, label, { completedRun: true });
  assert(detail.agents.every((other) => other === agent || other.runId === native.runId &&
    Number.isSafeInteger(other.completedAt) && other.completedAt <= agent.startedAt));
  const events = await exactAgentEvents(session, agent.agentId);
  const calls = events.filter(({ type }) => type.startsWith('tool.execution_'));
  const start = calls.find(({ type, data }) => type === 'tool.execution_start' && data.toolName === 'view' &&
    data.arguments?.path === journal.pathFor(`${attempt.attemptId}:intent`));
  assert(start && start.data.readOnly === true && !start.data.mcpServerName &&
    calls.slice(0, -2).filter(({ type }) => type === 'tool.execution_start').every(({ data }) => data.toolName === 'skill') &&
    calls.slice(0, -2).filter(({ type }) => type === 'tool.execution_complete').every(({ data }) => data.success === true),
  'No exact native start-entry read before evaluation.');
  const failed = calls.at(-1);
  assert(calls.at(-2) === start && failed?.type === 'tool.execution_complete' &&
    failed.data.toolCallId === start.data.toolCallId && failed.data.success === false &&
    failed.data.error?.code === 'ENOENT' && !failed.data.error.remediation,
  'The start-entry read did not record a narrow non-permission failure.');
  const final = events.at(-1);
  const reply = final?.type === 'assistant.message' && JSON.parse(final.data.content);
  assert(events.indexOf(final) > events.indexOf(failed) && reply?.attemptId === attempt.attemptId &&
    reply.binding === attempt.binding && reply.status === 'blocked' && reply.reason === hold.reason &&
    Object.keys(reply).length === 4, 'No exact native pre-review disposition matches the journal.');
  checkedEntry(journal, `${attempt.attemptId}:intent`, attempt.binding);
  return { agentId: agent.agentId, toolCallId: agent.toolCallId, readEventId: failed.id, startedAt: detail.startedAt };
}
