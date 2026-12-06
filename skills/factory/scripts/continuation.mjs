import assert from 'node:assert/strict';
import { lstatSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readFactoryConfig, validateFactoryConfig } from './phase-config.mjs';

const bindingKeys = ['batchId', 'parentSessionId', 'parentGeneration', 'checkpointId'];
const identifier = (value) => typeof value === 'string' &&
  /^[a-zA-Z0-9._:-]{1,160}$/.test(value);
const time = (value) => {
  assert(typeof value === 'string' && Number.isFinite(Date.parse(value)),
    'A valid timestamp is required');
  return Date.parse(value);
};
const iso = (value) => new Date(value).toISOString();
const result = (action, state, reason) => ({
  action, ...(state ? { state } : {}), ...(reason ? { reason } : {}),
  observationsVerified: false,
});

function validateBinding(binding) {
  assert(binding && Object.keys(binding).length === bindingKeys.length &&
    bindingKeys.every((key) => identifier(binding[key])),
    'Exact parent/batch/checkpoint binding is required');
}

function validateState(state) {
  assert(state && state.version === 1, 'A complete recorded continuation is required');
  validateBinding(state.binding);
  assert(Number.isSafeInteger(state.intervalSeconds) && state.intervalSeconds >= 60 &&
    Number.isSafeInteger(state.maximumChecks) && state.maximumChecks > 0 &&
    Number.isSafeInteger(state.consumedChecks) && state.consumedChecks >= 0 &&
    state.consumedChecks <= state.maximumChecks, 'Recorded continuation limits are invalid');
  const lifetime = state.intervalSeconds * state.maximumChecks * 1000;
  assert(Number.isSafeInteger(lifetime) &&
    time(state.expiresAt) === time(state.preparedAt) + lifetime &&
    time(state.nextEligibleAt) >= time(state.preparedAt),
  'Recorded continuation expiry/eligibility is invalid');
  assert(state.scheduleId === null || identifier(state.scheduleId),
    'A recorded schedule identity is required');
  for (const key of ['activePassId', 'lastPassId']) {
    assert(state[key] === null || identifier(state[key]), 'Recorded pass ownership is required');
  }
  assert(state.consumedChecks > 0 || (state.activePassId === null && state.lastPassId === null),
    'Recorded pass ownership requires consumed checks');
  assert(state.scheduleId !== null || state.consumedChecks === 0,
    'Recorded consumed checks require the original schedule receipt');
}

function matches(state, binding) {
  validateState(state);
  validateBinding(binding);
  return bindingKeys.every((key) => state.binding[key] === binding[key]);
}

function mustStop(state, input) {
  assert(['active', 'waiting', 'paused', 'blocked', 'stopped', 'completed'].includes(input.parentState),
    'Current parent state is required');
  assert(Number.isSafeInteger(input.occupiedSlots) && input.occupiedSlots >= 0,
    'The reconciled occupied-slot count is required');
  if (!['active', 'waiting'].includes(input.parentState)) return 'Parent is inactive or blocked';
  if (!input.occupiedSlots) return 'No occupied Flight Deck slots remain';
  if (time(input.now) >= time(state.expiresAt)) return 'Continuation expired';
  if (state.consumedChecks >= state.maximumChecks) return 'Continuation check allowance exhausted';
}

export function selectFactoryBackend({
  flightDeckRequested = false, flightDeckInUse = false, boundBackend,
} = {}) {
  assert(typeof flightDeckRequested === 'boolean' && typeof flightDeckInUse === 'boolean',
    'Flight Deck selection must be explicit or verified');
  assert(boundBackend === undefined || ['flight-deck', 'subagent'].includes(boundBackend),
    'Recorded backend is invalid');
  return boundBackend ?? (flightDeckRequested || flightDeckInUse ? 'flight-deck' : 'subagent');
}

