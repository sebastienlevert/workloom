import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  readFactoryConfig, resolveFactoryProfile, selectFactoryPhase, validateFactoryConfig,
} from '../skills/factory/scripts/phase-config.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const configPath = join(root, 'skills', 'factory', 'config.json');
const script = join(root, 'skills', 'factory', 'scripts', 'phase-config.mjs');
const read = (path) => readFileSync(join(root, path), 'utf8');
const config = () => readFactoryConfig(configPath);
const capabilities = (profile) => ({
  models: [...new Set(Object.values(profile.phases).map((entry) => entry.model))]
    .map((id) => ({ id, reasoningEfforts: ['low', 'medium', 'high', 'xhigh'] })),
});

test('editing only the model profile changes selection and preserves canonical fingerprints', (t) => {
  const original = config(), native = capabilities(original);
  const before = selectFactoryPhase(original, 'planning', { capabilities: native });
  const directory = mkdtempSync(join(tmpdir(), 'workloom-phase-config-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'config.json');
  const edited = structuredClone(original);
  edited.phases.planning.model = original.phases.implementation.model;
  writeFileSync(path, JSON.stringify(edited));
  const after = selectFactoryPhase(readFactoryConfig(path), 'planning', { capabilities: native });
  assert.equal(after.model, original.phases.implementation.model);
  assert.notEqual(after.model, before.model);
  assert.notEqual(after.configFingerprint, before.configFingerprint);
  const reordered = { phases: Object.fromEntries(Object.entries(edited.phases).reverse()), version: 1 };
  assert.equal(resolveFactoryProfile(reordered, native).configFingerprint, after.configFingerprint);
});

test('phase selection uses supported configured effort and refuses missing models or silent escalation', () => {
  const profile = config(), native = capabilities(profile);
  const normal = selectFactoryPhase(profile, 'planning', { capabilities: native });
  const harder = selectFactoryPhase(profile, 'planning', { capabilities: native, escalate: true });
  assert.equal(normal.reasoningEffort, profile.phases.planning.reasoningEffort);
  assert.equal(harder.reasoningEffort, profile.phases.planning.escalationEffort);
  assert.equal(normal.configFingerprint, harder.configFingerprint);
  const unsupported = structuredClone(native);
  unsupported.models.find((model) => model.id === normal.model).reasoningEfforts = ['high'];
  assert.throws(() => selectFactoryPhase(profile, 'planning', { capabilities: unsupported }), /effort is unavailable/);
  const unavailable = structuredClone(profile);
  unavailable.phases.proof.model = 'gpt-6.1-luna';
  assert.throws(() => selectFactoryPhase(unavailable, 'planning', { capabilities: native }), /model gpt-6.1-luna is unavailable/);
  assert.throws(() => selectFactoryPhase(profile, 'planning'), /capabilities are required/);
  assert.throws(() => selectFactoryPhase(profile, 'delivery', { capabilities: native, escalate: true }), /no configured escalation/);
  assert.throws(() => selectFactoryPhase(profile, 'unknown', { capabilities: native }), /Unknown Factory phase/);
});

test('malformed profiles cannot omit phases, downgrade effort or inject authority fields', () => {
  const invalid = (edit, error) => {
    const value = config();
    edit(value);
    assert.throws(() => validateFactoryConfig(value), error);
  };
  invalid((value) => delete value.phases.review, /review must be an object/);
  invalid((value) => { value.version = 2; }, /Unsupported Factory config version/);
  invalid((value) => { value.phases.planning.escalationEffort = 'low'; }, /must increase/);
  invalid((value) => { value.phases.review.reasoningEffort = 'guess'; }, /invalid reasoning effort/);
  invalid((value) => { value.phases.delivery.merge = true; }, /unknown fields/);
  invalid((value) => { value.phases.coordinator.model = 'auto'; }, /explicit model ID/);
});

test('the read-only CLI distinguishes inspection from supported launch selection', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'workloom-phase-cli-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'capabilities.json');
  writeFileSync(path, JSON.stringify(capabilities(config())));
  const run = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
  const inspect = run(configPath);
  assert.equal(inspect.status, 0, inspect.stderr);
  assert.equal(JSON.parse(inspect.stdout).capabilitiesChecked, false);
  const selected = run(configPath, path, 'planning', '--escalate');
  assert.equal(selected.status, 0, selected.stderr);
  assert.equal(JSON.parse(selected.stdout).reasoningEffort, config().phases.planning.escalationEffort);
  assert.equal(JSON.parse(selected.stdout).capabilitiesChecked, true);
  writeFileSync(path, '{"models":[]}');
  const blocked = run(configPath, path, 'planning');
  assert.equal(blocked.status, 1);
  assert.equal(JSON.parse(blocked.stderr).status, 'blocked');
  assert.equal(blocked.stdout, '');
});

test('phase owners share one coordinator and preserve started-worker, budget and scheduler guards', () => {
  const phase = read('skills/factory/references/phase-contract.md');
  assert.match(phase, /one active phase worker per feature/i);
  assert.match(phase, /N coordinators \+ N workers = 2N/);
  assert.match(phase, /The first[\s\S]*turn performs no writes/);
  assert.match(phase, /Only the coordinator applies verified phase results/);
  assert.match(phase, /An idle or completed agent turn alone does not establish cleanup/);
  assert.match(phase, /Standalone Ship does not opt[\s\S]*into workers/);
  assert.match(phase, /No worker delegates further/);
  assert.match(phase, /a new model, phase or effort alone does not invalidate evidence/);
  assert.match(read('skills/implement/SKILL.md'), /distinct worker\/start\/profile\/[\s\S]*candidate binding/);
  assert.match(read('skills/ship/references/watch-contract.md'), /worker returns[\s\S]*cannot update this ledger/);
  assert.match(read('skills/merge/SKILL.md'), /Both bindings must pass/);
  for (const text of [phase, read('skills/factory/SKILL.md'), read('skills/ship/SKILL.md')]) {
    for (const { model } of Object.values(config().phases)) {
      assert(!text.includes(model), 'model IDs belong only in the editable profile');
    }
  }
});
