import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createController } from '../com.github.copilot/extensions/factory-draft-runner/adapter.mjs';
import { openJournal } from '../com.github.copilot/extensions/factory-draft-runner/journal.mjs';
import { createV2RequestAuthority, factoryCommandName } from '../com.github.copilot/extensions/factory-draft-runner/v2/controller.mjs';
import { readFactoryConfig, resolveFactoryProfile } from '../skills/factory/scripts/phase-config.mjs';
import { digest, openRecords } from '../skills/factory/scripts/session-records.mjs';
import { createOriginalParentReset, createSubagentFactory } from '../skills/factory/scripts/subagents.mjs';

const target = { host: 'github.com', repository: 'org/project' };
const baseSha = 'a'.repeat(40), proof = 'b'.repeat(64), headSha = 'c'.repeat(40);
const sessionId = 'original-session';
const config = readFactoryConfig();
const capabilities = { launch: true, message: true, observe: true, maxDepth: 2, maxConcurrent: 4,
  models: [...new Set(Object.values(config.phases).map(({ model }) => model))]
    .map((id) => ({ id, reasoningEfforts: ['low', 'medium', 'high', 'xhigh'] })) };
const args = (original = '#30', overrides) => ({ original, checkout: target, capabilities, ...overrides });
const gh = { base: 'main', baseSha, actor: 'owner', access: 'admin' };
const profile = (caps) => ({ ...resolveFactoryProfile(config, caps), profileSource: { source: 'bundled', sha256: proof } });
const cli = fileURLToPath(new URL('../skills/factory/scripts/subagents.mjs', import.meta.url));

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'workloom-subagents-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const workspace = join(root, 'session'), logs = join(root, 'home', 'logs');
  mkdirSync(workspace);
  mkdirSync(join(root, 'home'));
  let time = Date.UTC(2026, 11, 12, 12, 0);
  const reports = [];
  const setup = { workspace, sessionId, logs, now: () => time++, emit: (report) => reports.push(report),
    readTarget: () => gh, resolveProfile: (_scope, caps) => profile(caps), initializeGlobal() {} };
  return { root, workspace, logs, reports, setup, factory: createSubagentFactory(setup) };
}

function claim(f, input = args()) {
  const preview = f.factory.preflight(input);
  assert.equal(preview.status, 'ready', preview.reason);
  assert.equal(preview.route, 'subagent');
  const result = f.factory.claim({ ...input, intakeFingerprint: preview.intakeFingerprint });
  assert.equal(result.status, 'claimed', result.reason);
  return result.runId;
}

const member = (runId, issue = 30, slot = 1, generation = 1) => ({ runId, issue, slot, generation, sessionId, protocol: 1 });
function destination(f, item) {
  return { ...item, owner: sessionId, checkout: proof, headSha: baseSha, baseSha,
    worktree: join(f.root, `checkout-${item.issue}`), branch: `feat/issue-${item.issue}` };
}
function admit(f, item) {
  const input = destination(f, item);
  const prep = f.factory.prepare(input);
  assert.equal(prep.status, 'reserved', prep.reason);
  return f.factory.record({ ...input, kind: 'admit', preparation: prep.receipt });
}

function handoff(factory, item, role, owner = sessionId, extras = {}) {
  const attempt = `${role}-${extras.phaseGeneration ?? 1}`;
  const agentId = `agent-${item.issue}-${attempt}`, start = `${attempt}-start`;
  const input = { ...item, owner, attempt, phaseGeneration: 1, ...extras };
  const reserved = factory.record({ ...input, kind: 'reserved', role, headSha: extras.headSha ?? baseSha, baseSha });
  const readyArgs = { ...input, handoff: reserved.handoff, agentId };
  factory.record({ ...readyArgs, kind: 'launched', receipt: proof });
  factory.record({ ...readyArgs, kind: 'ready', receipt: proof,
    native: { agentId, model: reserved.model.id, acceptedEffort: reserved.model.effort } });
  factory.record({ ...readyArgs, kind: 'starting', start, evidence: proof });
  factory.record({ ...readyArgs, kind: 'running', start, receipt: proof });
  return { ...readyArgs, model: reserved.model.id, start };
}

const settle = (f, attempt) => f.factory.record({ ...attempt, kind: 'settled', quiescent: true, receipt: proof });
const observe = (attempt) => ({ agentId: attempt.agentId, handoff: attempt.handoff, model: attempt.model, status: 'idle' });

function nativeResetFixture(f, { duringConfirm, duringCancel, resetForm } = {}) {
  const journal = openJournal(f.workspace);
  const key = 'v2:kickoff:org/project#91:attempt-1';
  const pin = { version: 2, attempt: 1, scope: { ...target, issue: 91 },
    admission: { request: { sessionId } } };
  const runId = 'existing-native-run';
  journal.claim(`${key}:reserve`, pin);
  journal.claim(`${key}:native`, { ...pin, runId });
  let state = { runId, workflowName: 'workloom-factory-v2', status: 'running', attempt: 1, liveAgentCount: 1, canResume: false };
  const actions = [];
  const session = { sessionId, workspacePath: f.workspace, ...resetForm, workflow: {
    async listRuns() { return { runs: [state], omittedOlder: 0 }; },
    async getRun() { return state; },
    async getRunDetail() { return state; },
    async cancel(id) {
      actions.push(id);
      duringCancel?.();
      state = { ...state, status: 'cancelled', liveAgentCount: 0 };
    },
  } };
  const controller = createController({ session, journal,
    confirmReset: async () => {
      actions.push('confirmed');
      duringConfirm?.();
      return { state: 'answered', selection: 'reset' };
    } });
  return { journal, actions,
    preview: (request = '--reset') => controller({ action: 'preflight', request }, { sessionId }),
    reset: (intakeFingerprint) => controller({ action: 'dispatch', request: '--reset', intakeFingerprint }, { sessionId }),
  };
}

function interactiveStop({ origin = 'human', selection = 'stop', resultOverride, onAsk } = {}) {
  const prompts = [];
  const results = new Map();
  return { prompts, async requestHuman(input) {
    prompts.push(input);
    const requestId = `form-${prompts.length}`;
    results.set(requestId, { requestId, resultId: `answer-${prompts.length}`, origin, selection,
      sessionId: input.sessionId, fingerprint: input.fingerprint, operation: input.operation, ...resultOverride });
    await onAsk?.(input);
    return { requestId, sessionId: input.sessionId, fingerprint: input.fingerprint };
  }, readHumanResult: async ({ requestId }) => results.get(requestId) };
}
const independentlyEmpty = async () => ({ sessionId, complete: true, jobs: [], batches: [], receipt: digest('native inventory receipt') });
const resetDispatch = (intakeFingerprint) => ({ action: 'dispatch', request: '--reset', intakeFingerprint });

function blockedTail(f, request = '#30 #31 #32') {
  const item = member(claim(f, args(request)));
  admit(f, item);
  f.factory.record({ ...item, owner: sessionId, kind: 'terminal', code: 'blocked', evidence: proof });
  return item;
}

