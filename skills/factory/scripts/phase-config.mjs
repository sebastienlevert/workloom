import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const phases = Object.freeze([
  'coordinator', 'planning', 'implementation', 'review', 'proof', 'delivery',
]);
const efforts = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const defaultPath = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'config.json');
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
export const processSignals = Object.freeze(['concurrency', 'lifecycle', 'process-boundary']);

function keys(value, allowed, label) {
  assert(object(value), `${label} must be an object`);
  assert(Object.keys(value).every((key) => allowed.includes(key)), `${label} has unknown fields`);
}

export function validateFactoryConfig(config) {
  keys(config, ['version', 'limits', 'process', 'continuation', 'phases'], 'Factory config');
  assert.equal(config.version, 1, 'Unsupported Factory config version');
  if (config.limits !== undefined) {
    keys(config.limits, ['correctionCycles'], 'Factory limits');
    assert(Number.isSafeInteger(config.limits.correctionCycles) && config.limits.correctionCycles > 0,
      'Correction cycles must be a positive safe integer');
  }
  if (config.process !== undefined) {
    keys(config.process, ['planCritiqueSignals', 'replanAfterRelatedCorrections'], 'Factory process');
    const signals = config.process.planCritiqueSignals;
    assert(Array.isArray(signals) && signals.every((signal) => processSignals.includes(signal)) &&
      new Set(signals).size === signals.length, 'Plan critique signals must be known and unique');
    assert(Number.isSafeInteger(config.process.replanAfterRelatedCorrections) &&
      config.process.replanAfterRelatedCorrections > 0, 'Replan threshold must be a positive safe integer');
  }
  if (config.continuation !== undefined) {
    keys(config.continuation, ['flightDeck'], 'Factory continuation');
    const policy = config.continuation.flightDeck;
    keys(policy, ['intervalSeconds', 'maximumChecks', 'signalPollSeconds'], 'Flight Deck continuation');
    assert(Number.isSafeInteger(policy.intervalSeconds) && policy.intervalSeconds >= 60,
      'Continuation interval must be a safe integer of at least 60 seconds');
    assert(Number.isSafeInteger(policy.maximumChecks) && policy.maximumChecks > 0 &&
      Number.isSafeInteger(policy.intervalSeconds * policy.maximumChecks * 1000) &&
      policy.intervalSeconds * policy.maximumChecks * 1000 <= 8.64e15,
    'Continuation maximum checks must define a positive finite lifetime');
    if (policy.signalPollSeconds !== undefined) {
      assert(Number.isSafeInteger(policy.signalPollSeconds) && policy.signalPollSeconds >= 1 &&
        policy.signalPollSeconds <= 60, 'Signal polling must be a safe integer from 1 to 60 seconds');
    }
  }
  keys(config.phases, phases, 'Factory phases');
  const normalized = {};
  for (const phase of phases) {
    const entry = config.phases[phase];
    keys(entry, ['model', 'reasoningEffort', 'escalationEffort'], phase);
    assert(typeof entry.model === 'string' && /^[a-z0-9][a-z0-9._-]*$/.test(entry.model) &&
      entry.model !== 'auto', `${phase} requires an explicit model ID`);
    assert(efforts.includes(entry.reasoningEffort), `${phase} has invalid reasoning effort`);
    if (entry.escalationEffort !== undefined) {
      assert(efforts.includes(entry.escalationEffort) &&
        efforts.indexOf(entry.escalationEffort) > efforts.indexOf(entry.reasoningEffort),
      `${phase} escalation must increase reasoning effort`);
    }
    normalized[phase] = {
      model: entry.model, reasoningEffort: entry.reasoningEffort,
      ...(entry.escalationEffort !== undefined ? { escalationEffort: entry.escalationEffort } : {}),
    };
  }
  return {
    version: 1,
    ...(config.limits !== undefined ? { limits: { correctionCycles: config.limits.correctionCycles } } : {}),
    ...(config.process !== undefined ? { process: {
      planCritiqueSignals: [...config.process.planCritiqueSignals].sort(),
      replanAfterRelatedCorrections: config.process.replanAfterRelatedCorrections,
    } } : {}),
    ...(config.continuation !== undefined
      ? { continuation: { flightDeck: {
        intervalSeconds: config.continuation.flightDeck.intervalSeconds,
        maximumChecks: config.continuation.flightDeck.maximumChecks,
        ...(config.continuation.flightDeck.signalPollSeconds !== undefined
          ? { signalPollSeconds: config.continuation.flightDeck.signalPollSeconds } : {}),
      } } } : {}),
    phases: normalized,
  };
}

