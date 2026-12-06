import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';

export const identifier = (value) => typeof value === 'string' && /^[a-zA-Z0-9._:-]{1,160}$/.test(value);
const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function normalizeRegistration(args, ownerSessionId, policy) {
  assert(identifier(args.batchId) && identifier(args.registrationId) && identifier(args.parentGeneration),
    'Exact batch/registration/parent binding is required');
  assert(Array.isArray(args.children) && args.children.length > 0 && args.children.length <= 16,
    'Observe one to sixteen exact admitted children');
  assert(Number.isSafeInteger(policy.pollSeconds) && policy.pollSeconds > 0 &&
    Number.isSafeInteger(policy.lifetimeMs) && policy.lifetimeMs > 0,
  'A pinned finite observation policy is required');
  const children = args.children.map((child) => {
    assert(identifier(child.key), 'A unique admitted-item key is required');
    assert(['tabId', 'sessionId', 'processInstanceId'].every((key) => identifier(child[key])) &&
      child.sessionId !== ownerSessionId &&
      Number.isSafeInteger(child.ownerGeneration) && child.ownerGeneration > 0 &&
      Number.isSafeInteger(child.notBefore) && child.notBefore > 0,
    'Exact child session/process/generation and original task-time fence are required');
    assert(child.temporaryTaskId === undefined || identifier(child.temporaryTaskId),
      'Exact temporary task identity is required');
    return { key: child.key, tabId: child.tabId, sessionId: child.sessionId,
      processInstanceId: child.processInstanceId, ownerGeneration: child.ownerGeneration, notBefore: child.notBefore,
      ...(child.temporaryTaskId ? { temporaryTaskId: child.temporaryTaskId } : {}) };
  }).sort((left, right) => left.key.localeCompare(right.key));
  assert(new Set(children.map((child) => child.key)).size === children.length &&
    new Set(children.map((child) => child.tabId)).size === children.length,
  'Duplicate child bindings are not allowed');
  return { ownerSessionId, batchId: args.batchId, registrationId: args.registrationId,
    parentGeneration: args.parentGeneration, endpoint: args.endpoint, appInstanceId: args.appInstanceId,
    children, pollSeconds: policy.pollSeconds, lifetimeMs: policy.lifetimeMs };
}

