import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

export const panelSchedulingVersion = 1;
export const defaultReviewLensConcurrency = 3;
export const maxReviewLensConcurrency = 6;

const capacity = (value) => Number.isSafeInteger(value) && value > 0;
const slotId = (value) => typeof value === 'string' && /^[a-zA-Z0-9_.-]{1,80}$/.test(value);

export function pinPanelScheduling(requested = defaultReviewLensConcurrency, aggregateLimit, backend) {
  assert(capacity(requested) && requested <= maxReviewLensConcurrency, 'Review lens concurrency must be an integer from 1 to 6');
  assert(capacity(aggregateLimit) && ['runner', 'subagent', 'flight-deck'].includes(backend), 'Verified worker capacity and backend are required');
  return { version: panelSchedulingVersion, requested, aggregateLimit, backend };
}

export function runnerPanelCapacity(pin, detail) {
  const approved = detail?.approved?.maxConcurrentSubagents;
  const verified = capacity(approved);
  const aggregateLimit = verified ? Math.min(pin.aggregateLimit, approved) : 1;
  return { requested: pin.requested, effective: Math.min(pin.requested, aggregateLimit), aggregateLimit,
    ...(verified ? aggregateLimit === 1 && pin.requested > 1 ? { fallback: 'existing native worker ceiling' } : {}
      : { fallback: 'native concurrent approval unavailable; serial only' }) };
}

export function modelPanelGrants(allocation) {
  const { id, pin, slots, coordinatorSlots } = allocation ?? {};
  assert(pin?.version === panelSchedulingVersion && pin.backend !== 'runner' && capacity(pin.requested),
    'Original model-coordinated scheduling pin is required');
  const normalized = pinPanelScheduling(pin.requested, pin.aggregateLimit, pin.backend);
  assert(slotId(id) && capacity(coordinatorSlots) && Array.isArray(slots) && slots.length === coordinatorSlots &&
    slots.every(slotId) && new Set(slots).size === slots.length && coordinatorSlots <= pin.aggregateLimit - slots.length,
  'Invalid model-coordinated capacity reservation');
  const fingerprint = createHash('sha256').update(JSON.stringify([id, normalized, coordinatorSlots, slots])).digest('hex');
  const grants = Object.fromEntries(slots.map((slot, index) => [slot, [`worker-${index + 1}`]]));
  let used = slots.length;
  for (let width = 1; width < pin.requested && used < pin.aggregateLimit - coordinatorSlots; width++) {
    for (const slot of slots) {
      if (used === pin.aggregateLimit - coordinatorSlots) break;
      grants[slot].push(`worker-${++used}`);
    }
  }
  return { fingerprint, slots: grants };
}

export function modelPanelGrant(allocation, grant) {
  const { fingerprint, slots } = modelPanelGrants(allocation);
  assert(grant?.allocationFingerprint === fingerprint && slotId(grant.slot) && Object.hasOwn(slots, grant.slot) &&
    capacity(grant.generation), 'Missing or foreign model-coordinated allocation grant');
  const { prior } = grant;
  assert(grant.generation === 1 ? prior === undefined :
    prior?.allocationFingerprint === fingerprint && prior.slot === grant.slot && prior.generation === grant.generation - 1 &&
    prior.status === 'settled' && typeof prior.source === 'string' && prior.source.trim().length > 0 &&
    prior.source.length <= 160 && !/[\x00-\x1f<>]/.test(prior.source),
  'A refilled slot requires settlement of the exact prior grant');
  return slots[grant.slot];
}

export function createPanelWorkerBudget(limit, priorUnknown = 0) {
  assert(capacity(limit) && Number.isSafeInteger(priorUnknown) && priorUnknown >= 0, 'Worker budget must be finite');
  const pending = [];
  let active = 0, unknown = priorUnknown;
  function drain() {
    if (unknown >= limit) {
      for (const { reject } of pending.splice(0)) reject(new Error('Native worker ownership remains unresolved'));
    }
    while (pending.length && active + unknown < limit) {
      const { run, resolve, reject } = pending.shift();
      active++;
      let retain = false;
      const finish = () => {
        active--;
        if (retain) unknown++;
        drain();
      };
      Promise.resolve().then(() => run(() => { retain = true; })).then(
        (value) => { finish(); resolve(value); }, (error) => { finish(); reject(error); });
    }
  }
  const permit = (run) => new Promise((resolve, reject) => {
    pending.push({ run, resolve, reject });
    drain();
  });
  permit.releaseRecovered = () => {
    assert(unknown > 0, 'No unreconciled native reservation remains');
    unknown--;
    drain();
  };
  return permit;
}
