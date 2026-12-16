import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { initializeGlobalProfile, profileByteLimit, profileTarget, readGlobalProfile, readPersonalProfile,
  readRepositoryProfile } from './profile-source.mjs';

export const phases = Object.freeze([
  'coordinator', 'planning', 'implementation', 'review', 'proof', 'delivery',
]);
const efforts = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const defaultPath = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'config.json');
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
export const processSignals = Object.freeze(['concurrency', 'lifecycle', 'process-boundary']);
export const modelFamilies = Object.freeze(['claude', 'gemini', 'openai', 'microsoft', 'xai']);
export const microsoftModels = Object.freeze(['mai-code-2-flash', 'mai-code-2', 'avocet']);
const microsoftModelNames = Object.freeze({
  'mai-code-2-flash': 'MAI Code 2 Flash',
  'mai-code-2': 'MAI Code 2',
  avocet: 'MAI Code 2.1',
});
const microsoftPreferences = Object.freeze({
  coordinator: ['mai-code-2-flash', 'mai-code-2', 'avocet'],
  delivery: ['mai-code-2-flash', 'mai-code-2', 'avocet'],
  implementation: ['mai-code-2', 'avocet', 'mai-code-2-flash'],
  proof: ['mai-code-2', 'avocet', 'mai-code-2-flash'],
  planning: ['avocet', 'mai-code-2', 'mai-code-2-flash'],
  review: ['avocet', 'mai-code-2', 'mai-code-2-flash'],
});
const familyAliases = { anthropic: 'claude', google: 'gemini', openai: 'openai', microsoft: 'microsoft', xai: 'xai' };

function familyName(value) {
  if (typeof value !== 'string') return;
  const name = value.trim().toLowerCase();
  return modelFamilies.includes(name) ? name : familyAliases[name];
}

function modelSelector(value) {
  if (typeof value === 'string') {
    assert(/^[a-z0-9][a-z0-9._-]*$/.test(value) && value !== 'auto', 'Factory requires an explicit model ID or family');
    const family = familyName(value);
    return family ? { family } : { model: value };
  }
  if (object(value)) {
    keys(value, ['family'], 'Factory model selector');
    const family = familyName(value.family);
    assert(family, 'Unknown Factory model family');
    return { family };
  }
  assert.fail('Factory requires an explicit model ID or family');
}

function phaseOverride(entry, phase, complete = false) {
  keys(entry, ['model', 'reasoningEffort', 'escalationEffort'], phase);
  const normalized = {};
  if (entry.model !== undefined) {
    try { normalized.model = modelSelector(entry.model); }
    catch (error) { throw new Error(`${phase}: ${error.message}`); }
  }
  if (entry.reasoningEffort !== undefined) {
    assert(efforts.includes(entry.reasoningEffort), `${phase} has invalid reasoning effort`);
    normalized.reasoningEffort = entry.reasoningEffort;
  }
  if (entry.escalationEffort !== undefined) {
    assert(efforts.includes(entry.escalationEffort), `${phase} has invalid escalation effort`);
    normalized.escalationEffort = entry.escalationEffort;
  }
  if (complete) {
    assert(normalized.model, `${phase} requires an explicit model ID or family`);
    assert(normalized.reasoningEffort, `${phase} has invalid reasoning effort`);
  }
  if (normalized.escalationEffort && normalized.reasoningEffort) {
    assert(efforts.indexOf(normalized.escalationEffort) > efforts.indexOf(normalized.reasoningEffort),
      `${phase} escalation must increase reasoning effort`);
  }
  return normalized;
}

function modelValue(selector) {
  return selector.family ? { family: selector.family } : selector.model;
}

function modelFamily(model) {
  const explicit = familyName(model.family?.name ?? model.family ?? model.provider?.name ?? model.provider);
  const id = typeof model.id === 'string' ? model.id.toLowerCase() : '';
  if (explicit === 'microsoft') return microsoftModels.includes(model.id) ? 'microsoft' : undefined;
  if (explicit) return explicit;
  if (microsoftModels.includes(model.id)) return 'microsoft';
  if (id.startsWith('mai-')) return;
  if (id.startsWith('claude-')) return 'claude';
  if (id.startsWith('gemini-')) return 'gemini';
  if (id.startsWith('gpt-') || id.startsWith('openai-')) return 'openai';
  if (id.startsWith('grok-')) return 'xai';
}

