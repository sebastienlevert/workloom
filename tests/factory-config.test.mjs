import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  readFactoryConfig, resolveCorrectionBudget, resolveFactoryProfile, resolveTargetFactoryProfile,
  selectFactoryPhase, validateFactoryConfig,
} from '../skills/factory/scripts/phase-config.mjs';
import { evaluateFactoryProcess } from '../skills/factory/scripts/process-gates.mjs';
import { prepareFactoryContinuation } from '../skills/factory/scripts/continuation.mjs';
import { routingGit } from './helpers/factory-routing.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const configPath = join(root, 'skills', 'factory', 'config.json');
const script = join(root, 'skills', 'factory', 'scripts', 'phase-config.mjs');
const read = (path) => readFileSync(join(root, path), 'utf8');
const config = () => readFactoryConfig(configPath);
const capabilities = (profile) => ({
  models: [...new Set(Object.values(profile.phases).map((entry) => entry.model))]
    .map((id) => ({ id, reasoningEfforts: ['low', 'medium', 'high', 'xhigh'] })),
});

const routingTarget = { host: 'github.example.test', repository: 'team/project', baseSha: 'a'.repeat(40) };
const planning = { model: 'gpt-6.2-sol', reasoningEffort: 'high' };
const override = JSON.stringify({ version: 1, phases: { planning } });

test('#277 validation deadlines use strict configuration and trusted repository overrides', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'workloom-277-global-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const original = config();
  original.validation = { timeoutMs: 1_800_000, commandTimeouts: { 'git diff --check': 60_000 } };
  const normalized = validateFactoryConfig(original);
  assert.deepEqual(normalized.validation, original.validation);
  const selected = resolveTargetFactoryProfile(routingTarget, capabilities(original), {
    ...routingGit(routingTarget, JSON.stringify({
      version: 1, phases: {}, validation: { commandTimeouts: { 'npm test': 1_200_000 } },
    })),
    homeDirectory: () => home,
  });
  assert.equal(selected.validation.commandTimeouts['npm test'], 1_200_000);
  const legacy = structuredClone(original);
  delete legacy.validation;
  assert.equal(validateFactoryConfig(legacy).validation, undefined);
  for (const timeoutMs of [0, -1, 1.5, Number.POSITIVE_INFINITY, 3_600_001]) {
    const invalid = structuredClone(original);
    invalid.validation.timeoutMs = timeoutMs;
    assert.throws(() => validateFactoryConfig(invalid), /validation|Validation/);
  }
  const unknown = structuredClone(original);
  unknown.validation.unbounded = true;
  assert.throws(() => validateFactoryConfig(unknown), /unknown fields/);
});

test('#277 personal routing cannot silently replace trusted native Test deadlines', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'workloom-277-routing-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const directory = join(home, '.workloom', routingTarget.host, 'team', 'project');
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, 'factory.json'), JSON.stringify({
    version: 1, phases: {}, validation: { timeoutMs: 1_200_000 },
  }));
  assert.throws(() => resolveTargetFactoryProfile(routingTarget, capabilities(config()), {
    ...routingGit(routingTarget), homeDirectory: () => home,
  }), /Invalid or unsupported personal Factory routing/);
});