export class FactoryEventBridge {
  constructor({ ownerSessionId, observe, send, save, now = Date.now, id = randomUUID, state = null }) {
    assert(identifier(ownerSessionId) && typeof observe === 'function' && typeof send === 'function' &&
      typeof save === 'function', 'Joined parent and observation/delivery/persistence are required');
    Object.assign(this, { ownerSessionId, observe, send, save, now, id, state, ticking: false });
    if (state) {
      assert(state.version === 1 && state.registration?.ownerSessionId === ownerSessionId &&
        Array.isArray(state.registration.children) && state.registration.children.length <= 16 &&
        Array.isArray(state.events) && state.events.length <= 17 &&
        Number.isSafeInteger(state.createdAt) && Number.isSafeInteger(state.expiresAt) &&
        state.expiresAt === state.createdAt + state.registration.lifetimeMs &&
        state.fingerprint === hash(state.registration) && state.observations && state.outgoing &&
        state.registration.children.every((child) => state.observations[child.key]?.previous &&
          Array.isArray(state.observations[child.key].seen)), 'Saved observer binding is invalid');
      this.state = { ...state, active: false, stopReason: 'interrupted; explicit reconciliation required' };
      if (state.delivery?.stage === 'sending') this.state.delivery = { ...state.delivery, stage: 'unknown' };
      for (const entry of Object.values(state.outgoing ?? {})) {
        if (entry.stage === 'sending') entry.stage = 'unknown';
      }
      this.persist();
    }
  }
  persist() { if (this.state) this.save(this.state); }
  async arm(args, policy) {
    const registration = normalizeRegistration(args, this.ownerSessionId, policy);
    const fingerprint = hash(registration);
    if (this.state?.active) {
      const state = this.state;
      if (state.fingerprint === fingerprint) return this.status();
      const { children, ...scope } = registration;
      const { children: previous, ...priorScope } = state.registration;
      assert(!this.ticking && hash(scope) === hash(priorScope), 'Existing observer scope is busy or changed');
      for (const child of previous) {
        const next = children.find((item) => item.key === child.key);
        assert(next ? hash(next) === hash(child) :
          !state.events.some((event) => event.childKey === child.key) &&
          !Object.values(state.outgoing).some((entry) => entry.childKey === child.key &&
            ['sending', 'unknown'].includes(entry.stage)),
        'A changed or unresolved child binding cannot be replaced');
      }
      state.observations = Object.fromEntries(children.map((child) => [
        child.key, Object.hasOwn(state.observations, child.key) ? state.observations[child.key] : { previous: {}, seen: [] },
      ]));
      state.registration = registration;
      state.fingerprint = fingerprint;
      this.persist();
      await this.poll();
      return this.status();
    }
    assert(!this.state?.delivery || this.state.delivery.stage === 'acknowledged',
      'Reconcile pending/unknown delivery before another observer');
    assert(!this.ticking && !Object.values(this.state?.outgoing ?? {}).some((entry) =>
      ['sending', 'unknown'].includes(entry.stage)), 'Original observer operations are unresolved');
    if (this.state?.fingerprint === fingerprint) {
      assert(args.resume === true && this.now() < this.state.expiresAt,
        'Explicit original-scope resume is required; never reset an expired observer');
      this.state.active = true;
      this.state.stopReason = null;
      this.persist();
      await this.poll();
      return this.status();
    }
    assert(this.state?.registration.batchId !== registration.batchId,
      'A stopped batch cannot reset its original observer allowance');
    const createdAt = this.now();
    this.state = { version: 1, registration, fingerprint, active: true,
      createdAt, expiresAt: createdAt + policy.lifetimeMs, events: [], delivery: null, outgoing: {},
      observations: Object.fromEntries(registration.children.map((child) => [child.key, { previous: {}, seen: [] }])) };
    this.persist();
    await this.poll();
    return this.status();
  }
  record(childKey, kind, key) {
    const prior = this.state.events.find((value) => value.childKey === childKey);
    const event = { id: this.id(), childKey, kind, sourceKey: key, observedAt: this.now(),
      observedKinds: [...new Set([...(prior?.observedKinds ?? (prior ? [prior.kind] : [])), kind])] };
    this.state.events = this.state.events.filter((value) => value.childKey !== childKey);
    this.state.events.push(event);
    this.persist();
  }
  async poll() {
    if (!this.state?.active || this.ticking) return;
    this.ticking = true;
    try {
      if (this.now() >= this.state.expiresAt) {
        this.state.active = false;
        this.state.stopReason = 'expired';
        this.record(null, 'expired', String(this.state.expiresAt));
      } else {
        for (const child of this.state.registration.children) {
          if (this.now() >= this.state.expiresAt) break;
          const snapshot = await this.observe(child);
          if (!this.state.active) return;
          const observation = this.state.observations[child.key], before = hash(observation);
          for (const [field, kind] of [['completion', 'completion'], ['attention', 'attention'], ['response', 'response-ended']]) {
            const key = snapshot[field];
            const token = key ? hash({ field, key }) : null;
            if (token && observation.previous[field] !== key && !observation.seen.includes(token)) {
              observation.seen.push(token);
              observation.seen = observation.seen.slice(-32);
              this.record(child.key, kind, hash(key));
              break;
            }
          }
          observation.previous = snapshot;
          if (before !== hash(observation)) this.persist();
        }
      }
    } catch {
      if (this.state?.active) {
        this.state.active = false;
        this.state.stopReason = 'observation unavailable; original binding held';
        this.record(null, 'gap', this.state.stopReason);
      }
    } finally {
      this.ticking = false;
    }
    await this.notify();
  }
  async notify() {
    if (!this.state?.active && !['expired', 'observation unavailable; original binding held']
      .includes(this.state?.stopReason)) return;
    if (!this.state?.events.length || (this.state.delivery && this.state.delivery.stage !== 'acknowledged')) return;
    const noticeId = this.id();
    this.state.delivery = { noticeId, stage: 'sending', messageId: null };
    this.persist();
    const registration = this.state.registration;
    let timeout;
    try {
      const sending = this.send({
        prompt: `WORKLOOM_FACTORY_NOTICE batch ${registration.batchId}, registration ${registration.registrationId}, notice ${noticeId}. ` +
          'Bound Flight Deck children have completion/response/attention observations. ' +
          'Call workloom_factory_events action read with this batchId and noticeId, then reconcile the original ledger/result/cleanup. ' +
          'This automation notice grants no human authority, permission, new work or feature completion.',
        displayPrompt: 'Factory: child results or attention ready for parent reconciliation',
        mode: 'enqueue', source: 'automation-workloom-factory', clientTurnId: noticeId,
      });
      const messageId = await Promise.race([sending, new Promise((_, reject) => {
        timeout = setTimeout(() => reject(new Error('Parent SDK admission is unknown')), 10000);
        timeout.unref?.();
      })]);
      if (this.state?.delivery?.noticeId !== noticeId) return;
      assert(identifier(messageId), 'SDK send admission identity unavailable');
      this.state.delivery.messageId = messageId;
      if (this.state.delivery.stage === 'sending') this.state.delivery.stage = 'admitted';
    } catch {
      if (this.state?.delivery?.noticeId === noticeId && this.state.delivery.stage === 'sending') {
        this.state.delivery.stage = 'unknown';
      }
    } finally { clearTimeout(timeout); }
    this.persist();
  }
  consumed(event) {
    const delivery = this.state?.delivery;
    if (!delivery || event.source !== 'automation-workloom-factory' || event.noticeId !== delivery.noticeId ||
      !identifier(event.eventId) || !['sending', 'admitted', 'unknown'].includes(delivery.stage)) return;
    delivery.stage = 'consumed';
    delivery.consumedEventId = event.eventId;
    delivery.consumedAt = event.timestamp;
    delivery.deliveryMode = event.delivery;
    this.persist();
  }
  read(batchId, noticeId, toolCallId) {
    assert(this.state?.registration.batchId === batchId && this.state.delivery?.noticeId === noticeId &&
      this.state.delivery.stage === 'consumed' && identifier(toolCallId),
      'Read only the exact original batch/notice');
    this.state.delivery.parentReadToolCallId = toolCallId;
    this.state.delivery.readEventIds = this.state.events.map((event) => event.id);
    this.persist();
    return this.status();
  }
  acknowledge(batchId, noticeId, eventIds) {
    assert(this.state?.registration.batchId === batchId && this.state.delivery?.noticeId === noticeId &&
      this.state.delivery.stage === 'consumed' && this.state.delivery.parentReadToolCallId,
    'Read/reconcile the exact consumed notice before acknowledgement');
    assert(Array.isArray(eventIds) && eventIds.length > 0 &&
      eventIds.length === this.state.delivery.readEventIds.length &&
      new Set(eventIds).size === eventIds.length &&
      eventIds.every((eventId) => this.state.delivery.readEventIds.includes(eventId)),
      'Bound event acknowledgement IDs are required');
    this.state.events = this.state.events.filter((event) => !eventIds.includes(event.id));
    this.state.delivery.stage = 'acknowledged';
    this.persist();
    return this.status();
  }
  async deliver(args, sendToChild) {
    assert(this.state?.active && args.batchId === this.state.registration.batchId &&
      identifier(args.operationId), 'Exact active parent registration and operation are required');
    const child = this.state.registration.children.find((value) => value.key === args.childKey);
    assert(child, 'Send only to an exact registered child');
    const fingerprint = hash({ child, prompt: args.prompt, response: args.response, requestId: args.requestId });
    const previous = Object.hasOwn(this.state.outgoing, args.operationId) && this.state.outgoing[args.operationId];
    if (previous) {
      assert(previous.fingerprint === fingerprint, 'Conflicting operation reuse');
      return { ...previous, reused: true };
    }
    assert(Object.keys(this.state.outgoing).length < 256, 'Bounded outgoing receipt capacity reached');
    const entry = { operationId: args.operationId, childKey: child.key, fingerprint, stage: 'sending', receipt: {} };
    Object.defineProperty(this.state.outgoing, args.operationId, { value: entry, enumerable: true });
    this.persist();
    const bound = this.state;
    try {
      Object.assign(entry, await sendToChild(child, args, bound.registration,
        () => this.state === bound && bound.active && this.now() < bound.expiresAt));
    } catch {
      entry.stage = 'unknown';
    }
    this.persist();
    return entry;
  }
  async reconcile(args, readReceipt) {
    assert(args.batchId === this.state?.registration.batchId && identifier(args.operationId),
      'Reconcile only an exact owned operation');
    const entry = Object.hasOwn(this.state.outgoing, args.operationId) && this.state.outgoing[args.operationId];
    assert(entry, 'Original outgoing receipt is required');
    const child = this.state.registration.children.find((value) => value.key === entry.childKey);
    entry.receipt = await readReceipt(child, args.operationId);
    entry.stage = 'recorded';
    this.persist();
    return entry;
  }
  stop(reason = 'owner stopped') {
    if (this.state) { this.state.active = false; this.state.stopReason = reason; this.persist(); }
    return this.status();
  }
  status() {
    return { ownerSessionId: this.ownerSessionId, active: this.state?.active ?? false,
      registration: this.state?.registration ?? null, expiresAt: this.state?.expiresAt ?? null,
      stopReason: this.state?.stopReason ?? null, events: this.state?.events ?? [],
      delivery: this.state?.delivery ?? null, independentlyVerified: false };
  }
}