test('the original parent stops the exact explicit tail once with verified human evidence and no native provider', async (t) => {
  const f = fixture(t);
  const item = blockedTail(f);
  const ui = interactiveStop();
  const parent = createSubagentFactory({ ...f.setup, resetHost: { ...ui, readNativeOwnership: independentlyEmpty,
    retireNative: () => assert.fail('empty native inventory must never reach the native adapter') } });
  const before = parent.inspectStopSelection().revision;
  const preview = await parent.reset({ request: '--reset --dry-run' });
  assert.equal(preview.status, 'preview');
  assert.equal(preview.native.kind, 'empty');
  assert.deepEqual(preview.selection.tail.map(({ ordinal, issue, runId }) => [ordinal, issue, runId]),
    [[2, 31, item.runId], [3, 32, item.runId]]);
  assert.deepEqual(preview.selection.blockers.map(({ issue, headSha }) => [issue, headSha]), [[30, baseSha]]);
  assert.equal(ui.prompts.length, 0);
  assert.equal(parent.inspectStopSelection().revision, before);
  assert.equal((await parent.reset({ ...resetDispatch(preview.intakeFingerprint), confirmed: true })).status, 'blocked');
  const result = await parent.reset(resetDispatch(preview.intakeFingerprint));
  assert.equal(result.status, 'stopped');
  assert.equal(result.native, 'none');
  assert.equal(result.receipt.confirmation.origin, 'human');
  assert.equal(ui.prompts[0].fingerprint, preview.intakeFingerprint);
  const reader = createSubagentFactory(f.setup);
  assert.deepEqual(await reader.reset(resetDispatch(preview.intakeFingerprint)), result);
  assert.equal(ui.prompts.length, 1);
  assert.deepEqual(reader.status({ target: item.runId }).stopped, [31, 32]);
  assert.deepEqual(reader.status({ target: item.runId }).pending, []);
  assert.equal(reader.resume({ target: 'org/project#31' }).status, 'stopped');
  assert.equal(reader.status({ target: item.runId }).items[0].event.state, 'blocked');
  const recovery = reader.resume({ target: item.runId }).items[0];
  assert.equal(reader.record({ ...item, owner: sessionId, kind: 'reopen', blocker: recovery.blocker, headSha: baseSha, baseSha,
    evidence: digest('checked original blocker') }).status, 'recorded');
  assert.throws(() => reader.prepare(destination(f, member(item.runId, 31))), /next authorized issue/);
  assert.notEqual(claim({ ...f, factory: reader }, args('#31')), item.runId);
});