function modelRank(model) {
  const id = model.id.toLowerCase();
  const version = (id.match(/\d+(?:\.\d+)*/) ?? ['0'])[0].split('.').map(Number);
  const tier = /(?:opus|pro|ultra|astra)/.test(id) ? 4 : /(?:sonnet|sol|terra)/.test(id) ? 3
    : /(?:flash|haiku|mini|nano)/.test(id) ? 1 : 2;
  return { version, tier, id };
}

function compareModels(a, b) {
  const left = modelRank(a), right = modelRank(b);
  for (let index = 0; index < Math.max(left.version.length, right.version.length); index++) {
    const difference = (right.version[index] ?? 0) - (left.version[index] ?? 0);
    if (difference) return difference;
  }
  return right.tier - left.tier || left.id.localeCompare(right.id);
}

function compareFamilyModels(phase, family, a, b) {
  if (family === 'microsoft') {
    const order = microsoftPreferences[phase] ?? microsoftModels;
    const difference = order.indexOf(a.id) - order.indexOf(b.id);
    if (difference) return difference;
  }
  return compareModels(a, b);
}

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
    const selected = phaseOverride(entry, phase, true);
    normalized[phase] = {
      model: modelValue(selected.model), reasoningEffort: selected.reasoningEffort,
      ...(selected.escalationEffort !== undefined ? { escalationEffort: selected.escalationEffort } : {}),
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
  const resolvedPhases = {}, selections = {};
  for (const [phase, entry] of Object.entries(normalized.phases)) {
    const selector = modelSelector(entry.model);
    const candidates = capabilities.models.filter((model) => object(model) && typeof model.id === 'string' &&
      (selector.family ? modelFamily(model) === selector.family : model.id === selector.model));
    const compatible = candidates.filter((model) => Array.isArray(model.reasoningEfforts) &&
      [entry.reasoningEffort, entry.escalationEffort].filter(Boolean).every((effort) => model.reasoningEfforts.includes(effort)));
    if (selector.family) {
      assert(compatible.length, `${phase}: family ${selector.family} has no compatible advertised model`);
      compatible.sort((a, b) => compareFamilyModels(phase, selector.family, a, b));
      assert(candidates.filter((model) => model.id === compatible[0].id).length === 1,
        `${phase}: family ${selector.family} has an ambiguous model`);
    } else {
      assert.equal(candidates.length, 1, `${phase}: model ${selector.model} is unavailable or ambiguous`);
      assert(compatible.length, `${phase}: configured reasoning effort is unavailable for ${selector.model}`);
    }
    const selected = compatible[0];
    const supported = selected.reasoningEfforts;
    assert(Array.isArray(supported) &&
      [entry.reasoningEffort, entry.escalationEffort].filter(Boolean)
        .every((effort) => supported.includes(effort)),
    `${phase}: configured reasoning effort is unavailable for ${selected.id}`);
    resolvedPhases[phase] = { ...entry, model: selected.id };
    if (selector.family) selections[phase] = { family: selector.family, model: selected.id };
  }
  const effective = Object.keys(selections).length ? { ...normalized, phases: resolvedPhases } : normalized;
  return { ...normalized, phases: resolvedPhases, configFingerprint: fingerprint(effective), capabilitiesChecked: true,
    ...(Object.keys(selections).length && { modelSelections: selections }) };
}

function parseSettings(bytes, global = false) {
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
  keys(routing, global ? ['version', 'phases', 'validation', 'limits', 'process', 'continuation'] : ['version', 'phases', 'validation'],
    'Factory routing');
  assert.equal(routing.version, 1);
  if (routing.phases !== undefined) {
    keys(routing.phases, phases, 'Factory routing phases');
    for (const [phase, entry] of Object.entries(routing.phases)) {
      const selected = phaseOverride(entry, phase);
      routing.phases[phase] = { ...(selected.model && { model: modelValue(selected.model) }),
        ...(selected.reasoningEffort && { reasoningEffort: selected.reasoningEffort }),
        ...(selected.escalationEffort && { escalationEffort: selected.escalationEffort }) };
    }
  } else routing.phases = {};
  if (routing.validation !== undefined) routing.validation = validateValidationPolicy(routing.validation);
  return routing;
}

