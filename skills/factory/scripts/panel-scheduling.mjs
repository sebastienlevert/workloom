import assert from 'node:assert/strict';

export const panelSchedulingVersion = 1;
export const defaultReviewLensConcurrency = 3;
export const maxReviewLensConcurrency = 6;

const capacity = (value) => Number.isSafeInteger(value) && value > 0;

export function pinPanelScheduling(requested = defaultReviewLensConcurrency, aggregateLimit, backend) {
  assert(capacity(requested) && requested <= maxReviewLensConcurrency, 'Review lens concurrency must be an integer from 1 to 6');
  assert(capacity(aggregateLimit) && ['runner', 'subagent', 'flight-deck'].includes(backend), 'Verified worker capacity and backend are required');
  return { version: panelSchedulingVersion, requested, aggregateLimit, backend };
}

export function runnerPanelCapacity(pin, detail) {
  const approved = detail?.approved?.maxConcurrentSubagents ?? detail?.approved?.maxTotalSubagents;
  const verified = capacity(approved);
  const aggregateLimit = verified ? Math.min(pin.aggregateLimit, approved) : 1;
  return { requested: pin.requested, effective: Math.min(pin.requested, aggregateLimit), aggregateLimit,
    ...(verified ? aggregateLimit === 1 && pin.requested > 1 ? { fallback: 'existing native worker ceiling' } : {}
      : { fallback: 'native approval unavailable; serial only' }) };
}

export function modelPanelGrants(pin, items, coordinatorSlots) {
  assert(pin?.version === panelSchedulingVersion && pin.backend !== 'runner' && capacity(pin.requested),
    'Original model-coordinated scheduling pin is required');
  pinPanelScheduling(pin.requested, pin.aggregateLimit, pin.backend);
  assert(capacity(coordinatorSlots) && Array.isArray(items) && items.length > 0 && items.length <= coordinatorSlots &&
    items.every((item) => typeof item === 'string' && /^[a-zA-Z0-9_.-]{1,80}$/.test(item)) &&
    new Set(items).size === items.length && coordinatorSlots + items.length <= pin.aggregateLimit,
  'Invalid model-coordinated capacity reservation');
  const grants = Object.fromEntries(items.map((item, index) => [item, [`worker-${index + 1}`]]));
  let used = items.length;
  for (let width = 1; width < pin.requested && used < pin.aggregateLimit - coordinatorSlots; width++) {
    for (const item of items) {
      if (used === pin.aggregateLimit - coordinatorSlots) break;
      grants[item].push(`worker-${++used}`);
    }
  }
  return grants;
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
      Promise.resolve().then(() => run(() => { retain = true; })).then(resolve, reject).finally(() => {
        active--;
        if (retain) unknown++;
        drain();
      });
    }
  }
  return (run) => new Promise((resolve, reject) => {
    pending.push({ run, resolve, reject });
    drain();
  });
}
