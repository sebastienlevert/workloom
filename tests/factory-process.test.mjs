import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { evaluateFactoryProcess } from '../skills/factory/scripts/process-gates.mjs';
import { readFactoryConfig } from '../skills/factory/scripts/phase-config.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const configPath = join(root, 'skills', 'factory', 'config.json');
const script = join(root, 'skills', 'factory', 'scripts', 'process-gates.mjs');
const config = () => readFactoryConfig(configPath);
const plan = () => ({
  stage: 'plan', planFingerprint: 'a'.repeat(64), plannerId: 'planner',
  riskSignals: [],
});
const critique = (facts) => ({
  planFingerprint: facts.planFingerprint, reviewerId: 'critic',
  source: 'verified-critic-receipt', outcome: 'accepted',
});
const correction = () => {
  const facts = {
    ...plan(), stage: 'correction', budget: { maximum: 10, consumed: 2 },
    invariants: [{ id: 'foreground-wait', corrections: 2, unresolved: true }],
  };
  facts.critique = critique(facts);
  return facts;
};
const replanned = () => {
  const facts = correction();
  facts.invariants[0].replan = {
    invariantId: 'foreground-wait', throughCorrections: 2,
    planFingerprint: facts.planFingerprint, source: 'verified-plan-and-group-receipt',
    critiqueSource: facts.critique.source,
  };
  return facts;
};

test('simple work skips critique while risky work requires current independent evidence', () => {
  const profile = config(), facts = plan();
  assert.equal(evaluateFactoryProcess(profile, facts).action, 'proceed');
  for (const signal of profile.process.planCritiqueSignals) {
    facts.riskSignals = [signal];
    assert.equal(evaluateFactoryProcess(profile, facts).action, 'critique');
  }
  facts.critique = critique(facts);
  assert.equal(evaluateFactoryProcess(profile, facts).action, 'proceed');
  facts.critique.planFingerprint = 'b'.repeat(64);
  assert.equal(evaluateFactoryProcess(profile, facts).action, 'critique');
  facts.critique = { ...critique(facts), reviewerId: facts.plannerId };
  assert.throws(() => evaluateFactoryProcess(profile, facts), /distinct reviewer/);
});

test('current negative critique cannot be ignored by classifying the work simple', () => {
  const facts = plan();
  facts.critique = { ...critique(facts), outcome: 'changes-needed' };
  assert.equal(evaluateFactoryProcess(config(), facts).action, 'replan');
  facts.critique.outcome = 'blocked';
  assert.equal(evaluateFactoryProcess(config(), facts).action, 'blocked');
  facts.planFingerprint = 'b'.repeat(64);
  assert.equal(evaluateFactoryProcess(config(), facts).action, 'critique');
});

test('related corrections trigger replan and verified watermarks allow bounded continuation without resets', () => {
  const profile = config(), facts = correction();
  const first = evaluateFactoryProcess(profile, facts);
  assert.equal(first.action, 'replan');
  assert.deepEqual(first.invariants, ['foreground-wait']);
  const reviewed = replanned(), original = structuredClone(reviewed);
  const result = evaluateFactoryProcess(profile, reviewed);
  assert.equal(result.action, 'proceed');
  assert.deepEqual(result.budget, { maximum: 10, consumed: 2, remaining: 8, exhausted: false });
  assert.deepEqual(reviewed, original);
  reviewed.budget.consumed = reviewed.invariants[0].corrections = 3;
  assert.equal(evaluateFactoryProcess(profile, reviewed).action, 'proceed');
  reviewed.budget.consumed = reviewed.invariants[0].corrections = 4;
  assert.equal(evaluateFactoryProcess(profile, reviewed).action, 'replan');
  reviewed.invariants[0].unresolved = false;
  assert.equal(evaluateFactoryProcess(profile, reviewed).action, 'stop');
});

test('stale or unconfirmed replan evidence cannot suppress the related-invariant gate', () => {
  const facts = replanned();
  facts.invariants[0].replan.planFingerprint = 'b'.repeat(64);
  assert.equal(evaluateFactoryProcess(config(), facts).action, 'replan');
  facts.invariants[0].replan.planFingerprint = facts.planFingerprint;
  facts.invariants[0].replan.critiqueSource = 'different-critic';
  assert.equal(evaluateFactoryProcess(config(), facts).action, 'replan');
});

