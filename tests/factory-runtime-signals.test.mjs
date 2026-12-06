import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FactoryEventBridge } from '../extensions/factory-events/bridge.mjs';
import { createNativeTransport } from '../extensions/factory-events/native.mjs';
import { routeFactoryModels } from '../extensions/factory-events/models.mjs';
import { toolsFor } from '../extensions/factory-events/runtime.mjs';
import { readFactoryConfig } from '../skills/factory/scripts/phase-config.mjs';

const child = { key: 'item-1', tabId: 'tab', sessionId: 'child', processInstanceId: 'process',
  ownerGeneration: 7, notBefore: 100 };
const registration = { batchId: 'batch', registrationId: 'registration', parentGeneration: 'generation',
  appInstanceId: 'app', endpoint: 'http://127.0.0.1:57292/mcp', children: [child] };
const policy = { pollSeconds: 5, lifetimeMs: 10000 };

function fixture(options = {}) {
  const sent = [];
  let clock = 100, sequence = 0, saved, next = {};
  const bridge = new FactoryEventBridge({
    ownerSessionId: 'parent', observe: () => next, now: () => clock, id: () => `receipt-${++sequence}`,
    send: async (message) => { sent.push(message); return `message-${sent.length}`; },
    save: (state) => { saved = structuredClone(state); }, ...options,
  });
  return { bridge, sent, get saved() { return saved; },
    set next(value) { next = value; }, set clock(value) { clock = value; } };
}

function readNotice(bridge, notice) {
  bridge.consumed({ noticeId: notice, source: 'automation-workloom-factory', eventId: 'consumed', timestamp: 'now' });
  return bridge.read('batch', notice, 'read-call').events.map((event) => event.id);
}

test('an already-completed child wakes the same parent; admission, consumption, and read stay distinct', async () => {
  const f = fixture();
  f.next = { completion: 'terminal' };
  const armed = await f.bridge.arm(registration, policy);
  assert.equal(armed.delivery.stage, 'admitted');
  assert.equal(armed.events[0].kind, 'completion');
  assert.equal(f.sent[0].mode, 'enqueue');
  assert.equal(f.sent[0].source, 'automation-workloom-factory');
  const notice = f.sent[0].clientTurnId;
  assert.throws(() => f.bridge.read('batch', notice, 'read-call'), /exact original/);
  f.bridge.consumed({ noticeId: notice, source: 'user', eventId: 'wrong' });
  assert.equal(f.bridge.status().delivery.stage, 'admitted');
  const ids = readNotice(f.bridge, notice);
  assert.equal(f.saved.delivery.parentReadToolCallId, 'read-call');
  f.bridge.acknowledge('batch', notice, ids);
  await f.bridge.poll();
  assert.equal(f.sent.length, 1);
});

test('a newer observation is not cleared by acknowledgement of the parent read snapshot', async () => {
  const f = fixture();
  f.next = { attention: 'wait' };
  await f.bridge.arm(registration, policy);
  const notice = f.sent[0].clientTurnId, ids = readNotice(f.bridge, notice);
  f.next = { completion: 'terminal' };
  await f.bridge.poll();
  assert.equal(f.sent.length, 1);
  f.bridge.acknowledge('batch', notice, ids);
  assert.equal(f.bridge.status().events[0].kind, 'completion');
  await f.bridge.poll();
  assert.equal(f.sent.length, 2);
});

test('coalescing retains an observed completion when a later attention hold arrives', async () => {
  const f = fixture();
  f.next = { completion: 'result' };
  await f.bridge.arm(registration, policy);
  f.next = { attention: 'cleanup-hold' };
  await f.bridge.poll();
  assert.equal(f.sent.length, 1);
  const event = f.bridge.status().events[0];
  assert.equal(event.kind, 'attention');
  assert.deepEqual(event.observedKinds, ['completion', 'attention']);
});

test('unknown parent admission cannot be replayed, including after reload', async () => {
  let attempts = 0;
  const f = fixture({ send: async () => { attempts++; throw Error('connection lost'); } });
  f.next = { completion: 'terminal' };
  const state = await f.bridge.arm(registration, policy);
  assert.equal(state.delivery.stage, 'unknown');
  await f.bridge.poll();
  assert.equal(attempts, 1);
  const recovered = fixture({ state: f.saved });
  assert.equal(recovered.bridge.status().active, false);
  await assert.rejects(recovered.bridge.arm({ ...registration, resume: true }, policy), /pending\/unknown/);
  const ids = readNotice(recovered.bridge, state.delivery.noticeId);
  recovered.bridge.acknowledge('batch', state.delivery.noticeId, ids);
  await recovered.bridge.arm({ ...registration, resume: true }, policy);
  assert.equal(recovered.bridge.status().expiresAt, state.expiresAt);
  assert.equal(recovered.sent.length, 0);
});