export const parseFactoryRouting = (bytes) => parseSettings(bytes);

export function mergeSettings(base, override) {
  if (!override) return base;
  const next = structuredClone(base);
  for (const key of ['limits', 'process', 'continuation']) {
    if (override[key] === undefined) continue;
    next[key] = { ...next[key], ...override[key] };
    if (key === 'continuation' && override.continuation?.flightDeck) {
      next.continuation.flightDeck = { ...next.continuation.flightDeck, ...override.continuation.flightDeck };
    }
  }
  if (override.validation) next.validation = {
    ...next.validation, ...override.validation,
    ...(override.validation.commandTimeouts && { commandTimeouts: {
      ...next.validation?.commandTimeouts, ...override.validation.commandTimeouts,
    } }),
  };
  for (const [phase, entry] of Object.entries(override.phases ?? {})) {
    next.phases[phase] = { ...next.phases[phase], ...entry };
  }
  return next;
}

function validateOverrideCatalog(routing, capabilities) {
  if (!routing || !Array.isArray(capabilities?.models)) return;
  for (const [phase, entry] of Object.entries(routing.phases)) {
    if (entry.model === undefined) continue;
    const selector = modelSelector(entry.model);
    const matches = capabilities.models.filter((model) => object(model) && typeof model.id === 'string' &&
      (selector.family ? modelFamily(model) === selector.family : model.id === selector.model));
    assert(matches.length, `${phase}: model ${selector.model ?? selector.family} is unavailable`);
    if (!selector.family) assert.equal(matches.length, 1, `${phase}: model ${selector.model} is ambiguous`);
    const efforts = [entry.reasoningEffort, entry.escalationEffort].filter(Boolean);
    if (efforts.length) assert(matches.some((model) => Array.isArray(model.reasoningEfforts) &&
      efforts.every((effort) => model.reasoningEfforts.includes(effort))),
    `${phase}: configured reasoning effort is unavailable for ${selector.model ?? selector.family}`);
  }
}

export function factoryConfigSchema(capabilities = {}, config = readFactoryConfig()) {
  const settings = [];
  const walk = (value, path = []) => {
    for (const [key, entry] of Object.entries(value)) {
      if (key === 'version') continue;
      const next = [...path, key];
      if (next.join('.') === 'validation.commandTimeouts') {
        settings.push({ path: next.join('.'), type: 'object', scopes: ['global', 'repository'], default: entry });
        continue;
      }
      if (path[0] === 'phases' && path.length === 2 && key === 'model') {
        settings.push({ path: next.join('.'), type: 'model', scopes: ['global', 'repository', 'personal'],
          options: [...new Set([...modelFamilies, ...(capabilities.models ?? []).map(({ id }) => id).filter(Boolean)])],
          default: typeof entry === 'string' ? entry : undefined });
        continue;
      }
      if (object(entry) && !Array.isArray(entry)) { walk(entry, next); continue; }
      const phase = path[0] === 'phases' && path.length === 2 ? path[1] : undefined;
      const model = phase && key === 'model';
      const effort = phase && ['reasoningEffort', 'escalationEffort'].includes(key);
      settings.push({
        path: next.join('.'), type: model ? 'model' : effort ? 'effort' : Array.isArray(entry) ? 'array' : typeof entry,
        scopes: phase ? ['global', 'repository', 'personal'] : path[0] === 'validation' ? ['global', 'repository'] : ['global'],
        default: entry,
        ...(model && { options: [...new Set([...modelFamilies, ...(capabilities.models ?? []).map(({ id }) => id).filter(Boolean)])] }),
        ...(effort && { options: efforts }),
      });
    }
  };
  walk(config);
  const advertised = capabilities.models ?? [];
  return { version: 1, modelFamilies, efforts, phases, settings, familyModels: {
    microsoft: microsoftModels.map((id) => {
      const model = advertised.find((entry) => entry?.id === id);
      return { id, name: microsoftModelNames[id], available: Boolean(model),
        ...(model?.reasoningEfforts && { reasoningEfforts: model.reasoningEfforts }) };
    }),
  } };
}