test('future, duplicate, missing or contradictory repair metadata cannot permit source work', () => {
  const invalid = (edit, message) => {
    const facts = replanned();
    edit(facts);
    assert.throws(() => evaluateFactoryProcess(config(), facts), message);
  };
  invalid((facts) => { facts.invariants[0].replan.throughCorrections = 3; }, /foreign or future/);
  invalid((facts) => { facts.invariants[0].replan.invariantId = 'another-group'; }, /foreign or future/);
  invalid((facts) => { facts.invariants[0].corrections = 3; }, /match recorded consumption/);
  invalid((facts) => { facts.invariants.push(structuredClone(facts.invariants[0])); }, /unique/);
  invalid((facts) => { delete facts.budget.consumed; }, /recorded paired budget/);
  invalid((facts) => { delete facts.riskSignals; }, /explicit, known and unique/);
  invalid((facts) => { facts.riskSignals = ['guess']; }, /explicit, known and unique/);
  invalid((facts) => { facts.critique.source = ''; }, /reviewer and source/);
});

test('process decisions preserve exhausted budgets and explicit legacy markers', () => {
  const facts = correction();
  facts.budget = { maximum: 2, consumed: 2 };
  assert.equal(evaluateFactoryProcess(config(), facts).action, 'stop');
  const legacy = config();
  delete legacy.process;
  const result = evaluateFactoryProcess(legacy, facts);
  assert.equal(result.action, 'legacy');
  assert.equal(result.independentlyVerified, false);
});

test('editing only process config changes risk and related-correction decisions', () => {
  const profile = config(), risky = { ...plan(), riskSignals: ['lifecycle'] };
  assert.equal(evaluateFactoryProcess(profile, risky).action, 'critique');
  profile.process.planCritiqueSignals = [];
  assert.equal(evaluateFactoryProcess(profile, risky).action, 'proceed');
  assert.equal(evaluateFactoryProcess(profile, correction()).action, 'replan');
  profile.process.replanAfterRelatedCorrections = 3;
  assert.equal(evaluateFactoryProcess(profile, correction()).action, 'proceed');
});

test('the real read-only CLI emits required actions and refuses malformed metadata', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'workloom-process-cli-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const factsPath = join(directory, 'facts.json');
  const run = (facts) => {
    writeFileSync(factsPath, JSON.stringify(facts));
    return spawnSync(process.execPath, [script, configPath, factsPath], { encoding: 'utf8' });
  };
  for (const [facts, expected] of [
    [plan(), 'proceed'], [{ ...plan(), riskSignals: ['lifecycle'] }, 'critique'],
    [{ ...plan(), planFingerprint: 'b'.repeat(64),
      critique: { ...critique(plan()), outcome: 'changes-needed' } }, 'critique'],
    [correction(), 'replan'], [replanned(), 'proceed'],
  ]) {
    const result = run(facts);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).action, expected);
    assert.equal(JSON.parse(result.stdout).independentlyVerified, false);
  }
  const invalid = run({ stage: 'correction' });
  assert.equal(invalid.status, 1);
  assert.equal(JSON.parse(invalid.stderr).action, 'blocked');
  assert.equal(invalid.stdout, '');
});

test('existing owners route risky plans, invariant coverage and early delivery preflight without new pipelines', () => {
  const read = (path) => readFileSync(join(root, path), 'utf8');
  assert.match(read('skills/factory/references/process-contract.md'), /Simple work[\s\S]*skips this extra critic/);
  assert.match(read('skills/factory/references/process-contract.md'), /does[\s\S]*not erase history, clear a failure streak or reset the global budget/);
  assert.match(read('skills/factory/references/process-contract.md'), /metadata\/governance form, validation entry point\/protocol and delivery dependencies/);
  assert.match(read('skills/test-plan/SKILL.md'), /producers\/serializers\/consumers and shared surfaces/);
  assert.match(read('skills/implement/SKILL.md'), /plan\/convergence decision/);
  assert.match(read('skills/ship/references/watch-contract.md'), /neither starts a second Ship run nor replenishes the budget/);
});