test('same-batch child refresh preserves expiry and refuses identity replacement; stop and expiry are bounded', async () => {
  const f = fixture();
  const before = await f.bridge.arm(registration, policy);
  const second = { ...child, key: 'item-2', tabId: 'tab-2', sessionId: 'child-2' };
  const updated = await f.bridge.arm({ ...registration, children: [child, second] }, policy);
  assert.equal(updated.expiresAt, before.expiresAt);
  await assert.rejects(f.bridge.arm({ ...registration, children: [{ ...child, ownerGeneration: 8 }] }, policy),
    /cannot be replaced/);
  f.clock = updated.expiresAt;
  await f.bridge.poll();
  assert.equal(f.bridge.status().events[0].kind, 'expired');
  assert.equal(f.bridge.status().active, false);
  await assert.rejects(f.bridge.arm({ ...registration, resume: true }, policy), /pending\/unknown/);
  const stopped = fixture();
  await stopped.bridge.arm(registration, policy);
  stopped.bridge.stop();
  stopped.next = { completion: 'late' };
  await stopped.bridge.poll();
  assert.equal(stopped.sent.length, 0);
});

test('outbound operation is fenced and deduplicated without retaining prompt or replaying an uncertain write', async () => {
  const f = fixture();
  await f.bridge.arm(registration, policy);
  const args = { batchId: 'batch', childKey: child.key, operationId: 'send-1', prompt: 'Bound context' };
  let writes = 0;
  const send = async (actual) => {
    assert.deepEqual(actual, child);
    writes++;
    throw Error('delivery uncertain');
  };
  assert.equal((await f.bridge.deliver(args, send)).stage, 'unknown');
  assert.equal((await f.bridge.deliver(args, send)).reused, true);
  await assert.rejects(f.bridge.deliver({ ...args, prompt: 'other' }, send), /Conflicting/);
  await assert.rejects(f.bridge.deliver({ ...args, childKey: 'foreign' }, send), /exact registered/);
  assert.equal(writes, 1);
  assert(!JSON.stringify(f.saved).includes(args.prompt));
  const result = await f.bridge.reconcile(args, async (_, operationId) => ({ operationId, state: 'accepted' }));
  assert.equal(result.receipt.state, 'accepted');
});

function transportFor(handler) {
  let cancelled = 0;
  return {
    create: async () => ({ requestId: 'http' }),
    send: async (input) => {
      assert.equal(input.redirect, 'error');
      assert.equal(input.timeoutMs, 10000);
      const rpc = JSON.parse(Buffer.from(input.body, 'base64'));
      const data = handler(rpc.params.name, rpc.params.arguments);
      return { status: 200, responseMode: 'text',
        bodyText: `data: ${JSON.stringify({ id: rpc.id, result: { structuredContent: data } })}\n\n` };
    },
    cancel: async () => { cancelled++; },
    get cancelled() { return cancelled; },
  };
}

test('native ordinary delivery uses exact transient queue target; stale reports and adapter/attention holds are safe', async () => {
  const calls = [];
  const item = {
    metadata: { tabId: child.tabId, sessionId: child.sessionId },
    nativeProcess: { processInstanceId: child.processInstanceId, ownerGeneration: child.ownerGeneration },
    reportStale: false, reportConversationMismatch: false, reportProcessMismatch: false,
    report: { tabId: child.tabId, sessionId: child.sessionId, processInstanceId: child.processInstanceId,
      timestamp: 99, operationId: 'earlier', taskState: 'completed', artifactsComplete: true },
    adapterAvailable: true,
    activity: { sdkActivityKnown: true, nativeActivityTimestamp: 99, activityRevision: 1, attention: false },
  };
  const transport = transportFor((name, args) => {
    calls.push({ name, args });
    if (name === 'flight_deck_status') return { enabled: true, appInstanceId: 'app' };
    if (name === 'get_session_status') return { items: [item] };
    return { operationId: args.operationId, state: 'accepted', prompt: 'do not retain' };
  });
  const native = createNativeTransport(transport, registration.endpoint, 'app');
  assert.equal((await native.observe(child)).completion, null);
  item.report.timestamp = 101;
  assert.match((await native.observe(child)).completion, /earlier/);
  const message = { operationId: 'send-1', prompt: 'context' };
  assert.equal((await native.deliver(child, message, registration)).receipt.prompt, undefined);
  const queued = calls.at(-1).args;
  assert.equal(queued.sessionId, child.sessionId);
  assert.equal(queued.processInstanceId, child.processInstanceId);
  assert.equal(queued.persist, false);
  item.activity.attention = true;
  assert.equal((await native.deliver(child, message, registration)).stage, 'rejected');
  assert.equal(calls.filter((call) => call.name === 'queue_prompt').length, 1);
  assert.equal(transport.cancelled, calls.length);
  item.nativeProcess.ownerGeneration++;
  await assert.rejects(native.observe(child), /generation changed/);
});