export function prepareFactoryContinuation(config, input) {
  assert(['flight-deck', 'subagent'].includes(input.backend), 'An exact backend is required');
  if (input.backend === 'subagent') return result('native-notifications');
  assert(input.schedulerAvailable === true, 'A native parent scheduler is required before launch');
  assert(input.state === undefined, 'Recover the existing continuation instead of preparing another');
  validateBinding(input.binding);
  assert(typeof input.stateReference === 'string' && input.stateReference.length > 0 &&
    input.stateReference.length <= 1024 && !/[\r\n]/.test(input.stateReference),
  'A bounded session-local state reference is required');
  const policy = validateFactoryConfig(config).continuation?.flightDeck;
  assert(policy, 'Legacy profiles require an explicitly bound continuation policy');
  const prepared = time(input.now);
  const state = {
    version: 1, binding: { ...input.binding }, ...policy, consumedChecks: 0,
    preparedAt: iso(prepared),
    expiresAt: iso(prepared + policy.intervalSeconds * policy.maximumChecks * 1000),
    nextEligibleAt: iso(prepared + policy.intervalSeconds * 1000),
    scheduleId: null, activePassId: null, lastPassId: null,
  };
  validateState(state);
  return {
    ...result('arm', state), interval: `${policy.intervalSeconds}s`,
    prompt: `Factory checkpoint ${input.binding.checkpointId}; batch ${input.binding.batchId}; ` +
      `parent ${input.binding.parentSessionId}/${input.binding.parentGeneration}; ` +
      `state ${JSON.stringify(input.stateReference)}. Load Factory's continuation contract. ` +
      'Verify binding, schedule, pass and expiry before exact-child reconciliation. ' +
      'Stop only this owned checkpoint when inactive, expired or exhausted.',
  };
}

export function bindFactoryContinuation(state, { binding, scheduleId }) {
  assert(matches(state, binding), 'Cannot bind a foreign continuation');
  assert(state.scheduleId === null && state.activePassId === null,
    'Recover the existing schedule receipt; do not replace it');
  assert(identifier(scheduleId), 'A known native schedule receipt is required');
  return result('bound', { ...state, scheduleId });
}

export function beginFactoryContinuation(state, input) {
  if (!matches(state, input.binding)) return result('ignore', state, 'Foreign or stale binding');
  assert(identifier(input.passId), 'A unique parent-owned pass ID is required');
  if (!state.scheduleId || !input.schedule || input.schedule.status !== 'active') {
    return result('blocked', state, 'Reconcile the unknown or missing native schedule');
  }
  if (input.schedule.id !== state.scheduleId) return result('ignore', state, 'Foreign schedule');
  const stop = mustStop(state, input);
  if (stop) return result('stop', state, stop);
  if (state.activePassId !== null) return result('blocked', state, 'Reconcile the unsettled pass');
  if (input.passId === state.lastPassId || time(input.now) < time(state.nextEligibleAt)) {
    return result('ignore', state, 'Duplicate or early pass; no catch-up replay');
  }
  return result('reconcile', {
    ...state, consumedChecks: state.consumedChecks + 1, activePassId: input.passId,
  });
}

export function settleFactoryContinuation(state, input) {
  if (!matches(state, input.binding) || input.scheduleId !== state.scheduleId ||
    !identifier(input.passId) || state.activePassId !== input.passId) {
    return result('ignore', state, 'Only the exact active owner may settle this pass');
  }
  assert(time(input.now) >= time(state.nextEligibleAt), 'Settlement cannot precede the due pass');
  const settled = {
    ...state, activePassId: null, lastPassId: input.passId,
    nextEligibleAt: iso(time(input.now) + state.intervalSeconds * 1000),
  };
  const stop = mustStop(settled, input);
  return result(stop ? 'stop' : 'wait', settled, stop);
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const [operation, path, configPath, ...extra] = process.argv.slice(2);
    assert(path && !extra.length && (!configPath || operation === 'prepare'),
      'Usage: continuation.mjs <route|prepare|bind|begin|settle> <input.json> [prepare-config.json]');
    const entry = lstatSync(path);
    assert(entry.isFile() && !entry.isSymbolicLink() && entry.size <= 65536,
      'Input must be a bounded regular JSON file');
    const input = JSON.parse(readFileSync(path, 'utf8'));
    let output;
    if (operation === 'route') output = { backend: selectFactoryBackend(input), observationsVerified: false };
    else if (operation === 'prepare') output = prepareFactoryContinuation(readFactoryConfig(configPath), input);
    else {
      const handler = { bind: bindFactoryContinuation, begin: beginFactoryContinuation,
        settle: settleFactoryContinuation }[operation];
      assert(handler, 'Unknown continuation operation');
      output = handler(input.state, input);
    }
    console.log(JSON.stringify(output));
  } catch (error) {
    console.error(JSON.stringify({ action: 'blocked', error: error.message }));
    process.exitCode = 1;
  }
}