export function resolveCorrectionBudget(config, state = {}) {
  const normalized = validateFactoryConfig(config);
  keys(state, ['maximum', 'consumed'], 'Correction budget');
  const { maximum, consumed } = state;
  const fresh = Object.keys(state).length === 0;
  assert(fresh || (maximum !== undefined && consumed !== undefined),
    'Recorded corrections require both maximum and consumed');
  const selected = fresh ? normalized.limits?.correctionCycles : maximum;
  const used = fresh ? 0 : consumed;
  assert(Number.isSafeInteger(selected) && selected > 0,
    'A positive correction maximum is required; provide the recorded maximum for legacy profiles');
  assert(Number.isSafeInteger(used) && used >= 0,
    'Consumed corrections must be a nonnegative safe integer');
  return {
    maximum: selected, consumed: used, remaining: Math.max(0, selected - used),
    exhausted: used >= selected,
  };
}

export function readFactoryConfig(path = defaultPath) {
  const entry = lstatSync(path);
  assert(entry.isFile() && !entry.isSymbolicLink(), 'Factory config must be a regular file');
  return validateFactoryConfig(JSON.parse(readFileSync(path, 'utf8')));
}

function fingerprint(config) {
  return createHash('sha256').update(JSON.stringify(config)).digest('hex');
}

export function resolveFactoryProfile(config, capabilities) {
  const normalized = validateFactoryConfig(config);
  assert(object(capabilities) && Array.isArray(capabilities.models),
    'Advertised model capabilities are required');
  for (const [phase, entry] of Object.entries(normalized.phases)) {
    const matches = capabilities.models.filter((model) => object(model) && model.id === entry.model);
    assert.equal(matches.length, 1, `${phase}: model ${entry.model} is unavailable or ambiguous`);
    const supported = matches[0].reasoningEfforts;
    assert(Array.isArray(supported) &&
      [entry.reasoningEffort, entry.escalationEffort].filter(Boolean)
        .every((effort) => supported.includes(effort)),
    `${phase}: configured reasoning effort is unavailable for ${entry.model}`);
  }
  return { ...normalized, configFingerprint: fingerprint(normalized), capabilitiesChecked: true };
}

export function selectFactoryPhase(config, phase, { capabilities, escalate = false } = {}) {
  assert(phases.includes(phase), 'Unknown Factory phase');
  assert.equal(typeof escalate, 'boolean', 'Escalation must be explicit');
  const profile = resolveFactoryProfile(config, capabilities);
  const selected = profile.phases[phase];
  assert(!escalate || selected.escalationEffort, `${phase} has no configured escalation`);
  return {
    phase, model: selected.model,
    reasoningEffort: escalate ? selected.escalationEffort : selected.reasoningEffort,
    configFingerprint: profile.configFingerprint, capabilitiesChecked: true,
  };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const [path = defaultPath, capabilitiesPath, phase, escalation, ...extra] = process.argv.slice(2);
    if (capabilitiesPath === '--budget') {
      assert(phase && !escalation && !extra.length,
        'Usage: phase-config.mjs <config> --budget <bounded-budget.json>');
      const state = JSON.parse(readFileSync(phase, 'utf8'));
      console.log(JSON.stringify({ kind: 'correction-budget', ...resolveCorrectionBudget(readFactoryConfig(path), state) }));
    } else {
      assert(!extra.length && (!escalation || escalation === '--escalate') &&
        (!escalation || phase), 'Usage: phase-config.mjs [config [capabilities [phase [--escalate]]]]');
      const config = readFactoryConfig(path);
      const capabilities = capabilitiesPath ? JSON.parse(readFileSync(capabilitiesPath, 'utf8')) : undefined;
      const result = phase
        ? selectFactoryPhase(config, phase, { capabilities, escalate: escalation === '--escalate' })
        : capabilities
          ? resolveFactoryProfile(config, capabilities)
          : { ...config, configFingerprint: fingerprint(config), capabilitiesChecked: false };
      console.log(JSON.stringify(result));
    }
  } catch (error) {
    console.error(JSON.stringify({ status: 'blocked', error: error.message }));
    process.exitCode = 1;
  }
}