test('routing reads only the exact repository tree, then a canonical isolated personal path, then the bundle', (t) => {
  const target = { ...routingTarget, repository: 'owner_emu/project' };
  const home = mkdtempSync(join(tmpdir(), 'workloom-routing-home-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const personal = join(home, '.workloom', target.host, 'owner_emu', 'project');
  mkdirSync(personal, { recursive: true });
  const alternate = { ...planning, reasoningEffort: 'low' };
  writeFileSync(join(personal, 'factory.json'), JSON.stringify({ version: 1, phases: { planning: alternate } }));
  const original = config();
  const native = capabilities(original);
  const team = routingGit(target, override);
  const repo = resolveTargetFactoryProfile(target, native, {
    readGit: team.readGit, homeDirectory: () => home,
  });
  const clean = (result) => {
    const { phases, configFingerprint, capabilitiesChecked, profileSource, ...policy } = result;
    return { phases, configFingerprint, capabilitiesChecked, profileSource, policy };
  };
  const { phases, profileSource, policy } = clean(repo);
  assert.equal(profileSource.source, 'repository');
  assert.deepEqual(phases, { ...original.phases, planning: { ...planning, escalationEffort: original.phases.planning.escalationEffort } });
  const { phases: _phases, ...basePolicy } = original;
  assert.deepEqual(policy, basePolicy);
  assert.equal(team.calls.length, 4);
  assert.equal(team.calls[0], `repos/owner_emu/project/git/commits/${target.baseSha}`);
  const absent = (scope) => ({ readGit: routingGit(scope).readGit, homeDirectory: () => home });
  const local = resolveTargetFactoryProfile(target, native, absent(target));
  assert.equal(local.profileSource.source, 'personal');
  assert.deepEqual(local.phases.planning, { ...alternate, escalationEffort: original.phases.planning.escalationEffort });
  for (const other of [{ ...target, host: 'github.com' }, { ...target, repository: 'owner-emu/project' }]) {
    const fallback = resolveTargetFactoryProfile(other, native, absent(other));
    assert.equal(fallback.profileSource.source, 'bundled');
    assert.equal(fallback.configFingerprint, resolveFactoryProfile(original, native).configFingerprint);
  }
});

test('an unreadable, ambiguous or unsafe winning source never falls back or leaks its content', (t) => {
  const native = capabilities(config());
  const denyPersonal = () => assert.fail('Invalid remote input must not read home');
  for (const modify of [
    (data) => { data[Object.keys(data)[0]].sha = 'b'.repeat(40); },
    (data) => { const tree = data[Object.keys(data)[1]]; tree.truncated = true; },
    (data) => { const { tree } = data[Object.keys(data)[1]]; tree.push({ ...tree[0], path: '.Workloom' }); },
    (data) => { const { tree } = data[Object.keys(data)[2]]; tree[0].mode = '120000'; },
    (data) => { delete data[Object.keys(data)[3]]; },
    (data) => { data[Object.keys(data)[3]].content = Buffer.from(override.replace('high', 'xhigh')).toString('base64'); },
  ]) {
    const fixture = routingGit(routingTarget, override);
    modify(fixture.endpoints);
    assert.throws(() => resolveTargetFactoryProfile(routingTarget, native, {
      readGit: fixture.readGit, homeDirectory: denyPersonal,
    }), /Repository Factory routing could not be verified/);
  }
  for (const value of [
    '{"version":1,"phases":{"planning":{"model":"sensitive-model","\\u006dodel":"gpt-6.2-sol","reasoningEffort":"high"}}}',
    '{"version":1,"phases":{},"limits":{"correctionCycles":100}}',
    JSON.stringify({ version: 1, phases: { planning: { ...planning, escalationEffort: 'low' } } }),
    JSON.stringify({ version: 1, phases: { planning: { ...planning, escalationEffort: 'max' } } }),
    JSON.stringify({ version: 1, phases: { planning: { ...planning, model: 'sensitive-model' } } }),
    Buffer.from([0xff]),
  ]) {
    assert.throws(() => resolveTargetFactoryProfile(routingTarget, native, {
      ...routingGit(routingTarget, value), homeDirectory: denyPersonal,
    }), /^Error: Invalid or unsupported repository Factory routing;/);
  }
  const home = mkdtempSync(join(tmpdir(), 'workloom-routing-link-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const outside = join(home, 'sensitive-path');
  mkdirSync(outside);
  symlinkSync(outside, join(home, '.workloom'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => resolveTargetFactoryProfile(routingTarget, native, {
    ...routingGit(routingTarget), homeDirectory: () => home,
  }), /^Error: Personal Factory routing could not be verified under a safe user-home path$/);
});

test('the model-coordinated CLI pins the same effective profile as the in-process resolver', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'workloom-routing-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const capfile = join(dir, 'capabilities.json');
  const shim = join(dir, 'github-fixture.cjs');
  const native = capabilities(config());
  const all = JSON.stringify({ version: 1, phases: { ...config().phases, planning } });
  const fixture = routingGit(routingTarget, all);
  writeFileSync(capfile, JSON.stringify(native));
  writeFileSync(shim, `
    const cp = require('node:child_process');
    cp.execFileSync = (name, [api, flag, host, endpoint]) => {
      if (name !== 'gh' || api !== 'api' || flag !== '--hostname' || host !== ${JSON.stringify(routingTarget.host)})
        throw new Error('Unexpected GitHub target');
      const replies = ${JSON.stringify(fixture.endpoints)};
      return JSON.stringify(replies[endpoint]);
    };
    require('node:module').syncBuiltinESMExports();
  `);
  const { host, repository, baseSha } = routingTarget;
  const launch = spawnSync(process.execPath, ['--require', shim, script, '--target', host, repository, baseSha, capfile], { encoding: 'utf8' });
  assert.equal(launch.status, 0, launch.stderr);
  const cli = JSON.parse(launch.stdout);
  assert.deepEqual(cli, resolveTargetFactoryProfile(routingTarget, native, fixture));
  const reordered = resolveTargetFactoryProfile(routingTarget, native, routingGit(routingTarget, `${all}\n`));
  assert.equal(cli.configFingerprint, reordered.configFingerprint);
  assert.notEqual(cli.profileSource.sha256, reordered.profileSource.sha256);
  const factory = read('skills/factory/SKILL.md');
  assert.match(factory, /shared `phase-config\.mjs` target resolver[\s\S]*pinned coordinator pair[\s\S]*regular subagents or Flight Deck/);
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
    ...(edited.validation && { validation: edited.validation }),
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
  assert.match(phase, /one ordinary worker or one bounded read-only panel per feature/i);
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
