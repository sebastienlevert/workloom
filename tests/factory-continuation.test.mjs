import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  beginFactoryContinuation, bindFactoryContinuation, prepareFactoryContinuation,
  selectFactoryBackend, settleFactoryContinuation,
} from '../skills/factory/scripts/continuation.mjs';
import { readFactoryConfig } from '../skills/factory/scripts/phase-config.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const config = readFactoryConfig(join(root, 'skills', 'factory', 'config.json'));
const binding = { batchId: 'batch', parentSessionId: 'parent', parentGeneration: 'epoch-1',
  checkpointId: 'checkpoint-1' };
const now = '2026-12-06T12:00:00.000Z';
const due = '2026-12-06T12:02:00.000Z';
const input = () => ({ backend: 'flight-deck', schedulerAvailable: true, binding,
  stateReference: 'session-artifact:batch.json', now });
const prepared = () => prepareFactoryContinuation(config, input());
const bound = () => bindFactoryContinuation(prepared().state, { binding, scheduleId: 'schedule' }).state;
const tick = () => ({ binding, now: due, parentState: 'waiting', occupiedSlots: 2,
  schedule: { id: 'schedule', status: 'active' }, passId: 'pass-1' });
const settle = (state, overrides = {}) => settleFactoryContinuation(state, {
  binding, now: due, parentState: 'waiting', occupiedSlots: 2,
  scheduleId: 'schedule', passId: 'pass-1', ...overrides,
});

test('unused Flight Deck availability cannot replace regular subagents or add a schedule', () => {
  assert.equal(selectFactoryBackend({ flightDeckAvailable: true }), 'subagent');
  assert.equal(selectFactoryBackend({ flightDeckInUse: true }), 'flight-deck');
  assert.equal(selectFactoryBackend({ flightDeckRequested: true }), 'flight-deck');
  assert.equal(selectFactoryBackend({ boundBackend: 'flight-deck' }), 'flight-deck');
  assert.equal(selectFactoryBackend({ flightDeckRequested: true, boundBackend: 'subagent' }), 'subagent');
  assert.equal(prepareFactoryContinuation({}, { backend: 'subagent' }).action, 'native-notifications');
});

test('Flight Deck admission requires scheduling and pins one finite allowance before binding', () => {
  assert.throws(() => prepareFactoryContinuation(config, { ...input(), schedulerAvailable: false }),
    /native parent scheduler/);
  const arm = prepared();
  assert.equal(arm.action, 'arm');
  assert.equal(arm.state.scheduleId, null);
  assert.equal(Date.parse(arm.state.expiresAt) - Date.parse(now),
    arm.state.intervalSeconds * arm.state.maximumChecks * 1000);
  assert(arm.prompt.length < 700);
  assert.throws(() => prepareFactoryContinuation(config, { ...input(), state: arm.state }),
    /Recover the existing/);
  assert.equal(beginFactoryContinuation(arm.state, tick()).action, 'blocked');
  assert.throws(() => bindFactoryContinuation(bound(), { binding, scheduleId: 'replacement' }),
    /Recover the existing schedule/);
});

test('a due pass consumes once, blocks overlap, and settles only under its exact owner', () => {
  const started = beginFactoryContinuation(bound(), tick());
  assert.equal(started.action, 'reconcile');
  assert.equal(started.state.consumedChecks, 1);
  assert.equal(beginFactoryContinuation(started.state, { ...tick(), passId: 'other' }).action, 'blocked');
  assert.equal(settle(started.state, { passId: 'other' }).action, 'ignore');
  const finished = settle(started.state);
  assert.equal(finished.action, 'wait');
  assert.equal(finished.state.activePassId, null);
  assert.equal(beginFactoryContinuation(finished.state, tick()).action, 'ignore');
  assert.equal(beginFactoryContinuation(finished.state,
    { ...tick(), now: '2026-12-06T12:04:00Z', passId: 'pass-2' }).state.consumedChecks, 2);
});

test('foreign, stale, duplicate and early wakes cannot perform reconciliation', () => {
  const state = bound();
  for (const key of Object.keys(binding)) {
    assert.equal(beginFactoryContinuation(state,
      { ...tick(), binding: { ...binding, [key]: 'foreign' } }).action, 'ignore');
  }
  assert.equal(beginFactoryContinuation(state,
    { ...tick(), schedule: { id: 'foreign', status: 'active' } }).action, 'ignore');
  assert.equal(beginFactoryContinuation(state, { ...tick(), now }).action, 'ignore');
  for (const status of ['unknown', 'missing', 'stopped']) {
    assert.equal(beginFactoryContinuation(state,
      { ...tick(), schedule: { id: 'schedule', status } }).action, 'blocked');
  }
  assert.equal(state.consumedChecks, 0);
});

