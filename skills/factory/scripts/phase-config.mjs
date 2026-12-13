import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { profileByteLimit, profileTarget, readPersonalProfile, readRepositoryProfile } from './profile-source.mjs';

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

export function validateValidationPolicy(value) {
  keys(value, ['timeoutMs', 'commandTimeouts'], 'Factory validation');
  const deadline = (timeout) => Number.isSafeInteger(timeout) && timeout > 0 && timeout <= 3_600_000;
  assert(value.timeoutMs !== undefined || value.commandTimeouts !== undefined, 'Factory validation requires a deadline');
  assert(value.timeoutMs === undefined || deadline(value.timeoutMs), 'Factory validation deadline must be between 1ms and one hour');
  const commands = value.commandTimeouts;
  assert(commands === undefined || object(commands) && Object.keys(commands).length <= 32 &&
    Object.entries(commands).every(([label, timeout]) => label.trim() === label && label.length > 0 &&
      label.length <= 200 && !/[\x00-\x1f\x7f]/.test(label) && deadline(timeout)),
  'Factory validation command deadlines must have bounded labels and finite positive millisecond values');
  return {
    ...(value.timeoutMs !== undefined && { timeoutMs: value.timeoutMs }),
    ...(commands !== undefined && { commandTimeouts: Object.fromEntries(Object.entries(commands).sort(([a], [b]) => a.localeCompare(b))) }),
  };
}

export function validateFactoryConfig(config) {
  keys(config, ['version', 'limits', 'process', 'continuation', 'phases', 'validation'], 'Factory config');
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
    keys(policy, ['intervalSeconds', 'maximumChecks'], 'Flight Deck continuation');
    assert(Number.isSafeInteger(policy.intervalSeconds) && policy.intervalSeconds >= 60,
      'Continuation interval must be a safe integer of at least 60 seconds');
    assert(Number.isSafeInteger(policy.maximumChecks) && policy.maximumChecks > 0 &&
      Number.isSafeInteger(policy.intervalSeconds * policy.maximumChecks * 1000) &&
      policy.intervalSeconds * policy.maximumChecks * 1000 <= 8.64e15,
    'Continuation maximum checks must define a positive finite lifetime');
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
    ...(config.validation !== undefined && { validation: validateValidationPolicy(config.validation) }),
    ...(config.limits !== undefined ? { limits: { correctionCycles: config.limits.correctionCycles } } : {}),
    ...(config.process !== undefined ? { process: {
      planCritiqueSignals: [...config.process.planCritiqueSignals].sort(),
      replanAfterRelatedCorrections: config.process.replanAfterRelatedCorrections,
    } } : {}),
    ...(config.continuation !== undefined
      ? { continuation: { flightDeck: {
        intervalSeconds: config.continuation.flightDeck.intervalSeconds,
        maximumChecks: config.continuation.flightDeck.maximumChecks,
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

function readConfigBytes(path) {
  const entry = lstatSync(path);
  assert(entry.isFile() && !entry.isSymbolicLink(), 'Factory config must be a regular file');
  return readFileSync(path);
}

export function readFactoryConfig(path = defaultPath) {
  return validateFactoryConfig(JSON.parse(readConfigBytes(path).toString('utf8')));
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

export function parseFactoryRouting(bytes) {
  assert(Buffer.isBuffer(bytes) && bytes.length <= profileByteLimit);
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  const routing = JSON.parse(text);
  const containers = [];
  // JSON.parse validates the grammar but discards duplicate keys, including escaped aliases.
  for (const match of text.matchAll(/("(?:[^"\\]|\\[\s\S])*")(?=\s*:)|"(?:[^"\\]|\\[\s\S])*"|[{}\[\]]/g)) {
    if (match[1]) {
      const key = JSON.parse(match[1]);
      const current = containers.at(-1);
      assert(!current.has(key));
      current.add(key);
    } else if (match[0] === '{') containers.push(new Set());
    else if (match[0] === '[') containers.push(null);
    else if (match[0] === '}' || match[0] === ']') containers.pop();
  }
  keys(routing, ['version', 'phases', 'validation'], 'Factory routing');
  assert.equal(routing.version, 1);
  keys(routing.phases, phases, 'Factory routing phases');
  if (routing.validation !== undefined) routing.validation = validateValidationPolicy(routing.validation);
  return routing;
}

export function resolveTargetFactoryProfile(scope, capabilities, { readGit, homeDirectory } = {}) {
  const target = profileTarget(scope);
  const repository = readRepositoryProfile(target, readGit);
  const personal = repository === undefined ? readPersonalProfile(target, homeDirectory) : undefined;
  const source = repository !== undefined ? 'repository' : personal !== undefined ? 'personal' : 'bundled';
  try {
    const bundled = readConfigBytes(defaultPath);
    const selected = repository ?? personal ?? bundled;
    const config = validateFactoryConfig(JSON.parse(bundled.toString('utf8')));
    if (source !== 'bundled') {
      const overrides = parseFactoryRouting(selected);
      assert(source !== 'personal' || overrides.validation === undefined,
        'Native validation overrides require a trusted repository source');
      for (const phase of phases) {
        if (Object.hasOwn(overrides.phases, phase)) config.phases[phase] = overrides.phases[phase];
      }
      if (overrides.validation) config.validation = {
        ...config.validation, ...overrides.validation,
        commandTimeouts: { ...config.validation?.commandTimeouts, ...overrides.validation.commandTimeouts },
      };
    }
    const resolved = resolveFactoryProfile(config, capabilities);
    return { ...resolved, profileSource: {
      version: 1, ...target, source, sha256: createHash('sha256').update(selected).digest('hex'),
    } };
  } catch {
    throw new Error(`Invalid or unsupported ${source} Factory routing; verify the routing schema and advertised model/effort pairs`);
  }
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
    if (path === '--target') {
      assert(capabilitiesPath && phase && escalation && extra.length === 1,
        'Usage: phase-config.mjs --target <host> <owner/repo> <base-sha> <capabilities.json>');
      const capabilities = JSON.parse(readFileSync(extra[0], 'utf8'));
      console.log(JSON.stringify(resolveTargetFactoryProfile({
        host: capabilitiesPath, repository: phase, baseSha: escalation,
      }, capabilities)));
    } else if (capabilitiesPath === '--budget') {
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
