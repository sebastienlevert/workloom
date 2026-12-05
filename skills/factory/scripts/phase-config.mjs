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

function keys(value, allowed, label) {
  assert(object(value), `${label} must be an object`);
  assert(Object.keys(value).every((key) => allowed.includes(key)), `${label} has unknown fields`);
}

export function validateFactoryConfig(config) {
  keys(config, ['version', 'phases'], 'Factory config');
  assert.equal(config.version, 1, 'Unsupported Factory config version');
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
  return { version: 1, phases: normalized };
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
  } catch (error) {
    console.error(JSON.stringify({ status: 'blocked', error: error.message }));
    process.exitCode = 1;
  }
}