test('stop, human blockers, expiry and check exhaustion stop without releasing child slots', () => {
  for (const parentState of ['paused', 'blocked', 'stopped', 'completed']) {
    const decision = beginFactoryContinuation(bound(), { ...tick(), parentState });
    assert.equal(decision.action, 'stop');
    assert.equal(decision.state.scheduleId, 'schedule');
  }
  assert.equal(beginFactoryContinuation(bound(), { ...tick(), occupiedSlots: 0 }).action, 'stop');
  assert.equal(beginFactoryContinuation(bound(), { ...tick(), now: bound().expiresAt }).action, 'stop');
  const small = structuredClone(config);
  small.continuation.flightDeck.maximumChecks = 2;
  const state = bindFactoryContinuation(prepareFactoryContinuation(small, input()).state,
    { binding, scheduleId: 'schedule' }).state;
  const last = { ...state, consumedChecks: 1 };
  assert.equal(settle(beginFactoryContinuation(last, tick()).state).action, 'stop');
});

test('partial saved limits and changed defaults cannot become a fresh allowance', () => {
  const edited = structuredClone(config);
  edited.continuation.flightDeck.maximumChecks *= 2;
  const state = bound();
  assert.notEqual(prepared().state.maximumChecks,
    prepareFactoryContinuation(edited, input()).state.maximumChecks);
  assert.equal(beginFactoryContinuation(state, tick()).state.maximumChecks, state.maximumChecks);
  for (const field of ['maximumChecks', 'consumedChecks', 'scheduleId', 'activePassId', 'expiresAt']) {
    const partial = structuredClone(state);
    delete partial[field];
    assert.throws(() => beginFactoryContinuation(partial, tick()), /recorded|Recorded|timestamp/);
  }
  assert.throws(() => beginFactoryContinuation(
    { ...state, consumedChecks: 1, scheduleId: null }, tick()), /original schedule receipt/);
  assert.throws(() => beginFactoryContinuation(
    { ...state, activePassId: 'unaccounted-pass' }, tick()), /requires consumed checks/);
  const legacy = structuredClone(config);
  delete legacy.continuation;
  assert.throws(() => prepareFactoryContinuation(legacy, input()), /Legacy profiles/);
});

test('CLI exercises prepare/bind/begin/settle and blocks malformed recovery without tool execution', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'workloom-continuation-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'input.json');
  const run = (operation, value) => {
    writeFileSync(path, JSON.stringify(value));
    return spawnSync(process.execPath, [join(root, 'skills', 'factory', 'scripts', 'continuation.mjs'),
      operation, path], { encoding: 'utf8' });
  };
  let response = run('prepare', input());
  assert.equal(response.status, 0, response.stderr);
  response = run('bind', { state: JSON.parse(response.stdout).state, binding, scheduleId: 'schedule' });
  assert.equal(response.status, 0, response.stderr);
  response = run('begin', { state: JSON.parse(response.stdout).state, ...tick() });
  assert.equal(response.status, 0, response.stderr);
  response = run('settle', { state: JSON.parse(response.stdout).state, binding,
    scheduleId: 'schedule', passId: 'pass-1', now: due, parentState: 'active', occupiedSlots: 1 });
  assert.equal(response.status, 0, response.stderr);
  assert.equal(JSON.parse(response.stdout).action, 'wait');
  const blocked = run('begin', { state: {}, ...tick() });
  assert.equal(blocked.status, 1);
  assert.equal(JSON.parse(blocked.stderr).action, 'blocked');
});

test('skill wiring arms one original-parent checkpoint, reconciles signals and preserves native gates', () => {
  const read = (path) => readFileSync(join(root, path), 'utf8');
  const factory = read('skills/factory/SKILL.md');
  const contract = read('skills/factory/references/continuation-contract.md');
  assert.match(factory, /Before child launch, arm and read back one original-parent native/);
  assert.match(factory, /Regular subagent runs create no Factory checkpoint/);
  assert.match(contract, /one parent-owned native[\s\S]*checkpoint per batch/i);
  assert.match(contract, /progress, context-needed, permission attention, failure and terminal/);
  assert.match(contract, /before native child reads/);
  assert.match(contract, /actual endpoint and[\s\S]*owned-cleanup gates/);
  assert.match(contract, /Unknown creation is not permission for a second/);
  assert.match(contract, /not real-time completion delivery/);
  assert.match(contract, /verify[\s\S]*absence\/cancellation receipt/);
  assert.match(read('skills/factory/references/executor-contract.md'), /Do not create, rearm or[\s\S]*cancel the parent's schedule/);
});
