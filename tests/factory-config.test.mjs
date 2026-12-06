import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  readFactoryConfig, resolveCorrectionBudget, resolveFactoryProfile, selectFactoryPhase, validateFactoryConfig,
} from '../skills/factory/scripts/phase-config.mjs';
import { evaluateFactoryProcess } from '../skills/factory/scripts/process-gates.mjs';
import { prepareFactoryContinuation } from '../skills/factory/scripts/continuation.mjs';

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
  const reordered = {
    phases: Object.fromEntries(Object.entries(edited.phases).reverse()),
    continuation: { flightDeck: Object.fromEntries(
      Object.entries(edited.continuation.flightDeck).reverse()) },
    limits: edited.limits, process: edited.process, version: 1,
  };
  assert.equal(resolveFactoryProfile(reordered, native).configFingerprint, after.configFingerprint);
});

test('the shared profile drives both gates while independent legacy markers and budgets survive', () => {
  const profile = config();
  const facts = { stage: 'plan', planFingerprint: 'a'.repeat(64), plannerId: 'planner',
    riskSignals: ['lifecycle'] };
  const continuation = { backend: 'flight-deck', schedulerAvailable: true,
    binding: { batchId: 'batch', parentSessionId: 'parent', parentGeneration: 'epoch',
      checkpointId: 'checkpoint' },
    stateReference: 'session-artifact:batch.json', now: '2026-12-06T12:00:00Z' };
  assert.equal(evaluateFactoryProcess(profile, facts).action, 'critique');
  assert.equal(prepareFactoryContinuation(profile, continuation).action, 'arm');
  assert.equal(resolveCorrectionBudget(profile, { maximum: 5, consumed: 4 }).remaining, 1);
  const legacyProcess = structuredClone(profile);
  delete legacyProcess.process;
  assert.equal(evaluateFactoryProcess(legacyProcess, facts).action, 'legacy');
  assert.equal(prepareFactoryContinuation(legacyProcess, continuation).action, 'arm');
  const legacyContinuation = structuredClone(profile);
  delete legacyContinuation.continuation;
  assert.equal(evaluateFactoryProcess(legacyContinuation, facts).action, 'critique');
  assert.throws(() => prepareFactoryContinuation(legacyContinuation, continuation), /Legacy profiles/);
});

test('continuation policy changes fingerprints without promoting legacy or recorded limits', () => {
  const original = config(), native = capabilities(original);
  const edited = structuredClone(original);
  edited.continuation.flightDeck.maximumChecks += 1;
  assert.notEqual(resolveFactoryProfile(original, native).configFingerprint,
    resolveFactoryProfile(edited, native).configFingerprint);
  const legacy = structuredClone(original);
  delete legacy.continuation;
  assert.equal(validateFactoryConfig(legacy).continuation, undefined);
  for (const [field, value] of [['intervalSeconds', 59], ['intervalSeconds', 1.5],
    ['maximumChecks', 0], ['maximumChecks', Number.MAX_SAFE_INTEGER]]) {
    const invalid = structuredClone(original);
    invalid.continuation.flightDeck[field] = value;
    assert.throws(() => validateFactoryConfig(invalid), /Continuation/);
  }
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
  for (const maximum of [0, -1, 1.5, null, Number.MAX_SAFE_INTEGER + 1]) {
    invalid((value) => { value.limits.correctionCycles = maximum; }, /positive safe integer/);
  }
  invalid((value) => { value.process.replanAfterRelatedCorrections = 0; }, /positive safe integer/);
  invalid((value) => { value.process.planCritiqueSignals = ['unknown']; }, /known and unique/);
  invalid((value) => { value.process.planCritiqueSignals = ['lifecycle', 'lifecycle']; }, /known and unique/);
  invalid((value) => { value.process.merge = true; }, /unknown fields/);
});

test('correction budgets allow productive work beyond the old cap without promoting recorded limits', () => {
  const profile = config();
  const initial = resolveCorrectionBudget(profile);
  const budget = resolveCorrectionBudget(profile, { maximum: initial.maximum, consumed: 7 });
  assert.equal(budget.exhausted, false);
  assert.equal(budget.remaining, 3);
  const edited = structuredClone(profile);
  edited.limits.correctionCycles = 12;
  assert.equal(resolveCorrectionBudget(edited).maximum, 12);
  const resumed = resolveCorrectionBudget(edited, { maximum: 5, consumed: 5 });
  assert.deepEqual(resumed, { maximum: 5, consumed: 5, remaining: 0, exhausted: true });
  assert.equal(resolveCorrectionBudget(profile, { maximum: 5, consumed: 8 }).remaining, 0);
  const legacy = structuredClone(profile);
  delete legacy.limits;
  assert.equal(resolveCorrectionBudget(legacy, { maximum: 5, consumed: 2 }).remaining, 3);
  assert.throws(() => resolveCorrectionBudget(legacy), /recorded maximum/);
  assert.throws(() => resolveCorrectionBudget(profile, { maximum: null, consumed: 0 }), /positive correction maximum/);
  assert.throws(() => resolveCorrectionBudget(profile, { maximum: initial.maximum, consumed: -1 }), /nonnegative safe integer/);
});

test('incomplete recorded correction budgets cannot reset consumption or grow the cap', () => {
  const profile = config();
  assert.throws(() => resolveCorrectionBudget(profile, { maximum: 5 }), /both maximum and consumed/);
  assert.throws(() => resolveCorrectionBudget(profile, { consumed: 4 }), /both maximum and consumed/);
  assert.throws(() => resolveCorrectionBudget(profile, { consumed: 0 }), /both maximum and consumed/);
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

test('the budget CLI uses configured defaults only when no recorded maximum is supplied', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'workloom-budget-cli-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'budget.json');
  const run = (state) => {
    writeFileSync(path, JSON.stringify(state));
    return spawnSync(process.execPath, [script, configPath, '--budget', path], { encoding: 'utf8' });
  };
  const initial = run({});
  assert.equal(initial.status, 0, initial.stderr);
  const productive = run({ maximum: JSON.parse(initial.stdout).maximum, consumed: 7 });
  assert.equal(productive.status, 0, productive.stderr);
  assert.equal(JSON.parse(productive.stdout).remaining, 3);
  const exhausted = run({ maximum: 5, consumed: 5 });
  assert.equal(exhausted.status, 0, exhausted.stderr);
  assert.equal(JSON.parse(exhausted.stdout).exhausted, true);
  const invalid = run({ consumed: 0, merge: true });
  assert.equal(invalid.status, 1);
  assert.equal(JSON.parse(invalid.stderr).status, 'blocked');
});

test('correction preflight consolidates causal fixes without weakening the independent stall guard', () => {
  const contract = read('skills/factory/references/correction-contract.md');
  assert.match(contract, /group symptoms by stable root cause/);
  assert.match(contract, /observed trigger, expected[\s\S]*invariant, causal evidence/);
  assert.match(contract, /Fix the cause in one batch/);
  assert.match(contract, /reuse valid unchanged checks/);
  assert.match(contract, /diagnose after the second unsuccessful same-cause/);
  assert.match(contract, /only actual resolution of its failed[\s\S]*invariant clears/);
  assert.match(read('skills/ship/references/watch-contract.md'), /three consecutive unsuccessful repair attempts for the same root cause/);
  assert.match(read('skills/factory/SKILL.md'), /five newly admitted issues/);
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