test('the owning SDK parent uses scoped form events without requiring the runner or workflow API', async (t) => {
  const f = fixture(t);
  const item = blockedTail(f);
  const form = sdkForm();
  const sdkParent = { sessionId, workspacePath: f.workspace, ...form.sdk,
    get workflow() { assert.fail('an independently empty native inventory must not require the workflow API'); } };
  const parentReset = createOriginalParentReset(sdkParent, independentlyEmpty);
  const preview = await parentReset({ request: '--reset --dry-run' });
  assert.equal(preview.status, 'preview');
  assert.equal(form.prompts.length, 0);
  const result = await parentReset(resetDispatch(preview.intakeFingerprint));
  assert.equal(result.status, 'stopped');
  assert.deepEqual(result.receipt.confirmation, {
    requestId: 'native-form-1', resultId: 'native-answer-1', origin: 'human', selection: 'stop',
  });
  assert.match(form.prompts[0].message, /github\.com\/org\/project#31.*ordinal 2/);
  assert.equal(form.listenerCount(), 0);
  assert.deepEqual(f.factory.status({ target: item.runId }).stopped, [31, 32]);
});

function resetLedgerSnapshot(f) {
  const files = join(f.workspace, 'files');
  return readdirSync(files).sort().map((directory) => {
    const path = join(files, directory);
    return [directory, readdirSync(path).sort().map((name) => [name, readFileSync(join(path, name), 'utf8')])];
  });
}

test('the shipped stock reset preview names missing inventory and preserves the exact blocked item and tail', async (t) => {
  const f = fixture(t);
  const item = blockedTail(f);
  const before = resetLedgerSnapshot(f);
  const statusBefore = f.factory.status({ target: item.runId });
  for (const request of ['--reset', '--reset --dry-run']) {
    const local = spawnSync(process.execPath, [cli, 'resetPreview'], {
      input: JSON.stringify({ workspace: f.workspace, sessionId, request }), encoding: 'utf8',
    });
    assert.equal(local.status, 0, local.stderr);
    const result = JSON.parse(local.stdout);
    assert.equal(result.status, 'blocked');
    assert.equal(result.missing, 'verified-native-inventory');
    assert.match(result.reason, /complete independent native inventory is unavailable/);
    assert.match(result.nextStep, /original parent session/);
    assert.deepEqual(result.selection.tail.map(({ issue }) => issue), [31, 32]);
    assert.equal(result.receipt, undefined);
    assert.equal(result.retired, undefined);
    assert.equal(result.cancellation, undefined);
    assert.deepEqual(resetLedgerSnapshot(f), before);
  }
  const reader = createSubagentFactory(f.setup);
  const unchanged = reader.status({ target: item.runId });
  assert.deepEqual(unchanged, statusBefore);
  assert.equal(unchanged.items[0].event.state, 'blocked');
  assert.deepEqual(unchanged.pending, [31, 32]);
  assert.equal(unchanged.stopped, undefined);
});

test('the SDK parent without independent native inventory does not open a confirmation form', async (t) => {
  const f = fixture(t);
  blockedTail(f);
  const form = sdkForm();
  const sdkParent = { sessionId, workspacePath: f.workspace, ...form.sdk };
  const reset = createOriginalParentReset(sdkParent, async () => ({ ...await independentlyEmpty(), sessionId: 'other' }));
  assert.equal((await reset()).missing, 'verified-native-inventory');
  assert.deepEqual(form.prompts, []);
});

test('verified inventory without a request-correlated human confirmation holds without changing records', async (t) => {
  const f = fixture(t);
  const item = blockedTail(f);
  const before = resetLedgerSnapshot(f);
  const statusBefore = f.factory.status({ target: item.runId });
  const form = sdkForm({ omitReceipt: true });
  const sdkParent = { sessionId, workspacePath: f.workspace, ...form.sdk };
  const formWithoutReceipt = createOriginalParentReset(sdkParent, independentlyEmpty);
  const noForm = createSubagentFactory({ ...f.setup, resetHost: { readNativeOwnership: independentlyEmpty } }).reset;
  for (const reset of [noForm, formWithoutReceipt]) {
    const preview = await reset();
    assert.equal(preview.status, 'preview');
    assert.equal(preview.native.kind, 'empty');
    const result = await reset(resetDispatch(preview.intakeFingerprint));
    assert.equal(result.status, 'blocked');
    assert.equal(result.missing, 'request-correlated-human-confirmation');
    assert.match(result.nextStep, /original parent session/);
    assert.equal(result.receipt, undefined);
    assert.equal(result.retired, undefined);
    assert.equal(result.cancellation, undefined);
    assert.deepEqual(resetLedgerSnapshot(f), before);
  }
  assert.equal(form.prompts.length, 1, 'Only the fixture with a form can attempt confirmation');
  assert.equal(form.listenerCount(), 0);
  assert.deepEqual(createSubagentFactory(f.setup).status({ target: item.runId }), statusBefore);
});

test('unverified inventory, unavailable human evidence, and foreign or synthetic results never stop a selection', async (t) => {
  const f = fixture(t);
  const item = blockedTail(f);
  const cases = [
    { readNativeOwnership: async () => undefined },
    { readNativeOwnership: independentlyEmpty },
    { readNativeOwnership: independentlyEmpty, ...interactiveStop({ origin: 'autopilot' }) },
    { readNativeOwnership: independentlyEmpty, ...interactiveStop({ resultOverride: { sessionId: 'foreign' } }) },
    { readNativeOwnership: independentlyEmpty, ...interactiveStop({ resultOverride: { requestId: 'old-form' } }) },
    { readNativeOwnership: independentlyEmpty, ...interactiveStop({ selection: 'hold' }) },
  ];
  for (const resetHost of cases) {
    const parent = createSubagentFactory({ ...f.setup, resetHost });
    const before = parent.inspectStopSelection().revision;
    const preview = await parent.reset();
    const result = preview.status === 'preview' ? await parent.reset(resetDispatch(preview.intakeFingerprint)) : preview;
    assert.equal(result.status, 'blocked', result.reason);
    assert.equal(parent.inspectStopSelection().revision, before);
    assert.deepEqual(parent.status({ target: item.runId }).pending, [31, 32]);
  }
  const cliAttempt = spawnSync(process.execPath, [cli, 'reset'], {
    input: JSON.stringify({ workspace: f.workspace, sessionId, confirmed: true }), encoding: 'utf8',
  });
  assert.notEqual(cliAttempt.status, 0);
});

test('an accepted native result cannot be reused for a different explicit stop', async (t) => {
  const f = fixture(t);
  blockedTail(f);
  const ui = interactiveStop({ resultOverride: { resultId: 'stale-reused-answer' } });
  const parent = createSubagentFactory({ ...f.setup, resetHost: { ...ui, readNativeOwnership: independentlyEmpty } });
  const first = await parent.reset();
  assert.equal((await parent.reset(resetDispatch(first.intakeFingerprint))).status, 'stopped');
  const next = member(claim(f, args('#41 #42')), 41);
  admit(f, next);
  f.factory.record({ ...next, owner: sessionId, kind: 'terminal', code: 'blocked', evidence: proof });
  const preview = await parent.reset();
  const before = parent.inspectStopSelection().revision;
  assert.match((await parent.reset(resetDispatch(preview.intakeFingerprint))).reason, /already belongs/);
  assert.equal(parent.inspectStopSelection().revision, before);
  assert.deepEqual(parent.status({ target: next.runId }).pending, [42]);
});

test('an original blocker reopen racing confirmation wins without stopping the tail', async (t) => {
  const f = fixture(t);
  const item = blockedTail(f);
  const { blocker } = f.factory.resume({ target: item.runId }).items[0];
  const ui = interactiveStop({ onAsk() {
    assert.equal(f.factory.record({ ...item, owner: sessionId, kind: 'reopen', blocker, headSha: baseSha, baseSha,
      evidence: digest('blocker cleared before confirmation') }).status, 'recorded');
  } });
  const parent = createSubagentFactory({ ...f.setup, resetHost: { ...ui, readNativeOwnership: independentlyEmpty } });
  const { intakeFingerprint } = await parent.reset();
  assert.equal((await parent.reset(resetDispatch(intakeFingerprint))).status, 'blocked');
  assert.equal(parent.stopReceipt(intakeFingerprint), undefined);
  assert.deepEqual(parent.status({ target: item.runId }).pending, [31, 32]);
});

test('a pending preparation is not a never-admitted stop candidate until exact no-effect settlement', async (t) => {
  const f = fixture(t);
  const runId = claim(f, args('#30 #31 --parallel --max-agents 2'));
  const first = member(runId);
  admit(f, first);
  const second = destination(f, member(runId, 31, 2));
  const reserved = f.factory.prepare(second);
  assert.equal(reserved.status, 'reserved');
  f.factory.record({ ...first, owner: sessionId, kind: 'terminal', code: 'blocked', evidence: proof });
  assert.deepEqual(f.factory.inspectStopSelection().owners, [{ runId, active: [31] }]);
  assert.throws(() => f.factory.settlePreparation({ ...second, preparation: reserved.receipt }), /without an effect/);
  assert.equal(f.factory.settlePreparation({ ...second, preparation: reserved.receipt,
    outcome: 'verified-no-effect', evidence: digest('original checkout reservation never took effect') }).status, 'settled');
  assert.deepEqual(f.factory.inspectStopSelection().tail.map(({ issue }) => issue), [31]);
  assert.throws(() => f.factory.record({ ...second, kind: 'admit', preparation: reserved.receipt }), /preparation reservation/);
});

test('the mixed compatibility adapter confirms both rosters before retiring native tracking', async (t) => {
  for (const cancellation of ['settled', 'uncertain', 'unavailable confirmation', 'missing receipt',
    'foreign receipt', 'automated receipt', 'predicted receipt']) {
    await t.test(cancellation, async (nested) => {
      const f = fixture(nested);
      const item = blockedTail(f);
      const form = sdkForm({ omitReceipt: cancellation === 'missing receipt', foreignRequest: cancellation === 'foreign receipt',
        ...(cancellation === 'automated receipt' && { actor: 'host_automation' }), predicted: cancellation === 'predicted receipt' });
      const native = nativeResetFixture(f, {
        resetForm: cancellation === 'unavailable confirmation' ? undefined : form.sdk,
        duringCancel() {
          assert.deepEqual(f.factory.status({ target: item.runId }).stopped, [31, 32]);
          if (cancellation === 'uncertain') throw new Error('native reply lost');
        },
      });
      const preview = await native.preview();
      assert.deepEqual(preview.selection.tail.map(({ issue }) => issue), [31, 32]);
      assert.deepEqual(preview.native.jobs.map(({ issue }) => issue), [91]);
      const result = await native.reset(preview.intakeFingerprint);
      if (!['settled', 'uncertain'].includes(cancellation)) {
        assert.equal(result.status, 'blocked');
        assert.deepEqual(native.actions, []);
        assert.deepEqual(f.factory.status({ target: item.runId }).pending, [31, 32]);
      } else {
        assert.equal(form.prompts.length, 1);
        assert.match(form.prompts[0].message, /Native jobs to retire: github\.com\/org\/project#91/);
        assert.match(form.prompts[0].message, /github\.com\/org\/project#31.*ordinal 2/);
        assert.equal(result.status, cancellation === 'uncertain' ? 'partial' : 'stopped');
        assert.deepEqual(native.actions, ['existing-native-run']);
        assert.deepEqual(await native.reset(preview.intakeFingerprint), result);
        assert.deepEqual(native.actions, ['existing-native-run']);
      }
      assert.equal(form.listenerCount(), 0);
    });
  }
});

function sdkForm({ actor = 'human_response', predicted, omitReceipt = false, foreignRequest = false, mode = 'interactive' } = {}) {
  const listeners = new Map(), prompts = [];
  const deliver = (type, event) => { for (const observer of listeners.get(type) ?? []) observer(event); };
  const sdk = { capabilities: { ui: { elicitation: true } }, rpc: { mode: { get: async () => mode } },
    on(type, observer) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      const active = listeners.get(type);
      active.add(observer);
      return () => active.delete(observer);
    }, ui: { async elicitation(form) {
      prompts.push(form);
      const requestId = `native-form-${prompts.length}`;
      const { message, requestedSchema } = form;
      deliver('elicitation.requested', { data: { requestId, message, requestedSchema } });
      if (!omitReceipt) deliver('human_response.recorded', { id: `native-answer-${prompts.length}`,
        data: { requestId: foreignRequest ? 'other-request' : requestId, actor, predicted,
          response: { responseKind: 'ask_user', message, requestedSchema, content: { decision: 'stop' } } } });
      return { action: 'accept', content: { decision: 'stop' } };
    } },
  };
  return { sdk, prompts, listenerCount: () => [...listeners.values()].reduce((count, observers) => count + observers.size, 0) };
}

test('ordinary intake works without a workflow host; flags, dry runs, and absent capabilities never dispatch', (t) => {
  const f = fixture(t);
  for (const original of ['#30', '30-31 --merge', '30 31 --parallel --max-agents 2 --ready', '#30 --skill-led']) {
    assert.equal(f.factory.preflight(args(original)).route, 'subagent');
  }
  for (const original of ['#30 --runner', '#30 --runner --v2', '#30 --force --merge']) {
    assert.match(f.factory.preflight(args(original)).reason, /recovery-only/);
  }
  for (const override of [{ maxDepth: 1 }, { maxConcurrent: 1 }, { message: false }, { models: [] }]) {
    const result = f.factory.preflight(args('#30', { capabilities: { ...capabilities, ...override } }));
    assert.equal(result.status, 'blocked');
  }
  const dry = args('#30 --dry-run');
  const preview = f.factory.preflight(dry);
  assert.equal(f.factory.claim({ ...dry, intakeFingerprint: preview.intakeFingerprint }).status, 'held');
  assert.deepEqual(readdirSync(f.workspace), []);
  const run = claim(f);
  assert.equal(f.factory.preflight(args('#30 --merge')).runId, run);
  const remote = { ...target, repository: 'org/other' };
  const second = claim(f, args('org/other#30', { checkout: remote }));
  assert.notEqual(second, run);
  assert.equal(f.factory.status({ target: 'org/project#30' }).runId, run);
  assert.equal(f.factory.status({ target: 'org/other#30' }).runId, second);
  // The actual command uses no SDK provider and can read persisted status in a separate process.
  const status = spawnSync(process.execPath, [cli, 'status'], {
    input: JSON.stringify({ workspace: f.workspace, sessionId, target: run }), encoding: 'utf8',
  });
  assert.equal(status.status, 0, status.stderr);
  assert.equal(JSON.parse(status.stdout).runId, run);
});

test('ordinary Factory does not admit --configure and pins model families only after a real start', (t) => {
  const f = fixture(t);
  const configured = readFactoryConfig();
  configured.phases.planning.model = { family: 'claude' };
  const advertised = { ...capabilities, models: [...capabilities.models,
    { id: 'claude-opus-5.5', family: 'claude', reasoningEfforts: ['high', 'xhigh'] }] };
  let seeds = 0;
  f.factory = createSubagentFactory({ ...f.setup, initializeGlobal() { seeds++; },
    resolveProfile: (_scope, models) => ({ ...resolveFactoryProfile(configured, models),
      profileSource: { source: 'bundled', sha256: proof } }) });
  const configure = args('--configure');
  assert.equal(f.factory.preflight(configure).selection, 'configure');
  assert.equal(f.factory.claim(configure).runId, undefined);
  const dry = args('#30 --dry-run', { capabilities: advertised });
  assert.equal(f.factory.preflight(dry).profile.phases.planning.model, 'claude-opus-5.5');
  f.factory.claim(dry);
  assert.equal(seeds, 0);
  assert.deepEqual(readdirSync(f.workspace), []);
  const input = args('#30', { capabilities: advertised });
  const runId = claim(f, input);
  assert.equal(seeds, 1);
  const item = member(runId);
  admit(f, item);
  const coordinator = handoff(f.factory, item, 'coordinator');
  const planning = handoff(f.factory, item, 'planning', coordinator.agentId, { executor: coordinator.agentId });
  assert.equal(planning.model, 'claude-opus-5.5');
  assert.equal(f.factory.claim(input).status, 'existing');
  assert.equal(seeds, 1);
});

test('a concurrent global or family change during seeding cannot claim a different profile', (t) => {
  const f = fixture(t);
  let changed = false;
  f.factory = createSubagentFactory({ ...f.setup, initializeGlobal() { changed = true; },
    resolveProfile: (_scope, caps) => ({ ...profile(caps), ...(changed && { configFingerprint: digest('new family winner') }) }) });
  const input = args();
  const preview = f.factory.preflight(input);
  assert.match(f.factory.claim({ ...input, intakeFingerprint: preview.intakeFingerprint }).reason, /profile changed/);
  assert.deepEqual(f.factory.status().runs, []);
});

test('native preflight, direct v1/v2/batch starts and the shortcut cannot create new native runs', async () => {
  const calls = [];
  const session = { sessionId, getEvents: async () => [], log: async (message) => calls.push(message),
    workflow: { start: async () => assert.fail('native workflow start') }, send: async () => assert.fail('native kickoff enqueue') };
  const journal = { read: () => undefined, keysWithPrefix: () => [] };
  const handle = createController({ session, journal, workflow: 'v1', workflowV2: 'v2',
    resolveCheckout: async () => ({ target, repoDir: 'unused' }) });
  const invocation = { sessionId };
  assert.match((await handle({ action: 'preflight', request: '--configure' }, invocation)).reason, /standalone/);
  for (const request of ['#30', '#30 --runner', '#30 --runner --v2', '#30 #31 --merge']) {
    const preview = await handle({ action: 'preflight', request }, invocation);
    assert.equal(preview.status, 'blocked');
    assert.match(preview.reason, /recovery-only/);
    assert.equal((await handle({ action: 'dispatch', request, intakeFingerprint: proof }, invocation)).status, 'blocked');
  }
  for (const action of [{ action: 'start' }, { action: 'start', engine: 'v2' }, { action: 'start', engine: 'v2', batch: true }]) {
    assert.match((await handle(action, invocation)).reason, /recovery-only/);
  }
  await createV2RequestAuthority(journal).command(session, {
    sessionId, args: '#30 --merge', commandName: factoryCommandName, command: `/${factoryCommandName} #30 --merge`,
  });
  assert.match(calls[0], /new subagent work/);
});

test('native reset holds pending, active and unreadable subagent ownership without changing either roster', async (t) => {
  const f = fixture(t);
  const native = nativeResetFixture(f);
  const empty = await native.preview('--reset --dry-run');
  assert.equal(empty.status, 'preview');
  assert.equal(f.factory.inspectNativeReset().revision, 0);
  const item = member(claim(f, args('#30 #31')));
  const pending = await native.preview('--reset --dry-run');
  assert.equal(pending.status, 'blocked');
  assert.deepEqual(pending.held[0].owners, [{ runId: item.runId, pending: [30, 31] }]);
  admit(f, item);
  const blocked = await native.reset(empty.intakeFingerprint);
  assert.equal(blocked.status, 'blocked');
  assert.deepEqual(blocked.held[0].owners, [{ runId: item.runId, active: [30], pending: [31] }]);
  const records = openRecords(f.workspace, `workloom-subagents-${item.runId}-v1`);
  writeFileSync(records.pathFor('event:000000'), '{truncated');
  assert.match((await native.preview()).reason, /ownership cannot be verified/);
  assert.deepEqual(native.actions, []);
  assert.deepEqual(native.journal.keysWithPrefix('v2:reset:'), []);
});

test('native reset refuses a subagent claim that arrives while its preview is being confirmed', async (t) => {
  const f = fixture(t);
  let runId;
  const native = nativeResetFixture(f, { duringConfirm: () => { runId = claim(f); } });
  const preview = await native.preview();
  const result = await native.reset(preview.intakeFingerprint);
  assert.equal(result.status, 'blocked');
  assert.deepEqual(result.held[0].owners, [{ runId, pending: [30] }]);
  assert.deepEqual(native.actions, ['confirmed']);
  assert.deepEqual(native.journal.keysWithPrefix('v2:reset:'), []);
  assert.equal(f.factory.status().runs[0].runId, runId);
});

test('native-only reset fences fresh claims during cancellation and releases the fence after settlement', async (t) => {
  const f = fixture(t);
  const input = args();
  const preflight = f.factory.preflight(input);
  let during;
  const native = nativeResetFixture(f, { duringCancel: () => {
    during = f.factory.claim({ ...input, intakeFingerprint: preflight.intakeFingerprint });
  } });
  const preview = await native.preview();
  const result = await native.reset(preview.intakeFingerprint);
  assert.equal(during.status, 'blocked');
  assert.match(during.reason, /native Factory reset is in progress/);
  assert.equal(result.status, 'reset');
  assert.deepEqual(result.cancellation, [{ runId: 'existing-native-run', issue: 91, status: 'cancelled' }]);
  assert.equal(f.factory.status().runs.length, 0);
  assert.ok(claim(f, input));
});

test('complete auto exhaustion permits native reset for a quiescent blocker without losing the original item', async (t) => {
  const f = fixture(t);
  const runId = claim(f, args('org/project --auto --limit 3', { selected: [30], selectionSource: proof, selectionReceipt: proof }));
  const item = member(runId);
  admit(f, item);
  f.factory.record({ ...item, owner: sessionId, kind: 'terminal', code: 'blocked', evidence: proof });
  const native = nativeResetFixture(f);
  const earlier = await native.preview();
  assert.equal(earlier.status, 'blocked');
  assert.deepEqual(earlier.held[0].owners, [{ runId, automatic: true }]);
  const closure = { ...item, owner: sessionId, selectionSource: proof, selectionReceipt: digest('complete empty Triage') };
  assert.throws(() => f.factory.closeSelection({ ...closure, outcome: 'empty', coverage: 'bounded' }), /complete exhaustion/);
  assert.throws(() => f.factory.closeSelection({ ...closure, selectionReceipt: proof, outcome: 'empty', coverage: 'complete' }),
    /new receipt/);
  const closed = spawnSync(process.execPath, [cli, 'closeSelection'], {
    input: JSON.stringify({ ...closure, workspace: f.workspace, outcome: 'empty', coverage: 'complete' }), encoding: 'utf8',
  });
  assert.equal(closed.status, 0, closed.stderr);
  assert.equal(JSON.parse(closed.stdout).status, 'closed');
  assert.throws(() => f.factory.selectNext({ ...closure, issue: 31 }), /original automatic selection/);
  const preview = await native.preview();
  assert.equal((await native.reset(preview.intakeFingerprint)).status, 'reset');
  assert.equal(f.factory.status({ target: runId }).selection, 'exhausted');
  const { blocker } = f.factory.resume({ target: runId }).items[0];
  assert.equal(f.factory.record({ ...item, owner: sessionId, kind: 'reopen', blocker, baseSha, headSha: baseSha,
    evidence: digest('original blocker cleared without a launched agent') }).status, 'recorded');
  assert.equal(f.factory.status({ target: runId }).selection, 'exhausted');
});

function quiescentRecovery(f) {
  const item = member(claim(f));
  admit(f, item);
  const coordinator = handoff(f.factory, item, 'coordinator');
  const worker = handoff(f.factory, item, 'implementation', coordinator.agentId, { executor: coordinator.agentId });
  const write = { ...worker, kind: 'intent', effect: 'source', effectId: 'original-write' };
  f.factory.record(write);
  assert.throws(() => settle(f, worker), /pending effects/);
  assert.equal(f.factory.inspectNativeReset().status, 'blocked');
  assert.equal(f.factory.resume({ target: item.runId }).items[0].status, 'held');
  f.factory.record({ ...worker, kind: 'effect-settled', effectId: write.effectId, outcome: 'verified-no-effect', receipt: proof });
  settle(f, worker);
  settle(f, coordinator);
  f.factory.record({ ...item, owner: sessionId, kind: 'terminal', code: 'blocked', evidence: proof });
  assert.equal(f.factory.inspectNativeReset().status, 'clear');
  assert.equal(f.factory.resume({ target: item.runId }).items[0].status, 'held');
  const native = observe(coordinator);
  const resume = f.factory.resume({ target: item.runId, agents: [native] }).items[0];
  assert.equal(resume.status, 'recoverable');
  return { item, coordinator, reopen: { ...item, owner: sessionId, kind: 'reopen', blocker: resume.blocker,
    headSha: resume.headSha, baseSha: resume.baseSha, evidence: digest('current eligibility and exact clean checkout'), native } };
}

test('a quiescent blocker renews only the original coordinator and cannot replay a start or write', (t) => {
  const f = fixture(t);
  const { item, coordinator, reopen } = quiescentRecovery(f);
  for (const change of [{ blocker: proof }, { headSha }, { evidence: proof }, { native: { ...reopen.native, agentId: 'wrong' } }]) {
    assert.throws(() => f.factory.record({ ...reopen, ...change }), /exact blocked item|same live/);
  }
  const result = f.factory.record(reopen);
  assert.equal(result.agentId, coordinator.agentId);
  assert.equal(result.handoff, coordinator.handoff);
  assert.throws(() => f.factory.record(reopen), /blocked item/);
  assert.throws(() => f.factory.record({ ...coordinator, kind: 'starting', evidence: reopen.evidence }), /fresh separate start/);
  const fresh = { ...coordinator, start: 'original-coordinator-continued' };
  f.factory.record({ ...fresh, kind: 'starting', evidence: reopen.evidence });
  f.factory.record({ ...fresh, kind: 'running', receipt: proof });
  const worker = handoff(f.factory, item, 'implementation', coordinator.agentId, { executor: coordinator.agentId, phaseGeneration: 2 });
  assert.throws(() => f.factory.record({ ...worker, kind: 'intent', effect: 'source', effectId: 'original-write' }), /pending/);
  assert.equal(f.factory.status({ target: item.runId }).runId, item.runId);
  assert.equal(f.factory.inspectNativeReset().status, 'blocked');
});

test('native reset and reopening the same quiescent item cannot both win the roster fence', async (t) => {
  for (const winner of ['native reset', 'same-item recovery']) {
    await t.test(winner, async (nested) => {
      const f = fixture(nested);
      const { item, reopen } = quiescentRecovery(f);
      let recovered;
      const attempt = () => { recovered = f.factory.record(reopen); };
      const native = nativeResetFixture(f, winner === 'native reset' ? { duringCancel: attempt } : { duringConfirm: attempt });
      const preview = await native.preview();
      const reset = await native.reset(preview.intakeFingerprint);
      if (winner === 'native reset') {
        assert.equal(reset.status, 'reset');
        assert.match(recovered.reason, /native Factory reset is in progress/);
        assert.equal(f.factory.status({ target: item.runId }).items[0].event.state, 'blocked');
        assert.equal(f.factory.record(reopen).status, 'recorded');
      } else {
        assert.equal(recovered.status, 'recorded');
        assert.equal(reset.status, 'blocked');
        assert.deepEqual(native.actions, ['confirmed']);
      }
    });
  }
});

test('existing native reservations and incomplete ownership never become fresh subagent claims', (t) => {
  const f = fixture(t);
  const native = openRecords(f.workspace, 'workloom-draft-runner-v1');
  native.claim('kickoff:org/project#30', { fingerprint: proof, binding: { scope: { ...target, issue: 30 } } });
  native.claim('v2:kickoff:org/project#31:attempt-1:reserve', { scope: { ...target, issue: 31 } });
  const batchId = 'e'.repeat(64);
  native.claim(`v2:batch:${batchId}`, { ...target, issues: [{ ...target, issue: 32 }] });
  assert.equal(f.factory.preflight(args('#30')).route, 'native-v1');
  assert.equal(f.factory.resume({ target: 'org/project#31' }).route, 'native-v2');
  assert.equal(f.factory.status({ target: 'org/project#32' }).batchId, batchId);
  assert.equal(f.factory.preflight(args('#33', { ownershipIncomplete: true })).status, 'blocked');
  writeFileSync(native.pathFor('kickoff:org/project#30'), '{truncated');
  assert.match(f.factory.preflight(args('#33')).reason, /incomplete/);
});

test('two competing claims cannot both win after seeing the same empty ownership snapshot', (t) => {
  const f = fixture(t);
  const input = args();
  const preview = f.factory.preflight(input);
  let winner;
  const competing = createSubagentFactory({ ...f.setup, readTarget: () => {
    winner = f.factory.claim({ ...input, intakeFingerprint: preview.intakeFingerprint });
    return gh;
  } });
  const loser = competing.claim({ ...input, intakeFingerprint: preview.intakeFingerprint });
  assert.equal(winner.status, 'claimed');
  assert.match(loser.reason, /concurrent admission/);
  assert.deepEqual(f.factory.status().runs.map(({ runId }) => runId), [winner.runId]);
});

test('exact handoffs tolerate missing display fields, not missing required ownership or a substituted model', (t) => {
  const f = fixture(t);
  const item = member(claim(f));
  admit(f, item);
  const coordinator = handoff(f.factory, item, 'coordinator');
  const slot = { ...item, owner: coordinator.agentId, attempt: 'private-plan', phaseGeneration: 1 };
  const reserve = { ...slot, kind: 'reserved', role: 'planning', executor: coordinator.agentId, headSha: baseSha, baseSha };
  assert.throws(() => f.factory.record({ ...reserve, executor: 'foreign' }), /coordinator/);
  const phase = f.factory.record(reserve);
  const packet = { ...slot, handoff: phase.handoff, agentId: 'native-planning' };
  assert.throws(() => f.factory.record(reserve), /fresh ID/);
  assert.equal(f.factory.resume({ target: item.runId, agents: [observe(coordinator)] }).items[0].status, 'held');
  f.factory.record({ ...packet, kind: 'launched', receipt: proof });
  assert.throws(() => f.factory.record({ ...packet, kind: 'ready', receipt: proof,
    native: { agentId: packet.agentId, model: 'fallback-model', acceptedEffort: 'high' } }), /substitute/);
  f.factory.record({ ...packet, kind: 'ready', receipt: proof,
    native: { agentId: packet.agentId, model: phase.model.id, acceptedEffort: phase.model.effort } });
  assert.throws(() => f.factory.record({ ...packet, kind: 'starting', start: 'one-start' }), /current owner gates/);
  f.factory.record({ ...packet, kind: 'starting', start: 'one-start', evidence: proof });
  assert.throws(() => f.factory.record({ ...packet, kind: 'starting', start: 'one-start', evidence: proof }), /separate start/);
  assert.equal(f.factory.resume({ target: item.runId }).items[0].status, 'held');
  const running = { ...packet, start: 'one-start' };
  f.factory.record({ ...running, kind: 'running', receipt: proof });
  assert.equal(f.factory.record({ ...running, kind: 'progress', observation: 'first-wait', code: 'waiting' }).event.state, 'waiting');
  assert.equal(f.factory.resume({ target: item.runId, agents: [observe(coordinator),
    observe({ ...running, model: phase.model.id })] }).items[0].status, 'reconciled');
  assert.equal(createSubagentFactory({ ...f.setup, resolveProfile: () => assert.fail('resume must keep the original profile') })
    .status({ target: item.runId }).status, 'found');
});

test('the verified draft retains one writer, a recoverable log, and sanitized progress', (t) => {
  const f = fixture(t);
  const item = member(claim(f, args('#30 #31 --parallel --max-agents 2')));
  admit(f, item);
  assert.throws(() => admit(f, member(item.runId, 31)), /slot is still occupied/);
  admit(f, member(item.runId, 31, 2));
  const coordinator = handoff(f.factory, item, 'coordinator');
  for (const role of ['planning', 'review', 'proof', 'delivery']) {
    const attempt = handoff(f.factory, item, role, coordinator.agentId, { executor: coordinator.agentId });
    const event = f.factory.record({ ...attempt, kind: 'progress', observation: 'waiting-1', code: 'waiting',
      message: 'private\\path', links: { proof: 'https://other.invalid/token' } }).event;
    assert.equal(event.usage.coverage, 'unavailable');
    assert.equal(event.model.id, config.phases[role].model);
    if (role === 'delivery') assert.throws(() => f.factory.record({ ...attempt, kind: 'intent', effect: 'merge', effectId: 'not-authorized' }), /endpoint/);
    settle(f, attempt);
  }
  const implement = handoff(f.factory, item, 'implementation', coordinator.agentId, { executor: coordinator.agentId });
  f.factory.record({ ...implement, kind: 'intent', effect: 'pull-request', effectId: 'publish' });
  assert.equal(f.factory.resume({ target: item.runId }).items[0].status, 'held');
  assert.throws(() => settle(f, implement), /pending effects/);
  const pr = 'https://github.com/org/project/pull/42';
  f.factory.record({ ...implement, kind: 'effect-settled', effectId: 'publish', outcome: 'verified', receipt: proof,
    pr: 42, headSha, baseSha, links: { pr, review: 'https://github.com/user/private/pull/42#issuecomment-1' } });
  assert.throws(() => f.factory.record({ ...implement, kind: 'intent', effect: 'pull-request', effectId: 'publish' }), /pending/);
  const before = f.factory.record({ ...implement, kind: 'progress', observation: 'validation-1', code: 'validation-pending',
    usage: { state: 'measured', scope: 'phase', source: 'copilot-native', asOf: 1, coverage: 'partial', nanoAiu: 0 } });
  const log = join(f.logs, before.logging.fileName);
  appendFileSync(log, '{"unexpected":"foreign tail"}');
  const result = settle(f, implement);
  assert.equal(result.logging.status, 'unavailable');
  assert.equal(result.event.state, 'settled');
  assert.equal(before.event.usage.aic, 0);
  assert.ok(!f.reports.join('\n').includes('private'));
  settle(f, coordinator);
  const terminal = f.factory.record({ ...item, owner: sessionId, kind: 'terminal', code: 'draft', evidence: proof });
  assert.equal(terminal.event.links.pr, pr);
  assert.equal(f.factory.status({ target: 'org/project#30' }).items[0].event.state, 'draft');
});

test('a current validation blocker stays actionable through settlement, terminal status, and JSONL', (t) => {
  const f = fixture(t);
  const item = member(claim(f));
  admit(f, item);
  const coordinator = handoff(f.factory, item, 'coordinator');
  const worker = handoff(f.factory, item, 'implementation', coordinator.agentId, { executor: coordinator.agentId });
  const privateOutput = 'private-content-must-not-leak';
  const live = f.factory.record({ ...worker, kind: 'progress', observation: 'validation-failure', code: 'validation-failed',
    prerequisite: 'validation', detail: privateOutput, next: privateOutput, terminalOutput: privateOutput });
  const waiting = f.factory.record({ ...worker, kind: 'progress', observation: 'waiting-for-evidence', code: 'waiting' });
  assert.equal(waiting.event.state, 'waiting');
  assert.equal(waiting.event.next, live.event.next);
  settle(f, worker);
  const settled = settle(f, coordinator);
  const terminal = f.factory.record({ ...item, owner: sessionId, kind: 'terminal', code: 'blocked', evidence: proof });
  assert.equal(terminal.event.prerequisite, 'validation');
  assert.equal(terminal.event.state, 'blocked');
  assert.equal(terminal.event.detail, live.event.detail);
  assert.equal(terminal.event.next, live.event.next);
  assert.equal(terminal.event.blocker.attempt, worker.attempt);
  assert.equal(settled.event.state, 'settled');
  assert.equal(settled.event.prerequisite, 'validation');
  assert.match(terminal.report, /Reconcile the failed check with the owning skill/);
  const recovered = createSubagentFactory(f.setup).status({ target: item.runId }).items[0];
  assert.deepEqual(recovered.event, terminal.event);
  assert.equal(recovered.report, terminal.report);
  const log = readFileSync(join(f.logs, terminal.logging.fileName), 'utf8');
  assert.deepEqual(JSON.parse(log.trimEnd().split('\n').at(-1)), terminal.event);
  assert.ok(!log.includes(privateOutput) && !f.reports.join('\n').includes(privateOutput));
});

test('only verified, relevant resolution retires a blocker', async (t) => {
  for (const supersededBy of ['new candidate', 'verified resolution', 'bare resumed', 'unrelated review']) {
    await t.test(supersededBy, (nested) => {
      const f = fixture(nested);
      const item = member(claim(f));
      admit(f, item);
      const coordinator = handoff(f.factory, item, 'coordinator');
      const caller = { executor: coordinator.agentId };
      const worker = handoff(f.factory, item, 'implementation', coordinator.agentId, caller);
      const observed = f.factory.record({ ...worker, kind: 'progress', observation: 'old-failure',
        code: 'validation-failed', prerequisite: 'validation' });
      if (supersededBy === 'new candidate') {
        f.factory.record({ ...worker, kind: 'intent', effect: 'source', effectId: 'updated-candidate' });
        f.factory.record({ ...worker, kind: 'effect-settled', effectId: 'updated-candidate', outcome: 'verified',
          receipt: proof, headSha, baseSha });
      } else if (supersededBy === 'verified resolution') {
        const resolution = { ...worker, kind: 'blocker-resolved', prerequisite: 'validation',
          code: 'validation-failed',
          blockerRevision: observed.event.blocker.resolution.revision, blockerSubject: observed.event.blocker.resolution.subject,
          headSha: baseSha, baseSha,
          outcome: 'verified', receipt: digest('verified passing check for the original failure') };
        assert.throws(() => f.factory.record({ ...resolution, headSha }), /exact blocker observation/);
        f.factory.record(resolution);
      } else if (supersededBy === 'bare resumed') {
        f.factory.record({ ...worker, kind: 'progress', observation: 'fixed-failure', code: 'resumed' });
      }
      settle(f, worker);
      if (supersededBy === 'unrelated review') {
        const next = handoff(f.factory, item, 'review', coordinator.agentId, caller);
        settle(f, next);
      }
      settle(f, coordinator);
      const end = f.factory.record({ ...item, owner: sessionId, kind: 'terminal', code: 'blocked', evidence: proof });
      if (['bare resumed', 'unrelated review'].includes(supersededBy)) {
        assert.equal(end.event.blocker.attempt, worker.attempt);
        assert.equal(end.event.prerequisite, 'validation');
        assert.equal(end.event.detail, observed.event.detail);
      } else {
        assert.equal(end.event.blocker, undefined);
        assert.equal(end.event.prerequisite, undefined);
        assert.equal(end.event.detail, 'Feature held');
      }
    });
  }
});

test('settling an exact effect reveals the earlier unrelated capability blocker', (t) => {
  const f = fixture(t);
  const item = member(claim(f));
  admit(f, item);
  const coordinator = handoff(f.factory, item, 'coordinator');
  const worker = handoff(f.factory, item, 'implementation', coordinator.agentId, { executor: coordinator.agentId });
  f.factory.record({ ...worker, kind: 'progress', observation: 'host-capability', code: 'capability-unavailable',
    prerequisite: 'nesting' });
  f.factory.record({ ...worker, kind: 'intent', effect: 'source', effectId: 'earlier-write' });
  const unknown = f.factory.record({ ...worker, kind: 'progress', observation: 'uncertain-source', code: 'effect-unknown',
    prerequisite: 'writer' });
  assert.equal(unknown.event.prerequisite, 'writer');
  assert.throws(() => f.factory.record({ ...worker, kind: 'effect-settled', effectId: 'unrelated-write',
    outcome: 'verified-no-effect', receipt: proof }), /exact previous effect/);
  const settled = f.factory.record({ ...worker, kind: 'effect-settled', effectId: 'earlier-write',
    outcome: 'verified-no-effect', receipt: proof });
  assert.equal(settled.event.state, 'running');
  assert.equal(settled.event.blocker.code, 'capability-unavailable');
  assert.equal(settled.event.prerequisite, 'nesting');
  const recovered = createSubagentFactory(f.setup);
  assert.deepEqual(recovered.status({ target: item.runId }).items[0].event, settled.event);
  recovered.record({ ...worker, kind: 'intent', effect: 'source', effectId: 'refreshed-candidate' });
  recovered.record({ ...worker, kind: 'effect-settled', effectId: 'refreshed-candidate', outcome: 'verified', receipt: proof,
    headSha, baseSha });
  const { revision, subject } = recovered.status({ target: item.runId }).items[0].event.blocker.resolution;
  const resolution = { ...worker, kind: 'blocker-resolved', code: 'capability-unavailable', prerequisite: 'nesting',
    blockerRevision: revision, blockerSubject: subject, headSha, baseSha, outcome: 'verified', receipt: digest('host recovery') };
  assert.throws(() => recovered.record({ ...resolution, blockerSubject: digest('foreign subject') }), /exact blocker observation/);
  assert.equal(recovered.record(resolution).event.blocker, undefined);
});

test('versionless and version 1 terminal events keep their original JSONL prefix when reopened', async (t) => {
  for (const blockerProjection of [undefined, 1]) await t.test(String(blockerProjection), (nested) => {
  const f = fixture(nested);
  const item = member(claim(f));
  admit(f, item);
  const coordinator = handoff(f.factory, item, 'coordinator');
  f.factory.record({ ...coordinator, kind: 'progress', observation: 'legacy-failure', code: 'validation-failed',
    prerequisite: 'validation' });
  const settled = settle(f, coordinator);
  const records = openRecords(f.workspace, `workloom-subagents-${item.runId}-v1`);
  const recordId = `event:${String(records.keysWithPrefix('event:').length).padStart(6, '0')}`;
  assert.ok(records.claimAtomic(recordId, { ...item, owner: sessionId, kind: 'terminal', code: 'blocked', evidence: proof,
    at: f.setup.now(), ...(blockerProjection && { blockerProjection }) }));
  const old = createSubagentFactory(f.setup);
  const previous = old.status({ target: item.runId }).items[0].event;
  assert.equal(previous.detail, blockerProjection ? 'Required validation did not pass' : 'Feature held');
  assert.equal(previous.blocker?.attempt, blockerProjection ? coordinator.attempt : undefined);
  const log = join(f.logs, settled.logging.fileName);
  appendFileSync(log, `${JSON.stringify(previous)}\n`);
  const originalPrefix = readFileSync(log, 'utf8');
  const native = observe(coordinator);
  const { blocker } = old.resume({ target: item.runId, agents: [native] }).items[0];
  const resumed = old.record({ ...item, owner: sessionId, kind: 'reopen', blocker, baseSha, headSha: baseSha, native,
    evidence: digest('verified resolution of the original blocker') });
  assert.equal(resumed.logging.status, 'written');
  const after = readFileSync(log, 'utf8');
  assert.ok(after.startsWith(originalPrefix));
  assert.equal(JSON.parse(after.trimEnd().split('\n').at(-1)).state, 'resumed');
  });
});

test('both projection v2 draft encodings replay without changing the existing log', async (t) => {
  for (const withSubject of [false, true]) await t.test(withSubject ? 'opaque subject' : 'observation ID', (nested) => {
  const f = fixture(nested);
  const item = member(claim(f));
  admit(f, item);
  const coordinator = handoff(f.factory, item, 'coordinator');
  const wait = f.factory.record({ ...coordinator, kind: 'progress', observation: 'before', code: 'waiting' });
  const log = join(f.logs, wait.logging.fileName);
  const records = openRecords(f.workspace, `workloom-subagents-${item.runId}-v1`);
  function legacy(action, alternate = false) {
    const revision = records.keysWithPrefix('event:').length;
    assert.ok(records.claimAtomic(`event:${String(revision).padStart(6, '0')}`,
      { ...coordinator, ...action, blockerProjection: 2, at: f.setup.now() }));
    const { event } = createSubagentFactory(f.setup).status({ target: item.runId }).items[0];
    const subject = digest([item.runId, item.issue, item.slot, item.generation, coordinator.attempt, action.observation, revision]);
    const logged = alternate ? { ...event, blocker: { ...event.blocker, resolution: { revision, subject } } } : event;
    appendFileSync(log, `${JSON.stringify(logged)}\n`);
    return { revision, event, subject };
  }
  const { revision, event, subject } = legacy({ kind: 'progress', observation: 'old-format', code: 'validation-failed',
    prerequisite: 'validation' }, withSubject);
  assert.deepEqual(event.blocker, { code: 'validation-failed', phase: 'coordinator', attempt: coordinator.attempt });
  const resolved = legacy({ kind: 'blocker-resolved', ...(withSubject ? { blockerSubject: subject } : { observation: 'old-format' }),
    code: 'validation-failed',
    blockerRevision: revision, prerequisite: 'validation', headSha: baseSha, baseSha, outcome: 'verified', receipt: proof });
  assert.equal(resolved.event.blocker, undefined);
  const prefix = readFileSync(log, 'utf8');
  const next = createSubagentFactory(f.setup).record({ ...coordinator, kind: 'progress', observation: 'after', code: 'waiting' });
  assert.equal(next.logging.status, 'written');
  assert.ok(readFileSync(log, 'utf8').startsWith(prefix));
  });
});

test('verified torn JSONL data is repaired without replaying progress or adding cumulative usage twice', (t) => {
  const f = fixture(t);
  const item = member(claim(f));
  admit(f, item);
  const coordinator = handoff(f.factory, item, 'coordinator');
  const meter = { state: 'measured', scope: 'feature', source: 'copilot-native', asOf: 1, coverage: 'partial', nanoAiu: 1e9 };
  const checkIn = { ...coordinator, kind: 'progress', observation: 'wait-1', code: 'waiting', usage: meter };
  const first = f.factory.record(checkIn);
  const path = join(f.logs, first.logging.fileName);
  const bytes = readFileSync(path);
  writeFileSync(path, bytes.subarray(0, bytes.length - 4));
  const reopened = createSubagentFactory(f.setup);
  reopened.status({ target: item.runId });
  assert.equal(reopened.record(checkIn).status, 'observed');
  assert.throws(() => reopened.record({ ...checkIn, code: 'revising' }), /Conflicting observation/);
  const second = reopened.record({ ...checkIn, observation: 'revision-1', code: 'revising' });
  assert.equal(second.logging.status, 'written');
  const events = readFileSync(path, 'utf8').trimEnd().split('\n').map((line) => JSON.parse(line));
  assert.equal(new Set(events.map(({ eventId }) => eventId)).size, events.length);
  assert.equal(events.at(-1).usage.aic, 1);
  assert.ok(events.every(({ issue, runId }) => issue === 30 && runId === item.runId));
});

test('automatic selection rereads the same bounded source after each verified slot settlement', (t) => {
  const f = fixture(t);
  const runId = claim(f, args('org/project --auto --limit 2', { selected: [30], selectionSource: proof, selectionReceipt: proof }));
  const item = member(runId);
  const next = { ...item, owner: sessionId, issue: 31, selectionSource: proof, selectionReceipt: 'c'.repeat(64) };
  assert.throws(() => f.factory.selectNext(next), /capacity/);
  admit(f, item);
  assert.throws(() => f.factory.selectNext(next), /capacity/);
  assert.throws(() => f.factory.selectNext({ ...next, selectionSource: digest('foreign source') }), /original/);
  const coordinator = handoff(f.factory, item, 'coordinator');
  const worker = { executor: coordinator.agentId };
  const build = handoff(f.factory, item, 'implementation', coordinator.agentId, worker);
  f.factory.record({ ...build, kind: 'intent', effect: 'pull-request', effectId: 'draft-first' });
  f.factory.record({ ...build, kind: 'effect-settled', effectId: 'draft-first', outcome: 'verified', receipt: proof,
    pr: 43, links: { pr: 'https://github.com/org/project/pull/43' } });
  settle(f, build);
  const deliver = handoff(f.factory, item, 'delivery', coordinator.agentId, worker);
  const turn = { ...item, owner: sessionId, turn: 'one-merge-turn', executor: coordinator.agentId, headSha: baseSha, baseSha,
    pr: 43, evidence: proof };
  const queue = { ...deliver, kind: 'intent', effect: 'queue', effectId: 'queue-first', turn: turn.turn };
  assert.throws(() => f.factory.record(queue), /endpoint/);
  f.factory.record({ ...turn, kind: 'grant-merge' });
  f.factory.record(queue);
  f.factory.record({ ...deliver, kind: 'effect-settled', effectId: queue.effectId, outcome: 'verified', receipt: proof });
  settle(f, deliver);
  settle(f, coordinator);
  const end = { ...item, owner: sessionId, kind: 'terminal', code: 'merged', evidence: proof };
  assert.throws(() => f.factory.record(end), /selected endpoint/);
  assert.throws(() => f.factory.record({ ...turn, kind: 'release-merge', quiescent: true }), /Reconcile queue/);
  f.factory.record({ ...turn, kind: 'release-merge', quiescent: true, outcome: 'verified' });
  f.factory.record(end);
  assert.throws(() => f.factory.selectNext({ ...next, selectionReceipt: proof }), /already used/);
  assert.deepEqual(f.factory.status({ target: runId }).pending, []);
  assert.equal(f.factory.selectNext(next).status, 'claimed');
  assert.equal(admit(f, member(runId, 31, 1, 2)).event.issue, 31);
  assert.throws(() => f.factory.selectNext({ ...next, issue: 32 }), /finite limit/);
});