export function initializeFactoryGlobalDefaults(homeDirectory) {
  return initializeGlobalProfile(readConfigBytes(defaultPath), homeDirectory);
}

export function resolveTargetFactoryProfile(scope, capabilities, { readGit, homeDirectory, initializeGlobal = false } = {}) {
  const target = profileTarget(scope);
  const repository = readRepositoryProfile(target, readGit);
  let repositoryRouting;
  try {
    repositoryRouting = repository === undefined ? undefined : parseFactoryRouting(repository);
    validateOverrideCatalog(repositoryRouting, capabilities);
  }
  catch (error) {
    if (/^[a-z]+: family /.test(error?.message)) throw error;
    throw new Error('Invalid or unsupported repository Factory routing; verify the routing schema and advertised model/effort pairs');
  }
  const bundled = readConfigBytes(defaultPath);
  if (initializeGlobal) initializeGlobalProfile(bundled, homeDirectory);
  const personal = readPersonalProfile(target, homeDirectory);
  const global = readGlobalProfile(homeDirectory);
  const source = repository !== undefined ? 'repository' : personal !== undefined ? 'personal' : global !== undefined ? 'global' : 'bundled';
  try {
    const selected = repository ?? personal ?? global ?? bundled;
    const globalRouting = global === undefined ? undefined : parseSettings(global, true);
    const personalRouting = personal === undefined ? undefined : parseFactoryRouting(personal);
    assert(personalRouting?.validation === undefined, 'Native validation overrides require a trusted repository source');
    let config = validateFactoryConfig(JSON.parse(bundled.toString('utf8')));
    config = mergeSettings(config, globalRouting);
    config = mergeSettings(config, personalRouting);
    config = mergeSettings(config, repositoryRouting);
    const resolved = resolveFactoryProfile(config, capabilities);
    const sources = Object.fromEntries(phases.map((phase) => [phase,
      repositoryRouting?.phases[phase] ? 'repository' : personalRouting?.phases[phase] ? 'personal'
        : globalRouting?.phases[phase] ? 'global' : 'bundled']));
    const fieldSources = Object.fromEntries(phases.map((phase) => [phase, Object.fromEntries(
      ['model', 'reasoningEffort', 'escalationEffort'].map((field) => [field,
        repositoryRouting?.phases[phase]?.[field] !== undefined ? 'repository'
          : personalRouting?.phases[phase]?.[field] !== undefined ? 'personal'
          : globalRouting?.phases[phase]?.[field] !== undefined ? 'global' : 'bundled']),
    )]));
    return { ...resolved, profileSource: {
      version: 1, ...target, source, sha256: createHash('sha256').update(selected).digest('hex'),
      sources, fieldSources,
    } };
  } catch (error) {
    if (/^[a-z]+: (?:family|model|configured reasoning)/.test(error?.message)) throw error;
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
    ...(profile.modelSelections?.[phase] && { family: profile.modelSelections[phase].family }),
  };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const [path = defaultPath, capabilitiesPath, phase, escalation, ...extra] = process.argv.slice(2);
    if (path === '--target') {
      assert(capabilitiesPath && phase && escalation && extra.length >= 1 && extra.length <= 2 &&
        (extra.length === 1 || extra[1] === '--initialize'),
        'Usage: phase-config.mjs --target <host> <owner/repo> <base-sha> <capabilities.json> [--initialize]');
      const capabilities = JSON.parse(readFileSync(extra[0], 'utf8'));
      console.log(JSON.stringify(resolveTargetFactoryProfile({
        host: capabilitiesPath, repository: phase, baseSha: escalation,
      }, capabilities, { initializeGlobal: extra[1] === '--initialize' })));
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