test('temporary route answers only the exact clarification and observes the same bound completion result', async () => {
  const task = { ...child, taskId: 'temporary', state: 'needsPermission', question: { kind: 'permission', requestId: 'request' } };
  const methods = [];
  const observed = { ...child, temporaryTaskId: task.taskId };
  const native = createNativeTransport(transportFor((name, args) => {
    methods.push(name);
    if (name === 'flight_deck_status') return { enabled: true, appInstanceId: 'app' };
    if (name === 'get_temporary_task') return task;
    assert.equal(args.taskId, task.taskId);
    assert.equal(args.ownerGeneration, child.ownerGeneration);
    task.reply = { operationId: args.operationId, state: 'accepted' };
    return task.reply;
  }), registration.endpoint, 'app');
  const message = { operationId: 'reply', requestId: 'request', response: { answer: 'marker', wasFreeform: true } };
  assert.equal((await native.deliver(observed, message, registration)).stage, 'rejected');
  task.state = 'needsInput';
  task.question.kind = 'user_input';
  assert.equal((await native.deliver(observed, message, registration)).receipt.state, 'accepted');
  assert.equal((await native.reconcile(observed, 'reply')).state, 'accepted');
  Object.assign(task, { state: 'closed', resultAvailability: 'available', completionId: 'complete',
    result: { taskState: 'completed', artifactsComplete: true } });
  assert.equal((await native.observe(observed)).completion, 'complete');
  assert.equal(methods.filter((name) => name === 'reply_temporary_task').length, 1);
});

test('model routing selects exact per-phase configuration and confirms effective coordinator settings', async () => {
  const config = readFactoryConfig();
  const phaseModels = Object.values(config.phases);
  const models = [...new Set(phaseModels.map((phase) => phase.model))].map((modelId) => ({
    modelId, providerId: 'copilot', needsEnablement: false,
    reasoningEfforts: [...new Set(phaseModels.filter((phase) => phase.model === modelId)
      .flatMap((phase) => [phase.reasoningEffort, phase.escalationEffort]).filter(Boolean))],
  }));
  let current = { modelId: 'default', reasoningEffort: 'medium' }, switches = 0;
  const api = {
    list: async () => ({ list: models.map(({ modelId }) => ({ id: modelId })) }),
    getSelectionPolicy: async () => ({ ready: true, models }),
    getCurrent: async () => current,
    switchTo: async (selection) => { switches++; current = selection; },
  };
  const profile = await routeFactoryModels(api, config, { action: 'resolve' });
  assert.deepEqual(profile.phases, config.phases);
  const { configFingerprint } = profile;
  await assert.rejects(routeFactoryModels(api, config,
    { action: 'configure-coordinator', configFingerprint: 'changed' }), /profile changed/);
  assert.equal(switches, 0);
  const result = await routeFactoryModels(api, config, { action: 'configure-coordinator', configFingerprint });
  assert.equal(result.model, profile.phases.coordinator.model);
  assert.equal(result.reasoningEffort, profile.phases.coordinator.reasoningEffort);
  assert.equal(result.providerId, 'copilot');
  assert.equal(switches, 1);
  const proof = profile.phases.proof;
  const worker = { agentId: 'proof-agent', eventId: 'configured-1',
    model: proof.model, reasoningEffort: proof.reasoningEffort };
  const checked = await routeFactoryModels(api, config, { action: 'check-phase',
    configFingerprint, phase: 'proof', worker });
  assert.equal(checked.agentId, worker.agentId);
  assert.equal(checked.source, 'subagent.configured');
  await assert.rejects(routeFactoryModels(api, config, { action: 'check-phase',
    configFingerprint, phase: 'proof', worker, escalate: true }), /phase worker.*differs/);
  assert.equal(switches, 1);
  current = { ...current, reasoningEffort: 'different' };
  await assert.rejects(routeFactoryModels(api, config, { action: 'check-coordinator', configFingerprint }), /differs/);
  models.find((model) => model.modelId === profile.phases.review.model).needsEnablement = true;
  await assert.rejects(routeFactoryModels(api, config, { action: 'resolve' }), /unavailable/);
});

test('the actual native tool handler refuses another session or a nested worker', async () => {
  let calls = 0;
  const [tool] = toolsFor({ runtime: { sessionId: 'parent', handle: () => { calls++; return 'ok'; } } });
  assert.equal((await tool.handler({ action: 'status' }, { sessionId: 'other' })).resultType, 'failure');
  assert.equal((await tool.handler({ action: 'status' }, { sessionId: 'parent', agentId: 'worker' })).resultType, 'failure');
  assert.equal((await tool.handler({ action: 'status' }, { sessionId: 'parent' })).resultType, 'success');
  assert.equal(calls, 1);
});
