import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { pinProfile } from '../com.github.copilot/extensions/factory-draft-runner/adapter.mjs';
import { handleV2Action } from '../com.github.copilot/extensions/factory-draft-runner/v2/controller.mjs';
import { configureFactory } from '../skills/factory/scripts/config-editor.mjs';
import { factoryConfigSchema, readFactoryConfig, resolveFactoryProfile, resolveTargetFactoryProfile } from '../skills/factory/scripts/phase-config.mjs';
import { normalizeFactoryStart, routeFactoryStart } from '../skills/factory/scripts/intake.mjs';
import { initializeGlobalProfile } from '../skills/factory/scripts/profile-source.mjs';
import { routingGit } from './helpers/factory-routing.mjs';

const target = { host: 'github.com', repository: 'octo/demo', baseSha: 'a'.repeat(40) };
const efforts = ['low', 'medium', 'high', 'xhigh'];
const model = (id, extra = {}) => ({ id, reasoningEfforts: efforts, ...extra });
const catalog = (models) => ({ models: [...new Map(models.map((entry) => [entry.id, entry])).values()] });
const homeFixture = (t) => {
  const home = mkdtempSync(join(tmpdir(), 'workloom-187-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
};
const globalFile = (home) => {
  const directory = join(home, '.workloom');
  mkdirSync(directory, { recursive: true });
  return join(directory, 'factory.json');
};
const exec = promisify(execFile);

test('#187 families resolve deterministically from compatible advertised models', () => {
  const config = readFactoryConfig();
  config.phases.planning.model = 'claude';
  config.phases.implementation.model = { family: 'microsoft' };
  const native = catalog([
    model('claude-sonnet-5.5'), model('claude-opus-5.5'), model('claude-haiku-5.5'),
    model('mai-code-2'), model('mai-code-2-flash'), model('avocet'),
    ...Object.values(config.phases).filter((entry) => typeof entry.model === 'string' && !['claude'].includes(entry.model))
      .map(({ model: id }) => model(id)),
  ]);
  const resolved = resolveFactoryProfile(config, native);
  assert.equal(resolved.phases.planning.model, 'claude-opus-5.5');
  assert.equal(resolved.phases.implementation.model, 'mai-code-2');
  assert.deepEqual(resolved.modelSelections.planning, { family: 'claude', model: 'claude-opus-5.5' });
  const unavailable = structuredClone(config);
  unavailable.phases.review.model = 'gemini';
  assert.throws(() => resolveFactoryProfile(unavailable, native), /review: family gemini has no compatible/);
  const incompatible = structuredClone(config);
  incompatible.phases.planning.escalationEffort = 'max';
  assert.throws(() => resolveFactoryProfile(incompatible, native), /planning: family claude has no compatible/);
  const ambiguous = { models: [...native.models, model('claude-opus-5.5')] };
  assert.throws(() => resolveFactoryProfile(config, ambiguous), /planning: family claude has an ambiguous model/);
});

test('#353 Microsoft family restricts membership and applies phase-specific fallbacks', () => {
  const config = readFactoryConfig();
  for (const phase of Object.keys(config.phases)) config.phases[phase].model = 'microsoft';
  const native = catalog([
    model('mai-code-2-flash'), model('mai-code-2'), model('avocet'),
    model('mai-code-other', { provider: 'Microsoft' }), model('mai-code-2.1', { provider: 'Microsoft' }),
    model('gpt-6.2-sol'),
  ]);
  const resolved = resolveFactoryProfile(config, native);
  assert.deepEqual(Object.fromEntries(Object.entries(resolved.phases).map(([phase, entry]) => [phase, entry.model])), {
    coordinator: 'mai-code-2-flash', planning: 'avocet', implementation: 'mai-code-2',
    review: 'avocet', proof: 'mai-code-2', delivery: 'mai-code-2-flash',
  });
  const absent = catalog([model('mai-code-2-flash'), model('mai-code-2'),
    model('mai-code-other', { provider: 'Microsoft' }), model('mai-code-2.1', { provider: 'Microsoft' })]);
  const fallback = resolveFactoryProfile(config, absent);
  assert.equal(fallback.phases.planning.model, 'mai-code-2');
  assert.equal(fallback.phases.review.model, 'mai-code-2');
  assert.equal(fallback.phases.coordinator.model, 'mai-code-2-flash');
  const incompatible = catalog([
    model('mai-code-2-flash'), model('mai-code-2'), model('avocet', { reasoningEfforts: ['high'] }),
  ]);
  assert.equal(resolveFactoryProfile(config, incompatible).phases.planning.model, 'mai-code-2');
  assert.throws(() => resolveFactoryProfile(config, catalog([model('mai-code-other', { provider: 'Microsoft' })])),
    /family microsoft has no compatible/);
  assert.throws(() => resolveFactoryProfile(config, catalog([model('mai-code-2', { provider: 'OpenAI' })])),
    /family microsoft has no compatible/);
  assert.throws(() => resolveFactoryProfile(config, catalog([model('avocet', { provider: 'OpenAI' })])),
    /family microsoft has no compatible/);
  assert.throws(() => resolveFactoryProfile(config, { models: [...native.models, model('avocet')] }),
    /planning: family microsoft has an ambiguous model/);
  const schema = factoryConfigSchema(absent);
  assert.deepEqual(schema.familyModels.microsoft.map(({ id, available }) => [id, available]),
    [['mai-code-2-flash', true], ['mai-code-2', true], ['avocet', false]]);
  assert.deepEqual(factoryConfigSchema(native).familyModels.microsoft.at(-1),
    { id: 'avocet', name: 'MAI Code 2.1', available: true, reasoningEfforts: efforts });
});

test('#353 native profile pins Microsoft phase models and family provenance', async () => {
  const config = readFactoryConfig();
  for (const phase of Object.keys(config.phases)) config.phases[phase].model = { family: 'microsoft' };
  const models = [model('mai-code-2-flash'), model('mai-code-2'), model('avocet'), model('gpt-6.2-sol')];
  const api = {
    list: async () => ({ list: models }),
    getSelectionPolicy: async () => ({ ready: true, models: models.map(({ id: modelId }) =>
      ({ modelId, needsEnablement: false, reasoningEfforts: efforts })) }),
  };
  const pinned = await pinProfile(api, config);
  assert.deepEqual(Object.fromEntries(Object.entries(pinned.selections).map(([phase, entry]) => [phase, entry.model])), {
    coordinator: 'mai-code-2-flash', planning: 'avocet', implementation: 'mai-code-2',
    review: 'avocet', proof: 'mai-code-2', delivery: 'mai-code-2-flash',
  });
  assert.ok(Object.values(pinned.modelSelections).every((selection) => selection.family === 'microsoft'));
});

test('#187 global, personal and repository settings merge per field with explicit precedence', (t) => {
  const home = homeFixture(t);
  writeFileSync(globalFile(home), JSON.stringify({ version: 1, phases: {
    planning: { model: 'claude', reasoningEffort: 'high' },
  }, limits: { correctionCycles: 12 } }));
  const personal = join(home, '.workloom', target.host, 'octo', 'demo');
  mkdirSync(personal, { recursive: true });
  writeFileSync(join(personal, 'factory.json'), JSON.stringify({ version: 1, phases: {
    planning: { reasoningEffort: 'medium' },
  } }));
  const repository = routingGit(target, JSON.stringify({ version: 1, phases: {
    planning: { model: 'gpt-6.2-sol' },
  } }));
  const native = catalog([model('claude-opus-5.5'), model('gpt-6.2-sol'), ...Object.values(readFactoryConfig().phases)
    .map(({ model: id }) => model(id))]);
  const resolved = resolveTargetFactoryProfile(target, native, { ...repository, homeDirectory: () => home });
  assert.deepEqual(resolved.phases.planning, { model: 'gpt-6.2-sol', reasoningEffort: 'medium', escalationEffort: 'xhigh' });
  assert.equal(resolved.limits.correctionCycles, 12);
  assert.equal(resolved.profileSource.source, 'repository');
  assert.equal(resolved.profileSource.sources.planning, 'repository');
  assert.deepEqual(resolved.profileSource.fieldSources.planning,
    { model: 'repository', reasoningEffort: 'personal', escalationEffort: 'bundled' });
});

test('#187 global initialization is explicit, atomic and idempotent', (t) => {
  const home = homeFixture(t);
  const directory = join(home, '.workloom');
  mkdirSync(directory);
  writeFileSync(join(directory, 'config.json'), '{"secondBrain":{"preserve":true}}');
  const native = catalog(Object.values(readFactoryConfig().phases).map(({ model: id }) => model(id)));
  const fixture = routingGit(target);
  assert.equal(resolveTargetFactoryProfile(target, native, { ...fixture, homeDirectory: () => home }).profileSource.source, 'bundled');
  assert.throws(() => readFileSync(join(home, '.workloom', 'factory.json')), /ENOENT/);
  const first = resolveTargetFactoryProfile(target, native, { ...fixture, homeDirectory: () => home, initializeGlobal: true });
  const second = resolveTargetFactoryProfile(target, native, { ...fixture, homeDirectory: () => home, initializeGlobal: true });
  assert.equal(first.profileSource.source, 'global');
  assert.equal(second.profileSource.sha256, first.profileSource.sha256);
  assert.deepEqual(JSON.parse(readFileSync(join(home, '.workloom', 'factory.json'), 'utf8')), readFactoryConfig());
  assert.equal(readFileSync(join(directory, 'config.json'), 'utf8'), '{"secondBrain":{"preserve":true}}');
});

test('#187 concurrent global initialization never overwrites a competing writer', async (t) => {
  const home = homeFixture(t);
  const module = new URL('../skills/factory/scripts/profile-source.mjs', import.meta.url).href;
  const code = `import { initializeGlobalProfile } from ${JSON.stringify(module)};
    const result = initializeGlobalProfile(Buffer.from('seed'), () => ${JSON.stringify(home)});
    process.stdout.write(JSON.stringify({ created: result.created, text: result.bytes.toString() }));`;
  const results = await Promise.all([exec(process.execPath, ['--input-type=module', '-e', code]),
    exec(process.execPath, ['--input-type=module', '-e', code])]);
  const values = results.map(({ stdout }) => JSON.parse(stdout));
  assert.equal(values.filter(({ created }) => created).length, 1);
  assert.deepEqual(values.map(({ text }) => text), ['seed', 'seed']);
});

test('#187 configuration editor previews and applies only confirmed revisions', (t) => {
  const home = homeFixture(t);
  const inspect = configureFactory({ action: 'inspect', scope: 'global', homeDirectory: () => home });
  assert.equal(inspect.revision, null);
  const preview = configureFactory({ action: 'preview', scope: 'global', homeDirectory: () => home,
    patch: { phases: { planning: { model: 'claude' } } } });
  assert.equal(preview.config.phases.planning.model, 'claude');
  assert.throws(() => configureFactory({ action: 'apply', scope: 'global', homeDirectory: () => home,
    patch: { phases: { planning: { model: 'claude' } } }, expectedRevision: preview.revision }), /explicit confirmation/);
  assert.throws(() => readFileSync(join(home, '.workloom', 'factory.json')), /ENOENT/);
  const applied = configureFactory({ action: 'apply', scope: 'global', homeDirectory: () => home,
    patch: { phases: { planning: { model: 'claude' } } }, expectedRevision: preview.revision, confirm: true });
  assert.equal(applied.unchanged, false);
  assert.throws(() => configureFactory({ action: 'apply', scope: 'global', homeDirectory: () => home,
    patch: { phases: { planning: { model: 'gemini' } } }, expectedRevision: preview.revision, confirm: true }), /changed since preview/);
  const reset = configureFactory({ action: 'preview', scope: 'global', homeDirectory: () => home,
    patch: { phases: { planning: { model: null } } } });
  assert.equal(reset.config.phases.planning.model, readFactoryConfig().phases.planning.model);
  configureFactory({ action: 'apply', scope: 'global', homeDirectory: () => home,
    patch: { phases: { planning: { model: null } } }, expectedRevision: applied.revision, confirm: true });
  const inspected = configureFactory({ action: 'inspect', scope: 'global', homeDirectory: () => home });
  assert.equal(inspected.stored.phases.planning.model, undefined);
  assert.equal(inspected.config.phases.planning.model, readFactoryConfig().phases.planning.model);
  assert.equal(inspected.inherited.phases.planning.model, readFactoryConfig().phases.planning.model);
  writeFileSync(join(home, '.workloom', 'factory.json'), '{"version":1,"phases":{"planning":{"reasoningEffort":"invalid"}}}');
  assert.throws(() => configureFactory({ action: 'inspect', scope: 'global', homeDirectory: () => home }), /invalid reasoning effort/);
  const schema = factoryConfigSchema(catalog([model('claude-opus-5.5')]));
  assert.ok(schema.settings.some(({ path, options }) => path === 'phases.planning.model' && options.includes('claude')));
  const dynamic = factoryConfigSchema({}, { version: 1, phases: {}, custom: { newSetting: true } });
  assert.ok(dynamic.settings.some(({ path }) => path === 'custom.newSetting'));
});

test('#187 repository configuration previews and saves only the selected checkout', (t) => {
  const root = homeFixture(t);
  const preview = configureFactory({ action: 'preview', scope: 'repository', repoRoot: root,
    patch: { phases: { review: { model: 'claude' } } } });
  assert.equal(preview.revision, null);
  assert.throws(() => readFileSync(join(root, '.workloom', 'factory.json')), /ENOENT/);
  const applied = configureFactory({ action: 'apply', scope: 'repository', repoRoot: root,
    patch: { phases: { review: { model: 'claude' } } }, expectedRevision: null, confirm: true });
  assert.equal(applied.unchanged, false);
  assert.equal(JSON.parse(readFileSync(join(root, '.workloom', 'factory.json'), 'utf8')).phases.review.model, 'claude');
});

test('#187 guided configuration CLI exposes schema and preview without writes', (t) => {
  const home = homeFixture(t);
  const script = new URL('../skills/factory/scripts/config-editor.mjs', import.meta.url);
  const path = fileURLToPath(script);
  const schema = spawnSync(process.execPath, [path, 'schema'], { encoding: 'utf8' });
  assert.equal(schema.status, 0, schema.stderr);
  assert.ok(JSON.parse(schema.stdout).settings.some(({ path }) => path === 'phases.planning.model'));
  const input = join(home, 'patch.json');
  writeFileSync(input, JSON.stringify({ phases: { planning: { model: 'claude' } } }));
  const preview = spawnSync(process.execPath, [path, 'preview', '--scope', 'global', '--home', home, '--input', input], { encoding: 'utf8' });
  assert.equal(preview.status, 0, preview.stderr);
  assert.equal(JSON.parse(preview.stdout).config.phases.planning.model, 'claude');
  assert.throws(() => readFileSync(join(home, '.workloom', 'factory.json')), /ENOENT/);
});

test('#187 configure intake is standalone and native profile pins resolved family models', async () => {
  const request = normalizeFactoryStart('--configure', { host: 'github.com', repository: 'octo/demo' });
  assert.equal(request.selection, 'configure');
  assert.equal(routeFactoryStart(request, { availability: 'available' }).route, 'skill-led');
  const config = readFactoryConfig();
  config.phases.planning.model = 'claude';
  const api = {
    list: async () => ({ list: [model('claude-opus-5.5', { name: 'Claude Opus 5.5', family: 'claude' }),
      ...catalog(Object.values(config.phases).filter(({ model: id }) => id !== 'claude').map(({ model: id }) => model(id))).models] }),
    getSelectionPolicy: async () => ({ ready: true, models: [
      { modelId: 'claude-opus-5.5', needsEnablement: false, reasoningEfforts: efforts },
      ...catalog(Object.values(config.phases).filter(({ model: id }) => id !== 'claude').map(({ model: id }) => model(id))).models
        .map(({ id: modelId }) => ({ modelId, needsEnablement: false, reasoningEfforts: efforts })),
    ] }),
  };
  const pinned = await pinProfile(api, config);
  assert.equal(pinned.selections.planning.model, 'claude-opus-5.5');
  assert.deepEqual(pinned.modelSelections.planning, { family: 'claude', model: 'claude-opus-5.5' });
});

test('#187 native v2 start pins resolved phase models and stores their profile', async () => {
  const entries = new Map();
  const journal = {
    read: (key) => entries.get(key),
    keysWithPrefix: (prefix) => [...entries.keys()].filter((key) => key.startsWith(prefix)),
    scanEntries: (matches) => ({ entries: [...entries].filter(([key]) => matches(key)).map(([key, value]) => ({ key, value })), incomplete: false }),
    claim(key, value) { if (entries.has(key)) return false; entries.set(key, structuredClone(value)); return true; },
  };
  const scope = { host: 'github.com', repository: 'octo/demo', issue: 187, actor: 'alice', authorityRef: 'turn:187',
    base: 'main', baseSha: 'a'.repeat(40), branch: 'feat/187', worktree: 'E:\\octo\\187', endpoint: 'draft' };
  let start;
  const session = { sessionId: 'session', rpc: { mode: { async get() { return 'autopilot'; } } },
    workflow: { async start(_name, options) { start = options; return { runId: 'run', status: 'running' }; } } };
  const profile = { config: readFactoryConfig(), selections: { ...readFactoryConfig().phases, planning: { model: 'claude-opus-5.5', reasoningEffort: 'high' } } };
  const result = await handleV2Action({ session, journal, args: { action: 'start', scope },
    invocation: { sessionId: 'session' }, verifyActor: async () => ({ login: 'alice', id: 17 }),
    observeRequest: async () => ({ id: 'original', sessionId: 'session', action: 'start' }),
    resolveProfile: async () => profile });
  assert.equal(result.runId, 'run', JSON.stringify(result));
  assert.equal(start.args.models.planning.model, 'claude-opus-5.5');
  assert.equal(start.args.models.planning.reasoningEffort, 'high');
  const record = [...entries].find(([key]) => key.endsWith(':native'))?.[1];
  assert.equal(record.profile.selections.planning.model, 'claude-opus-5.5');
});
