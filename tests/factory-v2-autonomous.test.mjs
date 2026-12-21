import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test, { describe } from 'node:test';
import { fileURLToPath } from 'node:url';

import { createController, defineDraftWorkflow } from '../com.github.copilot/extensions/factory-draft-runner/adapter.mjs';
import { digest, openJournal } from '../com.github.copilot/extensions/factory-draft-runner/journal.mjs';
import { ownerContext } from '../com.github.copilot/extensions/factory-draft-runner/owner-context.mjs';
import { checkFreshV2Admission, createV2RequestAuthority, factoryCommandName, guardV2Delivery, handleV2Action, observeV2Request, v2IssueKey }
  from '../com.github.copilot/extensions/factory-draft-runner/v2/controller.mjs';
import { issueAcceptance } from '../com.github.copilot/extensions/factory-draft-runner/v2/evidence.mjs';
import { createFeedbackLedger } from '../com.github.copilot/extensions/factory-draft-runner/v2/feedback.mjs';
import { integrationScope } from '../com.github.copilot/extensions/factory-draft-runner/v2/base-integration.mjs';
import { batchForMember, checkBatchPrerequisites, issueIdentity } from '../com.github.copilot/extensions/factory-draft-runner/v2/batch.mjs';
import { checkoutFingerprint } from '../com.github.copilot/extensions/factory-draft-runner/v2/decision.mjs';
import { fenceResetBatch, fenceResetRun, resetRunFence, resetRunRetired } from '../com.github.copilot/extensions/factory-draft-runner/v2/reset-fence.mjs';
import { deliveryLedger } from '../com.github.copilot/extensions/factory-draft-runner/v2/evidence.mjs';
import { createReality, defaultExec, publicationReadExhausted } from '../com.github.copilot/extensions/factory-draft-runner/v2/reality.mjs';
import { verifyRecoveryEffects } from '../com.github.copilot/extensions/factory-draft-runner/v2/recovery.mjs';
import { conflictObservationHold, conflictUnexpectedFiles, IntegrationTargetChanged } from '../com.github.copilot/extensions/factory-draft-runner/v2/base-integration.mjs';
import { byteHash, readItemEvidence, reviewLimits } from '../com.github.copilot/extensions/factory-draft-runner/v2/evidence.mjs';
import { inspectClassifications, inspectionKey, inspectionRequest, repairableReviewSubset } from '../com.github.copilot/extensions/factory-draft-runner/v2/correction-inspection.mjs';
import { correctionAdmission } from '../skills/factory/scripts/correction-admission.mjs';
import { candidateIndex, candidatePageId, candidateStageBinding, candidateStageWriter, writeCandidateIndex, writeCandidateOutcome }
  from '../com.github.copilot/extensions/factory-draft-runner/v2/candidate-store.mjs';
import { defineAutonomousWorkflow as currentWorkflow, workflowV2Name } from '../com.github.copilot/extensions/factory-draft-runner/v2/workflow.mjs';
import { createV2Reporter } from '../com.github.copilot/extensions/factory-draft-runner/v2/progress.mjs';
import { createV2Usage } from '../com.github.copilot/extensions/factory-draft-runner/v2/usage.mjs';
import { PlanHold } from '../com.github.copilot/extensions/factory-draft-runner/v2/plan.mjs';
import { clipTail, sanitizeText, sourceWorkerDiagnostic } from '../com.github.copilot/extensions/factory-draft-runner/v2/sanitize.mjs';
import { publicReviewPaths, publicReviewVersion } from '../com.github.copilot/extensions/factory-draft-runner/v2/review-publication.mjs';
import manifest from '../com.github.copilot/extensions/factory-draft-runner/extension.json' with { type: 'json' };

const BASE_SHA = '1111111111111111111111111111111111111111';
const BASE_SHA_2 = '2222222222222222222222222222222222222222';
const HEAD_SHA_1 = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const HEAD_SHA_2 = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const MERGE_SHA = 'cccccccccccccccccccccccccccccccccccccccc';
const INPUT_SHA = 'dddddddddddddddddddddddddddddddddddddddd';
const PUBLIC_ROOT = 'https://github.com/octo/demo';
const ENTERPRISE_ROOT = 'https://git.example.test/octo/demo';
const FORK_ROOT = 'https://git.example.test/Outside/demo-fork';
const commitLink = (root, sha) => `[\`${sha.slice(0, 7)}\`](${root}/commit/${sha})`;
const resolveFindings = (prompt, lens) => [...prompt.matchAll(/^- \[([a-f0-9]{16})\] ([\w-]+):/gm)]
  .filter(([, , owner]) => owner === lens)
  .map(([, id]) => ({ id, status: 'verified-resolved', evidence: 'Repeated the independent reproduction on this exact revision.' }));
// Retain the pre-upgrade fixture producer so historical receipts are tested under their original format.

function memoryJournal(entries = new Map()) {
  return {
    read: (key) => entries.get(key),
    keysWithPrefix: (prefix) => [...entries.keys()].filter((key) => key.startsWith(prefix)),
    scanEntries: (matches) => ({ entries: [...entries].filter(([key]) => matches(key))
      .map(([key, value]) => ({ key, value })), incomplete: false }),
    claim(key, value) {
      if (entries.has(key)) return false;
      entries.set(key, structuredClone(value));
      return true;
    },
    claimAtomic(key, value) { return this.claim(key, value); },
  };
}

function historicalConfirmation(journal, session, id, invocation) {
  const request = { id, invocation, sessionId: session.sessionId, action: 'start', source: 'native-confirmation' };
  assert(journal.claim(`v2:confirmation:${digest([request.sessionId, id])}`, { version: 1 }));
  return async () => request;
}

function defineAutonomousWorkflow(options) {
  return currentWorkflow({ journal: memoryJournal(), legacyCandidateProtocol: true, authorizeDelivery: async ({ ctx }) => {
    if (ctx.args.scope.endpoint === 'merge' && ctx.args.scope.mergeConsent !== '--runner --merge') {
      throw new Error('Merge requires explicit --runner --merge consent from the user.');
    }

    return { login: 'alice', id: 17 };
  }, ...options });
}

test('#201 unrelated status questions do not revoke verified merge consent', async () => {
  const scope = makeScope({ endpoint: 'merge' });
  const events = [{ id: 'original', type: 'skill.invoked', timestamp: new Date().toISOString(), data: {
    trigger: 'user-invoked', name: 'factory', pluginName: 'workloom',
    arguments: 'octo/demo#42 --runner --v2 --merge',
  } }];
  const session = { sessionId: 'test-owner', getEvents: async () => events };
  const options = { session, scope, action: 'start', invocation: { sessionId: session.sessionId } };
  const original = await observeV2Request(options);
  events.push({ type: 'user.message', data: { content: 'What is the current phase?' } });
  events.push({ type: 'user.message', data: { content: 'Stop the regression from coming back.' } });
  events.push({ type: 'skill.invoked', id: 'status', data: {
    ...events[0].data, arguments: 'octo/demo#42 --runner --v2 --status',
  } });
  assert.deepEqual(await observeV2Request({ ...options, original }), original);
  events.push({ type: 'skill.invoked', id: 'continue', data: {
    ...events[0].data, arguments: '#42 --continue',
  } });
  const { arguments: _omitted, ...argumentless } = events[0].data;
  events.push({ type: 'skill.invoked', id: 'argumentless-continue', data: argumentless },
    { type: 'user.message', data: { content: '/workloom:factory octo/demo#42 --continue' } });
  assert.deepEqual(await observeV2Request({ ...options, original }), original);
  events.push({ type: 'skill.invoked', id: 'other-continue', data: { ...events[0].data, arguments: 'octo/other#42 --continue' } });
  await assert.rejects(observeV2Request({ ...options, original }), /stopped, replaced/);
  events.pop();
  events.push({ type: 'user.message', data: { content: 'Do not merge' } });
  await assert.rejects(observeV2Request({ ...options, original }), /stopped, replaced/);
});

test('#249 standalone --continue resumes an exact existing issue and reports active or completed runs', async () => {
  const journal = memoryJournal();
  const scope = makeScope({ endpoint: 'merge' });
  const run = { runId: 'standalone', status: 'paused', attempt: 1, revision: 1,
    workflowName: workflowV2Name, canResume: true, liveAgentCount: 0 };
  const sessionId = 'continue-owner';
  const admission = { attempt: 1, request: { sessionId, id: 'original' }, actor: { id: 17, login: 'alice' } };
  const key = v2IssueKey(scope);
  assert(journal.claim(`${key}:attempt-1:reserve`, { scope, admission, attempt: 1 }));
  assert(journal.claim(`${key}:attempt-1:native`, { scope, admission, attempt: 1, runId: run.runId }));
  const resumes = [];
  const session = { sessionId, getEvents: async () => [], rpc: { mode: { get: async () => 'interactive' } },
    workflow: {
      async getRun(id) { assert.equal(id, run.runId); return run; },
      async getRunDetail(id) { assert.equal(id, run.runId); return run; },
      async resume(id) { resumes.push(id); Object.assign(run, { status: 'running', attempt: 2, revision: 2 }); return run; },
      async start() { assert.fail('The alias cannot start an issue'); },
    } };
  const controller = createController({ session, journal,
    v2RequestObserver: async ({ original }) => original, v2RealityFactory: makeFakeReality().realityFactory,
    resolveCheckout: async () => ({ target: { repository: 'octo/demo', host: 'github.com' } }) });
  const call = (continuationTarget, extra = {}) => controller({ action: 'resume', continuationTarget, ...extra }, { sessionId });
  const first = await call('42');
  assert.equal(first.nativeStatus, 'running');
  assert.equal(first.endpoint, 'merge');
  assert.equal((await call('octo/demo#42')).runId, run.runId);
  run.status = 'completed';
  assert.equal((await call(`${PUBLIC_ROOT}/issues/42`)).nativeStatus, 'completed');
  assert.equal((await call('octo/demo#99')).status, 'not-found');
  await assert.rejects(call('octo/demo#42', { requestId: 'a'.repeat(64) }), /only one existing issue/);
  assert(journal.claim('kickoff:octo/demo#42', { binding: { scope } }));
  await assert.rejects(call('#42'), /Both v1 and v2/);
  assert.deepEqual(resumes, ['standalone']);
});

function consentFixture({ includeSkill = true, full = false, elicitation = true } = {}) {
  const invocationText = 'octo/demo#42 --runner --v2 --merge';
  const scope = makeScope({ endpoint: 'merge', mergeConsent: '--runner --merge' });
  const journal = memoryJournal();
  const events = [
    { id: 'history-anchor', type: 'session.start' },
    ...(includeSkill ? [{
      id: 'original-skill', type: 'skill.invoked', data: { name: 'factory', pluginName: 'workloom', trigger: 'user-invoked',
        ...(full && { arguments: invocationText }) },
    }, { id: 'exact-command', parentId: 'original-skill', type: 'user.message', timestamp: '2026-12-12T10:15:00Z',
      data: { content: `/workloom:factory ${invocationText}` } }] : []),
  ];
  const forms = [], sent = [];
  let launches = 0;
  const session = {
    sessionId: 'session-233', getEvents: async () => events,
    rpc: { mode: { get: async () => 'interactive' } },
    capabilities: { ui: { elicitation } },
    ui: { async elicitation(form) {
      forms.push(form);
      return { action: 'accept', content: { decision: 'merge' } };
    } },
    async send(prompt) { sent.push(prompt); return 'native-message'; },
    workflow: {
      async start() { launches++; return this.getRun('run-233'); },
      async getRun(runId) { return { runId, status: 'running' }; },
    },
  };
  const owner = { sessionId: session.sessionId };
  const create = () => createV2RequestAuthority(journal, { now: () => Date.parse('2026-12-12T10:15:01Z') });
  const authority = create();
  const args = { scope, action: 'start', engine: 'v2' };
  const start = (overrides = {}) => handleV2Action({ session, journal, args, invocation: owner,
    observeRequest: authority.observe, verifyActor: async () => ({ id: 17, login: scope.actor }), ...overrides });
  const command = () => authority.command(session, { command: `/${factoryCommandName} ${invocationText}`,
    commandName: factoryCommandName, sessionId: session.sessionId, args: invocationText });
  return { authority, create, args, journal, events, forms, invocationText, owner, sent, session,
    scope, start, command, get launches() { return launches; } };
}

test('#370 direct skill events with or without persisted arguments never elicit consent', async (t) => {
  for (const route of ['full', 'skill then message', 'message then skill']) await t.test(route, async () => {
    const fixture = consentFixture({ full: route === 'full', elicitation: false });
    if (route === 'message then skill') {
      const [, skill, command] = fixture.events;
      command.parentId = 'history-anchor';
      skill.parentId = command.id;
      fixture.events.splice(1, 2, command, skill);
    }
    const run = await fixture.start();
    assert.equal(run.runId, 'run-233');
    assert.equal(fixture.launches, 1);
    assert.equal(fixture.forms.length, 0);
    const { admission: { request } } = fixture.journal.read(`${v2IssueKey(fixture.scope)}:attempt-1:native`);
    const verify = { session: fixture.session, scope: fixture.scope, action: 'start', original: request };
    fixture.events.push({ id: 'phase-question', type: 'user.message', data: { content: 'What is the current phase?' } });
    assert.deepEqual(await fixture.authority.observe(verify), request);
    if (route === 'skill then message') {
      fixture.session.rpc.eventLog = { async read({ direction, cursor }) {
        assert.equal(direction, 'backward');
        return cursor ? { events: fixture.events.slice(0, 2), hasMore: false }
          : { events: fixture.events.slice(2), cursor: 'older', hasMore: true };
      } };
      fixture.session.getEvents = async () => assert.fail('Recovery must use the pinned host event log');
    }
    assert.deepEqual(await fixture.create().observe(verify), request);
    if (route !== 'full') await assert.rejects(fixture.authority.observe({ ...verify,
      scope: { ...fixture.scope, branch: 'other' } }), /original Factory request/);
    fixture.events.push({ id: 'stop', type: 'user.message', data: { content: 'Do not merge' } });
    await assert.rejects(fixture.authority.observe(verify), /stopped, replaced/);
  });
});

test('#370 fresh admission requires current host evidence for complete skill arguments', async (t) => {
  const laterTurn = { id: 'later-turn', type: 'user.message', data: { content: 'What is the current phase?' } };
  for (const duringAdmission of [false, true]) await t.test(duringAdmission ? 'during actor lookup' : 'before dispatch', async () => {
    const stale = consentFixture({ full: true, elicitation: false });
    const reserve = `${v2IssueKey(stale.scope)}:attempt-1:reserve`;
    if (!duringAdmission) stale.events.push(laterTurn);
    const result = await stale.start(duringAdmission ? { async verifyActor() {
      await Promise.resolve();
      stale.events.push(laterTurn);
      return { id: 17, login: stale.scope.actor };
    } } : {}).then((run) => run.runId, (error) => error.message);
    assert.deepEqual({ reserved: Boolean(stale.journal.read(reserve)), launches: stale.launches },
      { reserved: false, launches: 0 });
    assert.match(result, /original Factory request|no longer verifiably current/i);
    assert.equal(stale.forms.length, 0);
  });
  for (const scenario of ['no linked command', 'unlinked recent command', 'mismatched linked command',
    'timestamp-free command', 'invalid skill timestamp', 'future skill timestamp', 'old skill timestamp',
    'skill timestamp only', 'linked command timestamp only', 'skill and command timestamps',
    'command before skill', 'timestamp-free command with current skill']) {
    await t.test(scenario, async () => {
      const fixture = consentFixture({ full: true, elicitation: false });
      const [skill, command] = fixture.events.slice(1);
      const timestamp = '2026-12-12T10:15:00Z';
      const reserve = `${v2IssueKey(fixture.scope)}:attempt-1:reserve`;
      if (scenario === 'no linked command') fixture.events.pop();
      if (scenario === 'unlinked recent command') delete command.parentId;
      if (scenario === 'mismatched linked command') command.data.content = '/workloom:factory #43 --merge';
      if (scenario === 'timestamp-free command') delete command.timestamp;
      if (scenario === 'invalid skill timestamp') { fixture.events.pop(); skill.timestamp = 'invalid'; }
      if (scenario === 'future skill timestamp') { fixture.events.pop(); skill.timestamp = '2026-12-12T10:15:02Z'; }
      if (scenario === 'old skill timestamp') { fixture.events.pop(); skill.timestamp = '2026-12-12T10:09:00Z'; }
      if (scenario === 'skill timestamp only') { fixture.events.pop(); skill.timestamp = timestamp; }
      if (scenario === 'linked command timestamp only') assert.equal(skill.timestamp, undefined);
      if (scenario === 'skill and command timestamps') skill.timestamp = timestamp;
      if (scenario === 'command before skill') {
        skill.parentId = command.id;
        delete command.parentId;
        fixture.events.splice(1, 2, command, skill);
      }
      if (scenario === 'timestamp-free command with current skill') {
        delete command.timestamp;
        skill.timestamp = timestamp;
      }
      const allowed = ['skill timestamp only', 'linked command timestamp only', 'skill and command timestamps',
        'command before skill', 'timestamp-free command with current skill'].includes(scenario);
      if (allowed) {
        const admitted = await fixture.start();
        assert.equal(admitted.runId, 'run-233');
        assert.equal(fixture.launches, 1);
        assert.ok(fixture.journal.read(reserve));
      } else {
        await assert.rejects(fixture.start(), /original Factory request/i);
        assert.equal(fixture.launches, 0);
        assert.equal(fixture.journal.read(reserve), undefined);
      }
      assert.equal(fixture.forms.length, 0);
    });
  }
  await t.test('same-turn admission and duplicate', async () => {
    const current = consentFixture({ full: true, elicitation: false });
    const admitted = await current.start();
    assert.equal(admitted.runId, 'run-233');
    current.events.push(laterTurn);
    assert.equal((await current.start()).runId, admitted.runId);
    assert.equal(current.launches, 1);
    assert.equal(current.forms.length, 0);
  });
});

test('#370 unverified, foreign, stale, or superseded input never reserves or elicits', async (t) => {
  for (const [mode, alter, invocation] of [
    ['message alone', (_, __, events) => events.splice(1, 1)],
    ['unbound adjacency', (_, command) => delete command.parentId],
    ['ambiguous message', (skill, command, events) => {
      skill.parentId = 'ambiguous';
      events.splice(1, 0, { ...command, id: 'ambiguous', parentId: 'history-anchor' });
    }],
    ['agent skill', (skill) => { skill.data.trigger = 'agent-invoked'; }],
    ['system message', (_, command) => { command.data.source = 'system'; }],
    ['prose', (_, command) => { command.data.content = 'Please use /workloom:factory #42 --merge'; }],
    ['different endpoint', (skill) => { skill.data.arguments = 'octo/demo#42 --runner --v2 --ready'; }],
    ['different issue', (_, command) => { command.data.content = '/workloom:factory #43 --merge'; }],
    ['different repository', (_, command) => { command.data.content = '/workloom:factory octo/other#42 --merge'; }],
    ['different host', (_, command) => { command.data.content = '/workloom:factory https://git.example.test/octo/demo/issues/42 --merge'; }],
    ['foreign tool call', () => {}, { sessionId: 'other' }],
    ['agent tool call', () => {}, { sessionId: 'session-233', agentId: 'child' }],
    ['stale command', (_, command) => { command.timestamp = '2026-12-12T10:09:00Z'; }],
    ['stale full skill event', (skill) => {
      skill.data.arguments = 'octo/demo#42 --runner --v2 --merge';
      skill.timestamp = '2026-12-12T10:09:00Z';
    }],
    ['unrelated later turn', (_, __, events) => events.push({ type: 'user.message', data: { content: 'Hello' } })],
    ['superseded', (skill, _, events) => events.push({ ...skill, id: 'replacement', data: { ...skill.data, arguments: '#42' } })],
    ['rewound', (_, __, events) => events.push({ type: 'session.snapshot_rewind' })],
  ]) await t.test(mode, async () => {
    const fixture = consentFixture();
    alter(fixture.events[1], fixture.events[2], fixture.events);
    await assert.rejects(fixture.start(invocation && { invocation }));
    assert.equal(fixture.launches, 0);
    assert.ok(!fixture.journal.read(`${v2IssueKey(fixture.scope)}:attempt-1:reserve`));
    assert.equal(fixture.forms.length, 0);
  });
});

function intakeFixture(text, { rootArguments = true, command = false, absent = false } = {}) {
  const fixture = consentFixture({ includeSkill: !command, full: rootArguments });
  if (!command) {
    if (rootArguments) fixture.events[1].data.arguments = text;
    fixture.events[2].data.content = `/workloom:factory ${text}`;
  }
  const target = { host: 'github.com', repository: 'octo/demo' };
  const env = { target, starts: [], mode: 'interactive' };
  fixture.session.rpc.mode.get = async () => env.mode;
  fixture.session.workflow.start = async (_workflow, { args }) => {
    env.starts.push(args);
    if (env.uncertain) throw new Error('Native start reply lost');
    return { runId: 'intake-run', status: 'running' };
  };
  const read = async () => ({ id: 17, login: 'alice', writeAccess: true });
  const handle = createController({
    session: fixture.session, journal: fixture.journal, ...(!absent && { workflowV2: 'registered-v2' }),
    resolveCheckout: async () => ({ target: env.target, repoDir: 'E:\\octo\\demo' }),
    v2PrepareBatch: async () => ({
      ...env.target, repoDir: 'E:\\octo\\demo', base: 'main', actor: await read(),
      destination: (_id, issue) => ({ base: 'main', branch: `feat/intake-${issue}`, worktree: `E:\\octo\\intake-${issue}`, issue }),
    }),
    v2RealityFactory: () => ({
      readIssue: async (number) => ({ number, state: 'open' }),
      verifyBatchDestination: async () => {},
      readRemoteRef: async () => BASE_SHA,
    }),
    v2VerifyActor: async () => { await env.onActor?.(); return env.actor ?? read(); },
    v2ResolveProfile: async () => { await env.onProfile?.(); },
    v2RequestObserver: fixture.authority.observe,
  });
  const call = (args) => handle(args, fixture.owner);
  const preview = (request = text) => call({ action: 'preflight', request });
  const dispatch = ({ intakeFingerprint }, request = text) => call({ action: 'dispatch', request, intakeFingerprint });
  return { ...fixture, env, preview, dispatch };
}

test('#370 unified Factory previews without effects and dispatches each original endpoint exactly once', async (t) => {
  for (const [text, endpoint] of [['#42', 'draft'], ['#42 --ship --mode ready', 'ready'],
    ['--ship #42', 'merge'], ['#42 --merge', 'merge'], ['#42 --mode merge', 'merge']]) {
    for (const rootArguments of [true, false]) await t.test(`${text}, persisted arguments: ${rootArguments}`, async () => {
      const fixture = intakeFixture(text, { rootArguments });
      const selected = await fixture.preview();
      assert.equal(selected.status, 'ready');
      assert.equal(selected.route, 'native-v2');
      assert.equal(selected.endpoint, endpoint);
      assert.deepEqual(selected.issues, [42]);
      assert.equal(fixture.env.starts.length, 0);
      assert.equal(fixture.forms.length, 0);
      const result = await fixture.dispatch(selected);
      assert.equal(result.runId, 'intake-run');
      assert.equal(result.route, 'native-v2');
      const [{ scope, admission }] = fixture.env.starts;
      assert.equal(scope.endpoint, endpoint);
      assert.equal(admission.request.invocation, text);
      assert.equal(scope.mergeConsent, endpoint === 'merge' ? '--runner --merge' : undefined);
      assert.equal(fixture.forms.length, 0);
      assert.equal((await fixture.dispatch(selected)).status, 'existing');
      const wider = await fixture.preview('#42 --merge');
      assert.equal((await fixture.dispatch(wider, '#42 --merge')).status, 'existing');
      assert.equal(fixture.env.starts.length, 1);
      fixture.events.push({ type: 'skill.invoked', id: 'status', data: { name: 'factory', pluginName: 'workloom',
        trigger: 'user-invoked', arguments: '--status' } });
      fixture.events.push({ type: 'skill.invoked', id: 'dry', data: { name: 'factory', pluginName: 'workloom',
        trigger: 'user-invoked', arguments: '#43 --dry-run' } });
      assert.deepEqual(await fixture.authority.observe({ session: fixture.session, scope, action: 'start',
        original: admission.request }), admission.request);
    });
  }
});

test('#235 unified Factory rechecks the exact preview, dry runs, ownership and uncertain admission', async () => {
  const fixture = intakeFixture('#42 --ship');
  const first = await fixture.preview();
  fixture.env.target = { ...fixture.env.target, repository: 'octo/elsewhere' };
  assert.match((await fixture.dispatch(first)).reason, /changed since preview/);
  fixture.env.target = first.target;
  const dry = await fixture.preview('#42 --ship --dry-run');
  assert.equal(dry.dryRun, true);
  assert.match((await fixture.dispatch(dry, '#42 --ship --dry-run')).reason, /dry run never/);
  await assert.rejects(fixture.dispatch(await fixture.preview('#42 --mode ready'), '#42 --mode ready'), /original/);
  fixture.env.mode = 'plan';
  assert.equal((await fixture.preview()).status, 'blocked');
  assert.equal(fixture.env.starts.length, 0);
  fixture.env.mode = 'interactive';
  fixture.env.uncertain = true;
  await assert.rejects(fixture.dispatch(first), /Native start reply lost/);
  const held = await fixture.preview();
  assert.equal(held.status, 'existing');
  assert.equal(held.route, 'native-v2');
  assert.equal((await fixture.dispatch(first)).status, 'existing');
  assert.equal(fixture.env.starts.length, 1);
  const unsupported = await intakeFixture('#42 --ship', { absent: true }).preview();
  assert.equal(unsupported.status, 'unsupported');
  assert.equal(unsupported.route, 'skill-led');
  assert.deepEqual(unsupported.issues, [42]);
  assert.equal(unsupported.endpoint, 'merge');
});

test('#370 an unbound registered command can route intake but cannot start or confirm work', async () => {
  const text = 'octo/demo#42 --runner --v2 --merge';
  const fixture = intakeFixture(text, { command: true });
  await fixture.command();
  assert.match(fixture.sent[0].prompt, /action preflight.*action dispatch.*intakeFingerprint/);
  assert.equal(fixture.env.starts.length, 0);
  assert.equal(fixture.forms.length, 0);
  const selected = await fixture.preview();
  await assert.rejects(fixture.dispatch(selected), /original Factory request/);
  assert.equal(fixture.forms.length, 0);
  assert.equal(fixture.env.starts.length, 0);
});

test('#370 current authority is rechecked after asynchronous actor and profile preparation', async (t) => {
  for (const step of ['onActor', 'onProfile']) await t.test(step, async () => {
    const fixture = intakeFixture('#42 --merge', { rootArguments: step === 'onActor' });
    const selected = await fixture.preview();
    fixture.env[step] = async () => {
      await Promise.resolve();
      fixture.events.push({ type: 'user.message', data: { content: '/workloom:factory #42 --ready' } });
    };
    await assert.rejects(fixture.dispatch(selected), /stopped, replaced/);
    assert.deepEqual(fixture.journal.keysWithPrefix('v2:kickoff:'), []);
    assert.deepEqual(fixture.env.starts, []);
    assert.deepEqual(fixture.forms, []);
  });
  await t.test('changed GitHub actor with the same login', async () => {
    const fixture = intakeFixture('#42 --merge', { rootArguments: false });
    const selected = await fixture.preview();
    fixture.env.actor = { id: 18, login: 'alice', writeAccess: true };
    await assert.rejects(fixture.dispatch(selected), /actor does not match the admitted owner/);
    assert.deepEqual(fixture.journal.keysWithPrefix('v2:kickoff:'), []);
    assert.deepEqual(fixture.env.starts, []);
  });
});

function restartFixture({ force = true, full = true, withPr = true, decline = false, lost = false, uncertain = false,
  lostAdmission = false } = {}) {
  const h = consentFixture({ includeSkill: true, full });
  const literal = `42 ${force ? '--force' : '--restart'} --ship`;
  if (full) h.events[1].data.arguments = literal;
  h.events[2].data.content = `/workloom:factory ${literal}`;
  const target = { host: 'github.com', repository: 'octo/demo', issue: 42 };
  const scope = makeScope({ ...target, actor: 'alice', authorityRef: 'a'.repeat(64), endpoint: 'draft',
    branch: `feat/factory-v2-${'a'.repeat(20)}-42`, worktree: 'E:\\octo\\factory-v2-aaaaaaaaaaaaaaaaaaaa-42' });
  const actor = { id: 17, login: 'alice', writeAccess: true, role: 'admin' };
  const baseKey = v2IssueKey(scope);
  const item = { key: `${baseKey}:item-1`, maximum: 2, admission: 1, attempt: 1 };
  const admission = { actor: { id: 17 }, request: { sessionId: h.session.sessionId, id: 'old-event' } };
  const pin = { version: 2, scope, repairItem: item, admission, attempt: 1 };
  const old = { runId: 'old-run', workflowName: workflowV2Name, status: 'completed', liveAgentCount: 0, attempt: 1, revision: 3,
    result: { status: 'blocked', ...(withPr && { pr: 42, headSha: HEAD_SHA_1 }) } };
  const state = { branch: scope.branch, headSha: HEAD_SHA_1, headTree: HEAD_SHA_2,
    mergeHead: null, dirtyFiles: [], conflictFiles: [] };
  const fixture = { checkout: { worktree: scope.worktree, local: HEAD_SHA_1, identity: 'fixture', state },
    remote: withPr ? HEAD_SHA_1 : null, pr: withPr ? { number: 42, nodeId: 'old-pr', headSha: HEAD_SHA_1,
      state: 'open', url: `${PUBLIC_ROOT}/pull/42`, author: 'alice', headRef: scope.branch, baseRef: 'main',
      headRepoFullName: target.repository, baseRepoFullName: target.repository, baseSha: BASE_SHA } : null };
  const removed = [], starts = [];
  h.journal.claim(`${baseKey}:attempt-1:reserve`, pin);
  h.journal.claim(`${baseKey}:attempt-1:native`, { ...pin, runId: old.runId });
  h.journal.claim(`${item.key}:write:0`, { ordinal: 0, runId: old.runId, label: 'v2:build:0' });
  h.journal.claim(`${item.key}:outcome:0`, { ordinal: 0, status: 'done', headSha: state.headSha,
    headTree: state.headTree, checkout: checkoutFingerprint(state) });
  h.session.workflow.getRun = async (id) => id === old.runId ? old : null;
  h.session.workflow.getRunDetail = h.session.workflow.getRun;
  h.session.workflow.start = async (_workflow, { args }) => {
    starts.push(args);
    assert.equal(fixture.checkout.worktree, null);
    assert.equal(fixture.checkout.local, null);
    assert.equal(fixture.remote, null);
    assert.ok(resetRunRetired(h.journal, old.runId));
    if (lostAdmission) throw new Error('Native admission lost');
    return { runId: 'replacement-run', status: 'running' };
  };
  const makeController = () => createController({
    session: h.session, journal: h.journal, workflowV2: { name: workflowV2Name },
    confirmRestart: async (_session, prompt) => {
      h.forms.push(prompt);
      return { state: 'answered', selection: decline ? 'hold' : 'restart' };
    },
    resolveCheckout: async () => ({ target, repoDir: 'E:\\octo\\demo' }),
    v2PrepareBatch: async () => ({ ...target, repoDir: 'E:\\octo\\demo', base: 'main', actor,
      destination: (id, issue) => ({ base: 'main', branch: `feat/factory-v2-${id.slice(0, 20)}-${issue}`,
        worktree: `E:\\octo\\factory-v2-${id.slice(0, 20)}-${issue}`, issue }),
    }),
    v2VerifyActor: async () => actor,
    v2RealityFactory: () => ({
      readIssue: async (number) => ({ number, state: 'open', title: 'Original issue', body: 'Updated acceptance' }),
      readBatchActor: async () => actor, readRemoteRef: async () => BASE_SHA_2,
      readHistoricalBatchDelivery: async () => null, verifyBatchDestination: async () => {}, verifyRestartIssuePulls: async () => {},
      readRestartCheckout: async () => structuredClone(fixture.checkout), readResetPublishedBranch: async () => fixture.remote,
      findPrByBranch: async () => fixture.pr, readPr: async () => fixture.pr,
      readDeliveryIntent: async () => ({ autoMerge: false, entry: fixture.queued }),
      closeRestartPr: async () => { removed.push('close'); fixture.pr.state = 'closed'; if (lost) throw new Error('Lost response'); },
      deleteRestartRemote: async () => { removed.push('remote'); if (!uncertain) fixture.remote = null; },
      removeRestartWorktree: async () => { removed.push('worktree'); fixture.checkout = { worktree: null, local: HEAD_SHA_1 }; },
      deleteRestartLocal: async () => { removed.push('local'); fixture.checkout.local = null; },
    }),
  });
  let control = makeController();
  return { ...h, fixture, old, item, removed, starts, literal, reopen() { control = makeController(); },
    preview: (request = literal) => control({ action: 'preflight', request }, h.owner),
    dispatch: (preview, request = literal) => control({ action: 'dispatch', request, intakeFingerprint: preview.intakeFingerprint }, h.owner),
  };
}

test('#267 #271 start-over uses one fresh admission after exact artifact retirement', async (t) => {
  for (const options of [{}, { force: false, withPr: false }, { lost: true }]) await t.test(JSON.stringify(options), async () => {
    const h = restartFixture(options);
    const readOnly = await h.preview(`${h.literal} --dry-run`);
    assert.equal(readOnly.dryRun, true);
    assert.deepEqual(h.removed, []);
    assert.deepEqual(h.forms, []);
    assert.equal(resetRunFence(h.journal, h.old.runId), undefined);
    const preview = await h.preview();
    const started = await h.dispatch(preview);
    assert.equal(started.runId, 'replacement-run', started.reason);
    h.reopen();
    assert.equal((await h.dispatch(preview)).runId, 'replacement-run');
    assert.deepEqual(h.removed, options.withPr === false ? ['worktree', 'local'] : ['close', 'remote', 'worktree', 'local']);
    assert.equal(h.starts.length, 1);
    assert.equal(h.forms.length, options.force === false ? 1 : 0);
    const [fresh] = h.starts;
    assert.equal(fresh.admission.request.invocation, h.literal);
    assert.equal(fresh.scope.baseSha, BASE_SHA_2);
    assert.equal(fresh.scope.endpoint, 'merge');
    assert.notEqual(fresh.scope.worktree, preview.artifacts.worktree);
    assert.notEqual(fresh.repairItem.key, h.item.key);
    assert.equal(fresh.repairItem.predecessor, undefined);
    if (options.withPr !== false) assert.equal(fresh.supersededPr.number, 42);
  });
});

test('#267 #271 start-over holds without exact authority, quiescence, effects or cleanup', async (t) => {
  const h = restartFixture({ full: false });
  await assert.rejects(h.dispatch(await h.preview()), /host-verified/);
  assert.deepEqual(h.forms, []);
  assert.deepEqual(h.removed, []);
  const decline = restartFixture({ force: false, decline: true });
  await assert.rejects(decline.dispatch(await decline.preview()), /not confirmed/);
  assert.deepEqual(decline.removed, []);
  for (const [name, change, reason] of [
    ['worker', (f) => { f.old.liveAgentCount = 1; }, /not verifiably settled/],
    ['foreign checkout', (f) => { f.fixture.checkout.state.headSha = HEAD_SHA_2; }, /differs from its recorded/],
    ['queue', (f) => { f.fixture.queued = { id: 'unknown' }; }, /queue effect/],
    ['batch without verified owner', (f) => { f.journal.claim(`v2:batch-member:${digest(issueIdentity({ host: 'github.com', repository: 'octo/demo', issue: 42 }))}`, { batchId: 'b'.repeat(64) }); }, /exact native batch is not available/],
  ]) await t.test(name, async () => {
    const f = restartFixture();
    change(f);
    await assert.rejects(f.preview(), reason);
    assert.deepEqual(f.removed, []);
  });
  const interruption = restartFixture({ uncertain: true });
  const preview = await interruption.preview();
  await assert.rejects(interruption.dispatch(preview), /remote branch outcome could not be verified/);
  interruption.reopen();
  await assert.rejects(interruption.dispatch(preview), /remote branch outcome is uncertain/);
  assert.deepEqual(interruption.removed, ['close', 'remote']);
  assert.deepEqual(interruption.starts, []);
  const admission = restartFixture({ lostAdmission: true });
  const saved = await admission.preview();
  await assert.rejects(admission.dispatch(saved), /Native admission lost/);
  admission.reopen();
  assert.equal((await admission.dispatch(saved)).status, 'admission-uncertain');
  assert.equal(admission.starts.length, 1);
  assert.deepEqual(admission.removed, ['close', 'remote', 'worktree', 'local']);
});

test('#267 local cleanup protects outside refs and untracked or ignored work in a real Git checkout', async (t) => {
  const root = mkdtempSync(join(dirname(realpathSync(fileURLToPath(new URL('../', import.meta.url)))), '.factory-restart-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo'), worktree = join(root, 'task');
  mkdirSync(repo);
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
  git('init', '--quiet', '--initial-branch=main');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.test');
  git('remote', 'add', 'origin', 'https://github.com/octo/demo.git');
  writeFileSync(join(repo, '.gitignore'), 'local-note.txt\n');
  git('add', '.gitignore');
  git('commit', '--quiet', '-m', 'Initial commit');
  const branch = `feat/factory-v2-${'a'.repeat(20)}-42`, scope = { worktree, branch };
  const base = git('rev-parse', 'HEAD');
  git('worktree', 'add', '--quiet', '-b', branch, worktree);
  const io = createReality({ host: 'github.com', repository: 'octo/demo', actor: 'alice', repoDir: repo });
  const initial = await io.readRestartCheckout(scope);
  assert.equal(initial.local, base);
  const localNote = join(worktree, 'local-note.txt');
  writeFileSync(localNote, 'Keep this unowned file');
  await assert.rejects(io.removeRestartWorktree(scope, initial), /uncommitted, untracked or ignored/);
  assert.equal(readFileSync(localNote, 'utf8'), 'Keep this unowned file');
  rmSync(localNote);
  await io.removeRestartWorktree(scope, initial);
  await assert.rejects(io.deleteRestartLocal(scope, HEAD_SHA_1), /changed before deletion/);
  await io.deleteRestartLocal(scope, base);
  assert.deepEqual(await io.readRestartCheckout(scope), { worktree: null, local: null });
  assert.equal(git('rev-parse', 'refs/heads/main'), base);
});

function resetFixture({ cancelSettles = true, confirm = 'reset' } = {}) {
  const journal = memoryJournal();
  const states = new Map(), cancelled = [], confirmations = [], remoteReads = [];
  const sessionId = 'reset-fixture';
  const session = { sessionId, getEvents: async () => [], rpc: { mode: { get: async () => 'interactive' } },
    workflow: {
      listRuns: async () => ({ runs: [...states.values()], omittedOlder: 0 }),
      getRun: async (id) => states.get(id),
      getRunDetail: async (id) => states.get(id),
      async cancel(id) {
        assert.ok(states.has(id));
        cancelled.push(id);
        if (cancelSettles) states.set(id, { ...states.get(id), status: 'cancelled', canResume: false, liveAgentCount: 0 });
        else throw new Error('Cancellation acknowledgment lost');
        return states.get(id);
      },
      async start(_workflow, { args }) {
        return addNative(`new-${states.size + 1}`, 'running', args);
      },
      resume() { assert.fail('Reset must never resume a workflow'); },
    },
  };
  const actor = { id: 17, login: 'alice', writeAccess: true };
  const target = { host: 'github.com', repository: 'octo/demo' };
  const prs = new Map();
  const controller = () => createController({ session, journal, workflowV2: workflowV2Name,
    resolveCheckout: async () => ({ target, repoDir: 'E:\\octo\\demo' }),
    v2PrepareBatch: async () => ({ ...target, repoDir: 'E:\\octo\\demo', base: 'main', actor,
      destination: (id, issue) => {
        const name = `fresh-${id.slice(0, 20)}-${issue}`;
        return { issue, base: 'main', branch: `feat/${name}`, worktree: `E:\\octo\\${name}` };
      } }),
    v2VerifyActor: async () => actor,
    v2RequestObserver: async ({ scope, action }) => ({ id: scope.authorityRef, sessionId, action }),
    v2RealityFactory: () => ({
      readIssue: async (number) => ({ number, state: 'open' }),
      verifyBatchDestination: async () => {},
      readRemoteRef: async () => BASE_SHA,
      findPrByBranch: async (branch) => { remoteReads.push(branch); return prs.get(branch) ?? null; },
      readResetPublishedBranch: async ({ branch }) => prs.get(branch)?.headSha ?? null,
      readPr: async (number) => [...prs.values()].find((pr) => pr.number === number),
      readDeliveryIntent: async () => ({ autoMerge: false, entry: null }),
    }),
    confirmReset: async (_session, message) => {
      confirmations.push(message);
      return { state: 'answered', selection: confirm };
    },
  });
  const addNative = (runId, status, args) => {
    const run = { runId, workflowName: workflowV2Name, status, attempt: 1, revision: 1,
      canResume: status === 'halted', liveAgentCount: Number(status === 'running'), ...(args && { args }) };
    states.set(runId, run);
    return run;
  };
  const add = (issue, status, { batchId, id = `old-${issue}` } = {}) => {
    const scope = makeScope({ ...target, actor: 'alice', issue, branch: `feat/old-${issue}`, worktree: `E:\\octo\\old-${issue}`,
      ...(batchId && { authorityRef: batchId, endpoint: 'merge', mergeConsent: '--runner --merge' }) });
    const key = v2IssueKey(scope);
    const admission = { attempt: 1, actor, request: { id: 'original', sessionId, action: 'start', ...(batchId && { batchId }) } };
    const repairItem = { key: `${key}:item-1`, attempt: 1, admission: 1, maximum: 1 };
    const pin = { version: 2, scope, admission, repairItem, attempt: 1 };
    journal.claim(`${key}:attempt-1:reserve`, pin);
    journal.claim(`${key}:attempt-1:native`, { ...pin, runId: id });
    addNative(id, status);
    return { scope, repairItem, id };
  };
  const makeController = () => {
    const handle = controller();
    return (args) => handle(args, { sessionId });
  };
  const call = makeController();
  const reset = async (doCall = call) => {
    const preview = await doCall({ action: 'preflight', request: '--reset' });
    return doCall({ action: 'dispatch', request: '--reset', intakeFingerprint: preview.intakeFingerprint });
  };
  return { journal, states, cancelled, confirmations, sessionId, target, prs, remoteReads, add, call, reset, makeController };
}

test('#272 reset stops owned runs, drops the pending batch and permits a new admission', async () => {
  const fx = resetFixture();
  const batchId = digest([fx.sessionId, 'original']);
  const job = fx.add(42, 'running', { batchId });
  fx.add(44, 'halted');
  fx.add(45, 'cancelled');
  const issues = [42, 43].map((issue) => ({ ...fx.target, issue }));
  fx.journal.claim(`v2:batch:${batchId}`, { version: 1, id: batchId, issues, order: [42, 43],
    request: { id: 'original', sessionId: fx.sessionId, batchId } });
  for (const issue of issues) fx.journal.claim(`v2:batch-member:${digest(issueIdentity(issue))}`, { batchId });
  fx.journal.claim(`v2:batch:${batchId}:slot:0`, { slot: 0, issue: 42, order: [42, 43], scope: job.scope });
  fx.states.set('unrelated', { runId: 'unrelated', workflowName: 'different-workflow', status: 'running' });
  const preview = await fx.call({ action: 'preflight', request: '--reset --dry-run' });
  assert.deepEqual(preview.batches[0].pending, [43]);
  assert.deepEqual(fx.cancelled, []);
  assert.deepEqual(fx.confirmations, []);
  await assert.rejects(fx.call({ action: 'dispatch', request: '--reset --dry-run', intakeFingerprint: preview.intakeFingerprint }), /changed after preview/);
  const done = await fx.reset();
  assert.equal(done.status, 'reset');
  assert.deepEqual(fx.cancelled, ['old-42', 'old-44']);
  assert.deepEqual(done.retired.map(({ issue }) => issue), [42, 44, 45]);
  assert.deepEqual(done.dropped, [{ batchId, pending: [43] }]);
  assert.equal(batchForMember(fx.journal, issues[1]), undefined);
  assert.equal((await fx.call({ action: 'resume', continuationTarget: batchId })).status, 'reset');
  assert.equal((await fx.call({ action: 'resume', continuationTarget: '42' })).status, 'reset');
  const old = await currentWorkflow({ journal: fx.journal, realityFactory() { assert.fail('No stale worker may start'); } })
    .run({ runId: job.id, args: { scope: job.scope } });
  assert.equal(old.status, 'blocked');
  assert.match(old.blocker, /reset fenced this run/);
  assert.equal(fx.states.get('unrelated').status, 'running');
  assert.equal((await fx.reset()).status, 'empty');
  const start = await fx.call({ action: 'preflight', request: '42' });
  assert.equal(start.status, 'ready');
  const admitted = await fx.call({ action: 'dispatch', request: '42', intakeFingerprint: start.intakeFingerprint });
  assert.match(admitted.runId, /^new-/);
  assert.ok(fx.journal.read(`${v2IssueKey(job.scope)}:attempt-1:native`));
  assert.equal(fx.journal.read(`${v2IssueKey(job.scope)}:attempt-2:native`).repairItem.admission, 2);
});

test('#291 reset retires tracking without replaying uncertain effects and isolates a live writer', async () => {
  const fx = resetFixture({ cancelSettles: false });
  const job = fx.add(42, 'running');
  const unsettled = fx.add(43, 'cancelled');
  deliveryLedger(fx.journal, unsettled.scope).reserve({ nodeId: 'pr43', operation: 'merge', authority: 'original' });
  const publication = fx.add(44, 'cancelled');
  fx.journal.claim(`${publication.repairItem.key}:batch-publication-intent`, { headSha: HEAD_SHA_1 });
  fx.states.set('legacy', { runId: 'legacy', workflowName: 'workloom-factory-draft-v1', status: 'running' });
  const reset = await fx.reset();
  assert.equal(reset.status, 'partial');
  assert.deepEqual(reset.retired.map(({ issue }) => issue), [42, 43, 44]);
  assert.deepEqual(reset.cancellation.find(({ issue }) => issue === 42), { runId: job.id, issue: 42, status: 'uncertain' });
  assert.match(reset.effects.find(({ issue }) => issue === 43).reason, /delivery or queue effect/);
  assert.match(reset.effects.find(({ issue }) => issue === 44).reason, /publication has no verified outcome/);
  assert.deepEqual(fx.remoteReads, []);
  const reconnected = fx.makeController();
  const second = await fx.reset(reconnected);
  assert.equal(second.status, 'blocked');
  assert.deepEqual(fx.cancelled, [job.id]);
  assert.match(second.held.find(({ runId }) => runId === 'legacy').reason, /Legacy Factory run lacks/);
  assert.equal((await reconnected({ action: 'resume', continuationTarget: '42' })).status, 'reset');
  const start = async (request) => {
    const preview = await reconnected({ action: 'preflight', request });
    return reconnected({ action: 'dispatch', request, intakeFingerprint: preview.intakeFingerprint });
  };
  await assert.rejects(start('42'), /Issue #42 still has a possible writer in Factory run old-42/);
  assert.match((await start('43')).runId, /^new-/);
  fx.states.set(job.id, { ...fx.states.get(job.id), status: 'cancelled', liveAgentCount: 0 });
  assert.match((await start('42')).runId, /^new-/);
  assert.deepEqual(fx.cancelled, [job.id]);
});

test('#272 reset preserves a verified open PR and fresh admission does not duplicate it', async () => {
  const fx = resetFixture();
  const job = fx.add(42, 'cancelled');
  const live = { number: 255, nodeId: 'old-pr', state: 'open', headSha: HEAD_SHA_1, baseSha: BASE_SHA,
    baseRef: job.scope.base, headRef: job.scope.branch, baseRepoFullName: job.scope.repository, headRepoFullName: job.scope.repository };
  fx.prs.set(job.scope.branch, live);
  fx.states.set(job.id, { ...fx.states.get(job.id), result: { status: 'blocked', pr: live.number, headSha: live.headSha } });
  assert.equal((await fx.reset()).status, 'reset');
  assert.deepEqual(fx.prs.get(job.scope.branch), live);
  const preview = await fx.call({ action: 'preflight', request: '42' });
  await assert.rejects(fx.call({ action: 'dispatch', request: '42', intakeFingerprint: preview.intakeFingerprint }), /preserved existing PR #255/);
  assert.equal(fx.states.size, 1);
});

test('#272 repeating the same start command after reset selects a distinct destination', async () => {
  const fx = resetFixture();
  const start = async () => {
    const preview = await fx.call({ action: 'preflight', request: '42' });
    assert.equal(preview.status, 'ready');
    const result = await fx.call({ action: 'dispatch', request: '42', intakeFingerprint: preview.intakeFingerprint });
    return fx.states.get(result.runId).args;
  };
  const first = await start();
  assert.equal((await fx.reset()).status, 'reset');
  const next = await start();
  assert.notEqual(next.scope.branch, first.scope.branch);
  assert.notEqual(next.scope.worktree, first.scope.worktree);
  assert.notEqual(next.scope.authorityRef, first.scope.authorityRef);
  assert.equal(next.repairItem.admission, first.repairItem.admission + 1);
});

test('#291 decline and interruption cannot partially discard the confirmed roster', async () => {
  const declined = resetFixture({ confirm: 'hold' });
  const keep = declined.add(42, 'running');
  await assert.rejects(declined.reset(), /not confirmed/);
  assert.equal(resetRunFence(declined.journal, keep.id), undefined);
  assert.deepEqual(declined.cancelled, []);

  const fx = resetFixture();
  const job = fx.add(42, 'cancelled');
  const claim = fx.journal.claim;
  fx.journal.claim = (key, value) => {
    if (key.startsWith('v2:reset:abandonment:')) throw new Error('Interrupted before durable commit');
    return claim(key, value);
  };
  await assert.rejects(fx.reset(), /Interrupted before durable commit/);
  assert.equal(resetRunFence(fx.journal, job.id), undefined);
  fx.journal.claim = (key, value) => {
    const written = claim(key, value);
    if (key.startsWith('v2:reset:abandonment:')) throw new Error('Lost reply after durable commit');
    return written;
  };
  const preview = await fx.call({ action: 'preflight', request: '--reset' });
  const dispatch = { action: 'dispatch', request: '--reset', intakeFingerprint: preview.intakeFingerprint };
  await assert.rejects(fx.call(dispatch), /Lost reply after durable commit/);
  fx.journal.claim = claim;
  const reconnected = fx.makeController();
  assert.equal((await fx.reset(reconnected)).status, 'empty');
  const recovered = await reconnected(dispatch);
  assert.deepEqual(recovered.retired.map(({ runId }) => runId), [job.id]);
  assert.equal(recovered.cancellation[0].status, 'uncertain');
  assert.deepEqual(fx.cancelled, []);
  assert.equal((await reconnected({ action: 'resume', continuationTarget: job.id })).status, 'reset');
});

test('#291 reset abandons an unacknowledged reservation and a late worker cannot start', async () => {
  const fx = resetFixture();
  const scope = makeScope({ ...fx.target, actor: 'alice', issue: 42 });
  const admission = { attempt: 1, request: { sessionId: fx.sessionId, id: 'lost-start' } };
  fx.journal.claim(`${v2IssueKey(scope)}:attempt-1:reserve`, { scope, admission, attempt: 1, version: 2 });
  const result = await fx.reset();
  assert.deepEqual(result.retired, [{ issue: 42, runId: null, batchId: null }]);
  const old = await currentWorkflow({ journal: fx.journal, realityFactory() { assert.fail('No stale writer may start'); } })
    .run({ runId: 'unknown-old-id', args: { scope, admission } });
  assert.match(old.blocker, /reset fenced this run/);
  const preview = await fx.call({ action: 'preflight', request: '42' });
  const run = await fx.call({ action: 'dispatch', request: '42', intakeFingerprint: preview.intakeFingerprint });
  assert.match(run.runId, /^new-/);
  assert.equal(fx.states.get(run.runId).args.admission.attempt, 2);
});

function makeScope(overrides = {}) {
  return {
    host: 'github.com',
    repository: 'octo/demo',
    issue: 42,
    actor: 'alice',
    authorityRef: 'turn:1',
    base: 'main',
    baseSha: BASE_SHA,
    branch: 'feat/42-autonomous',
    worktree: 'E:\\octo\\42-autonomous',
    backend: 'subagent',
    endpoint: 'draft',
    ...overrides,
  };
}

function makeFakeContext(args, agentHandler) {
  const steps = new Map();
  const agentMemo = new Map();
  const phases = [];
  const logs = [];
  let inputCalls = 0;

  const ctx = {
    runId: 'run-v2-test',
    args,
    log(message) { logs.push(message); },
    phase(name, detail) { phases.push({ name, detail }); },
    async step(key, fn) {
      if (steps.has(key)) return steps.get(key);
      const value = await fn();
      steps.set(key, value);
      return value;
    },
    async agent(prompt, options = {}) {
      if (options.label.endsWith(':request-evidence:try-1') && !args.fixtureEvidenceRequest) {
        return { requestInventory: true, requestPatch: true };
      }
      const memoKey = JSON.stringify({ prompt, options });
      if (agentMemo.has(memoKey)) return agentMemo.get(memoKey);
      let result = await agentHandler(prompt, options);
      if (result && options.label.startsWith('v2:plan:')) result = {
        paths: ['src/index.mjs'], prerequisites: [], sections: [], responses: [], ...result,
      };
      if (result && options.label.startsWith('v2:plan-review:')) result = {
        revision: /Exact plan revision: ([a-f0-9]{64})/.exec(prompt)?.[1],
        coverage: JSON.parse(/^Required coverage \(return these IDs\): (.+)\.$/m.exec(prompt)[1]),
        ...(args.fixtureDelivery && {
          lensCoverage: JSON.parse(/^Required lens coverage \(return these names in lensCoverage\): (.+)\.$/m.exec(prompt)?.[1] ?? '[]'),
        }),
        findings: [], dispositions: [], advisoryNotes: '', broaderImpact: '', boundaryVerified: true, fullPlan: false, contextRanges: [],
        ...result,
      };
      agentMemo.set(memoKey, result);
      return result;
    },
    async parallel(thunks) {
      return Promise.all(thunks.map(async (thunk) => {
        try { return await thunk(); }
        catch (err) {
          if (err?.name === 'AbortError' || err?.data?.code === 'workflow_limit_reached') throw err;
          return null;
        }
      }));
    },
    async input() {
      inputCalls++;
      throw new Error('Factory v2 must never block on a single-option modal input()');
    },
  };
  return { ctx, steps, phases, logs, getInputCalls: () => inputCalls };
}

function makeFakeReality(overrides = {}) {
  const state = {
    issue: { number: 42, title: 'Add self-healing runner', body: 'Make factory autonomous and self-healing.', state: 'open', url: 'https://github.com/octo/demo/issues/42' },
    baseSha: BASE_SHA,
    headSha: BASE_SHA,
    commitsAhead: 0,
    dirtyFiles: [],
    conflictFiles: [],
    pr: null,
    comments: [],
    reviews: [],
    syncCalls: 0,
    discoveryCalls: 0,
    validateCalls: 0,
    pushCalls: 0,
    commentCalls: 0,
    proofReads: 0,
    ciCalls: 0,
    readyCalls: 0,
    mergeCalls: 0,
    effects: [],
    diff: { stat: '1 file changed, 20 insertions(+)', files: ['src/index.mjs'], patch: '+export const ok = true;\n', truncated: false },
    prFeedback: [],
    mergeGate: { eligible: true },
    ...overrides.initial,
  };

  const reality = {
    host: 'github.com',
    repository: 'octo/demo',
    actor: 'alice',
    async readIssue() { return state.issue; },
    ...(overrides.ownerContext && { async readOwnerContext() {
      return structuredClone({
        issue: { nodeId: 'I_42', revision: 'first', revisionAuthor: 'alice', ...state.issue },
        comments: state.comments.filter(({ number }) => number === 42).map((row) => ({
          id: `IC_${row.id}`, databaseId: row.id, body: `${row.marker}\n${row.body}`,
          author: 'alice', revision: row.revision ?? 'first', revisionAuthor: 'alice',
        })),
      });
    } }),
    async readRemoteRef() { return state.baseSha; },
    async readPublishedBranch() { return state.publishedBranchHead ?? state.pr?.headSha ?? null; },
    async findPrByBranch(branch) {
      return state.pr && { baseRef: 'main', headRef: branch, baseRepoFullName: 'octo/demo', ...state.pr };
    },
    async readPr() {
      return state.pr && { baseRef: state.pr.baseRef ?? 'main', headRef: 'feat/42-autonomous', headRepoFullName: 'octo/demo',
        baseRepoFullName: 'octo/demo', ...state.pr, baseSha: state.baseSha };
    },
    async ensureWorktree({ beforeWrite } = {}) {
      await overrides.beforeCheckout?.(state);
      await beforeWrite?.();
      state.checkoutWrites = (state.checkoutWrites ?? 0) + 1;
      return { worktree: 'E:\\octo\\42-autonomous', branch: 'feat/42-autonomous', created: false };
    },
    async verifyWorktree() { await overrides.verifyWorktree?.(state); },
    async syncBase() {
      state.syncCalls++;
      if (overrides.syncBase) return overrides.syncBase(state);
      return { status: 'up-to-date', baseSha: state.baseSha, headSha: state.headSha, conflictFiles: [] };
    },
    async worktreeState() {
      return {
        branch: state.branch ?? 'feat/42-autonomous',
        headSha: state.headSha,
        headTree: state.headTree ?? state.headSha,
        baseTree: state.baseTree ?? state.baseSha,
        commitsAhead: state.commitsAhead,
        dirtyFiles: state.dirtyFiles,
        dirtyFingerprint: state.dirtyFiles.length ? digest(state.dirtyContent ?? '') : undefined,
        conflictFiles: state.conflictFiles,
        mergeHead: state.mergeHead,
      };
    },
    async readDiff(params) { return overrides.readDiff ? overrides.readDiff(state, params) : { truncated: false, ...state.diff }; },
    async readReviewInventory(params) {
      if (overrides.readReviewInventory) return overrides.readReviewInventory(state, params);
      const hash = digest(params.files);
      return params.publicSummary ? { hash, projection: publicReviewPaths(params.files, new Set(params.files)) } : hash;
    },
    async discoverPlanInputs(params) {
      state.discoveryCalls++;
      return overrides.discoverPlanInputs ? overrides.discoverPlanInputs(state, params) : {
        revision: params.revision, endpoint: params.endpoint, tree: params.revision, complete: true, scope: 'repository tree',
        inventoryHash: byteHash(Buffer.from('fixture inventory')), blobs: [],
      };
    },
    async readReviewContext(params) { return overrides.readReviewContext(state, params); },
    async readPlanContext(params) {
      if (overrides.readPlanContext) return overrides.readPlanContext(state, params);
      const result = await overrides.readReviewContext(state, params);
      return { ...result, totalLines: result.end };
    },
    async isAncestor(params) { return overrides.isAncestor ? overrides.isAncestor(state, params) : true; },
    async readReviewPolicy() { return state.policy ?? 'verified-policy'; },
    async readPolicyPins() { return { fingerprint: state.pins ?? 'verified-pins' }; },
    async readDeliveryActor() { return { login: 'alice', id: 17, role: 'maintain', writeAccess: true }; },
    async readDeliveryIntent() {
      return { pr: { state: state.pr?.state?.toUpperCase() }, autoMerge: state.autoMerge ?? false, entry: state.entry ?? null };
    },
    async readPrFeedback(params) {
      const observed = overrides.readPrFeedback ? await overrides.readPrFeedback(state, params) : state.prFeedback;
      return Array.isArray(observed) ? { entries: observed, complete: true } : observed;
    },
    async resolveValidationPolicy(params) {
      if (overrides.resolveValidationPolicy) return overrides.resolveValidationPolicy(state, params);
      return { version: 1, policy: params.validation.defaults, source: null };
    },
    async resolveValidation(params) {
      if (overrides.resolveValidation) return overrides.resolveValidation(state, params);
      return { ok: true, commands: params.commands ?? [{ label: 'git diff --check', file: 'git', args: ['diff', '--check', params.baseSha] },
        { label: 'npm test', file: 'npm', args: ['test'] }], requirements: [],
        ...(params.validation && { validation: { version: 1, environment: state.validationEnvironment ?? 'fixture-runtime' } }) };
    },
    async runValidation(params) {
      state.validateCalls++;
      const result = overrides.runValidation ? await overrides.runValidation(state, params)
        : { ok: true, passed: params.suite.commands.map(({ label }) => label) };
      // Process-free fixture checks are settled unless a scenario explicitly models uncertainty.
      return params.validation && result && !Object.hasOwn(result, 'executionSettled')
        ? { ...result, executionSettled: true, ...(!result.ok && { kind: 'test-failed', incomplete: false }) } : result;
    },
    async pushBranch() {
      state.pushCalls++;
      await overrides.beforePush?.(state);
      state.publishedBranchHead = state.headSha;
      if (state.pr) state.pr = { ...state.pr, headSha: state.headSha };
      return state.headSha;
    },
    async ensureDraftPr({ branch, base, title, body }) {
      if (state.pr) return state.pr;
      state.pr = {
        number: state.prNumber ?? 101,
        nodeId: `PR_${state.prNumber ?? 101}`,
        url: `https://github.com/octo/demo/pull/${state.prNumber ?? 101}`,
        state: 'open',
        isDraft: true,
        title,
        body,
        headSha: state.headSha,
        headRef: branch,
        baseRef: base,
        baseSha: state.baseSha,
        mergeCommitSha: null,
      };
      return state.pr;
    },
    async postCommentIdempotent({ number, marker, body, beforeWrite }) {
      state.commentCalls++;
      const existing = state.comments.find((c) => c.number === number && c.marker === marker);
      if (existing) return { ...existing, reused: true };
      await overrides.beforeComment?.(state, { number, marker, body });
      if (beforeWrite) {
        await overrides.beforePlanPublication?.(state);
        await beforeWrite();
      }
      const comment = {
        id: state.comments.length + 1,
        number,
        marker,
        body: sanitizeText(body),
        url: `https://github.com/octo/demo/issues/${number}#issuecomment-${state.comments.length + 1}`,
        reused: false,
      };
      state.comments.push(comment);
      await overrides.afterComment?.(state, comment);
      return comment;
    },
    async findPublishedProof({ number, marker, bodyHash }) {
      const matches = state.comments.filter((row) => row.number === number && row.marker === marker &&
        digest(`${row.marker}\n${row.body}`) === bodyHash);
      if (matches.length !== 1) return null;
      const { id, url } = matches[0];
      return { id, url, hash: bodyHash };
    },
    async postReviewIdempotent({ pr, headSha, marker, body, reconcileOnly, beforeWrite }) {
      const existing = state.reviews.find((r) => r.pr === pr && r.marker === marker);
      if (existing) return { ...existing, reused: true };
      if (reconcileOnly) throw new Error('Review publication outcome unverified.');
      await overrides.beforeReview?.('prepared', state);
      await beforeWrite?.();
      await overrides.beforeReview?.('launched', state);
      const review = {
        id: state.reviews.length + 1,
        pr,
        headSha,
        marker,
        body: sanitizeText(body),
        url: `https://github.com/octo/demo/pull/${pr}#pullrequestreview-${state.reviews.length + 1}`,
        reused: false,
      };
      state.reviews.push(review);
      overrides.afterReview?.(state);
      return review;
    },
    async findPublishedReview({ pr, headSha, marker, bodyHash, strict }) {
      await overrides.beforeReviewRead?.(state);
      const matches = state.reviews.filter((r) =>
        r.pr === pr && r.headSha === headSha && r.marker === marker && digest(r.body) === bodyHash);
      if (strict && (matches.length > 1 || state.reviews.filter((r) => r.marker === marker).length !== matches.length)) {
        throw new Error('Review publication readback is duplicate or contradictory.');
      }
      if (matches.length !== 1) return null;
      const { id, url, body } = matches[0];
      return { id, url, hash: digest(`${marker}\n${body}`) };
    },
    async verifyPublication({ kind, number, headSha, ref }) {
      if (kind === 'proof') state.proofReads++;
      await overrides.beforePublicationRead?.(state, kind);
      const rows = kind === 'review' ? state.reviews : state.comments;
      return rows.some((row) => row.id === ref.id && row.url === ref.url &&
        digest(`${row.marker}\n${row.body}`) === ref.hash &&
        (kind === 'review' ? row.pr === number && row.headSha === headSha : row.number === number));
    },
    async inspectCi() {
      state.ciCalls++;
      if (overrides.inspectCi) return overrides.inspectCi(state);
      return { status: 'passed', checks: [{ name: 'ci', conclusion: 'success' }], failedChecks: [], logTail: '' };
    },
    async evaluateMergeGate(params) {
      if (overrides.evaluateMergeGate) return overrides.evaluateMergeGate(state, params);
      if (state.autoMerge || state.entry && state.entry.id !== params.ownedEntry) {
        return { eligible: false, reason: 'External native auto-merge or queue intent.' };
      }
      return { policyPin: state.pins ?? 'verified-pins', fingerprint: 'gate', method: 'squash', ...state.mergeGate };
    },
    async markReady({ beforeDispatch }) {
      await beforeDispatch('ready');
      state.readyCalls++;
      state.effects.push('ready');
      if (state.pr) state.pr = { ...state.pr, isDraft: false };
      await overrides.afterReady?.(state);
      return state.pr;
    },
    async squashMerge({ headSha, baseSha, beforeDispatch }) {
      await beforeDispatch('merge');
      state.mergeCalls++;
      state.effects.push('merge');
      if (overrides.squashMerge) return overrides.squashMerge(state, { headSha, baseSha });
      if (state.baseSha !== baseSha) return { merged: false, baseMoved: true, liveBase: state.baseSha };
      if (state.pr) state.pr = { ...state.pr, state: 'merged', isDraft: false, mergeCommitSha: MERGE_SHA };
      return { merged: true, mergeCommitSha: MERGE_SHA, baseRepoFullName: 'octo/demo', issueClosed: true };
    },
    async enqueue({ beforeDispatch, nodeId, baseSha, headSha }) {
      await beforeDispatch('enqueue');
      state.effects.push('enqueue');
      state.entry = { id: 'entry-1', nodeId, baseSha, headSha, actor: 'alice' };
      await overrides.afterEnqueue?.(state);
      return state.entry;
    },
    async withdraw({ beforeDispatch, entry }) {
      await beforeDispatch('withdraw');
      state.effects.push('withdraw:' + entry.id);
      state.entry = null;
      await overrides.afterWithdraw?.(state);
      return { removedEntryId: entry.id };
    },
    async verifyQueueOutcome() { return state.queueOutcome; },
  };

  return { state, realityFactory: () => ({ ...reality, ...overrides.reality }) };
}

test('sanitize redacts recognizable secrets without mangling prose', () => {
  const input = [
    'Normal architecture finding with detailed explanation.',
    'Token: ghp_1234567890abcdefghijklmnopqrstuvwx',
    'Fine-grained: github_pat_11ABCDEF1234567890_abcdefghijklmnopqrstuvwxyz',
    'Header: Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.abcdef123456.sig',
    'AWS: AKIAIOSFODNN7EXAMPLE',
    'URL: https://alice:supersecretpassword@github.com/octo/demo.git',
    '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----',
  ].join('\n');

  const cleaned = sanitizeText(input);
  assert.match(cleaned, /Normal architecture finding/);
  assert.doesNotMatch(cleaned, /ghp_123456/);
  assert.doesNotMatch(cleaned, /github_pat_11/);
  assert.doesNotMatch(cleaned, /eyJhbGciOi/);
  assert.doesNotMatch(cleaned, /AKIAIOSFODNN7EXAMPLE/);
  assert.doesNotMatch(cleaned, /supersecretpassword/);
  assert.doesNotMatch(cleaned, /MIIEowIBAAKCAQEA/);
  assert.match(cleaned, /\[REDACTED/);
  assert.equal(clipTail('abcdef', 3), '...[truncated]\ndef');
});

const progressTime = Date.parse('2026-12-12T04:06:25.987Z');
function liveEvents(logs, report, issue = 42) {
  assert.equal(logs.at(-1), report);
  return logs.slice(0, -1).map((line) => {
    const fields = line.split(' | ');
    assert.equal(fields.length, 8, line);
    assert.match(fields[0], new RegExp(`^\\[\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\dZ\\] Issue #${issue}$`));
    assert.match(fields[1], /^(none|PR #[1-9]\d*)$/);
    assert.ok(fields.slice(2, 6).every(Boolean));
    assert.ok([...fields[3]].length <= 48, line);
    assert.match(fields[6], /^(—|(?:\d+:)?\d+:\d\d)$/);
    assert.match(fields[7], /^(Pending AIC|Unavailable AIC|No model call|\d+(?:\.\d+)?(?:e[+-]\d+)? AIC(?: \((?:partial|so far|subtotal)(?:, (?:so far|subtotal))*\))?) \|$/);
    assert.doesNotMatch(line, /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u);
    return fields.slice(1);
  });
}

test('v2 reporter emits exact fixed fields, item-local verified PR and event timing/usage', () => {
  const logs = [];
  function reporter(issue) {
    return createV2Reporter({ ctx: { log: (line) => logs.push(line) }, scope: makeScope({ issue }), now: () => progressTime,
      modelName: (id) => id === 'catalog-review-id' ? 'Catalog Review Model' : undefined });
  }
  const first = reporter(212);
  const second = reporter(213);
  first.logPhase('Plan', 'started', 'Private plan summary, not a live field.', {
    statusLabel: 'Drafting plan', model: 'gpt-6.2-sol', reasoningEffort: 'high', elapsedMs: 163_999, usage: 'pending', pr: 999,
  });
  first.observeVerifiedPr('999');
  first.logPhase('Plan', 'blocked', '', { usage: 'complete', elapsedMs: -1, aiCredits: -1 });
  first.observeVerifiedPr(123);
  first.logPhase('Review', 'passed', '', {
    statusLabel: 'Review passed', model: 'catalog-review-id', reasoningEffort: 'medium', elapsedMs: 6_323_000, aiCredits: 42.5,
  });
  first.observeVerifiedPr(456);
  first.logDiagnostic('Build', 'Candidate published', { elapsedMs: 0 });
  second.logEntry('Started');
  first.logPhase('Review', 'passed', '', { model: 'claude-opus-4.6', reasoningEffort: 'xhigh', elapsedMs: 3_600_000, aiCredits: 0 });
  first.logPhase('Review', 'passed', '', { reasoningEffort: 'none', elapsedMs: 3_599_999, aiCredits: 0.00001 });
  first.logDiagnostic('Test', 'Passed', { elapsedMs: NaN });
  assert.deepEqual(logs, [
    '[2026-12-12T04:06:25Z] Issue #212 | none | Plan | Drafting plan | GPT 6.2 Sol | High | 2:43 | Pending AIC |',
    '[2026-12-12T04:06:25Z] Issue #212 | none | Plan | Blocked | Unknown | Unknown | — | Unavailable AIC |',
    '[2026-12-12T04:06:25Z] Issue #212 | PR #123 | Review | Review passed | Catalog Review Model | Medium | 1:45:23 | 42.5 AIC |',
    '[2026-12-12T04:06:25Z] Issue #212 | PR #123 | Build | Candidate published | — | — | 0:00 | No model call |',
    '[2026-12-12T04:06:25Z] Issue #213 | none | Factory | Started | — | — | — | No model call |',
    '[2026-12-12T04:06:25Z] Issue #212 | PR #123 | Review | Passed | Claude Opus 4.6 | Extra high | 1:00:00 | 0 AIC |',
    '[2026-12-12T04:06:25Z] Issue #212 | PR #123 | Review | Passed | Unknown | None | 59:59 | 0.00001 AIC |',
    '[2026-12-12T04:06:25Z] Issue #212 | PR #123 | Test | Passed | — | — | — | No model call |',
  ]);
});

test('v2 reporter redacts and bounds malformed live fields independently of summary recording', () => {
  const logs = [];
  const ctx = { log: (line) => logs.push(line) };
  const reporter = createV2Reporter({ ctx, scope: makeScope(), now: () => progressTime,
    modelName: () => '\x1b[31mModel\x1b[0m|\u2028 token=ghp_1234567890abcdefghijklmnopqrstuvwx' });
  reporter.logPhase('Plan|\r\n\u2029\0next', 'observed', 'Detailed but redacted evidence.', {
    statusLabel: `ghp_1234567890abcdefgh\x1b[4mijklmnopqrstuvwx | ${'🔍'.repeat(70)}`,
    usage: 'complete', reasoningEffort: 'High\r\n|',
  });
  const [line] = logs;
  const fields = line.split(' | ');
  assert.equal(fields.length, 8);
  assert.equal(fields[2], 'Plan¦ next');
  assert.match(fields[3], /^\[REDACTED: token\] ¦ 🔍/u);
  assert.equal([...fields[3]].length, 48);
  assert.match(fields[4], /^Model¦ token=\[REDACTED/u);
  assert.equal(fields[5], 'Unknown');
  assert.doesNotMatch(line, /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]|ghp_123456|ijklmnopqrstuvwx/u);

  ctx.log = () => { throw new Error('Disconnected log sink'); };
  reporter.logPhase('Test', 'passed', 'Keep passing check details in the summary.');
  assert.match(reporter.formatFinishTable({ status: 'verified-draft', endpoint: 'draft' }), /Keep passing check details/);
});

test('v2 happy path: private Plan, compact logs through a retry, and verified draft despite a throwing sink', async () => {
  async function run({ throwing = false, mismatch = false } = {}) {
    const { state, realityFactory } = makeFakeReality();
    let clock = progressTime;
    let reads = 0;
    const wf = defineAutonomousWorkflow({ now: () => clock, realityFactory: () => {
      const reality = realityFactory();
      return { ...reality, async readPr(...args) {
        const live = await reality.readPr(...args);
        return mismatch && ++reads === 1 ? { ...live, number: 999, headSha: HEAD_SHA_2 } : live;
      } };
    }, sleep: async () => {} });
    const calls = [];
    const { ctx, getInputCalls, phases, logs } = makeFakeContext({
      scope: makeScope({ endpoint: 'draft', baseSha: INPUT_SHA }),
      reviewLenses: ['architecture'],
      phases: { plan: { model: 'gpt-6.2-sol', reasoningEffort: 'high' },
        review: { model: 'claude-opus-4.6', reasoningEffort: 'max' } },
    }, async (prompt, { label }) => {
      calls.push(label);
      if (label.startsWith('v2:plan:')) {
        assert.match(prompt, /Optional shared context:.*workloom:communicate for \{"kind":"issue","host":"github\.com","repository":"octo\/demo","issue":42\}/);
        assert.match(prompt, /Consult read-only; propose any write/);
        if (label.endsWith('try-1')) {
          clock += 163_950;
          throw new Error('PRIVATE_RETRY_ERROR |\r\n\u2028 ghp_1234567890abcdefghijklmnopqrstuvwx');
        }
        return { plan: '## Plan\nEdit `src/index.mjs` and add tests.', blocked: false, reason: '' };
      }
      if (label.startsWith('v2:plan-review:')) {
        assert.doesNotMatch(prompt, /Optional shared context:/);
        return { verdict: 'clean', summary: 'Clear, minimal, and complete.' };
      }
      if (label.startsWith('v2:build:')) {
        state.headSha = HEAD_SHA_1;
        state.commitsAhead = 1;
        return { done: true, summary: `Implemented change and committed. Local scratch hash: ${INPUT_SHA}.`, blocked: false, reason: '' };
      }
      if (label.startsWith('v2:review:')) {
        assert.doesNotMatch(prompt, /Optional shared context:/);
        clock += 6_323_000;
        return { verdict: 'clean', summary: 'Looks solid.', aiCredits: 42.5 };
      }
      throw new Error(`Unexpected label: ${label}`);
    });
    if (throwing) ctx.log = (line) => { logs.push(line); throw new Error('Host log channel disconnected'); };
    const out = await wf.run(ctx);
    return { out, state, calls, logs, phases, inputCalls: getInputCalls() };
  }

  const baseline = await run();
  const { out, state, calls, logs, phases, inputCalls } = baseline;
  assert.equal(out.status, 'verified-draft', out.blocker);
  assert.equal(out.endpoint, 'draft');
  assert.equal(out.pr, 101);
  assert.equal(out.headSha, HEAD_SHA_1);
  assert.equal(out.planUrl, null);
  assert.equal(state.comments.length, 1); // proof only, no plan comment
  assert.equal(state.reviews.length, 1);
  assert.equal(state.readyCalls, 0);
  assert.equal(state.mergeCalls, 0);
  assert.equal(inputCalls, 0);
  assert.deepEqual(calls.filter((label) => label.startsWith('v2:plan:')), ['v2:plan:r1:try-1', 'v2:plan:r1:try-2']);
  assert.deepEqual(
    phases.map((p) => p.name),
    ['Discover', 'Plan', 'Review', 'Build', 'Test', 'Review', 'Prove'],
  );
  const events = liveEvents(logs, out.report);
  assert.deepEqual(events[0], ['none', 'Factory', 'Started', '—', '—', '—', 'No model call |']);
  assert.ok(events.some((row) => row.join(' | ') === 'none | Plan | Drafting plan (1/3) | GPT 6.2 Sol | High | — | Pending AIC |'));
  assert.ok(events.some((row) => row.join(' | ') === 'none | Plan | Attempt failed (1/3); retrying | GPT 6.2 Sol | High | 2:43 | Unavailable AIC |'));
  assert.ok(events.some((row) => row.join(' | ') === 'PR #101 | Review | Review passed | Claude Opus 4.6 | Maximum | 1:45:23 | Unavailable AIC |'));
  const published = events.findIndex(([, phase, status]) => phase === 'Build' && status === 'Published candidate');
  assert.ok(published > 0);
  assert.ok(events.slice(0, published).every(([pr]) => pr === 'none'));
  assert.ok(events.slice(published).every(([pr]) => pr === 'PR #101'));
  assert.ok(events.some(([, phase, status]) => phase === 'Prove' && status === 'Proof published'));
  assert.doesNotMatch(logs.join('\n'), /PRIVATE_RETRY_ERROR|ghp_123456|Local scratch hash|42\.5 AIC/);
  assert.match(out.report, /Completed implement \(1 commit\(s\) ahead\)/);
  assert.ok(out.report.includes(`[PR #101](${PUBLIC_ROOT}/pull/101) (${commitLink(PUBLIC_ROOT, HEAD_SHA_1)})`));
  assert.ok(out.report.includes(`main @ ${commitLink(PUBLIC_ROOT, BASE_SHA)}`));
  assert.ok(out.report.includes(`[Review](${out.reviewUrl})`));
  assert.ok(out.report.includes(`[Proof](${out.proofUrl})`));
  assert.match(out.report, /\| Phase \| Status \| Summary \| Elapsed \| AIC \| Model \| Thinking \|/);
  assert.match(out.report, /\| \*\*Total\*\* \|/);
  assert.deepEqual(await run({ throwing: true }), baseline);

  const mismatched = await run({ mismatch: true });
  assert.equal(mismatched.out.status, 'verified-draft', mismatched.out.blocker);
  const mismatchEvents = liveEvents(mismatched.logs, mismatched.out.report);
  assert.ok(mismatchEvents.some(([pr, , status]) => pr === 'none' && status === 'Publication not verified'));
  assert.ok(mismatchEvents.some(([pr, , status]) => pr === 'PR #101' && status === 'Review passed'));
  assert.ok(mismatchEvents.every(([pr]) => pr !== 'PR #999'));
});

test('#190 reconciles v2 progress and totals with the exact native attempts', async () => {
  async function run(mode) {
    let clock = progressTime;
    const calls = [], agents = [];
    const { state, realityFactory } = makeFakeReality({
      runValidation: ({ headSha }) => headSha === HEAD_SHA_1
        ? { ok: false, failedCommand: 'npm test', outputTail: 'Regression', passed: ['git diff --check'] }
        : { ok: true, passed: ['git diff --check', 'npm test'] },
    });
    const wf = defineAutonomousWorkflow({ now: () => clock, realityFactory, sleep: async () => {} });
    const { ctx, logs } = makeFakeContext({
      scope: makeScope({ endpoint: 'draft', baseSha: INPUT_SHA }), reviewLenses: ['architecture', 'security'],
    }, async (_prompt, { label }) => {
      calls.push(label);
      const failed = label === 'v2:plan:r1:try-1';
      const architecture = label.includes(':architecture:');
      const credits = label.startsWith('v2:plan:') ? failed ? 1.25 : 2.5
        : label.startsWith('v2:plan-review:') ? architecture ? 0 : undefined
        : label.startsWith('v2:build:') ? 4 : label.startsWith('v2:address:') ? 5 : architecture ? 6 : 7;
      const agent = {
        runId: ctx.runId, attempt: 1, label, agentId: `a${calls.length}`, toolCallId: `t${calls.length}`,
        startedAt: clock++, completedAt: clock, status: failed ? 'failed' : 'completed',
        ...(credits !== undefined && { consumedNanoAiu: credits * 1_000_000_000 }),
      };
      agents.push(agent, { ...agent }, { ...agent, runId: 'unrelated', consumedNanoAiu: 500_000_000_000 });
      if (failed) throw new Error('Failed but metered planner attempt');
      if (label.startsWith('v2:plan:')) return { plan: '## Plan\nEdit `src/index.mjs`.', blocked: false, reason: '' };
      if (/^v2:(?:build|address):/.test(label)) {
        state.headSha = label.startsWith('v2:build:') ? HEAD_SHA_1 : HEAD_SHA_2;
        state.commitsAhead++;
        return { done: true, summary: 'Updated and committed.', blocked: false };
      }
      return cleanReview();
    });
    ctx.session = { workflow: {
      async getRunDetail() {
        if (mode === 'rejected') throw new Error('Native metering unavailable');
        if (mode === 'hung') return new Promise(() => {});
        return { runId: ctx.runId, attempt: 1, agents: [...agents] };
      },
      async getRun() {
        if (mode === 'inclusive') return { runId: ctx.runId, attempt: 1, consumed: { nanoAiu: 30_125_000_000 } };
        return { runId: 'unrelated', attempt: 1, consumed: { nanoAiu: 500_000_000_000 } };
      },
    } };
    const out = await wf.run(ctx);
    assert.equal(out.status, 'verified-draft', out.blocker);
    assert.equal(out.headSha, HEAD_SHA_2);
    return { calls, out, events: liveEvents(logs, out.report) };
  }

  const { calls, out, events } = await run('inclusive');
  for (const [phase, status, usage] of [
    ['Plan', 'Attempt failed (1/3); retrying', '1.25 AIC'],
    ['Plan', 'Plan drafted', '3.75 AIC (subtotal)'],
    ['Review (plan: architecture)', 'Plan lens passed', '0 AIC'],
    ['Build', 'Build completed', '4 AIC'],
    ['Address (fix-tests)', 'Repairs completed', '5 AIC'],
    ['Review (architecture)', 'Lens passed', '6 AIC'],
    ['Review (security)', 'Lens passed', '7 AIC'],
    ['Review', 'Review passed', '13 AIC (subtotal)'],
  ]) {
    assert.ok(events.some(([, p, s, , , , aic]) => p === phase && s === status && aic === `${usage} |`),
      `${phase} ${status} should report ${usage}; got ${events.filter(([, p]) => p === phase).map((row) => row.join(' | '))}`);
  }
  assert.match(out.report, /\| Plan \| Failed \|[^|]*\|[^|]*\| 1\.25 \|/);
  assert.match(out.report, /\| Plan \| Settled \|[^|]*\|[^|]*\| 2\.5 \|/);
  assert.match(out.report, /\| Review \(plan: architecture\) \| Clean \|[^|]*\|[^|]*\| 0 \|/);
  assert.match(out.report, /\| Review \(plan: security\) \| Clean \|[^|]*\|[^|]*\| Unavailable \|/);
  assert.match(out.report, /\| Test \| Passed \|[^|]*\|[^|]*\| No model call \|/);
  assert.match(out.report, /\| Address \(fix-tests\) \| Passed \|[^|]*\|[^|]*\| 5 \|/);
  assert.match(out.report, /\| Review \(architecture\) \| Passed \|[^|]*\|[^|]*\| 6 \|/);
  assert.match(out.report, /\| Review \(security\) \| Passed \|[^|]*\|[^|]*\| 7 \|/);
  assert.match(out.report, /Breakdown: 7\/8 .* \| 30\.125 \(native total\) \|/);
  const fallback = await run('partial');
  assert.match(fallback.out.report, /Breakdown: 7\/8 .* \| 25\.75 \(partial\) \|/);
  for (const mode of ['rejected', 'hung']) {
    const unavailable = await run(mode);
    assert.deepEqual(unavailable.calls, calls);
    assert.match(unavailable.out.report, /Breakdown: 0\/8 .* \| Unavailable \|/);
  }
});

test('#190 resumed observations keep same-label attempts disjoint and never assign ambiguous usage', () => {
  let now = progressTime;
  const ctx = { runId: 'resumed', log() {} };
  const meter = createV2Usage({ ctx, now: () => now });
  const label = 'v2:plan:r1:try-1';
  const old = { runId: ctx.runId, attempt: 1, label, agentId: 'first', toolCallId: 'call-1', status: 'failed',
    startedAt: now - 20, completedAt: now - 10, consumedNanoAiu: 1_000_000_000 };
  const observe = (...agents) => meter.observe({ runId: ctx.runId, attempt: 2, agents: [old, { ...old }, ...agents] });
  observe();
  const retry = meter.start('Plan', label, {});
  const current = { runId: ctx.runId, attempt: 2, label, agentId: 'second', toolCallId: 'call-2',
    startedAt: now++, status: 'running', consumedNanoAiu: 2_000_000_000 };
  observe(current);
  const reporter = createV2Reporter({ ctx, scope: makeScope(), meter, now: () => now });
  reporter.logPhase('Plan', 'started', '', { usage: 'pending', attempts: [retry] });
  assert.match(reporter.formatFinishTable({ status: 'paused' }), /\| 2 \(so far\) \|/);
  meter.settle(retry, 'settled');
  const complete = { ...current, status: 'completed', completedAt: now, consumedNanoAiu: 3_000_000_001 };
  observe(complete, { ...complete });
  observe(current);
  const result = () => reporter.formatFinishTable({ status: 'verified-draft' });
  assert.match(result(), /Retained native attempt from this run\.[^|\n]*\|[^|]*\| 1 \|/);
  assert.match(result(), /Breakdown: 2\/2 .* \| 4\.000000001 \(partial\) \|/);
  observe({ ...complete, toolCallId: 'different-call' });
  assert.match(result(), /Breakdown: 1\/2 .* \| 1 \(partial\) \|/);
});

test('#355 native v2 preserves safe private-Plan Build blockers without exposing private evidence', async (t) => {
  const privatePlan = 'Implement the selected behavior.\nPRIVATE_PLAN_SENTINEL';
  const safe = '#187 is open; its family resolver is absent. Merge #187, then restart Build from the updated base.';
  const token = 'ghp_1234567890abcdefghijklmnopqrstuvwx';
  const path = 'C:\\Users\\Jane Doe\\private\\plan.md';
  for (const [name, reason, expected] of [
    ['safe', safe, safe],
    ['token', `Missing access for ${token}. Retry after access is restored.`, 'Missing access for [REDACTED: token]. Retry after access is restored.'],
    ['path', `Missing prerequisite at "${path}". Restore it.`, 'Missing prerequisite at [REDACTED: local path]. Restore it.'],
    ['private plan', 'The Plan says PRIVATE_PLAN_SENTINEL; no source edit is possible.', null],
    ['empty', '   ', null],
    ['only a token', token, null],
    ['only a path', path, null],
  ]) await t.test(name, async () => {
    const scope = makeScope({ issue: 355 });
    const journal = memoryJournal();
    const fx = beginRepairScenario({ scope, fixtureJournal: journal });
    const admission = await fx.start();
    const native = fx.runs.get(admission.runId);
    let builds = 0;
    const out = await fx.run(admission, (_prompt, { label }) => {
      assert.match(label, /^v2:build:/);
      builds++;
      return { done: false, blocked: true, reason, summary: 'PRIVATE_PLAN_SENTINEL' };
    }, { planHandler: (_prompt, { label }) => label.startsWith('v2:plan:')
      ? { plan: privatePlan, blocked: false, reason: '' } : { verdict: 'clean' } });
    assert.equal(builds, 1);
    assert.equal(out.status, 'blocked');
    assert.equal(out.blocker, expected ?? 'Build reported a blocker; no safe worker detail is available.');
    assert.equal(out.blockerSource, expected ? 'worker' : undefined);
    assert.equal(out.planUrl, null);
    assert.equal(out.pr, null);
    assert.equal(out.headSha, BASE_SHA);
    assert.equal(out.baseSha, BASE_SHA);
    assert.equal(fx.state.pr, null);
    assert.deepEqual(fx.state.comments, []);
    assert.equal(fx.state.pushCalls, 0);
    assert.equal(fx.state.validateCalls, 0);
    assert.doesNotMatch(JSON.stringify({ out, logs: native.logs }), /PRIVATE_PLAN_SENTINEL|ghp_123456|Jane Doe/);
    const outcome = journal.read(`${native.args.repairItem.key}:outcome:0`);
    assert.equal(outcome.status, 'blocked');
    assert.equal(outcome.authored, false);
    assert.deepEqual(outcome.diagnostic, expected ? { source: 'worker', reason: expected } : undefined);
    const status = await fx.action({ action: 'status', repository: scope.repository, issue: scope.issue });
    assert.ok(status.report.includes(out.blocker));
  });
});

test('#355 source diagnostics bound and redact private review excerpts without losing safe dependency text', () => {
  const privatePlan = 'A distinctive sequence of private implementation words must not appear in reports.';
  const privateReview = { evidence: 'PRIVATE_REVIEW_SENTINEL', finding: 'An exact private reviewer observation must not be disclosed.' };
  assert.equal(sourceWorkerDiagnostic('A distinctive sequence of private implementation words must not appear in reports.', privatePlan), null);
  assert.equal(sourceWorkerDiagnostic('Review said PRIVATE_REVIEW_SENTINEL.', [privateReview]), null);
  assert.equal(sourceWorkerDiagnostic('Review said: An exact private reviewer observation must not be disclosed.', [privateReview]), null);
  assert.deepEqual(sourceWorkerDiagnostic('Waiting for #187 before Build.', [privatePlan, privateReview]),
    { source: 'worker', reason: 'Waiting for #187 before Build.' });
  assert.deepEqual(sourceWorkerDiagnostic('Access failed at /home/developer/private/file. Retry.', []),
    { source: 'worker', reason: 'Access failed at [REDACTED: local path]. Retry.' });
  const bounded = sourceWorkerDiagnostic('x'.repeat(1_000), []);
  assert.equal(bounded.reason.length, 300);
});

const buildMinute = 60_000;
const timedBuild = (line) => /\| Build \| [^|]+ \| [^|]+ \| [^|]+ \| [\d:]+ \| Pending AIC \|$/.test(line);

async function deferredBuild({ disabled = false, startedDelay = 0, sinkError = false, terminalCursor = true } = {}) {
  const { state, realityFactory } = makeFakeReality();
  const scope = makeScope({ endpoint: 'draft', baseSha: INPUT_SHA });
  const journal = memoryJournal();
  const controller = new AbortController();
  const dispatched = Promise.withResolvers();
  const builder = Promise.withResolvers();
  const timers = new Map();
  const events = [], calls = [];
  let clock = progressTime, reads = 0, onRead;
  const { ctx, logs } = makeFakeContext({ scope, reviewLenses: ['architecture'] }, async (_prompt, { label }) => {
    calls.push(label);
    if (label.startsWith('v2:plan:')) return { plan: '## Plan\nEdit `src/index.mjs`.', blocked: false, reason: '' };
    if (label.startsWith('v2:plan-review:') || label.startsWith('v2:review:')) return { verdict: 'clean', summary: 'Clear.' };
    assert.match(label, /^v2:build:/);
    native.agents.push({ runId: ctx.runId, label, agentId: 'builder-a', toolCallId: 'build-call-a',
      status: 'running', startedAt: clock + startedDelay });
    dispatched.resolve();
    return builder.promise;
  });
  const native = { runId: ctx.runId, workflowName: workflowV2Name, status: 'running', attempt: 1, revision: 1,
    liveAgentCount: 1, agents: [] };
  ctx.signal = controller.signal;
  ctx.phase = (title) => { native.currentPhase = { title }; };
  ctx.session = {
    workflow: {
      async getRun(runId) { assert.equal(runId, ctx.runId); return native; },
      async getRunDetail(runId) { assert.equal(runId, ctx.runId); return native; },
      async resume() { assert.fail('Active resume must not start another attempt'); },
    },
    rpc: { eventLog: { async read(query) {
      reads++;
      assert.deepEqual(query.agentIds, ['builder-a']);
      assert.equal(query.includeEphemeral, true);
      await onRead?.();
      const offset = Number(query.cursor ?? 0);
      const end = Math.min(offset + 2, events.length);
      const hasMore = end < events.length;
      return { cursorStatus: 'ok', ...(hasMore || terminalCursor ? { cursor: String(end) } : {}),
        hasMore, events: events.slice(offset, end) };
    } } },
  };
  if (sinkError) {
    const log = ctx.log;
    ctx.log = (line) => {
      log(line);
      if (timedBuild(line)) return Promise.reject(new Error('Host sink unavailable.'));
    };
  }
  const wf = defineAutonomousWorkflow({ now: () => clock, realityFactory, journal, sleep: async () => {},
    buildProgressTimers: {
      set(callback, ms) {
        if (disabled) throw new Error('Timer unavailable.');
        const key = Symbol();
        timers.set(key, { callback, at: clock + ms });
        return key;
      },
      clear(key) { timers.delete(key); },
    } });
  const key = v2IssueKey(scope);
  journal.claim(`${key}:attempt-1:reserve`, { scope, attempt: 1 });
  journal.claim(`${key}:attempt-1:native`, { scope, attempt: 1, runId: ctx.runId });
  const result = wf.run(ctx);
  await Promise.race([dispatched.promise, result.then(() => assert.fail('Build was not dispatched'))]);
  return {
    native, journal, controller, calls, logs, timers, state,
    activity: () => logs.filter(timedBuild).map((line) => line.split(' | ').slice(2, 7)),
    reads: () => reads,
    eventRead(handler) { onRead = handler; },
    tool(type, toolCallId, toolName, data = {}, agentId = 'builder-a') {
      const privatePayload = 'ghp_1234567890abcdefghijklmnopqrstuvwx PRIVATE_PLAN E:\\private\\source\n|';
      events.push({ agentId, type: `tool.execution_${type}`, timestamp: new Date(clock).toISOString(),
        data: { toolCallId, toolName, arguments: privatePayload, result: privatePayload, ...data } });
    },
    async advance(ms) {
      clock = progressTime + ms;
      for (const [key, { callback, at }] of timers) if (clock >= at) {
        timers.delete(key);
        callback();
      }
      await new Promise(setImmediate);
    },
    resume: () => handleV2Action({ session: ctx.session, journal,
      args: { action: 'resume', host: scope.host, repository: scope.repository, issue: scope.issue } }),
    finish(success = true) {
      if (success) Object.assign(state, { headSha: HEAD_SHA_1, commitsAhead: 1 });
      builder.resolve({ done: success, blocked: !success, reason: success ? '' : 'Builder stopped.' });
      return result;
    },
  };
}

test('#190 the existing Build heartbeat reports native credits so far', async () => {
  const build = await deferredBuild();
  await build.advance(5 * buildMinute);
  assert.ok(build.logs.some(timedBuild));
  const [worker] = build.native.agents;
  worker.consumedNanoAiu = 1_500_000_000;
  await build.advance(10 * buildMinute);
  assert.ok(build.logs.some((line) => /\| Build \| .* \| 10:00 \| 1\.5 AIC \(so far\) \|$/.test(line)));
  Object.assign(worker, { status: 'completed', completedAt: progressTime + 10 * buildMinute, consumedNanoAiu: 2_500_000_000 });
  const out = await build.finish();
  assert.match(out.report, /\| Build \| Passed \|[^|]*\|[^|]*\| 2\.5 \|/);
  assert.match(out.report, /\| \*\*Total\*\* \|[^|\n]*\|[^|\n]*\|[^|\n]*\| 2\.5 \(partial\) \|/);
});

test('#280 reports exact-attempt Build progress at five-minute boundaries without backfilling', async () => {
  const build = await deferredBuild({ terminalCursor: false });
  const expectations = [];
  const expected = (status, elapsed) => {
    expectations.push(['Build', status, 'Unknown', 'Unknown', elapsed]);
    assert.deepEqual(build.activity(), expectations);
  };
  await build.advance(5 * buildMinute - 1);
  build.tool('start', 'read', 'view');
  build.tool('complete', 'read', null, { success: true });
  build.tool('start', 'edit', 'apply_patch');
  assert.deepEqual(build.activity(), []);
  assert.equal(build.reads(), 0);
  await build.advance(5 * buildMinute);
  expected('Read; now editing files', '5:00');
  assert.equal((await build.resume()).nativeStatus, 'running');
  assert.equal((await build.resume()).runId, build.native.runId);
  assert.equal(build.timers.size, 1);

  await build.advance(10 * buildMinute - 1);
  build.tool('complete', 'edit', null, { success: true });
  build.tool('start', 'command', 'powershell');
  assert.equal(build.activity().length, 1);
  await build.advance(10 * buildMinute);
  expected('Edited; now running command', '10:00');

  await build.advance(15 * buildMinute - 1);
  build.tool('complete', 'command', null, { success: false });
  build.tool('complete', 'unmatched', null, { success: true });
  await build.advance(15 * buildMinute);
  expected('No new action verified; last: edit; waiting', '15:00');

  await build.advance(19 * buildMinute);
  build.tool('start', 'missed', 'view');
  build.tool('complete', 'missed', null, { success: true });
  await build.advance(26 * buildMinute);
  assert.equal(build.activity().length, 3);
  assert.equal((await build.resume()).nativeStatus, 'running');
  build.tool('start', 'change', 'apply_patch');
  build.tool('complete', 'change', null, { success: true });
  build.tool('start', 'check', 'powershell');
  build.tool('complete', 'check', null, { success: true });
  build.tool('start', 'next-check', 'powershell');
  await build.advance(30 * buildMinute);
  expected('Read, edited, ran commands; now running command', '30:00');
  assert.equal(build.state.pushCalls, 0, 'Reports precede the Builder result and delivery');
  assert.doesNotMatch(build.logs.join('\n'), /PRIVATE_PLAN|ghp_123456|E:\\private\\source/);
  const result = await build.finish();
  assert.equal(result.status, 'verified-draft', result.blocker);
  assert.doesNotMatch(result.report, /No new action verified|now editing files/);
  assert.equal(build.timers.size, 0);
  assert.equal(build.calls.filter((label) => label.startsWith('v2:build:')).length, 1);
  assert.ok(liveEvents(build.logs, result.report).some(([, phase, status]) => phase === 'Build' && status === 'Implementing plan'));
  assert.ok(liveEvents(build.logs, result.report).some(([, phase, status]) => phase === 'Build' && status === 'Build completed'));
});

test('#280 stops Build progress on early settlement, pause, reset, phase exit and replacement', async () => {
  const early = await deferredBuild();
  await early.advance(5 * buildMinute - 1);
  assert.equal((await early.finish()).status, 'verified-draft');
  await early.advance(5 * buildMinute);
  assert.deepEqual(early.activity(), []);
  assert.equal(early.reads(), 0);

  const delayed = await deferredBuild({ startedDelay: 500 });
  await delayed.advance(5 * buildMinute);
  assert.deepEqual(delayed.activity(), []);
  await delayed.advance(5 * buildMinute + 500);
  assert.equal(delayed.activity()[0].at(-1), '5:00');
  await delayed.finish();

  for (const exit of ['settled', 'cancelled', 'paused', 'reset', 'phase exit', 'replacement', 'new attempt']) {
    const build = await deferredBuild();
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    build.eventRead(() => { entered.resolve(); return release.promise; });
    await build.advance(buildMinute);
    build.tool('start', 'read', 'view');
    build.tool('complete', 'read', null, { success: true });
    await build.advance(5 * buildMinute);
    await entered.promise;
    switch (exit) {
      case 'settled': await build.finish(); break;
      case 'cancelled': build.controller.abort(); break;
      case 'paused': build.native.status = 'paused'; break;
      case 'reset': fenceResetRun(build.journal, build.native.runId, { reason: 'test' }); break;
      case 'phase exit': build.native.currentPhase = { title: 'Test' }; break;
      case 'replacement': build.native.agents[0].agentId = 'builder-b'; break;
      case 'new attempt': build.native.attempt++; break;
    }
    release.resolve();
    await build.advance(5 * buildMinute);
    assert.equal(build.timers.size, 0, exit);
    await build.advance(15 * buildMinute);
    assert.deepEqual(build.activity(), [], exit);
    if (exit !== 'settled') await build.finish(false);
  }
});

test('#280 unavailable reporting and a rejected sink preserve successful and failed Build outcomes', async () => {
  async function run(success, disabled) {
    const build = await deferredBuild({ disabled, sinkError: !disabled });
    build.eventRead(() => { throw new Error('Evidence unavailable'); });
    await build.advance(5 * buildMinute);
    assert.equal(build.activity().length, disabled ? 0 : 1);
    if (!disabled) assert.equal(build.activity()[0][1], 'No new action verified; awaiting Builder result');
    const result = await build.finish(success);
    assert.equal(result.status, success ? 'verified-draft' : 'blocked');
    return { result, calls: build.calls, logs: build.logs.filter((line) => !timedBuild(line)), state: build.state };
  }
  for (const success of [true, false]) assert.deepEqual(await run(success, false), await run(success, true));

  const build = await deferredBuild();
  await build.advance(buildMinute);
  build.tool('start', 'old', 'apply_patch');
  build.tool('complete', 'old', null, { success: true });
  build.eventRead(() => { throw new Error('Evidence unavailable'); });
  await build.advance(5 * buildMinute);
  build.eventRead(undefined);
  await build.advance(6 * buildMinute);
  build.tool('start', 'current', 'powershell');
  await build.advance(10 * buildMinute);
  assert.deepEqual(build.activity().map(([, status]) => status), [
    'No new action verified; awaiting Builder result',
    'No new action verified; now running command',
  ]);
  build.tool('complete', 'current', null, { success: true }, 'another-builder');
  await build.advance(15 * buildMinute);
  assert.equal(build.activity().at(-1)[1], 'No new action verified; awaiting Builder result');
  assert.equal((await build.finish()).status, 'verified-draft');
});

test('v2 happy path: publishPlan=true publishes plan comment and merge mode merges exact HEAD', async () => {
  const { state, realityFactory } = makeFakeReality();
  const wf = defineAutonomousWorkflow({ realityFactory, sleep: async () => {} });
  const { ctx, logs } = makeFakeContext(
    { scope: makeScope({ endpoint: 'merge', mergeConsent: '--runner --merge' }), publishPlan: true },
    async (_prompt, { label }) => {
      if (label.startsWith('v2:plan:')) return { plan: '## Plan\nShip cleanly.', blocked: false, reason: '' };
      if (label.startsWith('v2:plan-review:')) return { verdict: 'clean', summary: 'Approved.', blockingFindings: '', advisoryNotes: '', conflictDetail: '' };
      if (label.startsWith('v2:build:')) {
        state.headSha = HEAD_SHA_1;
        state.commitsAhead = 1;
        return { done: true, summary: 'Built and committed.', blocked: false, reason: '' };
      }
      if (label.startsWith('v2:review:')) return { verdict: 'clean', summary: 'Clean.', blockingFindings: '', advisoryNotes: '', conflictDetail: '' };
      throw new Error(`Unexpected label: ${label}`);
    },
  );

  const out = await wf.run(ctx);
  assert.equal(out.status, 'merged');
  assert.equal(out.endpoint, 'merge');
  assert.equal(out.mergeCommit, MERGE_SHA);
  assert.ok(liveEvents(logs, out.report).some(([pr, phase, status]) => pr === 'PR #101' && phase === 'Deliver' && status === 'PR merged'));
  assert.ok(out.report.includes(`Merge commit: ${commitLink(PUBLIC_ROOT, MERGE_SHA)}`));
  assert.ok(out.report.includes(`[Plan](${out.planUrl})`));
  assert.equal(out.issueClosed, true);
  assert.ok(out.planUrl);
  assert.equal(state.comments.length, 2); // plan comment + proof comment
  assert.equal(state.readyCalls, 1);
  assert.equal(state.mergeCalls, 1);
});

test('#116 context recorded while Build is active is verified before Test or publication', async () => {
  const { state, realityFactory } = makeFakeReality({ ownerContext: true });
  const journal = memoryJournal();
  const scope = makeScope();
  const input = ownerContext({ journal, scope, item: 'run-v2-test', runId: 'run-v2-test' });
  let builds = 0, plans = 0, revisedCritiques = 0;
  let receipt;
  const { ctx } = makeFakeContext({ scope }, async (prompt, { label }) => {
    if (label.startsWith('v2:plan:')) {
      plans++;
      if (plans === 2) {
        assert.match(prompt, /check pagination while keeping the original contract/);
        assert.equal(state.validateCalls, 0);
        assert.equal(state.pushCalls, 0);
      }
      return { plan: plans === 1 ? 'Implement the original issue.' : 'Implement the original issue and check pagination.',
        blocked: false, reason: '' };
    }
    if (label.startsWith('v2:plan-review:')) {
      if (label.includes(':r2:')) {
        assert.match(prompt, /Review mode: full/);
        assert.match(prompt, /check pagination/);
        revisedCritiques++;
      }
      return { verdict: 'clean' };
    }
    if (label.startsWith('v2:build:')) {
      builds++;
      receipt = input.receive('Also check pagination while keeping the original contract.');
      assert.equal(receipt.disposition, 'pending');
      state.headSha = HEAD_SHA_1;
      state.commitsAhead = 1;
      return { done: true, summary: 'Built and committed.', blocked: false, reason: '' };
    }
    if (label.startsWith('v2:address:')) {
      assert.match(prompt, /check pagination/);
      assert.equal(state.validateCalls, 0);
      assert.equal(state.pushCalls, 0);
      assert.equal(state.headSha, HEAD_SHA_1);
      assert.equal(input.status().find(({ id }) => id === receipt.id).disposition, 'applied');
      state.headSha = HEAD_SHA_2;
      state.commitsAhead = 2;
      return { done: true, summary: 'Implemented pagination on the original branch.', blocked: false, reason: '',
        sourceAssessment: 'updated', sourceHead: HEAD_SHA_2 };
    }
    if (label.startsWith('v2:review:')) {
      assert.equal(state.headSha, HEAD_SHA_2, 'Test and review must follow the required source revision');
      assert.equal(input.status().find(({ id }) => id === receipt.id).disposition, 'applied');
      return { verdict: 'clean' };
    }
    assert.fail(`Unexpected worker: ${label}`);
  });
  const result = await defineAutonomousWorkflow({ journal, realityFactory, sleep: async () => {} }).run(ctx);
  assert.equal(result.status, 'verified-draft', result.blocker);
  assert.equal(builds, 1);
  assert.equal(plans, 2);
  assert.equal(revisedCritiques, 3);
  assert.equal(state.validateCalls, 1);
  assert.equal(state.pushCalls, 1);
  assert.equal(state.pr.number, 101);
  assert.equal(state.pr.headSha, HEAD_SHA_2);
});

test('#116 v2 rejects a stale source assessment before Test or publication', async () => {
  const { state, realityFactory } = makeFakeReality({ ownerContext: true });
  const journal = memoryJournal();
  const scope = makeScope();
  const input = ownerContext({ journal, scope, item: 'run-v2-test', runId: 'run-v2-test' });
  let built = false;
  const { ctx } = makeFakeContext({ scope }, async (_prompt, { label }) => {
    if (label.startsWith('v2:plan:')) return {
      plan: built ? 'Implement corrected empty results.' : 'Implement the issue.', blocked: false, reason: '',
    };
    if (label.startsWith('v2:plan-review:')) return { verdict: 'clean' };
    if (label.startsWith('v2:build:')) {
      built = true;
      input.receive('Correct empty results on this candidate.');
      state.headSha = HEAD_SHA_1;
      state.commitsAhead = 1;
      return doneWriting;
    }
    if (label.endsWith(':reassess-context')) return {
      ...doneWriting, sourceHead: HEAD_SHA_2, sourceAssessment: 'updated',
    };
    assert.fail(`Unexpected worker: ${label}`);
  });
  const result = await defineAutonomousWorkflow({ journal, realityFactory, sleep: async () => {} }).run(ctx);
  assert.equal(result.status, 'blocked', result.blocker);
  assert.match(result.blocker, /source reassessment did not verify the exact revised candidate/i);
  assert.equal(state.headSha, HEAD_SHA_1);
  assert.deepEqual([state.validateCalls, state.pushCalls, state.reviews.length], [0, 0, 0]);
});

test('#116 issue acceptance reversion requires an exact owner disposition before dependent dispatch', async () => {
  const journal = memoryJournal();
  const scope = makeScope();
  const input = ownerContext({ journal, scope, item: 'run-v2-test', runId: 'run-v2-test' });
  const { state, realityFactory } = makeFakeReality({ ownerContext: true, runValidation: (state, { suite }) => {
    if (state.validateCalls === 1) {
      assert.equal(input.status().find(({ revision }) => revision === 'amended').disposition, 'applied');
      Object.assign(state.issue, { body: baseline, revision: 'reverted', revisionAuthor: 'other-editor' });
    }
    return { ok: true, passed: suite.commands.map(({ label }) => label) };
  } });
  const baseline = state.issue.body;
  let builds = 0, plans = 0, revisedCritiques = 0, reviews = 0;
  let amended;
  const { ctx } = makeFakeContext({ scope }, async (_prompt, { label }) => {
    if (label.startsWith('v2:plan:')) {
      return { plan: `Plan ${++plans} for ${state.issue.body}`, blocked: false, reason: '' };
    }
    if (label.startsWith('v2:plan-review:')) {
      if (plans === 3) revisedCritiques++;
      return { verdict: 'clean' };
    }
    if (label.startsWith('v2:build:')) {
      builds++;
      Object.assign(state.issue, { body: 'Verify empty results as part of the acceptance.', revision: 'amended' });
      await assert.rejects(input.observe(realityFactory()), /Owner context is pending/);
      amended = input.status().find(({ source, revision }) => source === 'issue' && revision === 'amended');
      assert.equal(amended.disposition, 'pending');
      input.decide(amended.id, 'accept');
      state.headSha = HEAD_SHA_1;
      state.commitsAhead = 1;
      return { done: true, summary: 'Built and committed.', blocked: false, reason: '' };
    }
    if (label.endsWith(':reassess-context')) return {
      done: true, sourceHead: state.headSha, sourceAssessment: 'unchanged',
    };
    if (label.startsWith('v2:review:')) {
      reviews++;
      return { verdict: 'clean' };
    }
    assert.fail(`Unexpected worker: ${label}`);
  });
  const wf = defineAutonomousWorkflow({ journal, realityFactory, sleep: async () => {} });
  const held = await wf.run(ctx);
  assert.equal(held.status, 'blocked',
    `Result ${held.status}; Test=${state.validateCalls}, pushes=${state.pushCalls}, Review=${reviews}; ${held.blocker ?? ''}`);
  const reverted = input.status().find(({ source, revision }) => source === 'issue' && revision === 'reverted');
  assert.ok(reverted, `Reverted issue revision was not retained; blocker: ${held.blocker}`);
  assert.equal(reverted.author, 'other-editor');
  assert.equal(reverted.disposition, 'pending');
  assert.equal(input.status().find(({ id }) => id === amended.id).disposition, 'applied');
  assert.deepEqual([builds, plans, state.validateCalls, state.pushCalls, reviews], [1, 2, 1, 0, 0]);

  input.decide(reverted.id, 'reject');
  const rejected = await wf.run(ctx);
  assert.equal(rejected.status, 'blocked', rejected.blocker);
  assert.deepEqual([builds, plans, state.validateCalls, state.pushCalls, reviews], [1, 2, 1, 0, 0]);

  Object.assign(state.issue, { revision: 'owner-reverted', revisionAuthor: 'alice' });
  assert.equal((await wf.run(ctx)).status, 'blocked', 'The rejected observation cannot decide a newer revision');
  const ownerRevision = input.status().find(({ source, revision }) => source === 'issue' && revision === 'owner-reverted');
  assert.equal(ownerRevision.disposition, 'pending');
  input.decide(ownerRevision.id, 'accept');
  const result = await wf.run(ctx);
  assert.equal(result.status, 'verified-draft', result.blocker);
  assert.equal(input.status().find(({ id }) => id === ownerRevision.id).disposition, 'applied');
  assert.deepEqual([builds, plans, revisedCritiques, state.validateCalls, state.pushCalls, state.reviews.length],
    [1, 3, 3, 2, 1, 1]);
  assert.equal(state.pr.headSha, HEAD_SHA_1);
});

test('#116 issue acceptance reversion with colliding provider metadata requires a new decision', async () => {
  const a = { body: 'Verify empty results.', revision: '2026-12-14T12:00:01Z', revisionAuthor: 'other-editor' };
  const b = { ...a, body: 'Verify cursor pagination instead.' };
  const h = deliveryHarness({ ownerContext: true, endpoint: 'draft', reassessContext: (state) => ({
    done: true, sourceHead: state.headSha, sourceAssessment: 'unchanged',
  }), runValidation(state, { suite }) {
    const next = [a, b, a][state.validateCalls - 1];
    if (next) Object.assign(state.issue, next);
    return { ok: true, passed: suite.commands.map(({ label }) => label) };
  } });
  h.hostRequest();
  // Use the supported Plan allowance that fits the initial Plan and three independently reviewed revisions.
  const admission = await handleV2Action({ session: h.session, journal: h.journal, workflowV2: { name: workflowV2Name },
    invocation: { sessionId: h.session.sessionId }, boundedPlan: true,
    verifyActor: () => ({ login: 'alice', id: 17 }),
    args: { engine: 'v2', action: 'start', scope: h.scope, maxIterations: 3, maxPlanRounds: 5 } });
  const { runId } = admission;
  const item = h.runs.get(runId).args.repairItem.key;
  const open = () => ownerContext({ journal: h.journal, scope: h.scope, item, runId });
  const current = () => open().status().find(({ source, disposition }) => source === 'issue' && disposition === 'pending');
  const disposition = (observation) => open().status().find(({ id }) => id === observation.id).disposition;
  const counts = () => [h.state.validateCalls, h.state.pushCalls, h.state.reviews.length];
  const run = () => h.run(admission);
  const approve = async (edit) => {
    const held = await run();
    assert.equal(held.status, 'blocked', held.blocker);
    const pending = current();
    assert.ok(pending, held.blocker);
    assert.equal(pending.fingerprint, issueAcceptance({ ...h.state.issue, ...edit }, h.scope.issue));
    open().decide(pending.id, 'accept');
    return pending;
  };
  const firstA = await approve(a);
  const appliedB = await approve(b);
  assert.equal(disposition(firstA), 'applied');
  const held = await run();
  assert.equal(disposition(appliedB), 'applied', held.blocker);
  const restored = current();
  assert.ok(restored, `No pending A→B→A transition: ${held.status}; dispatched ${counts().join(', ')}; ${held.blocker ?? ''}`);
  assert.equal(held.status, 'blocked', held.blocker);
  assert.notEqual(restored.id, firstA.id);
  assert.deepEqual([restored.revision, restored.fingerprint, restored.author],
    [firstA.revision, firstA.fingerprint, firstA.author]);
  assert.deepEqual(counts(), [3, 0, 0]);

  assert.throws(() => open().decide(firstA.id, 'accept'), /exact revision/);
  assert.equal((await run()).status, 'blocked');
  assert.equal(current().id, restored.id);
  assert.deepEqual(counts(), [3, 0, 0]);

  open().decide(restored.id, 'accept');
  const complete = await run();
  assert.equal(complete.status, 'verified-draft', complete.blocker);
  assert.equal(disposition(restored), 'applied');
  assert.deepEqual(counts(), [4, 1, 1]);
  assert.equal(h.state.pr.headSha, HEAD_SHA_1);
});

test('#116 context after draft creation invalidates same-head Test and review without making a second PR', async () => {
  const { state, realityFactory } = makeFakeReality({ ownerContext: true });
  const journal = memoryJournal();
  const scope = makeScope();
  const input = ownerContext({ journal, scope, item: 'run-v2-test', runId: 'run-v2-test' });
  let builds = 0, plans = 0, originalPr, firstReview = true;
  const { ctx } = makeFakeContext({ scope }, async (prompt, { label }) => {
    if (label.startsWith('v2:plan:')) {
      if (++plans === 2) assert.match(prompt, /confirm empty-result handling/);
      return { plan: `Implementation plan revision ${plans}`, blocked: false, reason: '' };
    }
    if (label.startsWith('v2:plan-review:')) return { verdict: 'clean' };
    if (label.startsWith('v2:build:')) {
      builds++;
      state.headSha = HEAD_SHA_1;
      state.commitsAhead = 1;
      return { done: true, summary: 'Built and committed.', blocked: false, reason: '' };
    }
    if (label.endsWith(':reassess-context')) {
      assert.equal(state.pr.nodeId, originalPr);
      assert.equal(state.validateCalls, 1);
      return { done: true, sourceHead: state.headSha, sourceAssessment: 'unchanged' };
    }
    if (label.startsWith('v2:review:')) {
      if (firstReview) {
        firstReview = false;
        originalPr = state.pr.nodeId;
        assert.equal(state.validateCalls, 1);
        input.receive('Also confirm empty-result handling within the agreed contract.');
      }
      return { verdict: 'clean' };
    }
    assert.fail(`Unexpected worker: ${label}`);
  });
  const result = await defineAutonomousWorkflow({ journal, realityFactory, sleep: async () => {} }).run(ctx);
  assert.equal(result.status, 'verified-draft', result.blocker);
  assert.equal(plans, 2);
  assert.equal(builds, 1);
  assert.equal(state.validateCalls, 2);
  assert.equal(state.reviews.length, 1);
  assert.equal(state.comments.length, 1, 'Only current proof was published');
  assert.equal(state.pr.nodeId, originalPr);
  assert.equal(state.pr.headSha, HEAD_SHA_1);
});

test('#116 d29c38fc32f0db2e v2 fences edits to the Plan first published after owner context', async () => {
  const { state, realityFactory } = makeFakeReality({ ownerContext: true });
  const reality = realityFactory();
  let originalBody, publicationVerified = false;
  const readContext = reality.readOwnerContext;
  const verifyPublication = reality.verifyPublication;
  reality.verifyPublication = async (params) => {
    const verified = await verifyPublication(params);
    if (verified && params.kind === 'plan') publicationVerified = true;
    return verified;
  };
  reality.readOwnerContext = async (...args) => {
    if (publicationVerified && !originalBody) {
      const [comment] = state.comments;
      originalBody = comment.body;
      comment.body += '\nConcurrent Plan change';
      comment.revision = 'owner-edit';
    }
    return readContext(...args);
  };
  const journal = memoryJournal();
  const scope = makeScope();
  const input = ownerContext({ journal, scope, item: 'run-v2-test', runId: 'run-v2-test' });
  const context = input.receive('Verify pagination without widening scope.');
  let builds = 0;
  const { ctx } = makeFakeContext({ scope, publishPlan: true }, async (prompt, { label }) => {
    if (label.startsWith('v2:plan:')) {
      assert.match(prompt, /Verify pagination/);
      return { plan: 'Implement the original issue and verify pagination.', blocked: false, reason: '' };
    }
    if (label.startsWith('v2:plan-review:')) return { verdict: 'clean' };
    if (label.startsWith('v2:build:')) {
      builds++;
      state.headSha = HEAD_SHA_1;
      state.commitsAhead = 1;
      return { done: true, summary: 'Built and committed.', blocked: false, reason: '' };
    }
    if (label.startsWith('v2:review:')) return { verdict: 'clean' };
    assert.fail(`Unexpected worker: ${label}`);
  });
  const wf = defineAutonomousWorkflow({ journal, realityFactory: () => reality, sleep: async () => {} });
  const held = await wf.run(ctx);
  assert.equal(held.status, 'blocked', `edited Plan escaped: Build ${builds}, Test ${state.validateCalls}, push ${state.pushCalls}`);
  assert.match(held.blocker, /published Plan changed/);
  assert.equal(builds, 0);
  assert.equal(state.validateCalls, 0);
  const [original] = state.comments;
  assert.match(original.body, /Concurrent Plan change/);
  original.body = originalBody;
  original.revision = 'restored';
  const complete = await wf.run(ctx);
  assert.equal(complete.status, 'verified-draft', complete.blocker);
  assert.equal(complete.planUrl, original.url);
  assert.equal(input.status().find(({ id }) => id === context.id).disposition, 'applied');
  assert.equal(state.comments.filter(({ number }) => number === 42).length, 1);
  assert.equal(builds, 1);
  assert.equal(state.validateCalls, 1);
});

test('#116 published Plan needs exact same-comment owner readback before the native candidate proceeds', async () => {
  const { state, realityFactory } = makeFakeReality({ ownerContext: true });
  const journal = memoryJournal();
  const scope = makeScope();
  const input = ownerContext({ journal, scope, item: 'run-v2-test', runId: 'run-v2-test' });
  let builds = 0, plans = 0;
  const { ctx } = makeFakeContext({ scope, publishPlan: true }, async (_prompt, { label }) => {
    if (label.startsWith('v2:plan:')) return { plan: `Implementation plan revision ${++plans}`, blocked: false, reason: '' };
    if (label.startsWith('v2:plan-review:')) return { verdict: 'clean' };
    if (label.startsWith('v2:build:')) {
      builds++;
      input.receive('Exercise the documented boundary case.');
      state.headSha = HEAD_SHA_1;
      state.commitsAhead = 1;
      return { done: true, summary: 'Built and committed.', blocked: false, reason: '' };
    }
    if (label.endsWith(':reassess-context')) return {
      done: true, sourceHead: state.headSha, sourceAssessment: 'unchanged',
    };
    if (label.startsWith('v2:review:')) return { verdict: 'clean' };
    assert.fail(`Unexpected worker: ${label}`);
  });
  const wf = defineAutonomousWorkflow({ journal, realityFactory, sleep: async () => {} });
  const held = await wf.run(ctx);
  assert.equal(held.status, 'blocked');
  assert.match(held.blocker, /original published Plan is not synchronized/);
  const [edit] = input.planEdits();
  const [original] = state.comments;
  assert.equal(edit.ref.id, original.id);
  assert.equal(state.validateCalls, 0);
  assert.equal(state.pushCalls, 0);
  assert.equal(state.comments.length, 1);
  original.body = edit.body.slice(original.marker.length + 1);
  original.revision = 'owner-edit';
  const done = await wf.run(ctx);
  assert.equal(done.status, 'verified-draft', done.blocker);
  assert.equal(done.planUrl, original.url);
  assert.equal(state.comments.filter(({ number }) => number === 42).length, 1);
  assert.equal(builds, 1);
  assert.equal(plans, 2);
  assert.deepEqual(input.planEdits(), []);
});

test('v2 self-heals multi-round long prose plan review and transient read-only worker disconnects', async () => {
  const { state, realityFactory } = makeFakeReality();
  const wf = defineAutonomousWorkflow({ realityFactory, sleep: async () => {} });
  const seenLabels = [];
  let planReviewRound1Done = false;
  let plannerAttempts = 0;
  let findingId;

  const { ctx } = makeFakeContext({ scope: makeScope({ endpoint: 'draft' }) }, async (prompt, { label }) => {
    seenLabels.push(label);
    if (label.startsWith('v2:plan:')) {
      plannerAttempts++;
      if (plannerAttempts === 1) return null; // Transient SDK disconnect on read-only planner
      if (label.includes(':r2:')) {
        assert.match(prompt, /detailed multi-paragraph critique exceeding 160 characters/);
        findingId = /- \[([a-f0-9]{16})\] architecture:/.exec(prompt)[1];
        return { plan: '## Plan\nCover empty and duplicate input separately.', blocked: false, reason: '',
          responses: [{ id: findingId, kind: 'revision', section: '*', evidence: 'Cover empty and duplicate input separately.' }] };
      }
      return { plan: '## Plan\nCover edge cases.', blocked: false, reason: '' };
    }
    if (label.startsWith('v2:plan-review:')) {
      if (!planReviewRound1Done && label.includes(':architecture:')) {
        planReviewRound1Done = true;
        return {
          verdict: 'changes_requested',
          summary: 'Needs concrete edge cases.',
          findings: [{ severity: 'P1', kind: 'revision', section: '*', requirement: 'Cover input validation', source: 'Issue acceptance',
            impact: 'Bad inputs can abort execution.', cause: 'Missing test cases', action: 'Test empty and duplicate inputs.',
            evidence: 'This is a detailed multi-paragraph critique exceeding 160 characters by a wide margin. ' +
              'It explains exact file paths, failure modes, and acceptance criteria that Factory v1 would have rejected on length caps.' }],
          advisoryNotes: '',
          conflictDetail: '',
        };
      }
      return { verdict: 'clean', dispositions: label.includes(':r2:architecture:') ?
        [{ id: findingId, status: 'verified-resolved', evidence: 'Revised plan separately verifies both input cases.' }] : [] };
    }
    if (label.startsWith('v2:build:')) {
      state.headSha = HEAD_SHA_1;
      state.commitsAhead = 1;
      return { done: true, summary: 'Implemented.', blocked: false, reason: '' };
    }
    if (label.startsWith('v2:review:')) {
      if (label.endsWith(':try-1') && label.includes(':security:')) return null; // Transient reviewer disconnect
      return { verdict: 'clean', summary: 'Approved after retry.', blockingFindings: '', advisoryNotes: '', conflictDetail: '' };
    }
    throw new Error(`Unexpected label: ${label}`);
  });

  const out = await wf.run(ctx);
  assert.equal(out.status, 'verified-draft');
  assert.ok(seenLabels.includes('v2:plan:r1:try-1'));
  assert.ok(seenLabels.includes('v2:plan:r1:try-2'));
  assert.ok(seenLabels.includes('v2:review:iter-1:security:try-2'));
});

test('v2 self-heals base merge conflicts, local test failures, long-prose review findings, and CI failures via Address phase', async () => {
  let stage = 0;
  let conflictInjected = false;
  const { state, realityFactory } = makeFakeReality({
    syncBase(s) {
      // Inject base conflict right after initial build (on pre-push sync)
      if (stage === 1 && !conflictInjected) {
        conflictInjected = true;
        s.baseSha = BASE_SHA_2;
        s.conflictFiles = ['src/index.mjs'];
        return { status: 'conflicts', baseSha: BASE_SHA_2, headSha: s.headSha, conflictFiles: ['src/index.mjs'] };
      }
      return { status: 'up-to-date', baseSha: s.baseSha, headSha: s.headSha, conflictFiles: [] };
    },
    runValidation(s) {
      if (s.validateCalls === 2) {
        return { ok: false, failedCommand: 'npm test', outputTail: 'AssertionError: expected 2 to equal 1', passed: ['git diff --check'] };
      }
      return { ok: true, passed: ['git diff --check', 'npm test'] };
    },
    inspectCi(s) {
      if (s.ciCalls === 1) {
        return {
          status: 'failed',
          checks: [{ name: 'lint', conclusion: 'failure' }],
          failedChecks: [{ name: 'lint', conclusion: 'failure' }],
          logTail: sanitizeText('ESLint error: unused variable foo (token ghp_1234567890abcdefghijklmnopqrstuvwx)'),
        };
      }
      return { status: 'passed', checks: [{ name: 'lint', conclusion: 'success' }], failedChecks: [], logTail: '' };
    },
  });

  const wf = defineAutonomousWorkflow({ realityFactory, sleep: async () => {} });
  const workerPrompts = [];
  let reviewPass = 0;

  const { ctx } = makeFakeContext({ scope: makeScope({ endpoint: 'ready' }), maxIterations: 6 }, async (prompt, { label }) => {
    if (label.startsWith('v2:plan:')) return { plan: '## Plan\nBuild it.', blocked: false, reason: '' };
    if (label.startsWith('v2:plan-review:')) return { verdict: 'clean', summary: 'Go.', blockingFindings: '', advisoryNotes: '', conflictDetail: '' };
    if (label.startsWith('v2:build:') || label.startsWith('v2:address:')) {
      workerPrompts.push({ label, prompt });
      stage++;
      state.conflictFiles = [];
      state.commitsAhead = stage;
      state.headSha = `000000000000000000000000000000000000000${stage}`;
      return { done: true, summary: `Work iteration ${stage}`, blocked: false, conflict: false, reason: '' };
    }
    if (label.startsWith('v2:review:')) {
      if (label.includes(':security:')) reviewPass++;
      if (reviewPass === 1 && label.includes(':security:')) {
        return cleanReview({
          verdict: 'changes_requested',
          summary: 'Found an injection edge case.',
          blockingFindings: 'This detailed finding is intentionally well over 160 characters so we prove v2 passes complete prose findings directly to Address and redacts leaked tokens like ghp_1234567890abcdefghijklmnopqrstuvwx before publishing.',
          advisoryNotes: '',
          conflictDetail: '',
        });
      }
      return cleanReview({ dispositions: label.includes(':security:') ? resolveFindings(prompt, 'security') : [] });
    }
    throw new Error(`Unexpected label: ${label}`);
  });

  const out = await wf.run(ctx);
  assert.equal(out.status, 'verified-ready', out.blocker);
  assert.equal(out.endpoint, 'ready');
  assert.equal(state.readyCalls, 1);
  assert.equal(state.mergeCalls, 0);
  // Build ran for implement; dedicated Address ran for resolve-conflicts, fix-tests, fix-review, fix-ci
  assert.deepEqual(
    workerPrompts.map((b) => `${b.label.split(':')[1]}:${b.label.split(':').at(-1)}`),
    ['build:implement', 'address:resolve-conflicts', 'address:fix-tests', 'address:fix-review', 'address:fix-ci'],
  );
  for (const { prompt } of workerPrompts) {
    assert.match(prompt, /^Optional shared context: if relevant, authorized and supported by your existing tools, use workloom:communicate for \{"kind":"issue","host":"github\.com","repository":"octo\/demo","issue":42\}\.$/m);
    assert.match(prompt, /A handoff or reply requires separate existing authorization/);
  }
  assert.match(workerPrompts[1].prompt, /src\/index\.mjs/);
  assert.match(workerPrompts[2].prompt, /AssertionError: expected 2 to equal 1/);
  assert.match(workerPrompts[3].prompt, /intentionally well over 160 characters/);
  assert.match(workerPrompts[4].prompt, /unused variable foo/);
  assert.doesNotMatch(workerPrompts[4].prompt, /ghp_123456/);
  assert.ok(state.reviews.every((r) => !r.body.includes('ghp_123456')));
});

test('v2 reality-first resume: already-merged Enterprise PR links the fork head and target merge', async () => {
  const { realityFactory } = makeFakeReality({
    initial: {
      headSha: HEAD_SHA_1,
      commitsAhead: 1,
      pr: {
        number: 101,
        url: `${ENTERPRISE_ROOT}/pull/101`,
        state: 'merged',
        isDraft: false,
        headSha: HEAD_SHA_1,
        headRepoFullName: 'Outside/demo-fork',
        baseRepoFullName: 'octo/demo',
        baseSha: BASE_SHA,
        mergeCommitSha: MERGE_SHA,
      },
    },
  });
  const wf = defineAutonomousWorkflow({ realityFactory, sleep: async () => {} });
  let agentCalls = 0;
  const { ctx, logs } = makeFakeContext({ scope: makeScope({ host: 'git.example.test', endpoint: 'merge', mergeConsent: '--runner --merge' }) }, async () => {
    agentCalls++;
    throw new Error('Should not invoke any agent when PR is already merged');
  });

  const out = await wf.run(ctx);
  assert.equal(out.status, 'merged');
  assert.equal(out.mergeCommit, MERGE_SHA);
  assert.equal(agentCalls, 0);
  assert.ok(liveEvents(logs, out.report).some(([pr, phase, status]) => pr === 'PR #101' && phase === 'Discover' && status === 'PR already merged'));
  assert.ok(out.report.includes(`[PR #101](${ENTERPRISE_ROOT}/pull/101) (${commitLink(FORK_ROOT, HEAD_SHA_1)})`));
  assert.ok(out.report.includes(`Merge commit: ${commitLink(ENTERPRISE_ROOT, MERGE_SHA)}`));
  assert.ok(out.report.includes(`| Discover | Passed | PR #101 is already merged as ${commitLink(ENTERPRISE_ROOT, MERGE_SHA)}. |`));
});

test('createReality retains Enterprise fork and target repositories during PR discovery', async () => {
  const reality = createReality({
    ...makeScope({ host: 'git.example.test' }),
    exec: async (file, args) => {
      assert.equal(file, 'gh');
      assert.ok(args.includes('--hostname') && args.includes('git.example.test'));
      assert.ok(args.includes('repos/octo/demo/pulls?state=all&head=octo%3Afeat%2F42-autonomous&per_page=10'));
      return { stdout: JSON.stringify([{ number: 101, state: 'closed', merged_at: '2026-01-01', merge_commit_sha: MERGE_SHA,
        head: { sha: HEAD_SHA_1, repo: { full_name: 'Outside/demo-fork' } },
        base: { sha: BASE_SHA, repo: { full_name: 'octo/demo' } } }]) };
    },
  });
  const pr = await reality.findPrByBranch(makeScope().branch);
  assert.equal(pr.state, 'merged');
  assert.equal(pr.headRepoFullName, 'Outside/demo-fork');
  assert.equal(pr.baseRepoFullName, 'octo/demo');
});

test('v2 never links an unpublished successor or an ambiguous PR revision', async (t) => {
  for (const [name, headSha, headRepoFullName, baseRepoFullName] of [
    ['unpublished local successor', HEAD_SHA_2, 'octo/demo', 'octo/demo'],
    ['missing head repository', HEAD_SHA_1, null, 'octo/demo'],
    ['malformed head repository', HEAD_SHA_1, 'outside/demo-fork/extra', 'octo/demo'],
    ['mismatched target repository', HEAD_SHA_1, 'outside/demo-fork', 'wrong/demo'],
  ]) await t.test(name, async () => {
    const { realityFactory } = makeFakeReality({
      initial: {
        headSha,
        commitsAhead: 1,
        pr: { number: 101, url: `${PUBLIC_ROOT}/pull/101`, state: 'open', isDraft: true, headSha: HEAD_SHA_1,
          headRepoFullName, baseRepoFullName },
      },
      runValidation: () => ({ ok: false, failedCommand: 'npm test', outputTail: `Unverified hash: ${INPUT_SHA}`, passed: [] }),
    });
    const { ctx, logs } = makeFakeContext({ scope: makeScope(), maxIterations: 1 }, async () => {
      assert.fail('Should settle before spawning a worker or pushing');
    });
    const out = await defineAutonomousWorkflow({ realityFactory }).run(ctx);
    assert.equal(out.status, 'blocked');
    if (name === 'unpublished local successor') {
      assert.ok(liveEvents(logs, out.report).some(([, phase, status]) => phase === 'Test' && status === 'Failed'));
      assert.ok(out.report.includes(`(\`${headSha.slice(0, 7)}\`)`));
      assert.ok((out.decision?.evidence.outputTail ?? out.report).includes(`Unverified hash: ${INPUT_SHA}`), out.blocker);
    } else {
      assert.match(out.blocker, /requires the exact admitted PR/);
    }
    assert.ok(!out.report.includes(`/commit/${headSha}`));
    assert.ok(!out.report.includes(`/commit/${INPUT_SHA}`));
  });
});

test('v2 reality-first resume: existing open PR with commits skips planning and reuses PR', async () => {
  const { state, realityFactory } = makeFakeReality({
    initial: {
      headSha: HEAD_SHA_1,
      commitsAhead: 2,
      pr: {
        number: 101,
        nodeId: 'PR_101',
        url: 'https://github.com/octo/demo/pull/101',
        state: 'open',
        isDraft: true,
        title: 'feat(factory): add self-healing runner',
        headSha: HEAD_SHA_1,
        baseSha: BASE_SHA,
      },
    },
  });
  const wf = defineAutonomousWorkflow({ realityFactory, sleep: async () => {} });
  const labels = [];
  const { ctx } = makeFakeContext({ scope: makeScope({ endpoint: 'draft' }) }, async (_prompt, { label }) => {
    labels.push(label);
    if (label.startsWith('v2:review:')) return { clean: true, summary: 'Clean.', findings: '' };
    throw new Error(`Unexpected agent on resume: ${label}`);
  });

  const out = await wf.run(ctx);
  assert.equal(out.status, 'verified-draft');
  assert.equal(out.pr, 101);
  assert.ok(labels.every((l) => l.startsWith('v2:review:')));
  assert.equal(state.reviews.length, 1);
  assert.equal(state.comments.length, 1);
});

test('v2 hard merge gates: blocks without consent, on APPROVALS.yml denial, and on native rules without modal', async () => {
  const scenarios = [
    { name: 'missing-merge-consent', scope: makeScope({ endpoint: 'merge' }), mergeGate: { eligible: true }, match: /explicit --runner --merge consent/ },
    { name: 'approval-policy-blocked', scope: makeScope({ endpoint: 'merge', mergeConsent: '--runner --merge' }), mergeGate: { eligible: false, reason: 'APPROVALS.yml blocked merge: symlink-change' }, match: /APPROVALS\.yml blocked merge/ },
    { name: 'native-rules-blocked', scope: makeScope({ endpoint: 'merge', mergeConsent: '--runner --merge' }), mergeGate: { eligible: false, reason: 'Branch protection requires 1 independent approval(s); 0 present.' }, match: /Branch protection requires 1/ },
  ];

  for (const sc of scenarios) {
    const { state, realityFactory } = makeFakeReality({ initial: { mergeGate: sc.mergeGate } });
    const wf = defineAutonomousWorkflow({ realityFactory, sleep: async () => {} });
    const { ctx, getInputCalls } = makeFakeContext({ scope: sc.scope }, async (_prompt, { label }) => {
      if (label.startsWith('v2:plan:')) return { plan: '## Plan', blocked: false, reason: '' };
      if (label.startsWith('v2:plan-review:')) return { verdict: 'clean', summary: 'Ok', blockingFindings: '', advisoryNotes: '', conflictDetail: '' };
      if (label.startsWith('v2:build:')) {
        state.headSha = HEAD_SHA_1;
        state.commitsAhead = 1;
        return { done: true, summary: 'Done', blocked: false, reason: '' };
      }
      if (label.startsWith('v2:review:')) return { verdict: 'clean', summary: 'Ok', blockingFindings: '', advisoryNotes: '', conflictDetail: '' };
      throw new Error(`Unexpected: ${label}`);
    });

    const out = await wf.run(ctx);
    assert.equal(out.status, 'blocked', sc.name);
    assert.match(out.blocker, sc.match, sc.name);
    assert.equal(state.mergeCalls, 0, `${sc.name} must never merge`);
    assert.equal(getInputCalls(), 0, `${sc.name} must settle immediately without modal`);
  }
});

test('v2 detects base movement right before merge and syncs/re-verifies before merging', async () => {
  const base = `release/${'x'.repeat(175)}`;
  let movedOnce = false;
  const { state, realityFactory } = makeFakeReality({
    evaluateMergeGate(s, { baseSha }) {
      if (!movedOnce) {
        movedOnce = true;
        s.baseSha = BASE_SHA_2;
        return { eligible: false, baseMoved: true, liveBase: BASE_SHA_2, reason: 'Target moved before delivery' };
      }
      assert.equal(baseSha, BASE_SHA_2);
      return { eligible: true, method: 'squash', policyPin: 'verified-pins', fingerprint: 'gate' };
    },
    syncBase(s) {
      if (movedOnce && s.headSha === HEAD_SHA_1) {
        s.headSha = HEAD_SHA_2;
        return { status: 'merged', baseSha: BASE_SHA_2, headSha: HEAD_SHA_2, conflictFiles: [] };
      }
      return { status: 'up-to-date', baseSha: s.baseSha, headSha: s.headSha, conflictFiles: [] };
    },
  });
  const wf = defineAutonomousWorkflow({ realityFactory, sleep: async () => {} });
  const { ctx, logs } = makeFakeContext({ scope: makeScope({ host: 'git.example.test', base, endpoint: 'merge', mergeConsent: '--runner --merge' }) }, async (_prompt, { label }) => {
    if (label.startsWith('v2:plan:')) return { plan: '## Plan', blocked: false, reason: '' };
    if (label.startsWith('v2:plan-review:')) return { verdict: 'clean', summary: 'Ok', blockingFindings: '', advisoryNotes: '', conflictDetail: '' };
    if (label.startsWith('v2:build:')) {
      state.headSha = HEAD_SHA_1;
      state.commitsAhead = 1;
      return { done: true, summary: 'Done', blocked: false, reason: '' };
    }
    if (label.startsWith('v2:review:')) return { verdict: 'clean', summary: 'Ok', blockingFindings: '', advisoryNotes: '', conflictDetail: '' };
    throw new Error(`Unexpected: ${label}`);
  });

  const out = await wf.run(ctx);
  assert.equal(out.status, 'merged');
  assert.equal(out.headSha, HEAD_SHA_2);
  assert.equal(out.baseSha, BASE_SHA_2);
  const integrated = `Merged latest ${base} (${commitLink(ENTERPRISE_ROOT, BASE_SHA_2)}) cleanly`;
  assert.ok(liveEvents(logs, out.report).some(([, phase, status]) => phase === 'Address (sync)' && status === 'Base synced'));
  assert.ok(out.report.includes(integrated));
  assert.ok(out.report.includes(commitLink(ENTERPRISE_ROOT, HEAD_SHA_2)));
  assert.ok(out.report.includes(`Merge commit: ${commitLink(ENTERPRISE_ROOT, MERGE_SHA)}`));
  assert.equal(state.mergeCalls, 1);
  // Proof posted for HEAD_SHA_1, then again for HEAD_SHA_2 after base sync
  assert.equal(state.comments.length, 2);
});

test('v2 settles immediately when iteration budget is exhausted and redacts leaked secrets', async () => {
  const { state, realityFactory } = makeFakeReality({
    runValidation() {
      return { ok: false, failedCommand: 'npm test', outputTail: 'still failing with ghp_1234567890abcdefghijklmnopqrstuvwx', passed: [] };
    },
  });
  const wf = defineAutonomousWorkflow({ realityFactory, sleep: async () => {} });
  const { ctx, getInputCalls } = makeFakeContext({ scope: makeScope({ endpoint: 'draft' }), maxIterations: 2 }, async (_prompt, { label }) => {
    if (label.startsWith('v2:plan:')) return { plan: '## Plan', blocked: false, reason: '' };
    if (label.startsWith('v2:plan-review:')) return { verdict: 'clean', summary: 'Ok', blockingFindings: '', advisoryNotes: '', conflictDetail: '' };
    if (label.startsWith('v2:build:') || label.startsWith('v2:address:')) {
      state.headSha = HEAD_SHA_1;
      state.commitsAhead = 1;
      return { done: true, summary: 'Tried', blocked: false, conflict: false, reason: '' };
    }
    throw new Error(`Unexpected: ${label}`);
  });

  const out = await wf.run(ctx);
  assert.equal(out.status, 'blocked');
  assert.match(out.blocker, /Did not converge within 2 self-healing iterations/);
  assert.match(out.blocker, /still failing/);
  assert.doesNotMatch(out.blocker, /ghp_123456/);
  assert.equal(getInputCalls(), 0);
});

const testPolicy = 'version: 1\nmode: enforce\nrules:\n  - purpose: "Bounded candidate"\n    paths: ["**"]\n    verdict: { copilot: comments, seats: 1 }\n';
const gitBlob = (body) => createHash('sha1').update('blob ' + Buffer.byteLength(body) + '\0').update(body).digest('hex');
const testIssue = { number: 42, title: 'Scoped change', body: 'Acceptance', state: 'open' };
const testBranch = 'feat/42-autonomous';
const testRepo = { full_name: 'octo/demo' };
const testEvidence = {
  fingerprint: INPUT_SHA, acceptance: issueAcceptance(testIssue, 42), review: { id: 2, url: 'https://github.com/octo/demo/pull/101#pullrequestreview-2' },
  proof: { id: 3 }, validation: ['git diff --check', 'npm test', 'npm run validate'], authority: 'host-request',
  risk: { value: 'low', recovery: 'Revert exact change.' },
};

function deliveryReality(overrides = {}) {
  const policies = new Map(overrides.policies ?? []);
  const modes = new Map(overrides.modes ?? []);
  const state = {
    ...overrides, changed: overrides.changed ?? { filename: 'docs/new.md', previous_filename: 'docs/old.md', status: 'renamed', additions: 2, deletions: 2 },
    effects: [], reads: [], isDraft: overrides.isDraft ?? false, issue: testIssue,
    explicitReviews: overrides.explicitReviews ?? [], threads: overrides.threads ?? [true, true],
  };
  const branch = { sha: HEAD_SHA_1, ref: testBranch, repo: testRepo };
  const disposition = (id, value) => ({ id, ...(value === null ? {} : { isResolved: value }) });
  const reply = (value) => ({ stdout: JSON.stringify(value), stderr: '' });
  const pr = () => ({
    number: 101, node_id: 'PR_101', state: 'open', draft: state.isDraft, title: 'docs: change',
    html_url: PUBLIC_ROOT + '/pull/101', body: 'Closes #42\n', user: { login: 'alice', type: 'User' },
    head: branch, base: { sha: state.projectedBase ?? BASE_SHA, ref: state.baseRef ?? 'main', repo: testRepo },
    mergeable: true, commits: 1, changed_files: 1, additions: 2, deletions: 2,
    ...(state.merged ? { merged: true, merge_commit_sha: MERGE_SHA } : {}),
  });
  const node = () => ({
    id: 'PR_101', number: 101, headRefOid: HEAD_SHA_1, baseRefOid: state.nativeProjection ?? state.projectedBase ?? BASE_SHA,
    baseRef: { name: 'main', target: { oid: state.nativeTarget ?? BASE_SHA } },
    isDraft: state.isDraft, state: state.merged ? 'MERGED' : 'OPEN',
    headRefName: testBranch, baseRefName: 'main', headRepository: { nameWithOwner: 'octo/demo' }, baseRepository: { nameWithOwner: 'octo/demo' },
  });
  const candidate = { operation: 'merge', endpoint: 'merge', worktree: 'E:\\octo\\42', pr: 101,
    branch: testBranch, nodeId: 'PR_101', headSha: HEAD_SHA_1, baseSha: BASE_SHA, base: 'main', issue: 42,
    evidence: testEvidence };
  const defaultNative = () => ({
    login: 'alice', identityVerified: true, writeAccessVerified: true, status: 'inspection-required',
    reads: [{ api: 'branch-protection', availability: state.privatePlan ? 'feature-unavailable' : 'not-protected',
      ...(state.protection ? { availability: 'available', data: state.protection } : {}) },
    { api: 'effective-rules', availability: 'available', data: state.rules ?? [] }],
  });
  const reality = createReality({ ...makeScope(), ownedQueue: state.ownedQueue,
    readNativeRules: () => state.native ?? defaultNative(),
    exec: async (file, args, options) => {
      const find = (value) => args.includes(value);
      if (file === 'git') {
        if (find('ls-tree')) {
          if (state.treeFailure) throw new Error('Cannot read the base tree.');
          const entries = find('--') ? new Map(state.owners ? [['.github/CODEOWNERS', state.owners]] : []) : policies;
          return { stdout: [...entries].map(([path, body]) =>
            (modes.get(path) ?? '100644 blob') + ' ' + (state.invalidOid ?? gitBlob(body)) + '\t' + path + '\0').join('') };
        }
        if (find('cat-file')) {
          const value = [...policies.values(), state.owners].find((body) => typeof body === 'string' && args.includes(gitBlob(body)));
          if (state.blobFailure || value === undefined) throw new Error('Cannot read blob by OID.');
          return { stdout: value };
        }
        if (find('--raw')) {
          if (state.rawDiff) return { stdout: state.rawDiff };
          const { filename, previous_filename, status } = state.changed;
          return { stdout: ':100644 100644 ' + BASE_SHA + ' ' + HEAD_SHA_1 + ' ' +
            (status === 'renamed' ? 'R100\0' + previous_filename + '\0' : 'M\0') + filename + '\0' };
        }
        if (find('rev-list')) return { stdout: HEAD_SHA_1 + '\n' };
        if (find('--is-ancestor')) {
          if (state.notAncestor) throw new Error('Not an ancestor');
          if (state.diverged && args.at(-2) === state.projectedBase) throw Object.assign(new Error('Divergent projection'), { code: 1 });
          return { stdout: '' };
        }
      }
      if (find('graphql')) {
        const { query, variables } = JSON.parse(options.input);
        if (query.includes('__type')) return reply({ data: { __type: { inputFields: state.queueFields ?? [] } } });
        if (query.includes('reviewThreads')) {
          if (variables.after === 'next' && state.threadFailure) throw new Error('Second discussion page unavailable.');
          const after = variables.after !== null;
          state.reads.push('discussion:' + variables.after);
          return reply({ data: { node: { ...node(), reviewThreads: {
            totalCount: state.threads.length, nodes: state.threads.length ? [disposition(after ? 'thread-2' : 'thread-1', state.threads[after ? 1 : 0])] : [],
            pageInfo: { hasNextPage: state.threads.length > 1 && (!after || Boolean(state.stalledThreads)), endCursor: 'next' },
          } } } });
        }
        if (query.includes('markPullRequestReadyForReview')) {
          state.effects.push('ready');
          state.isDraft = false;
          state.afterReady?.(state);
          return reply({ data: { markPullRequestReadyForReview: { pullRequest: node() } } });
        }
        if (query.includes('enqueuePullRequest')) {
          assert.equal(variables.head, HEAD_SHA_1);
          assert.equal(variables.id, 'PR_101');
          state.effects.push('enqueue');
          state.nativeEntry = { id: 'entry-1', headCommit: { oid: HEAD_SHA_1 }, baseCommit: { oid: BASE_SHA },
            enqueuer: { login: 'alice' }, pullRequest: { id: 'PR_101' }, state: 'QUEUED' };
          return reply({ data: { enqueuePullRequest: { mergeQueueEntry: state.nativeEntry } } });
        }
        assert.match(query, /autoMergeRequest/);
        return reply({ data: { node: { ...node(),
          closingIssuesReferences: { totalCount: 1, nodes: [{ number: 42, repository: { nameWithOwner: 'octo/demo' } }], pageInfo: { hasNextPage: false } },
          reviews: { totalCount: state.reviewCount ?? state.explicitReviews.length },
          autoMergeRequest: state.autoMerge ? {} : null, mergeQueueEntry: state.nativeEntry ?? null,
        } } });
      }
      if (find('user')) return reply({ login: 'alice', type: 'User', id: 17 });
      if (find('repos/octo/demo')) return reply({ ...testRepo, allow_squash_merge: true });
      if (find('repos/octo/demo/codeowners/errors?ref=' + BASE_SHA)) return reply({ errors: [] });
      if (find('teams/18')) return reply({ id: 18, slug: 'reviewers', organization: { login: 'octo' } });
      if (find('orgs/octo/teams/reviewers/memberships/bob')) return reply({ state: state.teamState ?? 'active', role: 'member' });
      const role = args.find((arg) => arg.includes('/collaborators/'));
      if (role) {
        const login = role.split('/').at(-2);
        return reply({ user: { login }, role_name: state.roles?.[login] ?? 'maintain' });
      }
      if (find('repos/octo/demo/git/ref/heads/main')) return reply({ object: { sha: BASE_SHA } });
      if (find('repos/octo/demo/issues/42')) return reply(state.issue);
      if (find('repos/octo/demo/pulls/101')) return reply(pr());
      if (find('repos/octo/demo/pulls/101/reviews?per_page=100')) return reply([state.explicitReviews]);
      if (find('repos/octo/demo/pulls/101/files?per_page=100')) return reply([state.files ?? [state.changed]]);
      if (find('repos/octo/demo/pulls/101/commits?per_page=100')) return reply([state.commits ?? [{ sha: HEAD_SHA_1, author: { login: 'alice', type: 'User' } }]]);
      if (find('repos/octo/demo/pulls/101/merge')) {
        state.effects.push('merge');
        assert.equal(JSON.parse(options.input).sha, HEAD_SHA_1);
        state.merged = true;
        state.issue = { ...testIssue, state: 'closed' };
        return reply({ merged: true, sha: MERGE_SHA });
      }
      if (args.some((arg) => arg.includes('/activity?'))) return reply([{
        ref: 'refs/heads/' + testBranch, after: HEAD_SHA_1, actor: { login: state.pusher ?? 'alice', type: 'User' },
        timestamp: '2026-01-02T00:00:00Z', activity_type: 'push',
      }]);
      if (args.some((arg) => arg.includes('/check-runs?'))) {
        const checks = state.checks ?? [];
        return reply([{ total_count: state.checkCount ?? checks.length, check_runs: checks }]);
      }
      if (args.some((arg) => arg.includes('/status?'))) return reply([{ total_count: 0, statuses: [] }]);
      if (find('repos/octo/demo/actions/runs/400')) return reply({
        id: 400, run_attempt: 1, name: state.workflowName ?? 'Validate marketplace', path: '.github/workflows/validate-marketplace.yml',
        head_sha: HEAD_SHA_1, repository: testRepo,
      });
      if (find('repos/octo/demo/actions/jobs/401')) return reply({
        id: 401, run_id: 400, run_attempt: 1, name: 'packaging', status: 'completed', conclusion: 'success', head_sha: HEAD_SHA_1,
        check_run_url: 'https://api.github.com/repos/octo/demo/check-runs/1',
      });
      throw new Error('Unexpected offline reader: ' + file + ' ' + args.join(' '));
    },
  });
  return { reality, state, candidate, evaluate: (changes) => reality.evaluateMergeGate({ ...candidate, ...changes }) };
}

test('#116 same-head native approval must follow the independently reviewed context revision', async () => {
  const approval = { id: 1, user: { login: 'bob', type: 'User' }, state: 'APPROVED', commit_id: HEAD_SHA_1,
    submitted_at: '2026-01-02T00:00:00Z' };
  const revised = { id: testEvidence.review.id, user: { login: 'alice', type: 'User' }, state: 'COMMENTED',
    commit_id: HEAD_SHA_1, submitted_at: '2026-01-02T00:00:01Z' };
  const provider = deliveryReality({ explicitReviews: [approval, revised],
    protection: { required_pull_request_reviews: { required_approving_review_count: 1 } } });
  const changes = { evidence: { ...testEvidence, ownerContext: { revision: INPUT_SHA, planRevision: INPUT_SHA } } };
  assert.equal((await provider.evaluate()).eligible, true, 'The old approval was valid for the old inputs.');
  assert.match((await provider.evaluate(changes)).reason, /independent approvals/);
  approval.submitted_at = revised.submitted_at;
  assert.match((await provider.evaluate(changes)).reason, /independent approvals/);
  approval.submitted_at = '2026-01-02T00:00:02Z';
  assert.equal((await provider.evaluate(changes)).eligible, true);
});

test('#316 native ready requires independent current target evidence when the PR projection is old', async () => {
  const f = deliveryReality({ isDraft: true, projectedBase: BASE_SHA_2 });
  const candidate = { ...f.candidate, beforeDispatch: async (operation) => assert.equal(operation, 'ready') };
  const gate = await f.evaluate({ operation: 'ready' });
  assert.equal(gate.eligible, true, gate.reason);
  f.state.nativeTarget = BASE_SHA_2;
  assert.equal((await f.evaluate({ operation: 'ready' })).eligible, false);
  await assert.rejects(f.reality.markReady(candidate), /could not be verified/);
  f.state.nativeTarget = BASE_SHA;
  f.state.nativeProjection = INPUT_SHA;
  assert.equal((await f.evaluate({ operation: 'ready' })).eligible, false);
  delete f.state.nativeProjection;
  f.state.diverged = true;
  assert.equal((await f.evaluate({ operation: 'ready' })).eligible, false);
  assert.deepEqual(f.state.effects, []);
  f.state.diverged = false;
  assert.equal((await f.reality.markReady(candidate)).isDraft, false);
  f.state.rules = [{ type: 'merge_queue' }];
  assert.match((await f.evaluate()).reason, /Native queue admission requires an exact current PR base projection/);
  assert.deepEqual(f.state.effects, ['ready'], 'Do not submit queue admission on a stale projection');
});

test('createReality pins exact trusted policy presence, type and blob and evaluates supported policies', async (t) => {
  const realMarkdown = readFileSync(new URL('../APPROVALS.md', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const realYaml = readFileSync(new URL('../APPROVALS.yml', import.meta.url), 'utf8');
  const packaging = { id: 1, head_sha: HEAD_SHA_1, name: 'packaging', conclusion: 'success', status: 'completed',
    app: { slug: 'github-actions' }, details_url: PUBLIC_ROOT + '/actions/runs/400/job/401' };
  const scenarios = [
    ['verified absence', {}, true],
    ['supported sidecar', { policies: [['APPROVALS.yml', testPolicy]] }, true],
    ['verified .yaml fallback', { policies: [['APPROVALS.yaml', testPolicy]] }, true],
    ['verified .yml takes precedence', { policies: [['APPROVALS.yml', testPolicy], ['APPROVALS.yaml', 'not yaml']] }, true],
    ['trusted pair', { policies: [['APPROVALS.md', realMarkdown], ['APPROVALS.yml', realYaml]], checks: [packaging] }, true],
    ['Markdown only cannot bypass its required sidecar', { policies: [['APPROVALS.md', realMarkdown]] }, /requires its sidecar/],
    ['unknown Markdown', { policies: [['APPROVALS.md', '# New policy\nDo not merge.']] }, /no supported deterministic/],
    ['wrong packaging workflow', { policies: [['APPROVALS.md', realMarkdown], ['APPROVALS.yml', realYaml]], checks: [packaging],
      workflowName: 'Different workflow' }, /current Validate marketplace workflow/],
    ['observing sidecar', { policies: [['APPROVALS.yml', testPolicy.replace('enforce', 'observe')]] }, /observing/],
    ['sidecar block', { policies: [['APPROVALS.yml', testPolicy.replace('comments, seats: 1', 'blocks')]] }, /blocked delivery/],
    ['sidecar seats need eligible actors', { policies: [['APPROVALS.yml', testPolicy]], pusher: 'someone-else' }, /blocked delivery/],
    ['policy symlink', { policies: [['APPROVALS.yml', testPolicy]], modes: [['APPROVALS.yml', '120000 blob']] }, /Unsupported trusted policy file type/],
    ['invalid object ID', { policies: [['APPROVALS.yml', testPolicy]], invalidOid: 'invalid' }, /Malformed entry/],
    ['unavailable tree', { treeFailure: true }, /Cannot read the base tree/],
    ['unavailable blob', { policies: [['APPROVALS.yml', testPolicy]], blobFailure: true }, /Cannot read blob by OID/],
    ['nested old rename path', { policies: [['old/APPROVALS.yml', testPolicy]], changed: {
      filename: 'docs/new.md', previous_filename: 'old/guide.md', status: 'renamed', additions: 2, deletions: 2 } }, /nested APPROVALS/],
    ['invalid policy is not absence', { policies: [['APPROVALS.yml', ' \n']] }, /Invalid or unreadable/],
    ['incomplete authored paths', { policies: [['APPROVALS.yml', testPolicy]], files: [] }, /authored paths/],
    ['incomplete authored commits', { policies: [['APPROVALS.yml', testPolicy]], commits: [] }, /authored commits/],
    ['unsupported diff mode', { rawDiff: ':000000 120000 ' + BASE_SHA + ' ' + HEAD_SHA_1 + ' A\0link\0' }, /unsupported mode/],
    ['retargeted PR', { baseRef: 'different' }, /repositories, revisions/],
  ];
  for (const [name, observations, expected] of scenarios) await t.test(name, async () => {
    const { evaluate } = deliveryReality(observations);
    const gate = await evaluate();
    if (expected === true) assert.equal(gate.eligible, true, gate.reason);
    else {
      assert.equal(gate.eligible, false);
      assert.match(gate.reason, expected);
    }
  });
  const { evaluate } = deliveryReality({ policies: [['APPROVALS.yml', testPolicy]] });
  const changed = await evaluate({ policyPin: BASE_SHA });
  assert.match(changed.reason, /renewed explicit authority/);
});

test('#203 passive examples do not shadow the root policy or exempt active nested policy', async () => {
  const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const asset = 'skills/approve/assets/';
  const examples = ['APPROVALS.example.md', 'APPROVALS.example.yml'].map((name) => [asset + name, read(asset + name)]);
  const markdown = [['APPROVALS.md', read('APPROVALS.md')]];
  const passing = ['APPROVALS.yml', read('APPROVALS.yml')];
  const changed = { filename: `${asset}guide.md`, status: 'modified', additions: 2, deletions: 2 };
  const packaging = { id: 1, head_sha: HEAD_SHA_1, name: 'packaging', conclusion: 'success', status: 'completed',
    app: { slug: 'github-actions' }, details_url: PUBLIC_ROOT + '/actions/runs/400/job/401' };
  const evidence = { ...testEvidence, risk: { value: 'moderate', recovery: 'Revert the candidate commit.' } };
  for (const [policies, extra, expected] of [
    [[...markdown, passing, ...examples], {}, true],
    [[...markdown, ['APPROVALS.yml', testPolicy.replace('comments, seats: 1', 'blocks')], ...examples], {}, /blocked delivery/],
    [[...markdown, passing, ...examples, [asset + 'APPROVALS.yml', examples[1][1]]], {}, /nested APPROVALS.*active policy filename/],
    [[...markdown, passing, ...examples, ['approvals.yml', testPolicy]], {}, /Ambiguous trusted policy/],
    [[...markdown, passing, ...examples], { treeFailure: true }, /Cannot read the base tree/],
  ]) {
    const { evaluate, state } = deliveryReality({ policies, changed, checks: [packaging], ...extra });
    const gate = await evaluate({ evidence });
    assert.deepEqual(state.effects, []);
    assert.equal(gate.eligible, expected === true, gate.reason);
    if (expected !== true) assert.match(gate.reason, expected);
  }
});

const installedPolicyFixture = process.env.WORKLOOM_TEST_INSTALLED_POLICY;
if (['bundled', 'missing'].includes(installedPolicyFixture)) {
  test('installed policy gate fixture', async () => {
    for (const dependency of ['picomatch', 'yaml']) {
      assert.throws(() => import.meta.resolve(dependency), { code: 'ERR_MODULE_NOT_FOUND' });
    }
    const missing = /Packaged approval runtime could not be loaded/;
    const sidecar = (body) => ({ policies: [['APPROVALS.yml', body]] });
    const branches = { protection: { required_pull_request_reviews: { require_code_owner_reviews: true } },
      owners: 'docs/old.md @bob\n',
      explicitReviews: [{ user: { login: 'bob', type: 'User' }, state: 'APPROVED', id: 1,
        commit_id: HEAD_SHA_1, submitted_at: '2026-01-02T00:00:00Z' }] };
    const bundled = installedPolicyFixture === 'bundled';
    for (const [options, expected] of [
      [sidecar(testPolicy), bundled ? true : missing],
      [sidecar(testPolicy.replace('comments, seats: 1', 'blocks')), bundled ? /blocked delivery/ : missing],
      [sidecar('version: [invalid'), bundled ? /YAML|parse|flow sequence/i : missing],
      [branches, bundled ? true : missing],
      [{}, true],
      [{ protection: { required_conversation_resolution: { enabled: true } }, threads: [true, false] }, /remains unresolved/],
      [{ treeFailure: true }, /Cannot read the base tree/],
    ]) {
      const { evaluate, state } = deliveryReality(options);
      const result = await evaluate();
      assert.deepEqual(state.effects, []);
      assert.equal(result.eligible, expected === true, result.reason);
      if (expected !== true) assert.match(result.reason, expected);
    }
  });
}

test('#200 installed Factory policy gate works across package replacement', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'workloom-installed-policy-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const install = join(root, 'workloom');
  mkdirSync(join(install, 'tests'), { recursive: true });
  for (const path of ['plugin.json', 'com.github.copilot', 'skills', 'tests/factory-v2-autonomous.test.mjs']) {
    cpSync(new URL(`../${path}`, import.meta.url), join(install, path), { recursive: true });
  }
  const { NODE_PATH: _path, NODE_OPTIONS: _options, NODE_TEST_CONTEXT: _context, ...env } = process.env;
  const exercise = (mode) => execFileSync(process.execPath, ['--no-global-search-paths', '--test',
    '--test-name-pattern=^installed policy gate fixture$', 'tests/factory-v2-autonomous.test.mjs'],
    { cwd: install, env: { ...env, WORKLOOM_TEST_INSTALLED_POLICY: mode }, encoding: 'utf8', timeout: 30_000 });
  const vendor = 'skills/approve/scripts/vendor';
  const runtime = join(install, vendor, 'policy-runtime.cjs');
  assert.match(exercise('bundled'), /installed policy gate fixture/);
  rmSync(runtime);
  assert.match(exercise('missing'), /installed policy gate fixture/);
  cpSync(new URL(`../${vendor}/`, import.meta.url), join(install, vendor), { recursive: true });
  assert.match(exercise('bundled'), /installed policy gate fixture/);
});

test('createReality reconciles complete required discussions and native source/actor evidence', async (t) => {
  const review = (state, id, login = 'bob', commit_id = HEAD_SHA_1) => ({
    user: { login, type: 'User' }, state, id, commit_id, submitted_at: '2026-01-02T00:00:00Z',
  });
  const requiredDiscussion = { required_conversation_resolution: { enabled: true } };
  const approval = { required_pull_request_reviews: { required_approving_review_count: 1 } };
  const checkRule = { type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'ci', integration_id: 9 }] } };
  const teamRule = { type: 'pull_request', parameters: { required_reviewers: [
    { reviewer: { type: 'Team', id: 18 }, minimum_approvals: 1, file_patterns: ['docs/**'] },
  ] } };
  const check = { id: 93, head_sha: HEAD_SHA_1, name: 'ci', status: 'completed', conclusion: 'success', app: { id: 9 } };
  for (const [name, opts, expected] of [
    ['every discussion page resolved', { protection: requiredDiscussion }, true],
    ['late unresolved discussion', { protection: requiredDiscussion, threads: [true, false] }, /remains unresolved/],
    ['late missing page', { protection: requiredDiscussion, threadFailure: true }, /Second discussion page/],
    ['stalled cursor', { protection: requiredDiscussion, stalledThreads: true }, /pagination/],
    ['unknown disposition', { protection: requiredDiscussion, threads: [true, null] }, /disposition is unknown/],
    ['latest eligible review wins', { protection: approval, explicitReviews: [review('APPROVED', 2), review('CHANGES_REQUESTED', 1)] }, true],
    ['superseded review', { protection: approval, explicitReviews: [review('APPROVED', 1), review('DISMISSED', 2)] }, /independent approvals/],
    ['stale review', { protection: approval, explicitReviews: [review('APPROVED', 1, 'bob', BASE_SHA)] }, /independent approvals/],
    ['self review', { protection: approval, explicitReviews: [review('APPROVED', 1, 'alice')] }, /independent approvals/],
    ['last push reviewer', { protection: { required_pull_request_reviews: { require_last_push_approval: true } },
      pusher: 'bob', explicitReviews: [review('APPROVED', 1)] }, /last pusher/],
    ['CODEOWNER approved the old rename path', { protection: { required_pull_request_reviews: { require_code_owner_reviews: true } },
      owners: 'docs/old.md @bob\n', explicitReviews: [review('APPROVED', 1)] }, true],
    ['CODEOWNER missing on the old rename path', { protection: { required_pull_request_reviews: { require_code_owner_reviews: true } },
      owners: 'docs/old.md @bob\n' }, /CODEOWNER approval is missing for docs\/old\.md/],
    ['effective required path-team member approved', { rules: [teamRule], explicitReviews: [review('APPROVED', 1)] }, true],
    ['pending membership does not count', { rules: [teamRule], explicitReviews: [review('APPROVED', 1)], teamState: 'pending' }, /path\/team approvals/],
    ['source-bound green', { rules: [checkRule], checks: [check] }, true],
    ['wrong source green', { rules: [checkRule], checks: [{ ...check, app: { id: 5 } }] }, /required check/],
    ['missing check page', { checkCount: 2, checks: [check] }, /incomplete.*API cap/],
    ['required deployments', { rules: [{ type: 'required_deployments', ruleset_source: 'octo' }] }, /required_deployments rule from octo/],
    ['private plan exact exception', { privatePlan: true }, true],
    ['private plan with applicable restrictions', { privatePlan: true, rules: [checkRule] }, /required check/],
    ['denied rule access', { native: { status: 'blocked' } }, /branch rules or actor write access/],
    ['must not fall back from required queue', { rules: [{ type: 'merge_queue', parameters: { merge_method: 'SQUASH' } }] }, /entry-bound withdrawal/],
  ]) await t.test(name, async () => {
    const { evaluate, state } = deliveryReality(opts);
    const result = await evaluate();
    if (expected === true) assert.equal(result.eligible, true, result.reason);
    else assert.match(result.reason, expected);
    assert.deepEqual(state.effects, []);
  });
});

test('createReality reads native intent before calling the last write guard', async () => {
  const { reality, state, candidate } = deliveryReality({ isDraft: true });
  const veto = () => { throw new Error('Consent revoked before native dispatch'); };
  await assert.rejects(() => reality.markReady({ ...candidate, beforeDispatch: veto }), /revoked/);
  assert.deepEqual(state.effects, []);
  await reality.markReady({ ...candidate, beforeDispatch: () => {} });
  await assert.rejects(() => reality.squashMerge({ ...candidate, method: 'squash', beforeDispatch: veto }), /revoked/);
  assert.deepEqual(state.effects, ['ready']);
  state.autoMerge = true;
  await assert.rejects(() => reality.squashMerge({ ...candidate, method: 'squash', beforeDispatch: veto }), /Conflicting/);
  assert.deepEqual(state.effects, ['ready']);
});

test('createReality requires head-bound queue capability and targets only the owned entry', async () => {
  let state;
  const ownedQueue = {
    available: async () => true,
    observeExactOutcome: async () => null,
    withdrawExact: async ({ entry }) => {
      assert.equal(state.nativeEntry.id, entry.id);
      state.effects.push('withdraw:' + entry.id);
      state.nativeEntry = null;
      return { removedEntryId: entry.id };
    },
  };
  const fixture = deliveryReality({ ownedQueue, rules: [{ type: 'merge_queue', parameters: { merge_method: 'SQUASH' } }] });
  state = fixture.state;
  assert.match((await fixture.evaluate()).reason, /head-bound admission/);
  state.queueFields = [{ name: 'expectedHeadOid', type: { kind: 'SCALAR', name: 'GitObjectID' } }];
  const gate = await fixture.evaluate();
  assert.equal(gate.eligible, true, gate.reason);
  assert.equal(gate.queue, true);
  const candidate = { ...fixture.candidate, beforeDispatch: async () => {} };
  const entry = await fixture.reality.enqueue(candidate);
  assert.equal(entry.id, 'entry-1');
  state.nativeEntry.id = 'foreign-entry';
  await assert.rejects(() => fixture.reality.withdraw({ ...candidate, entry }), /cannot safely be withdrawn/);
  state.nativeEntry.id = entry.id;
  assert.deepEqual(await fixture.reality.withdraw({ ...candidate, entry }), { removedEntryId: 'entry-1' });
  assert.deepEqual(state.effects, ['enqueue', 'withdraw:entry-1']);
});


test('controller routes engine=v2 start/status/resume/overview while preserving single tool manifest', async () => {
  assert.equal(manifest.tools.length, 1);
  assert.equal(manifest.tools[0].name, 'workloom_factory_runner');
  assert.deepEqual(manifest.tools[0].parameters.properties.engine.enum, ['v1', 'v2']);

  const workspace = mkdtempSync(join(tmpdir(), 'workloom-v2-ctrl-'));
  try {
    const journal = openJournal(workspace);
    const runStore = new Map();
    let seq = 0;
    const nativeOptions = [];

    const workflowV2 = { name: workflowV2Name };
    const workflowV1 = defineDraftWorkflow(journal, () => null);
    const session = {
      sessionId: 'sess-1',
      workspacePath: workspace,
      rpc: { mode: { async get() { return 'autopilot'; } } },
      workflow: {
        async start(wf, { args, ...options }) {
          assert.equal(wf, workflowV2);
          nativeOptions.push(options);
          const runId = `v2-run-${++seq}`;
          const run = {
            runId,
            workflowName: workflowV2Name,
            status: 'running',
            attempt: 1,
            liveAgentCount: 0,
            revision: 1,
            startedAt: Date.now() - 30_000,
            observedAt: Date.now(),
            phases: [{ title: 'Build and Self-Heal', status: 'running' }],
            args,
          };
          runStore.set(runId, run);
          return run;
        },
        async resume(runId, options) {
          nativeOptions.push(options);
          const existing = runStore.get(runId);
          existing.status = 'running';
          existing.phases = [{ title: 'Review', status: 'running' }];
          existing.revision++;
          existing.attempt++;
          return existing;
        },
        async getRun(runId) { return runStore.get(runId); },
        async getRunDetail(runId) { return runStore.get(runId); },
        async listRuns() { return { runs: [...runStore.values()], omittedOlder: 0 }; },
      },
    };

    const handle = createController({ session, journal, workflow: workflowV1, workflowV2,
      v2RealityFactory: makeFakeReality().realityFactory,
      v2RequestObserver: async ({ scope, action, original }) => original ?? ({ id: 'human-' + scope.issue,
        invocation: 'synthetic exact selection', sessionId: session.sessionId, action }),
      v2VerifyActor: async () => ({ login: 'alice', id: 17, writeAccess: true }),
    });
    const inv = { sessionId: 'sess-1' };

    const started = await handle({ action: 'start', engine: 'v2', scope: makeScope({ endpoint: 'ready' }) }, inv);
    assert.equal(started.engine, 'v2');
    assert.equal(started.nativeStatus, 'running');
    assert.equal(started.runId, 'v2-run-1');

    // Duplicate start returns existing active run without spawning a second workflow
    const dup = await handle({ action: 'start', engine: 'v2', scope: makeScope({ endpoint: 'ready' }) }, inv);
    assert.equal(dup.nativeStatus, 'running');
    assert.equal(dup.runId, 'v2-run-1');
    assert.equal(seq, 1);

    // Status resolves v2 automatically even when engine is omitted
    const status = await handle({ action: 'status', repository: 'octo/demo', issue: 42 }, inv);
    assert.equal(status.engine, 'v2');
    assert.equal(status.runId, 'v2-run-1');
    assert.match(status.report, /Active phase: Build and Self-Heal\./);

    // Overview lists active v2 workflow cleanly
    const ov = await handle({ action: 'overview' }, inv);
    assert.equal(ov.status, 'complete');
    assert.match(ov.report, /#42/);
    assert.match(ov.report, /Build and Self-Heal v2/);

    // Paused v2 run can be resumed via controller
    runStore.get('v2-run-1').status = 'paused';
    runStore.get('v2-run-1').canResume = true;
    const resumed = await handle({ action: 'resume', repository: 'octo/demo', issue: 42 }, inv);
    assert.equal(resumed.engine, 'v2');
    assert.equal(resumed.nativeStatus, 'running');
    assert.equal(resumed.runId, 'v2-run-1');
    assert.match(resumed.report, /Active phase: Review\./);
    assert.match((await handle({ action: 'overview' }, inv)).report, /Review v2/);
    assert.deepEqual(nativeOptions, [
      { notifyOnComplete: true, logPhaseNames: false },
      { notifyOnComplete: true, logPhaseNames: false },
    ]);

    // Pending/unstarted v2 run never shows final declared phase "Deliver v2"
    runStore.get('v2-run-1').status = 'running';
    runStore.get('v2-run-1').phases = [
      { title: 'Discover', status: 'pending' },
      { title: 'Deliver', status: 'pending' },
    ];
    const pendingOv = await handle({ action: 'overview' }, inv);
    assert.match(pendingOv.report, /Autonomous v2/);
    assert.doesNotMatch(pendingOv.report, /Deliver v2/);

    // Terminal non-merged v2 run allows starting a successor attempt instead of wedging
    runStore.get('v2-run-1').status = 'completed';
    runStore.get('v2-run-1').result = { status: 'verified-draft' };
    await assert.rejects(() => handle({
      action: 'start',
      engine: 'v2',
      scope: makeScope({ endpoint: 'merge', mergeConsent: '--runner --merge' }),
    }, inv), /preserve the original endpoint/);
    const successor = await handle({ action: 'start', engine: 'v2', scope: makeScope({ endpoint: 'ready' }) }, inv);
    assert.equal(successor.runId, 'v2-run-2');
    assert.equal(seq, 2);

    // Reject option-like leading '-' branch names (Git option injection guard)
    await assert.rejects(
      () => handle({ action: 'start', engine: 'v2', scope: makeScope({ issue: 99, branch: '--upload-pack=evil' }) }, inv),
      /Valid base, baseSha, and distinct branch are required/,
    );

    // Invalid phases override throws BEFORE journal reservation so a subsequent valid start succeeds
    await assert.rejects(
      () => handle({
        action: 'start',
        engine: 'v2',
        scope: makeScope({ issue: 77, branch: 'feat/77-valid' }),
        phases: { unknownPhase: { model: 'gpt-6.2-sol' } },
      }, inv),
      /Unknown Factory v2 phase override/,
    );
    const validAfterInvalid = await handle({
      action: 'start',
      engine: 'v2',
      scope: makeScope({ issue: 77, branch: 'feat/77-valid' }),
      phases: { address: { model: 'gpt-6.2-sol', reasoningEffort: 'high' } },
    }, inv);
    assert.equal(validAfterInvalid.runId, 'v2-run-3');
    assert.equal(validAfterInvalid.nativeStatus, 'running');
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test('defaultExec delivers stdin input cleanly and runs shell-wrapped npm without EINVAL', async () => {
  const payload = JSON.stringify({ hello: 'world' });
  const { stdout } = await defaultExec(
    process.execPath,
    ['-e', "let d=''; process.stdin.setEncoding('utf8'); process.stdin.on('data', c => d += c); process.stdin.on('end', () => process.stdout.write(d));"],
    { input: payload, timeout: 5000 },
  );
  assert.equal(stdout, payload);

  const npmCmd = process.platform === 'win32'
    ? { file: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', 'npm', '--version'] }
    : { file: 'npm', args: ['--version'] };
  const npmRes = await defaultExec(npmCmd.file, npmCmd.args, { timeout: 10_000 });
  assert.match(npmRes.stdout.trim(), /^\d+\.\d+\.\d+/);
});

test('v2 catches dirty working tree after Builder and bounds ctx.pause keys cleanly on pending CI', async () => {
  let builderCalls = 0;
  const pausedKeys = [];
  const { state, realityFactory } = makeFakeReality({
    inspectCi(s) {
      // Remain pending through two pauses, then pass
      if (s.ciCalls <= 4) return { status: 'pending', checks: [{ name: 'ci', status: 'in_progress', conclusion: null }], failedChecks: [], logTail: '' };
      return { status: 'passed', checks: [{ name: 'ci', status: 'completed', conclusion: 'success' }], failedChecks: [], logTail: '' };
    },
  });
  const wf = defineAutonomousWorkflow({ realityFactory, sleep: async () => {} });
  const { ctx } = makeFakeContext({ scope: makeScope({ endpoint: 'ready' }), ciMaxPolls: 1, maxCiPauses: 3 }, async (_prompt, { label }) => {
    if (label.startsWith('v2:plan:')) return { plan: '## Plan', blocked: false, reason: '' };
    if (label.startsWith('v2:plan-review:')) return { verdict: 'clean', summary: 'Ok', blockingFindings: '', advisoryNotes: '', conflictDetail: '' };
    if (label.startsWith('v2:build:') || label.startsWith('v2:address:')) {
      builderCalls++;
      state.headSha = HEAD_SHA_1;
      state.commitsAhead = 1;
      state.dirtyFiles = builderCalls === 1 ? [' M src/index.mjs'] : [];
      return { done: true, summary: 'Built', blocked: false, conflict: false, reason: '' };
    }
    if (label.startsWith('v2:review:')) return { verdict: 'clean', summary: 'Clean', blockingFindings: '', advisoryNotes: '', conflictDetail: '' };
    throw new Error(`Unexpected: ${label}`);
  });
  ctx.pause = async (key) => { pausedKeys.push(key); };

  const out = await wf.run(ctx);
  assert.equal(out.status, 'verified-ready');
  assert.equal(builderCalls, 2);
  assert.equal(pausedKeys.length, 2);
  assert.notEqual(pausedKeys[0], pausedKeys[1]);
  assert.match(pausedKeys[0], /:pause-1$/);
  assert.match(pausedKeys[1], /:pause-2$/);
});


test('#177 severity gating: advisoryNotes from reviewers without private Plan context are published without triggering Address', async () => {
  const { state, realityFactory } = makeFakeReality({ initial: { headSha: HEAD_SHA_1, commitsAhead: 1,
    pr: { number: 101, state: 'open', isDraft: true, url: `${PUBLIC_ROOT}/pull/101`, headSha: HEAD_SHA_1 },
  } });
  const wf = defineAutonomousWorkflow({ realityFactory, sleep: async () => {} });
  let addressCalls = 0;

  const { ctx } = makeFakeContext({ scope: makeScope({ endpoint: 'draft' }) }, async (_prompt, { label }) => {
    if (label.startsWith('v2:address:')) {
      addressCalls++;
      return { done: true, summary: 'Should not run', blocked: false, conflict: false, reason: '' };
    }
    if (label.startsWith('v2:review:')) {
      return {
        verdict: 'clean',
        summary: 'No P0/P1 defects; minor P2 note.',
        blockingFindings: '',
        advisoryNotes: 'P2: Consider renaming helper foo() to formatFoo() later.',
        conflictDetail: '',
      };
    }
    throw new Error(`Unexpected: ${label}`);
  });

  const out = await wf.run(ctx);
  assert.equal(out.status, 'verified-draft');
  assert.equal(addressCalls, 0);
  assert.match(state.reviews[0].body, /Advisory Notes \(non-blocking\)/);
  assert.match(state.reviews[0].body, /Consider renaming helper foo/);
});

test('#182 legacy rounds 2–4 repair checkpoint, stack safety and cadence findings in the same files', async () => {
  const heads = [
    '0000000000000000000000000000000000000001',
    '50e201a000000000000000000000000000000000',
    'ce5a22b000000000000000000000000000000000',
    '9aacdc4000000000000000000000000000000000',
    '0000000000000000000000000000000000000005',
  ];
  const { state, realityFactory } = makeFakeReality({
    initial: {
      diff: { stat: '2 files changed', files: ['skills/address/references/watch-contract.md', 'tests/address-watch.test.mjs'],
        patch: '+record actionable feedback before holding writes\n' },
    },
  });
  const wf = defineAutonomousWorkflow({ realityFactory, sleep: async () => {} });
  const repairs = [];
  let head = 0;
  const findings = {
    2: ['architecture', 'Keep an owned recovery checkpoint until verified retirement.'],
    3: ['engineering', 'Do not dispatch writes against a PR covered by stack auto-merge.'],
    4: ['architecture', 'Reset the watch to one hour on new actionable feedback even when writes are held.'],
  };

  const { ctx, getInputCalls } = makeFakeContext({ scope: makeScope({ endpoint: 'ready' }), maxIterations: 5 }, async (prompt, { label }) => {
    if (label.startsWith('v2:plan:')) return { plan: 'Keep ownership, dispatch and cadence guards.', blocked: false };
    if (label.startsWith('v2:plan-review:')) return { verdict: 'clean', summary: 'Plan accepted.' };
    if (label.startsWith('v2:build:') || label.startsWith('v2:address:')) {
      if (label.startsWith('v2:address:')) repairs.push({ label, prompt });
      state.headSha = heads[head++];
      state.commitsAhead = head;
      return { done: true, summary: 'Committed focused repair.' };
    }
    const [, iteration, lens] = /^v2:review:iter-(\d+):([^:]+)/.exec(label) ?? [];
    if (iteration === '1' && lens === 'security') return cleanReview({ verdict: 'changes_requested', blockingFindings: 'Check the entry guard.' });
    const [owner, finding] = findings[iteration] ?? [];
    return lens === owner ? cleanReview({ verdict: 'changes_requested', blockingFindings: finding })
      : cleanReview({ dispositions: iteration === '5' ? resolveFindings(prompt, lens) : [] });
  });

  const out = await wf.run(ctx);
  assert.equal(out.status, 'verified-ready', out.blocker);
  assert.equal(out.iterations, 5);
  assert.equal(repairs.length, 4);
  assert.equal(repairs.at(-1).label, 'v2:address:iter-5:fix-review');
  assert.ok(repairs.at(-1).prompt.includes(findings[4][1]));
  assert.match(repairs.at(-1).prompt, /checkpoint until verified retirement/);
  assert.match(repairs.at(-1).prompt, /covered by stack auto-merge/);
  assert.doesNotMatch(repairs.at(-1).prompt, /Decisive checks for reopened invariants/);
  assert.deepEqual(state.reviews.map(({ headSha }) => headSha), heads);
  assert.equal(getInputCalls(), 0);
  assert.equal(out.decision, undefined);
});

test('#177 durable iteration budget: preserves remaining budget across crash and allows ctx.pause replay on final iteration', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'workloom-v2-budget-'));
  try {
    const journal = openJournal(workspace);
    // Simulate 3 failed iterations already consumed in attempt 1
    journal.claim('v2:run:run-resume-budget:iter-consumed:1', { iter: 1 });
    journal.claim('v2:run:run-resume-budget:iter-consumed:2', { iter: 2 });
    journal.claim('v2:run:run-resume-budget:iter-consumed:3', { iter: 3 });

    const { state, realityFactory } = makeFakeReality({
      initial: {
        headSha: HEAD_SHA_1,
        commitsAhead: 1,
        pr: { number: 101, nodeId: 'PR_101', url: 'https://github.com/octo/demo/pull/101', state: 'open', isDraft: true, headSha: HEAD_SHA_1, baseSha: BASE_SHA },
      },
      runValidation() {
        return { ok: false, failedCommand: 'npm test', outputTail: 'still failing', passed: [] };
      },
    });
    const wf = defineAutonomousWorkflow({ realityFactory, sleep: async () => {}, journal });
    let addressCalls = 0;
    const { ctx } = makeFakeContext({ scope: makeScope({ endpoint: 'draft' }), maxIterations: 5 }, async (_prompt, { label }) => {
      if (label.startsWith('v2:address:')) {
        addressCalls++;
        return { done: true, summary: 'Attempted fix', blocked: false, conflict: false, reason: '' };
      }
      throw new Error(`Unexpected: ${label}`);
    });
    ctx.runId = 'run-resume-budget';

    const out = await wf.run(ctx);
    assert.equal(out.status, 'blocked');
    assert.equal(state.validateCalls, 2);
    assert.equal(addressCalls, 1);

    // Real abort-and-replay ctx.pause on the FINAL iteration (maxIterations: 1) must NOT exhaust budget!
    let ciReady = false;
    const pausedOnce = new Set();
    const { state: pauseState, realityFactory: pauseFactory } = makeFakeReality({
      initial: {
        headSha: HEAD_SHA_1,
        commitsAhead: 1,
        pr: { number: 102, nodeId: 'PR_102', url: 'https://github.com/octo/demo/pull/102', state: 'open', isDraft: true, headSha: HEAD_SHA_1, baseSha: BASE_SHA },
      },
      inspectCi() {
        return ciReady
          ? { status: 'passed', checks: [{ name: 'ci', status: 'completed', conclusion: 'success' }], failedChecks: [], logTail: '' }
          : { status: 'pending', checks: [{ name: 'ci', status: 'in_progress', conclusion: null }], failedChecks: [], logTail: '' };
      },
    });
    const pauseWf = defineAutonomousWorkflow({ realityFactory: pauseFactory, sleep: async () => {}, journal });
    const sharedAgentMemo = new Map();
    const runAttempt = () => {
      const { ctx: c } = makeFakeContext({ scope: makeScope({ endpoint: 'ready' }), maxIterations: 1, ciMaxPolls: 1 }, async (prompt, opts) => {
        const key = JSON.stringify({ prompt, opts });
        if (sharedAgentMemo.has(key)) return sharedAgentMemo.get(key);
        const res = { verdict: 'clean', summary: 'Clean', blockingFindings: '', advisoryNotes: '', conflictDetail: '' };
        sharedAgentMemo.set(key, res);
        return res;
      });
      c.runId = 'run-pause-final-iter';
      c.pause = async (key) => {
        if (!pausedOnce.has(key)) {
          pausedOnce.add(key);
          const err = new Error('Paused');
          err.name = 'AbortError';
          throw err;
        }
      };
      return pauseWf.run(c);
    };

    await assert.rejects(() => runAttempt(), { name: 'AbortError' });
    assert.equal(pausedOnce.size, 1);
    ciReady = true;
    const resumedOut = await runAttempt();
    assert.equal(resumedOut.status, 'verified-ready');
    assert.equal(pauseState.readyCalls, 1);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

const feedbackPage = (nodes, hasNextPage = false) => ({ nodes, pageInfo: { hasNextPage, endCursor: 'next-page' } });
const feedbackComment = (id, body, login = 'bob', authorAssociation = 'COLLABORATOR', type = 'User') =>
  ({ fullDatabaseId: String(id), body, author: { login, __typename: type }, authorAssociation });
const feedbackThread = (id, comments, state = {}) => ({ id, path: 'src/index.mjs', line: 10,
  isResolved: false, isOutdated: false, comments: feedbackPage(comments), ...state });
const feedbackReview = (id, state, body, { login = 'bob', authorAssociation = 'COLLABORATOR', commit = HEAD_SHA_1,
  submittedAt = new Date(Date.UTC(2026, 0, 1, 0, 0, id % 60)).toISOString() } = {}) => ({
  fullDatabaseId: String(id), state, body, submittedAt, commit: { oid: commit },
  author: { login, __typename: 'User' }, authorAssociation,
});
const feedbackResponse = (pullRequest) => ({ stdout: JSON.stringify({ data: { repository: { pullRequest } } }) });

test('createReality.readPrFeedback retains trusted replies and old requests and reconciles verified dismissal', async () => {
  let head = HEAD_SHA_1;
  let calls = 0;
  let changeHead = false;
  let feedbackChanged = false;
  let unknownIdentity;
  const reality = createReality({
    host: 'github.com',
    repository: 'octo/demo',
    actor: 'alice',
    exec: async (file, args, { input }) => {
      assert.equal(file, 'gh');
      assert.ok(args.includes('graphql'));
      const { query, variables } = JSON.parse(input);
      assert.deepEqual(variables, { owner: 'octo', name: 'demo', number: 101 });
      assert.match(query, /reviewThreads\(first:100\)[\s\S]*comments\(first:100\)[\s\S]*reviews\(first:100\)/);
      calls++;
      return feedbackResponse({
        headRefOid: changeHead && calls % 2 === 0 ? HEAD_SHA_2 : head,
        reviewThreads: feedbackPage([
          feedbackThread('thread-1', [
            feedbackComment(1, 'Guard against stale checkpoint retirement.'),
            feedbackComment(2, 'I fixed this.', 'alice', 'OWNER'),
            feedbackComment(3, 'Also cover retry on timeout.', 'charlie', 'MEMBER'),
          ], { isResolved: feedbackChanged }),
          feedbackThread('thread-2', [feedbackComment(4, 'Resolved finding.')], { isResolved: true }),
          feedbackThread('thread-3', [feedbackComment(5, 'Outdated finding.')], { isOutdated: true }),
          feedbackThread('thread-4', [
            { ...feedbackComment(7, feedbackChanged ? 'Only guard against missing input.'
              : 'Guard against empty input; the quoted marker is `<!-- workloom:v2-review:example -->`.'),
            ...(unknownIdentity === 'comment author' && { author: null }),
            ...(unknownIdentity === 'comment association' && { authorAssociation: null }) },
            feedbackComment(8, 'No change needed.', 'stranger', 'NONE'),
            feedbackComment(9, 'Acknowledged.', 'robot', 'MEMBER', 'Bot'),
          ]),
        ]),
        reviews: feedbackPage([
          { ...feedbackReview(6_291_245_416, feedbackChanged ? 'DISMISSED' : 'CHANGES_REQUESTED',
            'Still-active old request', { commit: BASE_SHA }),
          ...((feedbackChanged || unknownIdentity === 'review author') && { author: null }),
          ...((feedbackChanged || unknownIdentity === 'review association') && { authorAssociation: null }) },
          feedbackReview(21, 'COMMENTED', 'Handle recovery after cancellation.'),
          feedbackReview(22, 'COMMENTED', 'Do not treat me as trusted.', { login: 'stranger', authorAssociation: 'NONE' }),
          feedbackReview(23, 'COMMENTED', 'Old comment', { commit: BASE_SHA }),
          feedbackReview(24, 'CHANGES_REQUESTED', `${'Context. '.repeat(190)}\nHandle failed retries.`, { login: 'charlie' }),
          feedbackReview(25, 'COMMENTED', 'Self review', { login: 'alice' }),
          feedbackReview(26, 'COMMENTED', '<!-- workloom:v2-review:marker -->'),
          feedbackReview(27, 'COMMENTED', ''),
          feedbackReview(29, 'APPROVED', '', { login: 'dana' }),
          feedbackReview(28, 'CHANGES_REQUESTED', 'Superseded request', { login: 'dana', commit: BASE_SHA }),
          feedbackReview(31, 'DISMISSED', 'An unrelated dismissed review by bob.'),
          feedbackReview(32, 'CHANGES_REQUESTED', '', { login: 'frank', commit: BASE_SHA }),
          ...(feedbackChanged ? [feedbackReview(33, 'APPROVED', '', { login: 'frank' })] : []),
        ]),
      });
    },
  });

  const request = { pr: 101, headSha: HEAD_SHA_1, requireComplete: true };
  const { entries: feedback, complete } = await reality.readPrFeedback(request);
  assert.equal(complete, true);
  assert.deepEqual(feedback.map(({ id }) => id),
    ['thread:1', 'thread:3', 'thread:5', 'thread:7', 'review:21', 'review:23', 'review:6291245416', 'review:24', 'review:32']);
  assert.deepEqual(feedback[0], { id: 'thread:1', author: 'bob', path: 'src/index.mjs', line: 10,
    body: 'Guard against stale checkpoint retirement.' });
  assert.equal(feedback[2].outdated, true);
  assert.match(feedback[3].body, /Guard against empty input.*<!-- workloom:v2-review:example -->/);
  assert.equal(feedback[4].body, 'Handle recovery after cancellation.');
  assert.equal(feedback[6].reviewedHead, BASE_SHA);
  assert.equal(feedback[6].state, 'CHANGES_REQUESTED');
  assert.match(feedback[7].body, /Handle failed retries\.$/);
  assert.equal(feedback[8].body, '');
  assert.equal(calls, 2);
  for (const kind of ['comment author', 'comment association', 'review author', 'review association']) {
    unknownIdentity = kind;
    const id = kind.startsWith('comment') ? 'thread:7' : 'review:6291245416';
    const ledger = createFeedbackLedger();
    ledger.observe(101, { entries: feedback, complete });
    const partial = await reality.readPrFeedback({ ...request, requireComplete: false });
    assert.equal(partial.complete, false, kind);
    assert.ok(!partial.entries.some((entry) => entry.id === id), kind);
    assert.ok(ledger.observe(101, partial).some((entry) => entry.id === id), kind);
    await assert.rejects(() => reality.readPrFeedback(request), /reviewer identity/);
  }
  unknownIdentity = undefined;
  feedbackChanged = true;
  const current = await reality.readPrFeedback(request);
  assert.equal(current.complete, true);
  assert.deepEqual(current.entries.map(({ id }) => id), ['thread:5', 'thread:7', 'review:21', 'review:23', 'review:24']);
  assert.equal(current.entries[1].body, 'Only guard against missing input.');
  const ledger = createFeedbackLedger();
  ledger.observe(101, { entries: feedback, complete });
  assert.ok(!ledger.observe(101, current).some(({ id }) => id === 'review:6291245416'));
  head = HEAD_SHA_2;
  assert.equal((await reality.readPrFeedback({ ...request, requireComplete: false })).complete, false);
  await assert.rejects(() => reality.readPrFeedback(request), /exact PR head/);
  head = HEAD_SHA_1;
  await assert.rejects(() => reality.readPrFeedback({ ...request, headSha: HEAD_SHA_2 }), /exact PR head/);
  calls = 0;
  changeHead = true;
  await assert.rejects(() => reality.readPrFeedback(request), /exact PR head/);
});

test('createReality.readPrFeedback cannot retire feedback from a mixed paginated snapshot', async (t) => {
  for (const kind of ['thread state swaps', 'active thread has more comments', 'more review bodies', 'dismissal during verification']) await t.test(kind, async () => {
    let mode = 'stable';
    let reads = 0;
    let pageReads = 0;
    const reality = createReality({ repository: 'octo/demo', actor: 'alice', async exec(_file, args, { input }) {
      assert.ok(args.includes('graphql'));
      const { variables: { after } } = JSON.parse(input);
      reads++;
      if (after) pageReads++;
      const swap = mode === 'changing' && kind === 'thread state swaps';
      const extraComments = mode === 'changing' && kind === 'active thread has more comments';
      const dismissed = mode === 'resolved' || mode === 'changing' && kind === 'dismissal during verification' && reads % 2 === 1;
      const threads = [1, 2].map((id) => feedbackThread(`thread-${id}`, [
        feedbackComment(id, `Retain thread ${id} coverage.`),
      ], {
        // Each traversal can see both pages resolved if the other thread is opened before the next page.
        isResolved: swap || mode === 'resolved',
        ...(extraComments && { comments: feedbackPage([], true) }),
      }));
      return feedbackResponse({ headRefOid: HEAD_SHA_1,
        reviewThreads: swap ? feedbackPage([threads[after ? 1 : 0]], !after) : feedbackPage(threads),
        reviews: feedbackPage([feedbackReview(20, dismissed ? 'DISMISSED' : 'CHANGES_REQUESTED', 'Keep the fallback.')],
          mode === 'changing' && kind === 'more review bodies'),
      });
    } });
    const ledger = createFeedbackLedger();
    const request = { pr: 101, headSha: HEAD_SHA_1 };
    ledger.observe(101, await reality.readPrFeedback({ ...request, requireComplete: true }));
    mode = 'changing';
    const partial = await reality.readPrFeedback(request);
    assert.equal(partial.complete, false);
    assert.equal(ledger.observe(101, partial).length, 3);
    await assert.rejects(() => reality.readPrFeedback({ ...request, requireComplete: true }),
      kind === 'dismissal during verification' ? /feedback changed/ : /consistent snapshot across feedback pages/);
    assert.equal(pageReads, 0, 'Cursor traversal cannot certify completeness, even if it would repeatedly return the same mixed state.');
    mode = 'resolved';
    assert.deepEqual(ledger.observe(101, await reality.readPrFeedback({ ...request, requireComplete: true })), []);
  });
});

  function beginRepairScenario({ maximum = 1, scope = makeScope({ issue: 164 }), fixtureJournal, workspace, modern = false,
    boundedPlan = false, gitRuntime, publicReviewSupport, ...realityOverrides } = {}) {
    const receipts = new Map();
    let journal = fixtureJournal ?? (workspace ? openJournal(workspace) : {
      read: (key) => receipts.get(key),
      keysWithPrefix: (prefix) => [...receipts.keys()].filter((key) => key.startsWith(prefix)),
      claim(key, value) {
        if (receipts.has(key)) return false;
        receipts.set(key, structuredClone(value));
        return true;
      },
    });
    const { state, realityFactory: fakeRealityFactory } = makeFakeReality({
      ...realityOverrides,
      initial: { ...realityOverrides.initial, issue: { number: scope.issue, title: 'Bound Address watch cadence',
        body: 'Original acceptance: keep dispatch and coverage guards and observe bounded cadence.', state: 'open',
        url: `https://github.com/octo/demo/issues/${scope.issue}` } },
    });
    const realityFactory = (...args) => {
      const io = fakeRealityFactory(...args);
      return gitRuntime ? gitRuntime(io, state) : io;
    };
    const workflow = defineAutonomousWorkflow({ journal, realityFactory, sleep: async () => {}, legacyCandidateProtocol: !modern });
    const nextWorkflow = currentWorkflow({ journal, realityFactory, sleep: async () => {},
      authorizeDelivery: (inputs) => guardV2Delivery({ ...inputs, journal, observeRequest: async ({ original }) => original }) });
    const runs = new Map();
    const session = {
      sessionId: 'session-224',
      rpc: { mode: { async get() { return 'autopilot'; } } },
      workflow: {
        async start(_wf, { args }) {
          const run = { runId: `candidate-${runs.size + 1}`, status: 'running', attempt: 1, liveAgentCount: 0, agents: [], args,
            workflowName: workflowV2Name, revision: 1, currentPhase: { title: 'Review' } };
          runs.set(run.runId, run);
          return run;
        },
        async getRun(runId) { return runs.get(runId); },
        async getRunDetail(runId) { return runs.get(runId); },
        async listRuns() { return { runs: [...runs.values()], omittedOlder: 0 }; },
        async resume(runId) { const run = runs.get(runId); run.status = 'running'; run.attempt++; run.revision++; return run; },
      },
    };
    const action = (args, invocation = { sessionId: session.sessionId }) => handleV2Action({ session, journal, args, invocation, realityFactory, boundedPlan,
      publicReviewSupport,
      verifyActor: async () => ({ login: 'alice', id: 17, writeAccess: true }),
      observeRequest: async ({ scope, action, original }) => original ?? ({ id: scope.authorityRef,
        sessionId: session.sessionId, invocation: 'synthetic exact selection', action }),
    });
    const start = (options = {}) => action({ action: 'start', scope, maxIterations: maximum, reviewTopology: 'separate', ...options });
    const run = async (admission, handler, { pause, planHandler, afterContext, useCurrent, resultBoundary, ...args } = {}) => {
      const native = runs.get(admission.runId);
      const { ctx, phases, logs } = makeFakeContext({ ...native.args, ...args }, async (prompt, opts) => {
        if (planHandler && (opts.label.startsWith('v2:plan:') || opts.label.startsWith('v2:plan-review:'))) return planHandler(prompt, opts);
        if (opts.label.startsWith('v2:plan:')) return { plan: 'Implement the original acceptance.', blocked: false, reason: '' };
        if (opts.label.startsWith('v2:plan-review:')) return { verdict: 'clean', summary: 'Plan accepted' };
        return handler(prompt, opts);
      });
      afterContext?.(ctx);
      Object.assign(ctx, { runId: native.runId, session, pause });
      Object.assign(native, { phases, logs });
      const rawResult = await (workspace
        ? defineAutonomousWorkflow({ journal, realityFactory, sleep: async () => {}, legacyCandidateProtocol: !modern })
        : useCurrent ? nextWorkflow : workflow).run(ctx);
      const result = resultBoundary ? resultBoundary(rawResult) : rawResult;
      native.status = 'completed';
      native.canResume = false;
      native.revision++;
      native.result = result;
      return result;
    };
    const seedLegacy = (maxIterations) => {
      const { host: _host, ...legacyScope } = scope;
      const admission = { attempt: 1, request: { id: scope.authorityRef, sessionId: session.sessionId,
        invocation: 'synthetic exact legacy selection', action: 'start' }, actor: { id: 17, login: 'alice', writeAccess: true } };
      const args = { scope: legacyScope, maxIterations, admission };
      const run = { runId: 'legacy-candidate-1', args, status: 'running', liveAgentCount: 0 };
      assert.ok(journal.claim(v2IssueKey(legacyScope),
        { runId: run.runId, scope: legacyScope, admission, legacyMaximum: maxIterations, workflowArgs: args }));
      runs.set(run.runId, run);
      return run;
    };
    return { state, runs, get journal() { return journal; }, start, run, action, workflow, session, seedLegacy, realityFactory,
      reopenJournal() { journal = openJournal(workspace); return journal; }, reviewerName: Object.keys(workflow.agents)[0] };
  }

  const cleanReview = (extra = {}) => ({
    verdict: 'clean', summary: 'Checks passed', blockingFindings: '', advisoryNotes: '',
    conflictDetail: '', findings: [], dispositions: [], broaderImpact: '', ...extra,
  });
  const cadenceSymptoms = 'Resume skips a cadence tick and duplicate telemetry repeats the same tick (shared scheduler cursor).';
  const architectureFindingId = (text) => digest(['architecture', text]).slice(0, 16);

function nativeResultBoundary(result) {
  const persisted = JSON.parse(JSON.stringify(result));
  assert.deepEqual(result, persisted, 'Native workflow result must not contain nested undefined values.');
  return persisted;
}

test('#266 native blocked results survive pre-PR and published-candidate checkout holds', async (t) => {
  for (const published of [false, true]) await t.test(published ? 'existing PR' : 'after Build, before PR', async () => {
    const scope = makeScope({ issue: 266 });
    const blocker = 'Dirty checkout contains an unsupported path.';
    const fx = beginRepairScenario({
      scope,
      initial: published ? {
        headSha: HEAD_SHA_1, commitsAhead: 1,
        pr: { number: 101, nodeId: 'PR_101', url: `${PUBLIC_ROOT}/pull/101`, state: 'open',
          isDraft: true, headSha: HEAD_SHA_1, baseSha: BASE_SHA, headRepoFullName: 'octo/demo' },
      } : {},
      gitRuntime(io, state) {
        return { ...io, async worktreeState(options) {
          if (state.validateCalls) throw new Error(blocker);
          return io.worktreeState(options);
        } };
      },
    });
    const admission = await fx.start();
    let builds = 0;
    const result = await fx.run(admission, (_prompt, { label }) => {
      assert.match(label, /^v2:build:/);
      builds++;
      return buildHead(fx.state);
    }, { resultBoundary: nativeResultBoundary });
    assert.equal(builds, published ? 0 : 1);
    assert.equal(result.status, 'blocked');
    assert.match(result.blocker, /Dirty checkout contains an unsupported path\./);
    assert.equal(result.headSha, HEAD_SHA_1);
    assert.equal(result.baseSha, BASE_SHA);
    assert.equal(result.pr ?? null, published ? 101 : null);
    assert.equal(result.prUrl ?? null, published ? `${PUBLIC_ROOT}/pull/101` : null);
    assert.equal(result.planUrl ?? null, null);
    assert.equal(result.reviewUrl ?? null, null);
    const status = await fx.action({ action: 'status', repository: scope.repository, issue: scope.issue });
    assert.equal(status.nativeStatus, 'completed');
    assert.deepEqual(status.result, result);
    assert.match(status.report, /Dirty checkout contains an unsupported path\./);
    assert.equal(fx.state.validateCalls, 1);
    assert.deepEqual([fx.state.pushCalls, fx.state.commentCalls, fx.state.reviews.length,
      fx.state.readyCalls, fx.state.mergeCalls], [0, 0, 0, 0, 0]);
  });
});

test('#266 terminal normalization preserves nested evidence and explicit nulls', async () => {
  const fx = beginRepairScenario({ scope: makeScope({ issue: 266 }) });
  const admission = await fx.start();
  const diagnostic = {
    source: 'verified fixture observation', absent: undefined, explicit: null,
    observations: [undefined, { reason: 'Missing capability', reference: undefined }],
  };
  const result = await fx.run(admission, () => buildHead(fx.state), {
    resultBoundary: nativeResultBoundary,
    afterContext(ctx) {
      const phase = ctx.phase;
      ctx.phase = (name, ...args) => {
        if (name === 'Test') throw new PlanHold('prerequisite', 'Required capability is unavailable.', { diagnostic });
        return phase(name, ...args);
      };
    },
  });
  assert.equal(result.status, 'blocked');
  assert.deepEqual(result.planHold, { kind: 'prerequisite', diagnostic: {
    source: diagnostic.source, explicit: null, observations: [null, { reason: 'Missing capability' }],
  } });
  assert.equal(fx.runs.get(admission.runId).result.blocker, 'Required capability is unavailable.');
  assert.equal(fx.state.pushCalls, 0);
});

test('#266 cancellation and host limits still reject instead of returning a blocked result', async (t) => {
  for (const error of [
    Object.assign(new Error('Cancelled'), { name: 'AbortError' }),
    Object.assign(new Error('Host limit reached'), { data: { code: 'workflow_limit_reached' } }),
  ]) await t.test(error.message, async () => {
    const fx = beginRepairScenario({
      scope: makeScope({ issue: 266 }),
      runValidation() { throw error; },
    });
    const admission = await fx.start();
    await assert.rejects(fx.run(admission, () => buildHead(fx.state), {
      resultBoundary() { assert.fail('An aborted workflow must not publish a terminal result.'); },
    }), (actual) => actual === error);
    assert.equal(fx.runs.get(admission.runId).result, undefined);
    assert.equal(fx.state.pushCalls, 0);
  });
});

test('#277 validation preserves typed execution failures and finite command deadlines', async (t) => {
  const failures = [
    ['test-failed', { code: 1, exited: true }, true],
    ['timeout', { code: 'ETIMEDOUT', killed: true }, false],
    ['launch-failed', { code: 'ENOENT', executionStarted: false }, true],
    ['unknown', {}, false],
  ];
  for (const [kind, properties, settled] of failures) await t.test(kind, async () => {
    let deadline;
    const reality = createReality({ repository: 'octo/demo', actor: 'alice',
      async exec(_file, _args, options) {
        deadline = options.timeout;
        throw Object.assign(new Error(`Synthetic ${kind}`), properties);
      },
    });
    const result = await reality.runValidation({
      worktree: join(tmpdir(), `workloom-277-${randomUUID()}`),
      suite: { validation: { version: 1 }, commands: [{ label: 'npm test', file: 'fixture-only', args: [], timeoutMs: 42 }] },
    });
    assert.equal(deadline, 42);
    assert.equal(result.ok, false);
    assert.equal(result.kind, kind);
    assert.equal(result.incomplete, kind !== 'test-failed');
    assert.equal(result.executionSettled, settled);
    assert.equal(result.failedCommand, 'npm test');
  });
  await t.test('bounded passing suite and cancellation', async () => {
    const worktree = join(tmpdir(), `workloom-277-${randomUUID()}`);
    const deadlines = [];
    const reality = createReality({ repository: 'octo/demo', actor: 'alice',
      async exec(_file, _args, options) { deadlines.push(options.timeout); return { stdout: '', stderr: '' }; },
    });
    const suite = { validation: { version: 1 }, commands: [
      { label: 'fixture validation', file: 'fixture-only', args: [], timeoutMs: 1_200_000 },
    ] };
    const result = await reality.runValidation({ worktree, suite });
    assert.equal(result.ok, true);
    assert.deepEqual(result.passed, ['fixture validation']);
    assert.deepEqual(deadlines, [1_200_000]);
    const cancelled = Object.assign(new Error('Cancelled'), { name: 'AbortError' });
    const interrupted = createReality({ repository: 'octo/demo', actor: 'alice', async exec() { throw cancelled; } });
    await assert.rejects(interrupted.runValidation({ worktree, suite }), (error) => error === cancelled);
  });
});

test('#277 infrastructure holds retain execution uncertainty without spending source repairs', async (t) => {
  for (const kind of ['timeout', 'launch-failed', 'unknown', 'in-flight', 'configuration']) await t.test(kind, async () => {
    const settled = ['launch-failed', 'configuration'].includes(kind);
    const failure = { ok: false, incomplete: true, kind, executionSettled: settled,
      passed: [], failedCommand: 'npm test', timeoutMs: 42, outputTail: `Fixture ${kind}` };
    const fx = beginRepairScenario({
      scope: makeScope({ issue: 277 }),
      ...(kind === 'configuration' && { resolveValidation: () => failure }),
      runValidation: () => failure,
    });
    const admission = await fx.start();
    const pin = structuredClone(fx.runs.get(admission.runId).args.validationSettings);
    let builds = 0;
    const result = await fx.run(admission, (prompt, { label }) => {
      assert.match(label, /^v2:build:/);
      assert.match(prompt, /controller-owned validation protocol 1/);
      assert.match(prompt, /Run focused checks only/);
      builds++;
      return buildHead(fx.state);
    }, { resultBoundary: nativeResultBoundary });
    assert.equal(result.status, 'blocked');
    assert.equal(result.validation.kind, kind);
    assert.equal(result.validation.executionSettled, settled);
    assert.equal(result.repairs.consumed, 0);
    assert.equal(builds, 1);
    assert.equal(fx.state.validateCalls, kind === 'configuration' ? 0 : 1);
    assert.equal(fx.state.pushCalls, 0);
    if (!settled) {
      const successor = await fx.start();
      assert.deepEqual(fx.runs.get(successor.runId).args.validationSettings, pin);
      const held = await fx.run(successor, () => assert.fail('Unsettled Test must precede every writer'), {
        resultBoundary: nativeResultBoundary,
      });
      assert.equal(held.validation.kind, kind);
      assert.equal(held.repairs.consumed, 0);
      assert.equal(fx.state.validateCalls, 1);
    }
  });
});

test('#277 an invalid winning deadline policy holds before any source worker', async () => {
  const fx = beginRepairScenario({ scope: makeScope({ issue: 277 }),
    resolveValidationPolicy() { throw new Error('PRIVATE_CONFIGURATION_CONTENT'); },
  });
  const admission = await fx.start();
  const result = await fx.run(admission, () => assert.fail('Invalid deadline policy must hold before source work'));
  assert.equal(result.status, 'blocked');
  assert.equal(result.validation.kind, 'configuration');
  assert.match(result.blocker, /\.workloom\/factory\.json.*validation\.timeoutMs/);
  assert.doesNotMatch(result.report, /PRIVATE_CONFIGURATION_CONTENT/);
  assert.equal(result.repairs.consumed, 0);
  assert.equal(fx.state.validateCalls, 0);
  assert.equal(fx.state.pushCalls, 0);
});

test('#277 settled failures still repair once and unchanged passing inputs reuse controller Test', async () => {
  let ciReady = false;
  const fx = beginRepairScenario({
    scope: makeScope({ issue: 277, endpoint: 'ready' }),
    inspectCi: () => ciReady ? passedCi() : pendingCi(),
    runValidation(state, params) {
      return state.validateCalls === 1
        ? { ok: false, kind: 'test-failed', executionSettled: true, failedCommand: 'npm test', outputTail: 'Assertion failed.' }
        : { ok: true, executionSettled: true, passed: params.suite.commands.map(({ label }) => label) };
    },
  });
  const first = await fx.start();
  const writes = [];
  const pending = await fx.run(first, (prompt, { label }) => {
    if (label.startsWith('v2:build:') || label.startsWith('v2:address:')) {
      writes.push(label);
      assert.match(prompt, /controller-owned validation protocol 1/);
      assert.match(prompt, /focused checks only/);
      return buildHead(fx.state, label.startsWith('v2:build:') ? HEAD_SHA_1 : HEAD_SHA_2);
    }
    return cleanReview();
  }, { ciMaxPolls: 1 });
  assert.equal(pending.status, 'pending-ci', pending.blocker);
  assert.equal(pending.repairs.consumed, 1);
  assert.deepEqual(writes, ['v2:build:batch-0:implement', 'v2:address:batch-1:fix-tests']);
  assert.equal(fx.state.validateCalls, 2);
  ciReady = true;
  const next = await fx.start();
  const done = await fx.run(next, () => assert.fail('Unchanged inputs must not repeat owner work'));
  assert.equal(done.status, 'verified-ready', done.blocker);
  assert.equal(fx.state.validateCalls, 2);
});

test('#277 concurrent or unknown validation cannot launch another command for the same worktree', async () => {
  const worktree = join(tmpdir(), `workloom-277-${randomUUID()}`);
  const suite = { validation: { version: 1 }, commands: [{ label: 'fixture', file: 'not-executed', args: [], timeoutMs: 100 }] };
  let release, started, launches = 0;
  const pending = new Promise((resolve) => { release = resolve; });
  const dispatched = new Promise((resolve) => { started = resolve; });
  const io = createReality({ repository: 'octo/demo', actor: 'alice',
    async exec() { launches++; started(); await pending; return { stdout: '', stderr: '' }; },
  });
  const first = io.runValidation({ worktree, suite });
  await dispatched;
  const second = await io.runValidation({ worktree, suite });
  assert.equal(second.kind, 'in-flight');
  assert.equal(launches, 1);
  release();
  assert.equal((await first).ok, true);
  const lost = createReality({ repository: 'octo/demo', actor: 'alice', async exec() { launches++; throw new Error('Result lost'); } });
  assert.equal((await lost.runValidation({ worktree, suite })).kind, 'unknown');
  assert.equal((await io.runValidation({ worktree, suite })).kind, 'in-flight');
  assert.equal(launches, 2);
});

test('#277 trusted validation inputs bind deadline source and current environment', async () => {
  const manifest = readFileSync(new URL('../package.json', import.meta.url), 'utf8');
  let routing = JSON.stringify({ version: 1, phases: {}, validation: { commandTimeouts: { 'npm test': 1_200_000 } } });
  let directoryName = '.workloom', directoryMode = '040000', fileName = 'factory.json';
  const blobs = new Map();
  const exec = async (file, args) => {
    assert.equal(file, 'git');
    if (args.includes('ls-tree')) {
      if (!args.includes('--')) {
        const source = Buffer.from(routing);
        const oid = createHash('sha1').update(`blob ${source.length}\0`).update(source).digest('hex');
        const text = args.at(-1) === BASE_SHA
          ? `${directoryMode} ${directoryMode === '040000' ? 'tree' : 'blob'} ${INPUT_SHA}\t${directoryName}\0`
          : `100644 blob ${oid}\t${fileName}\0`;
        const buffer = Buffer.from(text);
        return { stdout: text, buffer, bytes: buffer.length, hash: byteHash(buffer) };
      }
      const path = args.at(-1).slice(':(literal)'.length);
      const text = path === 'package.json' ? manifest : path === '.workloom/factory.json' ? routing : null;
      if (text === null) return { stdout: '' };
      const buffer = Buffer.from(text);
      const oid = createHash('sha1').update(`blob ${buffer.length}\0`).update(buffer).digest('hex');
      blobs.set(oid, buffer);
      return { stdout: `100644 blob ${oid}\t${path}\0` };
    }
    assert.ok(args.includes('cat-file'));
    const buffer = blobs.get(args.at(-1));
    assert.ok(buffer);
    return { stdout: buffer.toString(), buffer, bytes: buffer.length, hash: byteHash(buffer) };
  };
  const io = createReality({ repository: 'octo/demo', actor: 'alice', exec });
  const options = { worktree: fileURLToPath(new URL('../', import.meta.url)), headSha: HEAD_SHA_1, baseSha: BASE_SHA,
    validation: { version: 1, defaults: { timeoutMs: 1_800_000 } } };
  const first = await io.resolveValidation(options);
  assert.equal(first.ok, true);
  assert.equal(first.commands.find(({ label }) => label === 'npm test').timeoutMs, 1_200_000);
  const key = 'WORKLOOM_TEST_VALIDATION_INPUT';
  const old = process.env[key];
  try {
    process.env[key] = 'changed-fixture-environment';
    const changed = await io.resolveValidation(options);
    assert.notEqual(changed.validation.runtime.environment, first.validation.runtime.environment);
    routing = '{"version":1,"phases":{},"validation":{"timeoutMs":0}}';
    const invalid = await io.resolveValidation(options);
    assert.equal(invalid.ok, false);
    assert.equal(invalid.kind, 'configuration');
    assert.equal(invalid.executionSettled, true);
    routing = '{"version":1,"phases":{}}';
    directoryMode = '120000';
    assert.equal((await io.resolveValidation(options)).kind, 'configuration');
    directoryMode = '040000';
    directoryName = '.Workloom';
    assert.equal((await io.resolveValidation(options)).kind, 'configuration');
    directoryName = '.workloom';
    fileName = 'Factory.json';
    assert.equal((await io.resolveValidation(options)).kind, 'configuration');
  } finally {
    if (old === undefined) delete process.env[key]; else process.env[key] = old;
  }
});

test('#277 interrupted validation stays held across continuation and legacy pins remain legacy', async () => {
  const failure = new Error('Executor result was lost');
  const fx = beginRepairScenario({ scope: makeScope({ issue: 277 }), runValidation() { throw failure; } });
  const first = await fx.start();
  const result = await fx.run(first, () => buildHead(fx.state));
  assert.equal(result.status, 'blocked');
  assert.equal(result.validation.kind, 'unknown');
  assert.equal(result.repairs.consumed, 0);
  const next = await fx.start();
  const held = await fx.run(next, () => assert.fail('No writer after unresolved validation'));
  assert.equal(held.validation.kind, 'unknown');
  assert.equal(fx.state.validateCalls, 1);
  const legacy = beginRepairScenario({ scope: makeScope({ issue: 278 }) });
  legacy.seedLegacy(1);
  const continued = await legacy.start();
  assert.equal(legacy.runs.get(continued.runId).args.validationSettings, undefined);
  const worktree = join(tmpdir(), `workloom-277-legacy-${randomUUID()}`);
  let deadline;
  const io = createReality({ repository: 'octo/demo', actor: 'alice',
    async exec(_file, _args, options) { deadline = options.timeout; return { stdout: '', stderr: '' }; },
  });
  await io.runValidation({ worktree, suite: { commands: [{ label: 'legacy check', file: 'fixture-only', args: [] }] } });
  assert.equal(deadline, 600_000);
});

test('#277 continuation rejects a validation pin that differs from its admission', async () => {
  const entries = new Map();
  const fx = beginRepairScenario({ scope: makeScope({ issue: 277, endpoint: 'ready' }),
    fixtureJournal: memoryJournal(entries), inspectCi: pendingCi,
  });
  const first = await fx.start();
  const pending = await fx.run(first, (_prompt, { label }) =>
    label.startsWith('v2:build:') ? buildHead(fx.state) : cleanReview(), { ciMaxPolls: 1 });
  assert.equal(pending.status, 'pending-ci', pending.blocker);
  const key = fx.journal.keysWithPrefix(`${v2IssueKey(makeScope({ issue: 277 }))}:attempt-`)
    .find((value) => value.endsWith(':native'));
  const record = entries.get(key);
  assert.ok(record.validationSettings);
  record.validationSettings = { version: 1, defaults: { timeoutMs: 1 } };
  await assert.rejects(fx.start(), /Retained validation settings disagree/);
  assert.equal(fx.runs.size, 1);
});

test('#277 an unsupported validation protocol cannot downgrade to legacy execution', async () => {
  const fx = beginRepairScenario({ scope: makeScope({ issue: 277 }) });
  const first = await fx.start();
  fx.runs.get(first.runId).args.validationSettings = { version: 99, defaults: { timeoutMs: 1_800_000 } };
  const result = await fx.run(first, () => assert.fail('Unsupported protocol must not dispatch source work'));
  assert.equal(result.status, 'blocked');
  assert.equal(result.validation.kind, 'configuration');
  assert.match(result.blocker, /Unsupported admitted validation protocol/);
  assert.equal(fx.state.validateCalls, 0);
  const io = createReality({ repository: 'octo/demo', actor: 'alice', async exec() { assert.fail('Unsupported suite must not execute'); } });
  await assert.rejects(io.runValidation({ worktree: join(tmpdir(), 'workloom-unsupported'),
    suite: { validation: { version: 99 }, commands: [] } }), /Unsupported resolved validation protocol/);
});

test('#277 a passing cache entry cannot replace missing execution ownership evidence', async (t) => {
  for (const removeAll of [false, true]) await t.test(removeAll ? 'missing execution pair' : 'missing intent', async () => {
    const entries = new Map();
    const fx = beginRepairScenario({ scope: makeScope({ issue: 277, endpoint: 'ready' }),
      fixtureJournal: memoryJournal(entries), inspectCi: pendingCi,
    });
    const first = await fx.start();
    const result = await fx.run(first, (_prompt, { label }) =>
      label.startsWith('v2:build:') ? buildHead(fx.state) : cleanReview(), { ciMaxPolls: 1 });
    assert.equal(result.status, 'pending-ci', result.blocker);
    const item = fx.runs.get(first.runId).args.repairItem;
    const key = fx.journal.keysWithPrefix(`${item.key}:test:v1:`)[0];
    const receipt = fx.journal.read(key);
    assert.equal(typeof receipt.execution, 'string');
    entries.delete(`${item.key}:${receipt.execution.slice(0, -7)}:intent`);
    if (removeAll) entries.delete(`${item.key}:${receipt.execution}`);
    const next = await fx.start();
    const held = await fx.run(next, () => assert.fail('Missing execution evidence must precede every writer'));
    assert.equal(held.status, 'blocked');
    assert.equal(held.validation.kind, 'receipt');
    assert.equal(fx.state.validateCalls, 1);
    assert.equal(fx.state.pushCalls, 1);
  });
});

test('#277 the real finite executor reports a deadline without treating it as an assertion', async (t) => {
  const worktree = mkdtempSync(join(tmpdir(), 'workloom-277-timeout-'));
  t.after(async () => {
    await delay(500);
    rmSync(worktree, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const io = createReality({ repository: 'octo/demo', actor: 'alice' });
  const result = await io.runValidation({ worktree, suite: { validation: { version: 1 }, commands: [
    { label: 'finite child', file: process.execPath, args: ['-e', 'setTimeout(() => {}, 250)'], timeoutMs: 30 },
  ] } });
  assert.equal(result.kind, 'timeout');
  assert.equal(result.incomplete, true);
  assert.equal(result.executionSettled, false);
  assert.equal(result.timeoutMs, 30);
});

function deliveryHarness({ endpoint = 'merge', draft = true, fixtureJournal, candidateRisk, reassessContext, realityAdapter, ...overrides } = {}) {
  const events = [];
  const entries = new Map(), runs = new Map();
  const journal = fixtureJournal ?? memoryJournal(entries);
  const scope = makeScope({ endpoint, ...(endpoint === 'merge' ? { mergeConsent: '--runner --merge' } : {}) });
  const { state, realityFactory: fakeRealityFactory } = makeFakeReality(overrides);
  const realityFactory = (...args) => {
    const io = fakeRealityFactory(...args);
    return Object.assign(io, realityAdapter?.(io));
  };
  const reality = realityFactory();
  let activeBoundary;
  const session = {
    sessionId: 'owner-session',
    async getEvents() {
      if (state.hostUnavailable) throw new Error('Current host consent unavailable');
      if (activeBoundary) state.onAuthorityRead?.(activeBoundary);
      return events;
    },
    rpc: { mode: { get: async () => 'autopilot' } },
    workflow: {
      async start(_, { args }) {
        const run = { runId: 'delivery-' + (runs.size + 1), status: 'running', attempt: 1, liveAgentCount: 0, args };
        runs.set(run.runId, run);
        return run;
      },
      async getRun(id) { return runs.get(id); },
      async getRunDetail(id) { return runs.get(id); },
      async resume(id) {
        const native = runs.get(id);
        native.status = 'running';
        native.attempt++;
        return native;
      },
    },
  };
  const hostRequest = (options = {}) => {
    const text = 'octo/demo#42 --runner --v2' +
      ((options.endpoint ?? endpoint) === 'draft' ? ' --mode draft' : ' --' + (options.endpoint ?? endpoint)) +
      (options.promote ? ' --promote' : '');
    const event = { type: 'skill.invoked', id: 'human-request-' + (events.length + 1), data: {
      name: 'factory', pluginName: 'workloom', trigger: options.trigger ?? 'user-invoked',
      ...(!options.argumentless && { arguments: text }),
    }, ...(!options.argumentless && { timestamp: new Date().toISOString() }) };
    events.push(event);
    if (options.argumentless) events.push({ type: 'user.message', id: `${event.id}-command`, parentId: event.id,
      timestamp: new Date().toISOString(), data: { content: `/workloom:factory ${text}` } });
    return event;
  };
  const invoke = async (args) => {
    const handle = createController({ session, journal, workflowV2: { name: workflowV2Name },
      v2VerifyActor: (_, signal) => reality.readDeliveryActor({ signal }) });
    return handle({ engine: 'v2', ...args }, { sessionId: session.sessionId });
  };
  const start = () => invoke({ action: 'start', scope, maxIterations: 2 });
  const seedItemless = async () => {
    const request = await observeV2Request({ session, scope, action: 'start', invocation: { sessionId: session.sessionId } });
    const admission = { attempt: 1, request, actor: { id: 17, login: 'alice' } };
    const run = { runId: 'itemless-predecessor', status: 'completed', workflowName: workflowV2Name, attempt: 1, liveAgentCount: 0 };
    const record = { scope, admission, attempt: 1, legacyMaximum: 2 };
    const key = `${v2IssueKey(scope)}:attempt-1`;
    assert.ok(journal.claim(`${key}:reserve`, record));
    assert.ok(journal.claim(`${key}:native`, { ...record, runId: run.runId }));
    runs.set(run.runId, run);
  };
  const run = async (admission, { replaceGuard, signal } = {}) => {
    const native = runs.get(admission.runId);
    if (native.status === 'completed' && native.result?.status === 'blocked') await session.workflow.resume(native.runId);
    const { ctx } = makeFakeContext({ ...native.args, fixtureDelivery: true }, async (prompt, { label }) => {
      if (label.startsWith('v2:plan:')) return { plan: 'Implement exact acceptance', blocked: false, reason: '' };
      if (label.startsWith('v2:plan-review:')) return { verdict: 'clean', summary: 'Plan accepted' };
      if (label.startsWith('v2:build:')) {
        state.builds = (state.builds ?? 0) + 1;
        buildHead(state);
        if (!draft) {
          const pr = await reality.ensureDraftPr({ branch: scope.branch, base: scope.base, title: 'feat: candidate', body: 'Closes #42' });
          pr.isDraft = false;
        }
        return doneWriting;
      }
      if (label.startsWith('v2:address:')) state.addresses = (state.addresses ?? 0) + 1;
      if (label.startsWith('v2:review:')) return cleanReview({
        lensCoverage: native.args.reviewLenses,
        contextRanges: [], relatedSections: [], contextPage: pageId(prompt),
        risk: { value: candidateRisk?.(label) ?? 'moderate', recovery: 'Revert the candidate commit.' },
      });
      if (label.endsWith(':reassess-context') && reassessContext) return reassessContext(state);
      assert.fail('Unexpected candidate mutation worker ' + label);
    });
    const reportPhase = ctx.phase;
    ctx.phase = (phase) => {
      state.activePhase = phase;
      reportPhase(phase);
    };
    Object.assign(ctx, { session, runId: native.runId, signal });
    const result = await currentWorkflow({ journal, realityFactory, legacyCandidateProtocol: !fixtureJournal, authorizeDelivery: replaceGuard ?? (async (input) => {
      activeBoundary = input.operation;
      try { return await guardV2Delivery({ ...input, journal }); }
      finally { activeBoundary = undefined; }
    }) }).run(ctx);
    native.status = 'completed';
    native.result = result;
    return result;
  };
  return { invoke, start, run, scope, state, entries, runs, events, hostRequest, session, journal, seedItemless };
}

test('#370 linked original intent is retained at the simulated guarded endpoint', async (t) => {
  for (const [endpoint, status, effects] of [
    ['draft', 'verified-draft', []], ['ready', 'verified-ready', ['ready']], ['merge', 'merged', ['ready', 'merge']],
  ]) await t.test(endpoint, async () => {
    const h = deliveryHarness({ endpoint, candidateRisk: () => 'moderate' });
    h.hostRequest({ argumentless: true });
    const admitted = await h.start();
    assert.equal(h.runs.get(admitted.runId).args.admission.request.source, 'direct-command');
    const result = await h.run(admitted);
    assert.equal(result.status, status, result.blocker);
    assert.equal(h.state.builds, 1);
    assert.deepEqual(h.state.effects, effects);
  });
});

test('#370 stop before checkout or supersession before Build and Address prevents the pending effects', async (t) => {
  for (const step of ['checkout', 'build', 'address']) await t.test(step, async () => {
    let h;
    h = deliveryHarness({
      async beforeCheckout() {
        if (step === 'checkout') h.events.push({ type: 'user.message', data: { content: 'Stop this run' } });
      },
      async discoverPlanInputs(state, { revision, endpoint }) {
        if (step === 'build') h.events.push({ type: 'user.message', data: { content: '/workloom:factory #42 --draft' } });
        return { revision, endpoint, tree: revision, complete: true, scope: 'repository tree',
          inventoryHash: byteHash(Buffer.from('fixture inventory')), blobs: [] };
      },
      async runValidation(_state, { suite }) {
        if (step === 'address') return { ok: false, failedCommand: 'npm test', passed: ['git diff --check'], outputTail: 'Regression' };
        return { ok: true, passed: suite.commands.map(({ label }) => label) };
      },
      async verifyWorktree(state) {
        if (step === 'address' && state.activePhase === 'Address') {
          h.events.push({ type: 'user.message', data: { content: '/workloom:factory #42 --draft' } });
        }
      },
    });
    h.hostRequest({ argumentless: true });
    const result = await h.run(await h.start());
    assert.equal(result.status, 'blocked');
    assert.match(result.blocker, /stopped, replaced/);
    assert.equal(h.state.checkoutWrites ?? 0, step === 'checkout' ? 0 : 1);
    assert.equal(h.state.builds ?? 0, step === 'address' ? 1 : 0);
    assert.equal(h.state.addresses ?? 0, 0);
    assert.equal(h.state.pushCalls, 0);
    assert.deepEqual(h.state.effects, []);
  });
});

test('#370 itemless continuation checks authority before checkout Git writes', async (t) => {
  for (const stop of [true, false]) await t.test(stop ? 'stopped before fetch' : 'retained intent', async () => {
    const gitWrites = [];
    let h;
    let originReads = 0;
    const { ensureWorktree } = createReality({ repository: 'octo/demo', actor: 'alice',
      repoDir: fileURLToPath(new URL('../', import.meta.url)),
      async exec(file, args) {
        assert.equal(file, 'git');
        const command = args[1];
        if (command === 'remote') {
          if (++originReads === 2 && stop) h.events.push({ type: 'user.message', data: { content: 'Stop this run' } });
          return { stdout: `${PUBLIC_ROOT}.git\n` };
        }
        if (command === 'fetch' || command === 'worktree') gitWrites.push(command);
        assert.ok(['rev-parse', 'for-each-ref', 'fetch', 'worktree'].includes(command), args.join(' '));
        return { stdout: '' };
      },
    });
    h = deliveryHarness({ endpoint: 'draft', realityAdapter: () => ({ ensureWorktree }) });
    h.hostRequest({ argumentless: true });
    await h.seedItemless();
    const admitted = await h.start();
    const { admission, repairItem } = h.runs.get(admitted.runId).args;
    assert.equal(admission.attempt, 2);
    assert.equal(repairItem, undefined);
    const result = await h.run(admitted);
    assert.equal(originReads, 2);
    assert.deepEqual(gitWrites, stop ? [] : ['fetch', 'worktree']);
    assert.equal(h.state.builds ?? 0, stop ? 0 : 1);
    assert.equal(result.status, stop ? 'blocked' : 'verified-draft', result.blocker);
    if (stop) assert.match(result.blocker, /stopped, replaced/);
    assert.deepEqual(h.state.effects, []);
  });
});

test('#370 unprepared review rechecks authority after the existing-review lookup', async (t) => {
  for (const itemless of [false, true]) {
    for (const stop of [true, false]) await t.test(`${itemless ? 'itemless' : 'legacy item'}, ${stop ? 'stopped' : 'current'}`, async () => {
      const lookup = Promise.withResolvers(), release = Promise.withResolvers();
      const posts = [];
      const endpoint = 'repos/octo/demo/pulls/101/reviews';
      const { postReviewIdempotent, verifyPublication } = createReality({ repository: 'octo/demo', actor: 'alice',
        async exec(file, args, { input }) {
          assert.equal(file, 'gh');
          const reply = (value) => ({ stdout: JSON.stringify(value) });
          if (args.includes(`${endpoint}?per_page=100`)) {
            assert.equal(args[args.indexOf('--method') + 1], 'GET');
            lookup.resolve();
            await release.promise;
            return reply([posts]);
          }
          if (args.includes(endpoint)) {
            assert.equal(args[args.indexOf('--method') + 1], 'POST');
            const review = JSON.parse(input);
            assert.equal(review.event, 'COMMENT');
            const posted = { id: 17, commit_id: review.commit_id, body: review.body, state: 'COMMENTED',
              user: { login: 'alice' }, html_url: `${PUBLIC_ROOT}/pull/101#pullrequestreview-17` };
            posts.push(posted);
            return reply(posted);
          }
          assert.ok(args.includes(`${endpoint}/17`), args.join(' '));
          return reply(posts[0]);
        },
      });
      const h = deliveryHarness({ endpoint: 'draft', realityAdapter: ({ verifyPublication: verifyOtherPublication }) => ({
        postReviewIdempotent,
        verifyPublication: (params) => params.kind === 'review' ? verifyPublication(params) : verifyOtherPublication(params),
      }) });
      h.hostRequest({ argumentless: true });
      if (itemless) await h.seedItemless();
      const running = h.run(await h.start());
      assert.equal(await Promise.race([lookup.promise, running]), undefined, 'workflow reached real review lookup');
      if (stop) h.events.push({ type: 'user.message', data: { content: 'Stop this run' } });
      release.resolve();
      const result = await running;
      assert.equal(posts.length, stop ? 0 : 1);
      assert.equal(result.status, stop ? 'blocked' : 'verified-draft', result.blocker);
      if (stop) assert.match(result.blocker, /stopped, replaced/);
      else assert.equal(posts[0].commit_id, HEAD_SHA_1);
      assert.deepEqual(h.state.effects, []);
    });
  }
});

function dependencyBatchFixture(t, selection, options = {}) {
  const workspace = join(process.cwd(), `.factory-batch-fixture-${randomUUID()}`);
  mkdirSync(workspace);
  let journal = openJournal(workspace);
  let controller, observation, authority, tip = BASE_SHA;
  const runs = new Map(), byIssue = new Map(), issues = options.issues ?? [227, 228, 229, 230, 231];
  const actor = { login: 'alice', id: 17, role: 'maintain', writeAccess: true };
  const pin = digest('trusted batch policy');
  const launches = [], worktrees = [], effects = [], resumes = [], forms = [];
  const retiredPulls = new Map(), disposable = new Map(), cleanup = [];
  let failSlotGraph = options.failSlotGraph;
  const events = [{ type: 'skill.invoked', id: 'original-batch', data: {
    name: 'factory', pluginName: 'workloom', trigger: 'user-invoked',
    arguments: `${selection} --runner --v2 --merge`,
  } }];
  if (options.argumentless) {
    const text = events[0].data.arguments;
    delete events[0].data.arguments;
    events.push({ type: 'user.message', id: 'exact-batch', timestamp: '2026-12-12T10:15:00Z',
      data: { content: `/workloom:factory ${text}` } });
  }
  const declarations = {
    228: 'Depends on #227 for global config, storage boundaries, and write primitives.',
    229: 'Depends on #227, not the memory file, message board, or caller-adoption issue.',
    230: 'Depends on #227 for shared storage and structured access.',
    231: 'Depends on #227. Capability discovery can land independently.',
  };
  const candidateSource = options.finalReview && measuredReality(() => largeFile('runtime.mjs', 'export const candidate = true;'));
  for (const issue of [...issues, 999]) {
    const issueValue = { number: issue, url: `${PUBLIC_ROOT}/issues/${issue}`, state: 'open', title: `Issue ${issue}`,
      body: options.bodies?.[issue] ?? declarations[issue] ?? '' };
    const { state, realityFactory } = makeFakeReality({ initial: { issue: issueValue, pins: pin },
      ...(candidateSource && { readDiff: (_state, params) => candidateSource.readDiff(params) }),
      ...options.reviewPublication,
      ...(options.correctionInspection && { readReviewContext: (_state, request) => options.correctionInspection.source(request) }),
      ...(options.testRepair && { runValidation: (state, params) => options.testRepair.validate(issue, state, params) }) });
    const io = realityFactory();
    byIssue.set(issue, { issue: issueValue, state, io: {
      ...io,
      ...(options.partialBuild && {
        async isAncestor(params) {
          return !options.partialBuild.diverged && io.isAncestor(params);
        },
        async syncBase(params) {
          if (state.baseSha === tip) return io.syncBase(params);
          assert.equal(state.dirtyFiles.length, 0, 'Integrate only after the recovered source has settled');
          state.baseSha = tip;
          state.headSha = HEAD_SHA_2;
          return { status: 'merged', baseSha: tip, headSha: state.headSha, conflictFiles: [] };
        },
        async inspectDirtyRescue({ baseSha }) {
          const wt = await io.worktreeState();
          if (!wt.dirtyFiles.length || wt.dirtyFiles.some((entry) => !entry.startsWith(' M '))) throw new Error('Unsupported source');
          return { baseSha, paths: wt.dirtyFiles.map((entry) => entry.slice(3)),
            fixture: options.partialBuild.fixture,
            snapshot: { identity: digest('test repair checkout'), checkout: checkoutFingerprint(wt),
              headSha: wt.headSha, headTree: wt.headTree, baseTree: wt.baseTree } };
        },
      }),
      ...(options.baseRefresh && {
        async syncBase(params) {
          if (tip === state.baseSha || !state.pr) return io.syncBase(params);
          const intent = await params.integration.beforeMerge({ headSha: state.headSha, baseSha: tip,
            identity: digest('base refresh fixture checkout'), launchProtocol: 1 });
          if (options.baseRefresh.reject()) {
            params.integration.recordNotStarted(intent);
            throw new IntegrationTargetChanged('Legacy stale projection fixture');
          }
          await params.integration.beforeWrite(intent);
          params.integration.recordLaunch(intent);
          if (options.baseRefresh.conflict) {
            options.baseRefresh.conflict(state, tip);
            throw new Error(`Unattributable checkout: ${conflictUnexpectedFiles}.`);
          }
          state.baseSha = tip;
          state.headSha = options.baseRefresh.head?.(tip) ?? HEAD_SHA_2;
          return { status: 'merged', baseSha: tip, headSha: state.headSha, conflictFiles: [] };
        },
        ...(options.baseRefresh.witness && { conflictWitness: () => options.baseRefresh.witness(state) }),
      }),
      async readRemoteRef() { return tip; },
      async findPrByBranch(branch) {
        if (state.pr?.headRef && state.pr.headRef !== branch) return null;
        const pr = await io.findPrByBranch(branch);
        return pr && { headRepoFullName: 'octo/demo', ...pr };
      },
      async ensureWorktree({ worktree, branch }) {
        state.headSha = state.baseSha = tip;
        worktrees.push(issue);
        if (options.forceAt) disposable.set(branch, worktree);
        return { worktree, branch };
      },
      async ensureDraftPr(args) {
        const pr = await io.ensureDraftPr(args);
        pr.number = issue + 1000 + (options.forceAt && [...retiredPulls.values()].some((old) => old.number === issue + 1000) ? 1000 : 0);
        pr.nodeId = `PR_${pr.number}`;
        pr.url = `${PUBLIC_ROOT}/pull/${pr.number}`;
        if (options.forceAt) pr.author = actor.login;
        return { ...pr, created: true };
      },
      async squashMerge({ beforeDispatch, recordMergeResponse, headSha, baseSha }) {
        await beforeDispatch('merge');
        assert.equal(baseSha, tip);
        assert.equal(headSha, state.pr.headSha);
        const mergeCommitSha = digest(['merge', issue]).slice(0, 40);
        effects.push(issue);
        Object.assign(state.pr, { state: 'merged', isDraft: false, mergeCommitSha });
        tip = mergeCommitSha;
        const interruption = options.interrupt?.[issue];
        if (interruption !== 'lost-response') recordMergeResponse(mergeCommitSha);
        if (interruption) throw new Error('Interrupted before verifying the write result');
        issueValue.state = 'closed';
        return { merged: true, mergeCommitSha, baseRepoFullName: 'octo/demo', issueClosed: true };
      },
    } });
  }
  const dependencyReader = options.dependencyExec && createReality({ host: 'github.com', repository: 'octo/demo',
    exec: options.dependencyExec });
  const realityFactory = (scope) => ({
    ...byIssue.get(scope.issue)?.io,
    async readIssue(issue, _signal, _strict, optionsRead) {
      if (optionsRead?.retryPublicationRead) options.publicationIssueRead?.(issue);
      return { ...byIssue.get(issue)?.issue };
    },
    async readBatchIssue(issue) { return { ...byIssue.get(issue)?.issue }; },
    async readBatchPrerequisites(issue) {
      if (dependencyReader) return dependencyReader.readBatchPrerequisites(issue);
      if (options.unknown === issue) throw new Error('Blocked-by API unavailable');
      return options.dependencies?.[issue] ?? [];
    },
    async readRemoteRef() { return tip; },
    async verifyBatchDestination({ issue }) {
      if (options.forceAt) return;
      assert.ok(!worktrees.includes(issue));
    },
    async readBatchActor() { return { ...actor }; },
    async readDeliveryActor() { return { ...actor }; },
    async readBatchPolicy() { return pin; },
    ...(options.testRepair && {
      async inspectSourceCheckout() {
        const member = byIssue.get(scope.issue);
        return { ...await member.io.worktreeState(), identity: digest('test repair checkout') };
      },
    }),
    ...(options.rescue && {
      async inspectRescueCommit({ headSha, branch }) {
        const member = byIssue.get(scope.issue);
        const wt = await member.io.worktreeState();
        assert.equal(wt.headSha, headSha);
        assert.equal(wt.branch, branch);
        assert.equal(wt.dirtyFiles.length, 0);
        return { ...wt, parent: member.state.rescueParent ?? BASE_SHA, identity: digest('owned batch checkout') };
      },
    }),
    ...(options.rescue?.inline && {
      async inspectDirtyRescue({ baseSha }) {
        const wt = await byIssue.get(scope.issue).io.worktreeState();
        return { baseSha, paths: ['src/index.mjs'], fixture: null,
          snapshot: { identity: digest('owned batch checkout'), checkout: checkoutFingerprint(wt),
            headSha: wt.headSha, headTree: wt.headTree, baseTree: wt.baseTree } };
      },
      async withRescueCandidate({ apply }) {
        const guard = await apply({ headSha: HEAD_SHA_1, tree: HEAD_SHA_1 });
        guard();
        const { state } = byIssue.get(scope.issue);
        if (options.rescue.interrupt) throw new Error('Lost preparation before reaching the candidate');
        buildHead(state);
        state.dirtyFiles = [];
      },
      async verifyPreparedRescue({ intent }) {
        return byIssue.get(scope.issue).state.headSha === intent.headSha;
      },
    }),
    async readHistoricalBatchDelivery({ issue, exact, base }) {
      const item = byIssue.get(issue), pr = item?.state.pr;
      if (item?.issue.state !== 'closed' || pr?.state !== 'merged' || pr.baseRef !== base) return null;
      const delivery = { pr: pr.number, nodeId: pr.nodeId, headSha: pr.headSha, mergeCommitSha: pr.mergeCommitSha, base };
      if (exact && ['pr', 'nodeId', 'headSha', 'mergeCommitSha'].some((key) => delivery[key] !== exact[key])) return null;
      return delivery;
    },
    async readPr(number) {
      if (retiredPulls.has(number)) return { ...retiredPulls.get(number) };
      const item = [...byIssue.values()].find(({ state }) => state.pr?.number === number);
      return item?.io.readPr(number);
    },
    async readDeliveryIntent({ pr }) {
      const item = [...byIssue.values()].find(({ state }) => state.pr?.number === pr);
      return item?.io.readDeliveryIntent();
    },
    ...(options.forceAt && {
      async readRestartCheckout(scope) {
        const entry = byIssue.get(scope.issue);
        const worktree = disposable.get(scope.branch) ?? null;
        const state = await entry.io.worktreeState();
        return { worktree, local: entry.state.deletedLocal ? null : state.headSha,
          ...(worktree && { identity: 'fixture-owned-checkout', state }) };
      },
      async readResetPublishedBranch(scope) {
        return byIssue.get(scope.issue).state.publishedBranchHead ?? null;
      },
      async verifyRestartIssuePulls() {},
      async closeRestartPr(pr) {
        const entry = [...byIssue.values()].find(({ state }) => state.pr?.number === pr.number);
        cleanup.push('close');
        await options.onClose?.();
        entry.state.pr.state = 'closed';
        if (options.lostClose) throw new Error('Lost close acknowledgement');
      },
      async deleteRestartRemote(scope) {
        cleanup.push('remote');
        if (!options.unknownCleanup) byIssue.get(scope.issue).state.publishedBranchHead = null;
      },
      async removeRestartWorktree(scope) { cleanup.push('worktree'); disposable.delete(scope.branch); },
      async deleteRestartLocal(scope) { cleanup.push('local'); byIssue.get(scope.issue).state.deletedLocal = true; },
    }),
  });
  const session = {
    sessionId: 'batch-owner', getEvents: async () => options.eventLog?.full?.(events) ?? events,
    rpc: { mode: { get: async () => 'autopilot' },
      ...(options.eventLog && { eventLog: { read: (args) => options.eventLog.read(events, args) } }) },
    capabilities: { ui: { elicitation: true } }, ui: { async elicitation(form) {
      return options.rescue?.confirm?.(form);
    } },
    workflow: {
      async start(_workflow, { args }) {
        assert.equal([...runs.values()].filter(({ status }) => status === 'running').length, 0, 'overlapping native runs');
        const issue = args.scope.issue, state = byIssue.get(issue).state;
        if (options.forceAt && state.deletedLocal) {
          assert.equal(state.pr.state, 'closed');
          retiredPulls.set(state.pr.number, { ...state.pr });
          state.pr = null;
          state.headSha = state.baseSha = args.scope.baseSha;
          state.deletedLocal = false;
        }
        if (!launches.some(([number]) => number === issue)) state.headSha = state.baseSha = args.scope.baseSha;
        state.branch = args.scope.branch;
        launches.push([issue, args.scope.baseSha]);
        const runId = `batch-run-${launches.length}`;
        const row = { runId, args, attempt: 1, revision: 1, status: 'running', liveAgentCount: 0, workflowName: workflowV2Name };
        runs.set(runId, row);
        if (options.lostStart && args.supersededPr) throw new Error('Lost native start acknowledgement');
        return row;
      },
      async getRun(id) { return runs.get(id); },
      async getRunDetail(id) { return options.foreignDetail ? { ...runs.get(id), runId: 'foreign' } : runs.get(id); },
      async listRuns() { return { omittedOlder: 0, runs: [...runs.values()].map((row) => ({ ...row })) }; },
      async cancel(id) {
        if (options.uncertainCancellation === id) throw new Error('Lost cancellation acknowledgement');
        const current = runs.get(id);
        Object.assign(current, { status: 'cancelled', canResume: false, liveAgentCount: 0, revision: current.revision + 1 });
        return current;
      },
      async resume(id) {
        resumes.push(id);
        const current = runs.get(id);
        assert.ok(current.status === 'paused' || options.disconnected && current.status === 'halted');
        Object.assign(current, { status: 'running', attempt: current.attempt + 1, revision: current.revision + 1 });
        return current;
      },
    },
  };
  function reopen(legacyPlanning = false) {
    observation?.abort();
    observation = new AbortController();
    journal = openJournal(workspace);
    const claim = journal.claim;
    journal.claim = (key, value) => {
      if (failSlotGraph && key.includes(':graph:0:')) {
        failSlotGraph = false;
        throw new Error('Injected failure before the dependency journal was persisted');
      }
      return claim(key, value);
    };
    authority = createV2RequestAuthority(journal, { now: () => Date.parse('2026-12-12T10:15:05Z'),
      async confirm(_session, prompt, choices) {
        forms.push(prompt);
        return { state: 'answered', selection: options.declineRecovery && choices[0].id === 'confirm' ? 'hold' : choices[0].id };
      } });
    controller = createController({ journal, session, workflowV2: { name: workflowV2Name },
      v2PublicReviewSupport: options.publicReviewSupport,
      ...(options.argumentless && { v2BatchObserver: authority.observeBatch, v2ConfirmBatch: authority.confirmBatch }),
      ...(options.recovery && { v2RecoverBatch: authority.recoverBatch }),
      v2BoundedPlan: !legacyPlanning,
      v2RealityFactory: realityFactory, v2BatchSleep: (_ms, signal) => delay(5, undefined, { signal }),
      v2BatchSignal: observation.signal,
      ...(options.acceptReset && { confirmReset: async () => ({ state: 'answered', selection: 'reset' }) }),
      resolveCheckout: async () => ({ target: { host: 'github.com', repository: 'octo/demo' } }),
      v2PrepareBatch: async () => ({ host: 'github.com', repository: 'octo/demo', actor: { ...actor }, base: 'main',
        repoDir: 'E:\\octo\\demo', destination: (id, issue) => ({
          issue, base: 'main', branch: `feat/batch-${issue}${options.forceAt ? `-${id.slice(0, 12)}` : ''}`,
          worktree: `E:\\octo\\batch-${issue}${options.forceAt ? `-${id.slice(0, 12)}` : ''}`,
        }) }),
    });
  }
  reopen(options.legacyPlanning);
  t.after(() => { observation.abort(); rmSync(workspace, { recursive: true, force: true }); });
  const invoke = async (args) => {
    const request = new AbortController();
    try {
        const input = args.continuationTarget === undefined && !['preflight', 'dispatch', 'adopt-source'].includes(args.action)
        ? { engine: 'v2', ...args } : args;
      return await controller(input, { sessionId: session.sessionId, signal: request.signal });
    } finally {
      request.abort();
    }
  };
  async function finish(runId, planHandler) {
    const native = runs.get(runId), state = byIssue.get(native.args.scope.issue).state;
    const holdForForce = native.args.scope.issue === options.forceAt && !native.args.supersededPr;
    const { ctx } = makeFakeContext({ ...native.args, fixtureDelivery: true, ...(holdForForce && { ciMaxPolls: 1, ciPollMs: 0 }) }, async (prompt, { label }) => {
      if (planHandler && (label.startsWith('v2:plan:') || label.startsWith('v2:plan-review:'))) return planHandler(prompt, label);
      if (label.startsWith('v2:plan:')) return { plan: 'Implement the original acceptance.', blocked: false };
      if (label.startsWith('v2:plan-review:')) return { verdict: 'clean', summary: 'Plan accepted' };
      if (label.startsWith('v2:build:')) {
        options.rescue?.beforeBuild?.({ label, native, issue: native.args.scope.issue });
        options.partialBuild?.beforeBuild({ state, label, native, issue: native.args.scope.issue });
        options.testRepair?.built?.(native.args.scope.issue);
        options.finalReview?.built?.(native.args.scope.issue);
        buildHead(state);
        return doneWriting;
      }
      if (options.testRepair && label.startsWith('v2:address:')) {
        return options.testRepair.address({ label, native, state, issue: native.args.scope.issue });
      }
      if (options.correctionInspection && label.startsWith('v2:correction-inspection:')) {
        return options.correctionInspection.classify(prompt);
      }
      if (options.focused && label.startsWith('v2:focused-repair:')) return options.focused(prompt);
      if (label.startsWith('v2:review:')) return cleanReview({
        lensCoverage: native.args.reviewLenses, contextRanges: [], relatedSections: [], contextPage: pageId(prompt),
        risk: { value: 'moderate', recovery: 'Revert the candidate commit.' },
        ...options.finalReview?.reply(prompt, { label }),
      });
      assert.fail(`Unexpected worker ${label}`);
    });
    Object.assign(ctx, { session, runId, signal: observation.signal });
    const result = await currentWorkflow({ journal, legacyCandidateProtocol: !options.finalReview,
      checkResetConflicts: ({ ctx, reality }) => checkFreshV2Admission({ session, journal, scope: ctx.args.scope,
        signal: ctx.signal, realityFactory: () => reality, onlyReset: true }),
      realityFactory: (scope) => ({
        ...realityFactory({ ...scope, issue: native.args.scope.issue }),
        ...(holdForForce && { inspectCi: async () => pendingCi() }),
      }),
      authorizeDelivery: (input) => guardV2Delivery({ ...input, journal, realityFactory,
        ...(options.argumentless && { observeBatch: (batchInput) => authority.observeBatch({ ...batchInput, session }) }) }),
    }).run(ctx);
    native.status = 'completed';
    native.revision++;
    native.result = result;
    return result;
  }
  async function waitFor(check) {
    for (let tries = 0; tries < 1000; tries++) {
      const result = await check();
      if (result) return result;
      await delay(10);
    }
    assert.fail('Timed out waiting for the native batch transition');
  }
  function externalMerge(issue) {
    const member = byIssue.get(issue);
    tip = digest(['historical', issue]).slice(0, 40);
    member.issue.state = 'closed';
    member.state.pr = { number: issue + 2000, nodeId: `external-${issue}`, headSha: HEAD_SHA_1, baseRef: 'main',
      state: 'merged', isDraft: false, mergeCommitSha: tip, headRef: 'external-delivery' };
    return tip;
  }
  return { invoke, reopen, finish, waitFor, launches, worktrees, effects, byIssue, events, actor, runs, resumes, forms, externalMerge,
    cleanup, retiredPulls,
    moveTarget: (head) => { tip = head; },
    recoverProvider: () => controller.recoverProvider(),
    get journal() { return journal; },
    start: () => invoke({ action: 'start', batch: true }) };
}

test('#235 ordinary sequential merge list uses the existing native dependency queue', async (t) => {
  const h = dependencyBatchFixture(t, '228 227', { issues: [227, 228] });
  const request = '228 227 --ship';
  h.events[0].data.arguments = request;
  const selected = await h.invoke({ action: 'preflight', request });
  assert.deepEqual(selected.issues, [228, 227]);
  assert.equal(selected.route, 'native-v2');
  assert.deepEqual(h.launches, []);
  const result = await h.invoke({ action: 'dispatch', request, intakeFingerprint: selected.intakeFingerprint });
  assert.deepEqual(result.originalOrder, [227, 228]);
  assert.equal(result.activeIssue, 227, result.reason);
  assert.deepEqual(h.launches, [[227, BASE_SHA]]);
  assert.equal((await h.invoke({ action: 'preflight', request })).status, 'existing');
  assert.equal(h.forms.length, 0);
});

test('#232 native dependency batch hands off sequentially without another user invocation', async (t) => {
  for (const selection of ['227 228-231', '228-231 227']) await t.test(selection, async (t) => {
    const h = dependencyBatchFixture(t, selection);
    const first = await h.start();
    assert.deepEqual(first.originalOrder, [227, 228, 229, 230, 231]);
    assert.equal(first.activeIssue, 227, first.reason);
    let base = BASE_SHA;
    for (const [index, issue] of first.originalOrder.entries()) {
      await h.waitFor(() => h.launches[index]);
      assert.deepEqual(h.launches[index], [issue, base]);
      const result = await h.finish(`batch-run-${index + 1}`);
      assert.equal(result.status, 'merged', result.blocker);
      base = result.mergeCommit;
    }
    await h.waitFor(async () => (await h.invoke({ action: 'status', batchId: first.batchId })).status === 'merged');
    assert.deepEqual(h.worktrees, first.originalOrder);
    assert.deepEqual(h.effects, first.originalOrder);
    assert.equal(h.events.length, 1);
  });
});

test('#249 any member or the exact batch ID continues the batch at its current position', async (t) => {
  const h = dependencyBatchFixture(t, '227-229', { issues: [227, 228, 229] });
  h.externalMerge(227);
  const start = await h.start();
  assert.equal(start.activeIssue, 228, start.reason);
  assert.deepEqual(start.completed, [227]);
  const native = h.runs.get(start.runId);
  Object.assign(native, { status: 'paused', canResume: true });
  h.reopen();
  h.events.push({ id: 'alias', type: 'skill.invoked', data: { ...h.events[0].data, arguments: '#227 --continue' } });
  const call = (continuationTarget) => h.invoke({ action: 'resume', continuationTarget });
  for (const selector of ['#227', 'octo/demo#229', `${PUBLIC_ROOT}/issues/228`, start.batchId]) {
    const result = await call(selector);
    assert.equal(result.batchId, start.batchId, result.reason);
    assert.equal(result.activeIssue, 228, result.reason);
    assert.equal(result.runId, start.runId);
    assert.deepEqual(result.completed, [227]);
    assert.deepEqual(result.pending, [229]);
  }
  assert.deepEqual(h.resumes, [start.runId]);
  assert.equal(h.launches.length, 1);
});

function forgetBatchConfirmation({ journal }) {
  const keys = journal.keysWithPrefix('v2:confirmation:').filter((key) => key.endsWith(':batch'));
  assert.equal(keys.length, 1);
  rmSync(journal.pathFor(keys[0]));
}

test('#245 reload resumes the same blocked Plan and preserves its original allowance and sequence', async (t) => {
    const h = dependencyBatchFixture(t, '227-231', { recovery: true, argumentless: true, legacyPlanning: true });
    const first = await h.start();
    const id = first.batchId;
    const original = h.runs.get(first.runId);
    const failure = await h.finish(first.runId, (_prompt, label) => {
      if (label.startsWith('v2:plan:')) return { blocked: false, plan: 'Implement the original acceptance.' };
      return { verdict: 'changes_requested', findings: [{
        kind: 'revision', severity: 'P1', section: '*', lenses: ['engineering'],
        requirement: 'Verify stale revision handling', source: 'Issue acceptance', impact: 'A stale write can overwrite an edit.',
        evidence: 'The draft lacks a stale revision test.', cause: 'Coverage gap', action: 'Test stale updates.',
      }] };
    });
    assert.equal(failure.planHold.kind, 'invalid', failure.blocker);
    assert.equal(failure.planHold.round, 2);
    forgetBatchConfirmation(h);
    h.reopen();
    const resume = () => h.invoke({ action: 'resume', batchId: id });
    const [recovered, duplicate] = await Promise.all([resume(), resume()]);
    assert.equal(recovered.runId, duplicate.runId);
    assert.notEqual(recovered.runId, first.runId, recovered.reason);
    assert.equal(recovered.recoveredFrom, first.runId);
    assert.equal(h.forms.length, 2);
    const successor = h.runs.get(recovered.runId);
    assert.equal(successor.args.repairItem.key, original.args.repairItem.key);
    assert.equal(successor.args.repairItem.maximum, original.args.repairItem.maximum);
    assert.equal(successor.args.maxPlanRounds, 3);
    assert.equal(successor.args.batchPlanRecovery.rounds, 2);
    assert.deepEqual(successor.args.scope, original.args.scope);
    let replans = 0;
    const result = await h.finish(recovered.runId, (prompt, label) => {
      if (label.startsWith('v2:plan:')) {
        replans++;
        assert.match(prompt, /Test stale updates/);
        return { blocked: false, plan: 'Implement the original acceptance and test stale updates.' };
      }
      return { verdict: 'clean' };
    });
    assert.equal(result.status, 'merged', result.blocker);
    assert.equal(replans, 1);
    assert.equal(result.planHandoff.reason, 'iteration-limit');
    assert.equal(result.planHandoff.iterations, 3);
    for (let index = 0; index < 4; index++) {
      await h.waitFor(() => h.launches[index + 2]);
      const next = await h.finish(`batch-run-${index + 3}`);
      assert.equal(next.status, 'merged', next.blocker);
    }
    await h.waitFor(async () => (await h.invoke({ action: 'status', batchId: id })).status === 'merged');
    assert.deepEqual(h.worktrees, [227, 228, 229, 230, 231]);
    assert.deepEqual(h.effects, h.worktrees);
  });

test('#245/#249 a released prerequisite stays pending and can still select the batch', async (t) => {
    const h = dependencyBatchFixture(t, '227 228 231', { issues: [227, 228, 231], recovery: true, bodies: { 231: '' } });
    const first = await h.start();
    const batchId = first.batchId;
    const native = h.runs.get(first.runId);
    Object.assign(native, { status: 'completed', revision: 2,
      result: { status: 'blocked', issue: 227, runId: native.runId, endpoint: 'merge' } });
    const release = { action: 'release', batchId, issue: 227 };
    await Promise.all([h.invoke(release), h.invoke(release)]);
    const independent = await h.waitFor(async () => {
      const state = await h.invoke({ action: 'status', batchId });
      return state.activeIssue === 231 && state;
    });
    assert.deepEqual(independent.removed, [227]);
    assert.deepEqual(independent.completed, []);
    assert.equal(h.forms.length, 1);
    const alias = await h.invoke({ action: 'resume', continuationTarget: '#227' });
    assert.equal(alias.runId, independent.runId, alias.reason);
    assert.equal(alias.activeIssue, 231);
    assert.equal((await h.finish(independent.runId)).status, 'merged');
    const waiting = await h.waitFor(async () => {
      const state = await h.invoke({ action: 'status', batchId });
      return state.status === 'waiting' && state;
    });
    assert.deepEqual(waiting.pending, [228]);
    assert.deepEqual(waiting.completed, [231]);
    assert.match(waiting.reason, /#228 requires .*issues\/227/);
    const recovery = await h.invoke({ action: 'resume-member', batchId, issue: 227 });
    assert.equal(recovery.releasedMember.nativeStatus, 'running', recovery.reason);
    assert.deepEqual(h.runs.get(recovery.releasedMember.runId).args.scope, native.args.scope);
    const recovered = await h.finish(recovery.releasedMember.runId);
    assert.equal(recovered.status, 'merged', recovered.blocker);
    const resumed = await h.invoke({ action: 'resume', batchId });
    assert.equal(resumed.activeIssue, 228, resumed.reason);
    assert.equal((await h.finish(resumed.runId)).status, 'merged');
    const final = await h.waitFor(async () => {
      const state = await h.invoke({ action: 'status', batchId });
      return state.status === 'completed-with-removals' && state;
    });
    assert.deepEqual(final.completed, [231, 228]);
    assert.deepEqual(final.removed, [227]);
  });

test('#245 safe recovery adopts a separate historical merge and refuses live or uncertain effects', async (t) => {
    for (const mode of ['historical', 'live', 'uncertain write', 'declined', 'revoked']) await t.test(mode, async (t) => {
      const h = dependencyBatchFixture(t, '227 228', { issues: [227, 228], recovery: true, argumentless: true,
        declineRecovery: mode === 'declined' });
      const first = await h.start();
      const row = h.runs.get(first.runId);
      Object.assign(row, { status: 'completed', revision: 2, liveAgentCount: mode === 'live' ? 1 : 0,
        result: { status: 'blocked', issue: 227, runId: row.runId, endpoint: 'merge' } });
      if (mode === 'uncertain write') h.journal.claim(`${row.args.repairItem.key}:write:0`, { ordinal: 0 });
      if (mode === 'historical') h.externalMerge(227);
      if (mode === 'declined') forgetBatchConfirmation(h);
      if (mode === 'revoked') h.events.push({ id: 'stop', type: 'user.message', data: { content: 'stop factory' } });
      if (['declined', 'historical', 'revoked'].includes(mode)) h.reopen();
      const action = mode === 'live' ? 'release' : 'resume';
      const result = await h.invoke({ action, batchId: first.batchId, ...(action === 'release' && { issue: 227 }) });
      if (mode === 'historical') {
        assert.equal(result.activeIssue, 228, result.reason);
        assert.deepEqual(result.completed, [227]);
      } else {
        assert.equal(result.status, 'blocked', result.reason);
        assert.match(result.reason, /not verifiably settled|source write.*uncertain|No attributable settled source checkpoint|was not confirmed|stopped, replaced/);
        assert.deepEqual(result.removed, []);
        assert.equal(h.launches.length, 1);
      }
    });
  });

test('#245 competing release and resume keep one live writer', async (t) => {
  const h = dependencyBatchFixture(t, '227 228', { issues: [227, 228], recovery: true });
  const { batchId, runId } = await h.start();
  Object.assign(h.runs.get(runId), { status: 'completed', revision: 2,
    result: { status: 'blocked', issue: 227, runId, endpoint: 'merge' } });
  const [resumed, released] = await Promise.all([
    h.invoke({ action: 'resume', batchId }), h.invoke({ action: 'release', batchId, issue: 227 }),
  ]);
  assert.notEqual(resumed.runId, runId, resumed.reason);
  assert.equal(released.runId, resumed.runId);
  assert.deepEqual(released.removed, []);
  assert.match(released.reason, /not verifiably settled/);
  assert.deepEqual(h.launches.map(([issue]) => issue), [227, 227]);
});

test('#206 batch recovery accepts an owned conflict but release never adopts it', async (t) => {
  const h = dependencyBatchFixture(t, '227 228', { issues: [227, 228], recovery: true });
  const { batchId, runId } = await h.start();
  const row = h.runs.get(runId);
  const { scope, repairItem: item } = row.args;
  const { issue, state, io } = h.byIssue.get(scope.issue);
  const intent = { item: item.key, admission: item.admission, attempt: item.attempt, predecessor: null,
    runId, scope: integrationScope(scope), acceptance: issueAcceptance(issue, scope.issue), after: 'admission',
    identity: digest('original worktree'), headSha: HEAD_SHA_1, headTree: HEAD_SHA_1, checkout: digest('clean start'),
    baseSha: BASE_SHA, pr: 306, nodeId: 'PR_306', prHead: HEAD_SHA_1 };
  const witness = digest('original conflict');
  Object.assign(state, { headSha: HEAD_SHA_1, mergeHead: BASE_SHA, dirtyFiles: ['UU file'], conflictFiles: ['file'],
    pr: { number: 306, nodeId: 'PR_306', headRef: scope.branch, headSha: HEAD_SHA_1, baseSha: BASE_SHA, state: 'open' } });
  const observations = [];
  io.conflictWitness = async (input) => {
    observations.push(input);
    return { hash: witness, conflictFiles: ['file'] };
  };
  for (const [key, record] of Object.entries({
    acceptance: { hash: intent.acceptance },
    'batch-published-pr': { pr: 306, nodeId: 'PR_306' },
    'batch-created-checkout': { branch: scope.branch, worktree: scope.worktree },
    'starting-checkout': { headSha: intent.headSha, headTree: intent.headTree, checkout: intent.checkout },
    'base-integration:1:intent': intent,
    'base-integration:1:result': { status: 'conflicts', intent: digest(intent), witness },
  })) assert.ok(h.journal.claim(`${item.key}:${key}`, record));
  Object.assign(row, { status: 'completed', revision: 2,
    result: { status: 'blocked', issue: scope.issue, runId, endpoint: 'merge' } });
  const released = await h.invoke({ action: 'release', batchId, issue: scope.issue });
  assert.match(released.reason, /Unresolved base integration/);
  assert.deepEqual(released.removed, []);
  assert.equal(observations.length, 0);
  const resumed = await h.invoke({ action: 'resume', batchId });
  assert.notEqual(resumed.runId, runId, resumed.reason);
  assert.equal(observations.length, 2, 'Verify the same conflict again after checking authority and native settlement');
  assert.deepEqual(h.runs.get(resumed.runId).args.scope, scope);
  assert.equal(h.runs.get(resumed.runId).args.repairItem.maximum, item.maximum);
  assert.deepEqual(h.effects, []);
  assert.deepEqual(h.worktrees, []);
});

test('#232 a dependency journal failure does not strand an undelivered slot reservation', async (t) => {
  const h = dependencyBatchFixture(t, '227 228', { failSlotGraph: true, issues: [227, 228] });
  const blocked = await h.start();
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.activeIssue, null);
  assert.deepEqual(h.launches, []);
  const resumed = await h.invoke({ action: 'resume', batchId: blocked.batchId });
  assert.equal(resumed.activeIssue, 227, resumed.reason);
  assert.deepEqual(h.launches, [[227, BASE_SHA]]);
});

test('#232 batch preflight prevents invalid, cyclic, unavailable and externally held admissions', async (t) => {
  for (const [selection, options, reason] of [
    ['227-247', {}, /range/],
    ['227 228', { bodies: { 227: 'Depends on #228' } }, /cycle.*#227, #228/],
    ['227 228', { unknown: 228 }, /unavailable for #228/],
    ['227 228', { bodies: { 227: 'Depends on #999' } }, /\/issues\/999/],
  ]) await t.test(String(reason), async (t) => {
    const h = dependencyBatchFixture(t, selection, options);
    if (options.bodies?.[227]?.endsWith('#999')) {
      assert.match((await h.start()).reason, reason);
    } else await assert.rejects(h.start(), reason);
    assert.deepEqual(h.launches, []);
    assert.deepEqual(h.effects, []);
    assert.deepEqual(h.worktrees, []);
  });
});

test('#330 publication acceptance retries only transient issue GETs and honors cancellation', async (t) => {
  for (const kind of ['success after timeout', 'exhausted', 'denied', 'rate limited', 'malformed', 'cancelled']) await t.test(kind, async () => {
    let reads = 0;
    const cancel = new AbortController();
    const timeout = Object.assign(new Error('Timed out'), { killed: true });
    const io = createReality({ ...makeScope(), async exec(file, args) {
      assert.equal(file, 'gh');
      assert.deepEqual(args, ['api', '--hostname', 'github.com', 'repos/octo/demo/issues/42', '--method', 'GET']);
      reads++;
      if (kind === 'cancelled') cancel.abort();
      if (kind === 'exhausted' || kind === 'cancelled' || kind === 'success after timeout' && reads === 1) throw timeout;
      if (kind === 'denied' || kind === 'rate limited') throw Object.assign(new Error(kind), {
        exited: true, code: 1, stderr: `gh: ${kind} (HTTP ${kind === 'denied' ? 403 : 429})`,
      });
      return { stdout: kind === 'malformed' ? '{not-json' : JSON.stringify({ number: 42, title: 'Example', body: 'Acceptance', state: 'open' }) };
    } });
    const pending = io.readIssue(42, cancel.signal, false, { retryPublicationRead: true });
    if (kind === 'success after timeout') assert.equal((await pending).number, 42);
    else await assert.rejects(pending, kind === 'exhausted' ? new RegExp(publicationReadExhausted) :
      kind === 'cancelled' ? { name: 'AbortError' } : undefined);
    assert.equal(reads, kind === 'success after timeout' ? 2 : kind === 'exhausted' ? 3 : 1);
  });
});

test('#330 a settled pre-publication read hold recovers the original tested draft once', async (t) => {
  for (const scenario of ['legacy timeout', 'retry exhaustion', 'changed draft', 'publication intent', 'missing Test result']) await t.test(scenario, async (t) => {
    let missingVerdict = true, failRead = false, builds = 0;
    const h = dependencyBatchFixture(t, '227 228', { argumentless: true, recovery: true, baseRefresh: { reject: () => false },
      finalReview: { built() { builds++; }, reply() {
        return missingVerdict ? { dispositions: [{ id: 'invented', status: 'open', evidence: 'not a finding' }] } : {};
      } },
      publicationIssueRead() {
        if (failRead) throw new Error(scenario === 'retry exhaustion' ? publicationReadExhausted : 'Command timed out after 60000ms: gh');
      },
    });
    const first = await h.start();
    assert.match((await h.finish(first.runId)).blocker, /final candidate response lacks valid coverage/);
    h.moveTarget(BASE_SHA_2);
    h.reopen();
    const [review] = await h.recoverProvider();
    assert.equal(review.recovery, 'review-successor', review.reason);
    failRead = true;
    const held = await h.finish(review.successorRunId);
    assert.match(held.blocker, /^Could not verify authorized inputs before publication:/);
    const { state } = h.byIssue.get(227);
    const { key } = h.runs.get(held.runId).args.repairItem;
    const tested = h.journal.keysWithPrefix(`${key}:test:v1:`).map((path) => h.journal.read(path))
      .find(({ runId }) => runId === held.runId);
    assert.ok(tested?.execution);
    if (scenario === 'changed draft') state.pr.headSha = INPUT_SHA;
    if (scenario === 'publication intent') {
      assert.ok(h.journal.claim(`${key}:candidate-publication:${digest([tested.binding.headSha, held.baseSha])}:intent`,
        { pr: held.pr, nodeId: state.pr.nodeId, headSha: tested.binding.headSha, baseSha: held.baseSha }));
    }
    if (scenario === 'missing Test result') rmSync(h.journal.pathFor(`${key}:${tested.execution}`));
    h.reopen();
    const [ready, duplicate] = await Promise.all([h.recoverProvider(), h.recoverProvider()]);
    assert.deepEqual(duplicate, ready);
    const positive = ['legacy timeout', 'retry exhaustion'].includes(scenario);
    if (!positive) {
      assert.notEqual(ready[0]?.recovery, 'publication-read-successor');
      assert.equal(h.launches.length, 2);
      return;
    }
    assert.equal(ready[0]?.recovery, 'publication-read-successor', ready[0]?.reason);
    const next = await h.invoke({ action: 'status', batchId: first.batchId });
    assert.equal(next.pr, held.pr);
    assert.deepEqual(next.pending, [228]);
    failRead = missingVerdict = false;
    const result = await h.finish(next.runId);
    assert.equal(result.status, 'merged', result.blocker);
    assert.equal(state.validateCalls, 2, 'The same tested revision must not rerun Test after recovery');
    assert.equal(builds, 1);
    assert.equal(h.forms.length, 1);
    assert.deepEqual(result.repairs, held.repairs);
  });
});

test('#309 blocked-by retries require a complete fresh response before native admission', async (t) => {
  const relation = { html_url: `${PUBLIC_ROOT}/issues/999`, number: 999,
    repository_url: 'https://api.github.com/repos/octo/demo' };
  const failure = (stderr, stdout = '') => Object.assign(new Error('private process error'), { code: 1, exited: true, stderr, stdout });
  const dispatch = (file, args) => {
    assert.equal(file, 'gh');
    const endpoint = /^repos\/octo\/demo\/issues\/(\d+)\/dependencies\/blocked_by\?per_page=100$/.exec(args[3]);
    assert.ok(endpoint);
    assert.deepEqual(args, ['api', '--hostname', 'github.com', endpoint[0], '--method', 'GET', '--paginate', '--slurp']);
    return Number(endpoint[1]);
  };
  const transient = failure('gh: private response text (HTTP 503)', '[[]]');
  for (const [name, read, reason, count] of [
    ['recovered', (call) => { if (call === 1) throw transient; return '[[]]'; }, null, 2],
    ['recovered with a blocker', (call) => {
      if (call === 1) throw transient;
      return JSON.stringify([[relation]]);
    }, /\/issues\/999/, 3],
    ['exhausted', () => { throw transient; }, /after three read attempts/, 3],
    ['denied', () => { throw failure('gh: private response text (HTTP 403)'); }, /denied access/, 1],
    ['throttled', () => { throw failure('gh: API rate limit exceeded (HTTP 403)'); }, /rate-limited/, 1],
    ['missing', () => { throw failure('gh: private response text (HTTP 404)'); }, /HTTP 404/, 1],
    ['unknown', () => { throw failure('gh: private response text'); }, /unclassified reason/, 1],
    ['malformed JSON', () => '[private response text', /malformed or incomplete/, 1],
    ['incomplete pagination', () => '[[],[]]', /malformed or incomplete/, 1],
    ['invalid identity', () => JSON.stringify([[{ ...relation, repository_url: 123 }]]), /inconsistent or duplicate/, 1],
  ]) await t.test(name, async (t) => {
    let calls = 0;
    const h = dependencyBatchFixture(t, '227 228', { async dependencyExec(file, args) {
      return { stdout: dispatch(file, args) === 227 ? read(++calls) : '[[]]' };
    } });
    if (!reason) {
      const started = await h.start();
      assert.equal(started.activeIssue, 227);
      assert.deepEqual(h.launches.map(([issue]) => issue), [227]);
      assert.ok(calls >= count);
    } else if (name === 'recovered with a blocker') {
      assert.match((await h.start()).reason, reason);
    } else {
      await assert.rejects(h.start(), (error) => {
        assert.match(error.message, reason);
        assert.doesNotMatch(error.message, /private|gh api/);
        return true;
      });
    }
    if (reason) {
      assert.equal(calls, count);
      assert.deepEqual(h.launches, []);
      assert.deepEqual(h.worktrees, []);
      assert.deepEqual(h.effects, []);
    }
  });
  await t.test('cancellation during backoff prevents any further read', async () => {
    const abort = new AbortController();
    let calls = 0;
    const io = createReality({ host: 'github.com', repository: 'octo/demo', async exec(file, args) {
      assert.equal(dispatch(file, args), 227);
      if (++calls === 1) setTimeout(() => abort.abort(), 10);
      throw Object.assign(new Error('private process timeout'), { killed: true });
    } });
    const batch = { host: 'github.com', repository: 'octo/demo', base: 'main', issues: [{ issue: 227 }] };
    await assert.rejects(checkBatchPrerequisites(batch, batch.issues[0], [], () => ({
      ...io, async readBatchIssue() { return { number: 227, url: `${PUBLIC_ROOT}/issues/227`, body: '', state: 'open' }; },
    }), abort.signal), { name: 'AbortError' });
    assert.equal(calls, 1);
  });
  await t.test('a settled pre-Build hold recovers in the same batch slot', async (t) => {
    let failRead = false, calls = 0;
    const h = dependencyBatchFixture(t, '227 228', { async dependencyExec(file, args) {
      if (dispatch(file, args) === 227) {
        if (failRead) throw failure('gh: private response text (HTTP 403)');
        if (++calls === 1) throw transient;
      }
      return { stdout: '[[]]' };
    } });
    const start = await h.start();
    failRead = true;
    const stopped = await h.finish(start.runId, () => assert.fail('No worker can run without dependency evidence'));
    assert.equal(stopped.status, 'blocked', stopped.blocker);
    assert.match(stopped.blocker, /execution authority.*#227: GitHub denied access/);
    assert.deepEqual(h.worktrees, []);
    assert.deepEqual(h.effects, []);
    failRead = false;
    calls = 0;
    const resumed = await h.invoke({ action: 'resume', continuationTarget: '227' });
    assert.equal(resumed.activeIssue, 227, resumed.reason);
    assert.deepEqual(resumed.pending, [228]);
    assert.equal(resumed.recoveredFrom, start.runId);
    assert.deepEqual(h.launches.map(([issue]) => issue), [227, 227]);
    assert.equal(h.runs.get(resumed.runId).args.repairItem.key, h.runs.get(start.runId).args.repairItem.key);
    assert.equal(calls, 2);
  });
});

test('#232 restart recovers an attributable merge but never replays an unknown write', async (t) => {
  for (const interruption of ['lost-response', 'received-response']) await t.test(interruption, async (t) => {
    const h = dependencyBatchFixture(t, '228 227', { interrupt: { 227: interruption } });
    const start = await h.start();
    const native = await h.finish(start.runId);
    assert.equal(native.status, 'blocked', native.blocker);
    h.reopen();
    const inspect = await h.invoke({ action: 'status', batchId: start.batchId });
    assert.equal(inspect.pr, 1227);
    assert.deepEqual(inspect.pending, [228]);
    const held = await h.invoke({ action: 'resume', batchId: start.batchId });
    assert.match(held.reason, interruption === 'lost-response' ? /without verified attribution/ : /closure are not both verified/);
    h.byIssue.get(227).issue.state = 'closed';
    const resume = () => h.invoke({ action: 'resume', repository: 'octo/demo', issue: 228 });
    const [after] = await Promise.all([resume(), resume()]);
    if (interruption === 'lost-response') {
      assert.match(after.reason, /do not replay/);
      assert.deepEqual(h.launches.map(([issue]) => issue), [227]);
    } else {
      assert.deepEqual(after.completed, [227]);
      assert.deepEqual(h.launches.map(([issue]) => issue), [227, 228]);
    }
    assert.deepEqual(h.effects, [227]);
    assert.deepEqual(h.worktrees, [227]);
  });
});

test('#232 rejects generated scope and keeps changed original authority away from writes', async (t) => {
  const h = dependencyBatchFixture(t, '227 228');
  await assert.rejects(h.invoke({ action: 'start', batch: true, maxIterations: 3 }), /generated/);
  const start = await h.start();
  await assert.rejects(h.invoke({ action: 'start', scope: makeScope({ issue: 228, endpoint: 'merge', mergeConsent: '--runner --merge' }) }),
    /belongs to a Factory v2 batch/);
  await assert.rejects(h.invoke({ action: 'resume', batchId: start.batchId, repository: 'octo/demo', issue: 999 }), /exact original member/);
  h.events.push({ type: 'user.message', data: { content: 'Do not merge' } });
  const result = await h.finish(start.runId);
  assert.equal(result.status, 'blocked', result.blocker);
  assert.match(result.blocker, /stopped, replaced/);
  assert.deepEqual(h.worktrees, []);
  assert.deepEqual(h.effects, []);
});

test('#232 native batches hold the same item on dependency, actor, policy, or run drift', async (t) => {
  for (const [name, change, reason] of [
    ['dependency', (h) => { h.byIssue.get(227).issue.body = 'Depends on #999'; }, /requires.*\/issues\/999/],
    ['actor', (h) => { h.actor.id = 71; }, /account changed/],
    ['policy', (h) => { h.byIssue.get(227).state.pins = digest('different'); }, /policy differs/],
  ]) await t.test(name, async (t) => {
    const h = dependencyBatchFixture(t, '227 228');
    const start = await h.start();
    change(h);
    const result = await h.finish(start.runId);
    assert.equal(result.status, 'blocked', result.blocker);
    assert.match(result.blocker, reason);
    assert.deepEqual(h.launches.map(([issue]) => issue), [227]);
    assert.deepEqual(h.effects, []);
  });
  const h = dependencyBatchFixture(t, '227 228', { foreignDetail: true });
  const start = await h.start();
  const result = await h.invoke({ action: 'resume', batchId: start.batchId });
  assert.match(result.reason, /Exact native run detail/);
  assert.deepEqual(h.launches.map(([issue]) => issue), [227]);
});

test('#232 draft, CI, native queue entry and denied delivery do not release the batch slot', async (t) => {
  for (const status of ['verified-draft', 'verified-ready', 'pending-ci', 'queued', 'blocked']) await t.test(status, async (t) => {
    const h = dependencyBatchFixture(t, '227 228');
    const start = await h.start();
    if (status === 'queued') {
      h.byIssue.get(227).state.mergeGate.queue = true;
      const result = await h.finish(start.runId);
      assert.equal(result.status, 'queued', result.blocker);
    } else {
      const run = h.runs.get(start.runId);
      Object.assign(run, { status: 'completed', result: { status, ...(status === 'blocked' && { blocker: 'Write permission declined' }) } });
    }
    const held = await h.invoke({ action: 'resume', batchId: start.batchId });
    assert.equal(held.activeIssue, 227);
    assert.equal(held.resultStatus, status);
    assert.deepEqual(held.pending, [228]);
    assert.deepEqual(held.completed, []);
    assert.equal(h.launches.length, 1);
    assert.deepEqual(h.effects, []);
  });
});

test('#232 argument-less invocation confirms the entire batch only once', async (t) => {
  const h = dependencyBatchFixture(t, '228 227', { argumentless: true });
  const start = await h.start();
  assert.equal(start.activeIssue, 227, start.reason);
  assert.match(h.forms[0], /merge mode as alice.*#227, #228/);
  const same = await h.start();
  assert.equal(same.batchId, start.batchId);
  assert.deepEqual(h.launches.map(([issue]) => issue), [227]);
  assert.equal(h.forms.length, 1);
});

test('#232 concurrent resume reuses the exact paused attempt and its budget', async (t) => {
  const h = dependencyBatchFixture(t, '227 228');
  const start = await h.start();
  const run = h.runs.get(start.runId), original = structuredClone(run.args);
  Object.assign(run, { status: 'paused', canResume: true });
  h.reopen();
  h.events.push({ type: 'skill.invoked', id: 'resume-batch', data: { ...h.events[0].data,
    arguments: `resume ${start.batchId}` } });
  const resume = () => h.invoke({ action: 'resume', batchId: start.batchId });
  await Promise.all([resume(), resume()]);
  assert.deepEqual(h.resumes, [start.runId]);
  assert.equal(run.attempt, 2);
  assert.deepEqual(run.args, original);
  assert.deepEqual(h.launches.map(([issue]) => issue), [227]);
});

test('#241 automatic recovery shares the active batch member claim with explicit batch resume', async (t) => {
  const h = dependencyBatchFixture(t, '227 228', { disconnected: true, argumentless: true, recovery: true });
  const start = await h.start();
  h.reopen();
  const native = h.runs.get(start.runId);
  Object.assign(native, { status: 'halted', canResume: true,
    failure: { type: 'workflow_provider_disconnected', runId: start.runId } });
  const original = structuredClone(native.args);
  const [pass] = await Promise.all([h.recoverProvider(), h.invoke({ action: 'resume', batchId: start.batchId })]);
  assert.equal(pass[0].runId, start.runId);
  assert.deepEqual(h.resumes, [start.runId], JSON.stringify(pass.map(({ reason }) => reason)));
  assert.deepEqual(h.launches.map(([issue]) => issue), [227]);
  assert.deepEqual(native.args, original);
  assert.deepEqual(h.effects, []);
  assert.equal(h.forms.length, 1, 'The original batch confirmation survives provider recreation');
});

test('#347 provider recovery rechecks the exact batch authority using bounded native pages', async (t) => {
  for (const scenario of ['confirmed', 'legacy anchor', 'revoked later', 'bad cursor']) await t.test(scenario, async (t) => {
    let recovering = false, reads = 0, unfiltered = 0;
    const h = dependencyBatchFixture(t, '227 228', { disconnected: true, argumentless: true, recovery: true,
      eventLog: {
        full(events) {
          assert.equal(recovering, false, 'Existing authority must not load the full session history');
          return events;
        },
        read(events, { direction, cursor, types, max }) {
          if (recovering) reads++;
          assert.equal(direction, 'backward');
          assert.equal(max, 100);
          if (!types && recovering) unfiltered++;
          const visible = types ? events.filter(({ type }) => types.includes(type)) : events;
          const end = cursor ? Number(cursor) : visible.length;
          const start = Math.max(end - 1, 0);
          return { events: visible.slice(start, end), hasMore: start > 0,
            cursor: scenario === 'bad cursor' && recovering ? '' : String(start) };
        },
      },
    });
    const first = await h.start();
    const native = h.runs.get(first.runId);
    const request = native.args.admission.request;
    if (scenario === 'legacy anchor') {
      const key = `v2:confirmation:${digest([request.sessionId, request.id])}:batch`;
      const retained = h.journal.read(key);
      rmSync(h.journal.pathFor(key));
      h.events.push({ id: 'legacy-anchor', type: 'assistant.message', data: { content: 'Native confirmation was pending.' } });
      h.journal.claim(key, { ...retained, anchor: 'legacy-anchor' });
    }
    h.events.push({ id: 'unrelated', type: 'assistant.message', data: { content: 'Past review.' } });
    h.events.push({ id: 'latest-user', type: 'user.message', data: {
      content: scenario === 'revoked later' ? 'Stop Factory.' : 'What is the current status?',
    } });
    Object.assign(native, { status: 'halted', canResume: true, revision: 2,
      failure: { type: 'workflow_provider_disconnected', runId: first.runId } });
    recovering = true;
    h.reopen();
    const [ready] = await h.recoverProvider();
    assert.ok(reads > 0 && reads <= 20, `${reads} bounded native page reads`);
    assert.equal(unfiltered > 0, scenario === 'legacy anchor');
    if (scenario === 'confirmed' || scenario === 'legacy anchor') {
      assert.equal(ready.recovery, 'resumed', ready.reason);
      assert.deepEqual(h.resumes, [first.runId]);
      assert.equal(native.attempt, 2);
      assert.equal(h.launches.length, 1);
    } else {
      assert.match(ready.reason, scenario === 'bad cursor' ? /incomplete Factory authority/ : /stopped, replaced/);
      assert.deepEqual(h.resumes, []);
    }
  });
});

test('#302 explicit owner adoption and ordinary continue preserve the active batch slot and endpoint', async (t) => {
  let builds = 0, prompts = 0;
  const h = dependencyBatchFixture(t, '227 228', { disconnected: true, argumentless: true, recovery: true, rescue: {
    beforeBuild({ native, issue, label }) {
      assert.equal(issue, 227);
      assert.equal(++builds, 1, 'do not replay the interrupted Build');
      const when = Date.now();
      native.agents = [{ label, runId: native.runId, agentId: 'halted-build', status: 'cancelled', startedAt: when, completedAt: when }];
      throw new DOMException('Provider disconnected', 'AbortError');
    },
    confirm({ message }) {
      prompts++;
      assert.match(message, /#227.*attempt 1.*original merge endpoint/);
      return { action: 'accept', content: { decision: 'adopt' } };
    },
  } });
  const start = await h.start();
  await assert.rejects(h.finish(start.runId), { name: 'AbortError' });
  const native = h.runs.get(start.runId);
  Object.assign(native, { status: 'halted', canResume: true, revision: 2,
    failure: { type: 'workflow_provider_disconnected', runId: native.runId } });
  const { state } = h.byIssue.get(227);
  buildHead(state);
  const adopt = () => h.invoke({ action: 'adopt-source', runId: start.runId, sourceHead: HEAD_SHA_1 });
  assert.match((await h.invoke({ action: 'resume', continuationTarget: '227' })).reason, /No attributable settled source checkpoint/);
  state.rescueParent = BASE_SHA_2;
  assert.match((await adopt()).reason, /one-parent commit/);
  state.rescueParent = BASE_SHA;
  h.actor.id++;
  assert.match((await adopt()).reason, /actor or repository access changed/);
  h.actor.id--;
  state.publishedBranchHead = HEAD_SHA_1;
  assert.match((await adopt()).reason, /remote branch exists/);
  state.publishedBranchHead = null;
  assert.equal(prompts, 0, 'Competing evidence or actors never reach consent');
  const adopted = await adopt();
  assert.equal(adopted.status, 'adopted', adopted.reason);
  const stillHeld = await h.invoke({ action: 'status', batchId: start.batchId });
  assert.deepEqual([stillHeld.activeIssue, stillHeld.pending, stillHeld.nativeStatus], [227, [228], 'halted']);
  assert.equal(h.resumes.length, 0);
  const resumed = await h.invoke({ action: 'resume', continuationTarget: '227' });
  assert.equal(resumed.runId, start.runId);
  assert.deepEqual(h.resumes, [start.runId], resumed.reason);
  assert.deepEqual(h.launches.map(([number]) => number), [227]);
  const verified = await h.finish(start.runId);
  assert.equal(verified.status, 'merged', verified.blocker);
  assert.equal(state.validateCalls, 1);
  assert.deepEqual(h.effects, [227]);
  const next = await h.waitFor(async () => {
    const view = await h.invoke({ action: 'status', batchId: start.batchId });
    return view.activeIssue === 228 && view;
  });
  assert.deepEqual(next.completed, [227]);
});

test('#304 inline recovery keeps the original batch slot and never replays uncertain preparation', async (t) => {
  for (const interrupt of [false, true]) {
    await t.test(interrupt ? 'uncertain write' : 'ordinary continue', async (t) => {
      let builds = 0, prompts = 0;
      const h = dependencyBatchFixture(t, '227 228', { disconnected: true, argumentless: true, recovery: true, rescue: {
        inline: true, interrupt,
        beforeBuild({ native, issue, label }) {
          assert.equal(issue, 227);
          assert.equal(++builds, 1);
          const when = Date.now();
          native.agents = [{ label, runId: native.runId, agentId: 'halted-build', status: 'cancelled',
            startedAt: when, completedAt: when }];
          h.byIssue.get(issue).state.dirtyFiles = [' M src/index.mjs'];
          throw new DOMException('Provider disconnected', 'AbortError');
        },
        confirm({ message }) {
          prompts++;
          assert.match(message, /Continue #227 with these saved local changes/);
          return { action: 'accept', content: { decision: 'adopt' } };
        },
      } });
      const start = await h.start();
      await assert.rejects(h.finish(start.runId), { name: 'AbortError' });
      const native = h.runs.get(start.runId);
      Object.assign(native, { status: 'halted', canResume: true, revision: 2,
        failure: { type: 'workflow_provider_disconnected', runId: native.runId } });
      const continueBatch = () => h.invoke({ action: 'resume', continuationTarget: '227' });
      const resumed = await continueBatch();
      assert.equal(resumed.runId, start.runId);
      assert.equal(resumed.activeIssue, 227);
      assert.deepEqual(resumed.pending, [228]);
      assert.equal(prompts, 1);
      assert.deepEqual(h.launches.map(([number]) => number), [227]);
      if (interrupt) {
        assert.match(resumed.reason, /Interrupted local recovery could not be verified/);
        assert.match((await continueBatch()).reason, /Interrupted local recovery could not be verified/);
        assert.equal(prompts, 1, 'Uncertain preparation is not prompted for or replayed');
        assert.deepEqual(h.resumes, []);
        assert.deepEqual(h.effects, []);
        return;
      }
      assert.deepEqual(h.resumes, [start.runId], resumed.reason);
      const verified = await h.finish(start.runId);
      assert.equal(verified.status, 'merged', verified.blocker);
      assert.equal(h.byIssue.get(227).state.validateCalls, 1);
      assert.deepEqual(h.effects, [227]);
      const next = await h.waitFor(async () => {
        const view = await h.invoke({ action: 'status', batchId: start.batchId });
        return view.activeIssue === 228 && view;
      });
      assert.deepEqual(next.completed, [227]);
    });
  }
});

test('#322 provider ready recovers a stable partial initial Build in the same batch run', async (t) => {
  for (const scenario of ['unchanged target', 'forward target', 'divergent target', 'source drift', 'staged change', 'fixture', 'foreign worker',
    'live worker', 'published branch', 'missing intent', '#328 later inspection', '#328 missing successor checkpoint']) await t.test(scenario, async (t) => {
    const interruption = new DOMException('Provider disconnected', 'AbortError');
    const laterHold = scenario.startsWith('#328');
    let builds = 0, addresses = 0, tests = 0;
    const expectedBase = scenario === 'forward target' ? BASE_SHA_2 : BASE_SHA;
    const h = dependencyBatchFixture(t, '227 228', { disconnected: true, argumentless: true, recovery: true,
      ...(laterHold && {
        finalReview: {
          reply() {
            const finding = 'P1: Progress advances without evidence.';
            return { verdict: 'changes_requested', findings: [{ text: finding, lenses: ['engineering'] }], improvements: [],
              observations: [{ finding, invariant: 'require-progress-evidence', trigger: 'Update without proof',
                expected: 'Keep the gate closed', observed: 'Transition advances', evidence: 'Trace the progress gate' }] };
          },
        },
        correctionInspection: { classify: (prompt) => ({
          candidate: JSON.parse(/Echo candidate (\{[^\n]+?\}) exactly\./.exec(prompt)[1]), entries: [],
        }) },
      }),
      partialBuild: {
        diverged: scenario === 'divergent target',
        fixture: scenario === 'fixture' ? { name: 'unverified-fixture' } : null,
        beforeBuild({ state, label, native, issue }) {
          if (issue !== 227) return;
          assert.equal(++builds, 1);
          const at = Date.now();
          native.agents = [{ label, agentId: 'interrupted-build', runId: native.runId,
            status: 'cancelled', startedAt: at, completedAt: at }];
          state.dirtyFiles = [' M src/index.mjs'];
          state.dirtyContent = 'preserved partial source';
          throw interruption;
        },
      },
      testRepair: {
        validate(_issue, _state, params) {
          tests++;
          assert.equal(params.baseSha, expectedBase);
          assert.equal(addresses, 1);
          return { ok: true, passed: params.suite.commands.map(({ label }) => label) };
        },
        address({ label, state, native }) {
          assert.equal(++addresses, 1);
          assert.match(label, /:resume-source$/);
          assert.equal(state.dirtyContent, 'preserved partial source');
          if (laterHold) {
            const now = Date.now();
            native.agents.push({ label, agentId: 'settled-address', runId: native.runId,
              status: 'completed', startedAt: now, completedAt: now });
          }
          state.dirtyFiles = [];
          return { ...buildHead(state), sourceHead: HEAD_SHA_1 };
        },
      },
    });
    const run = await h.start();
    await assert.rejects(h.finish(run.runId), (e) => e === interruption);
    const native = h.runs.get(run.runId), { state } = h.byIssue.get(227), { key } = native.args.repairItem;
    if (scenario === 'staged change') state.dirtyFiles = ['M  src/index.mjs'];
    if (scenario === 'foreign worker') native.agents[0].runId = 'foreign';
    if (scenario === 'published branch') state.publishedBranchHead = HEAD_SHA_1;
    if (scenario === 'missing intent') rmSync(h.journal.pathFor(h.journal.keysWithPrefix(`${key}:source-intent:v1:`)[0]));
    if (['forward target', 'divergent target'].includes(scenario)) h.moveTarget(BASE_SHA_2);
    Object.assign(native, { status: 'halted', canResume: true, revision: 2, liveAgentCount: Number(scenario === 'live worker'),
      failure: { type: 'workflow_provider_disconnected', runId: run.runId } });
    h.reopen();
    const [recovered, duplicate] = await Promise.all([h.recoverProvider(), h.recoverProvider()]);
    assert.deepEqual(recovered, duplicate);
    const witness = h.journal.read(`${key}:interrupted-build-partial:v1`);
    if (!laterHold && !['unchanged target', 'forward target', 'source drift'].includes(scenario)) {
      assert.deepEqual(h.resumes, [], JSON.stringify(recovered));
      assert.equal(witness, undefined);
      assert.deepEqual(h.effects, []);
      return;
    }
    assert.deepEqual(h.resumes, [run.runId], recovered[0]?.reason);
    assert.equal(witness.status, 'partial');
    assert.equal(h.journal.read(`${key}:outcome:0`), undefined, 'Observation is not a Build outcome');
    assert.equal(h.journal.read(`${key}:owner-source-adoption:v1`), undefined);
    if (scenario === 'source drift') state.dirtyContent = 'changed after resume';
    const result = await h.finish(run.runId);
    if (laterHold) {
      assert.match(result.blocker, /^Correction inspect/);
      assert.equal(result.repairs.consumed, 1);
      const checkpoint = `${key}:source-checkpoint:v1:1`;
      assert.equal(h.journal.read(checkpoint).status, 'done');
      for (const intent of h.journal.keysWithPrefix(`${key}:correction-inspection:v1:`)) rmSync(h.journal.pathFor(intent));
      if (scenario.endsWith('missing successor checkpoint')) rmSync(h.journal.pathFor(checkpoint));
      simulateLegacyInspectionBlocker(result);
      h.reopen();
      const [recovery] = await h.recoverProvider();
      if (scenario.endsWith('missing successor checkpoint')) {
        assert.equal(h.launches.length, 1);
        assert.match(recovery?.reason ?? '', /source write has an uncertain outcome/);
      } else {
        assert.equal(recovery?.recovery, 'inspection-successor', recovery?.reason);
        const next = await h.invoke({ action: 'status', batchId: run.batchId });
        assert.equal(next.pr, result.pr);
        assert.deepEqual(next.pending, [228]);
        assert.equal(h.runs.get(next.runId).args.repairItem.maximum, 10);
      }
      assert.equal(addresses, 1);
      return;
    }
    if (scenario === 'source drift') {
      assert.equal(result.status, 'blocked', result.blocker);
      assert.equal(addresses + tests, 0, 'Reobservation must fail closed before another writer');
      return;
    }
    assert.equal(result.status, 'merged', result.blocker);
    assert.equal(result.repairs.consumed, 1, 'Only the new Address consumes a repair');
    assert.equal(addresses, 1);
    assert.equal(tests, 1);
    assert.equal(h.forms.length, 1, 'Provider recovery did not ask for consent');
    const next = await h.waitFor(async () => {
      const current = await h.invoke({ action: 'status', batchId: run.batchId });
      return current.activeIssue === 228 && current;
    });
    assert.deepEqual(next.completed, [227]);
  });
});

test('#311 reconnect settles an unchanged interrupted test repair and keeps watching the original slot', async (t) => {
  for (const scenario of ['still failing', 'passes Test', 'dirty checkout', 'missing Test', 'foreign worker', 'published branch']) {
    await t.test(scenario, async (t) => {
      let build = 0, repairs = 0;
      const h = dependencyBatchFixture(t, '227 228', { disconnected: true, argumentless: true, recovery: true, testRepair: {
        validate(issue, state, params) {
          if (issue === 227 && (state.validateCalls === 1 ||
              scenario === 'still failing' && state.validateCalls === 2)) {
            return { ok: false, kind: 'test-failed', executionSettled: true, failedCommand: 'npm test', outputTail: 'Original test failure.' };
          }
          return { ok: true, executionSettled: true, passed: params.suite.commands.map(({ label }) => label) };
        },
        built(issue) { if (issue === 227) assert.equal(++build, 1, 'Build must not replay'); },
        address({ label, native, state }) {
          if (++repairs === 1) {
            assert.equal(label, 'v2:address:batch-1:fix-tests');
            const at = Date.now();
            native.agents = [{ label, agentId: 'interrupted-repair', runId: native.runId,
              status: 'cancelled', startedAt: at, completedAt: at }];
            throw new DOMException('Provider disconnected', 'AbortError');
          }
          assert.equal(scenario, 'still failing');
          assert.equal(label, 'v2:address:batch-2:fix-tests', 'Retest before allocating a fresh repair ordinal');
          return buildHead(state, HEAD_SHA_2);
        },
      } });
      const started = await h.start();
      await assert.rejects(h.finish(started.runId), { name: 'AbortError' });
      const native = h.runs.get(started.runId);
      const { key } = native.args.repairItem;
      assert.equal(h.journal.read(`${key}:outcome:1`), undefined);
      assert.equal(h.journal.read(`${key}:outcome:0`).status, 'done');
      const { state } = h.byIssue.get(227);
      if (scenario === 'dirty checkout') state.dirtyFiles = [' M src/index.mjs'];
      if (scenario === 'foreign worker') native.agents[0].runId = 'different-run';
      if (scenario === 'published branch') state.publishedBranchHead = HEAD_SHA_1;
      if (scenario === 'missing Test') {
        for (const path of h.journal.keysWithPrefix(`${key}:test-execution:v1:`)) rmSync(h.journal.pathFor(path));
      }
      Object.assign(native, { status: 'halted', canResume: true, revision: 2,
        failure: { type: 'workflow_provider_disconnected', runId: native.runId } });
      h.reopen();
      const pending = h.recoverProvider();
      const raced = scenario === 'passes Test' ? h.invoke({ action: 'resume', continuationTarget: '227' }) : undefined;
      const [recovered] = await pending;
      await raced;
      if (!['still failing', 'passes Test'].includes(scenario)) {
        assert.equal(recovered.status, 'blocked', JSON.stringify(recovered));
        assert.deepEqual(h.resumes, []);
        assert.equal(h.journal.read(`${key}:source-no-effect:v1:1`), undefined);
        assert.deepEqual(h.effects, []);
        return;
      }
      assert.deepEqual(h.resumes, [started.runId], recovered.reason);
      assert.equal(h.forms.length, 1, 'No new confirmation');
      assert.equal(h.journal.read(`${key}:source-no-effect:v1:1`).status, 'interrupted-no-effect');
      assert.equal(h.journal.read(`${key}:outcome:1`), undefined, 'Discovery is not a worker outcome');
      const result = await h.finish(started.runId);
      assert.equal(result.status, 'merged', result.blocker);
      assert.equal(h.journal.read(`${key}:outcome:1`).status, 'interrupted-no-effect');
      assert.equal(result.repairs.consumed, scenario === 'still failing' ? 2 : 1);
      assert.equal(state.validateCalls, scenario === 'still failing' ? 3 : 2);
      const next = await h.waitFor(async () => {
        const current = await h.invoke({ action: 'status', batchId: started.batchId });
        return current.activeIssue === 228 && current;
      });
      assert.deepEqual(next.completed, [227], 'The restarted observer advances after verified delivery, not before');
      assert.deepEqual(h.effects, [227]);
    });
  }
});

test('#314 a settled invalid final verdict recovers once on provider ready without replaying Build or Test', async (t) => {
  for (const scenario of ['recover', 'changed draft', 'persistent failure']) await t.test(scenario, async (t) => {
    let builds = 0, retries = 0, allowReview = false;
    const h = dependencyBatchFixture(t, '227 228', { argumentless: true, recovery: true, finalReview: {
      built(issue) { if (issue === 227) assert.equal(++builds, 1); },
      reply(prompt, { label }) {
        if (label.includes(':verdict-retry')) {
          retries++;
          assert.match(prompt, /Final verdict correction/);
          assert.match(prompt, /Return dispositions: \[\]/);
        }
        return allowReview ? {} : { dispositions: [{ id: 'invented-observation', status: 'open', evidence: 'not a finding ID' }] };
      },
    } });
    const start = await h.start();
    const held = await h.finish(start.runId);
    assert.equal(held.status, 'blocked', held.blocker);
    assert.match(held.blocker, /final candidate response lacks valid coverage/);
    assert.equal(retries, 1);
    const { state } = h.byIssue.get(227);
    assert.equal(state.validateCalls, 1);
    if (scenario === 'changed draft') state.pr.headSha = HEAD_SHA_2;
    h.reopen();
    const [ready, duplicate] = await Promise.all([h.recoverProvider(), h.recoverProvider()]);
    assert.deepEqual(ready, duplicate);
    if (scenario === 'changed draft') {
      assert.deepEqual(h.launches.map(([number]) => number), [227]);
      assert.match(ready[0]?.reason ?? '', /changed before automatic Review recovery/);
      return;
    }
    const next = await h.invoke({ action: 'status', batchId: start.batchId });
    assert.equal(ready[0]?.recovery, 'review-successor', ready[0]?.reason);
    assert.notEqual(next.runId, start.runId);
    assert.equal(next.pr, held.pr);
    assert.deepEqual(next.pending, [228]);
    allowReview = scenario === 'recover';
    const finished = await h.finish(next.runId);
    assert.equal(state.validateCalls, 1, 'Unchanged Test evidence is reusable');
    assert.equal(h.forms.length, 1, 'Startup must not ask for consent');
    if (!allowReview) {
      assert.equal(finished.status, 'blocked', finished.blocker);
      h.reopen();
      await h.recoverProvider();
      assert.deepEqual(h.launches.map(([number]) => number), [227, 227], 'Failure cannot buy another automatic successor');
      return;
    }
    assert.equal(finished.status, 'merged', finished.blocker);
    const advanced = await h.waitFor(async () => {
      const view = await h.invoke({ action: 'status', batchId: start.batchId });
      return view.activeIssue === 228 && view;
    });
    assert.deepEqual(advanced.completed, [227]);
  });
});

test('#316 provider ready recovers the same batch slot only after a settled base refresh', async (t) => {
  for (const scenario of ['recover', 'unknown integration']) await t.test(scenario, async (t) => {
    let builds = 0, holdReview = true, holdBase = true;
    const h = dependencyBatchFixture(t, '227 228', { argumentless: true, recovery: true,
      baseRefresh: { reject: () => holdBase },
      finalReview: {
        built(issue) { if (issue === 227) assert.equal(++builds, 1); },
        reply: () => holdReview ? { dispositions: [{ id: 'invented', status: 'open', evidence: 'not a finding' }] } : {},
      },
    });
    const first = await h.start();
    const reviewHold = await h.finish(first.runId);
    assert.match(reviewHold.blocker, /final candidate response lacks valid coverage/);
    h.moveTarget(BASE_SHA_2);
    h.reopen();
    const [reviewRestart] = await h.recoverProvider();
    assert.equal(reviewRestart.recovery, 'review-successor', reviewRestart.reason);
    const legacy = await h.finish(reviewRestart.successorRunId);
    assert.match(legacy.blocker, /did not settle within the integration refresh limit/);
    const { key } = h.runs.get(legacy.runId).args.repairItem;
    const intentKey = `${key}:base-integration:3`;
    assert.equal(h.journal.read(`${intentKey}:result`).status, 'not-started');
    if (scenario === 'unknown integration') rmSync(h.journal.pathFor(`${intentKey}:result`));
    h.reopen();
    const [recovery] = await h.recoverProvider();
    if (scenario === 'unknown integration') {
      assert.notEqual(recovery.recovery, 'base-successor');
      assert.equal(h.launches.length, 2);
      assert.deepEqual(h.effects, []);
      return;
    }
    assert.equal(recovery.recovery, 'base-successor', recovery.reason);
    const active = await h.invoke({ action: 'status', batchId: first.batchId });
    assert.equal(active.runId, recovery.successorRunId);
    assert.equal(active.pr, legacy.pr);
    assert.deepEqual(active.pending, [228]);
    holdBase = holdReview = false;
    const result = await h.finish(active.runId);
    assert.equal(result.status, 'merged', result.blocker);
    assert.equal(result.baseSha, BASE_SHA_2);
    assert.deepEqual(result.repairs, legacy.repairs);
    assert.equal(h.forms.length, 1, 'No new confirmation');
    const advanced = await h.waitFor(async () => {
      const status = await h.invoke({ action: 'status', batchId: first.batchId });
      return status.activeIssue === 228 && status;
    });
    assert.deepEqual(advanced.completed, [227]);
    assert.deepEqual(h.launches.map(([number]) => number), [227, 227, 227, 228]);
  });
});

test('#318 provider ready verifies and recovers exactly one already-launched batch conflict', async (t) => {
  for (const scenario of ['recover', 'changed witness', 'missing launch']) await t.test(scenario, async (t) => {
    const interrupted = new DOMException('Stop fixture after observed Address dispatch', 'AbortError');
    let builds = 0, merges = 0, addresses = 0, observations = 0;
    const h = dependencyBatchFixture(t, '227 228', { argumentless: true, recovery: true,
      baseRefresh: {
        reject: () => false,
        conflict(state, tip) {
          assert.equal(++merges, 1, 'The original Git merge must not be repeated');
          Object.assign(state, { mergeHead: tip, conflictFiles: ['left.txt'], dirtyFiles: ['UU left.txt'],
            dirtyContent: 'original merge markers' });
        },
        witness(state) {
          if (++observations === 2 && scenario === 'changed witness') state.dirtyContent = 'foreign change';
          return { hash: digest(state.dirtyContent), conflictFiles: state.conflictFiles };
        },
      },
      testRepair: {
        validate(_issue, _state, params) { return { ok: true, passed: params.suite.commands.map(({ label }) => label) }; },
        address({ label }) {
          assert.equal(++addresses, 1);
          assert.match(label, /:resolve-conflicts$/);
          throw interrupted;
        },
      },
      finalReview: {
        built(issue) { if (issue === 227) assert.equal(++builds, 1); },
        reply: () => ({ dispositions: [{ id: 'invented', status: 'open', evidence: 'not a finding' }] }),
      },
    });
    const first = await h.start();
    assert.match((await h.finish(first.runId)).blocker, /final candidate response lacks valid coverage/);
    h.moveTarget(BASE_SHA_2);
    h.reopen();
    const [reviewRestart] = await h.recoverProvider();
    const held = await h.finish(reviewRestart.successorRunId);
    assert.equal(held.blocker, conflictObservationHold);
    const { key } = h.runs.get(held.runId).args.repairItem;
    const effect = `${key}:base-integration:1`;
    assert.ok(h.journal.read(`${effect}:launched`));
    assert.equal(h.journal.read(`${effect}:result`), undefined);
    if (scenario === 'missing launch') rmSync(h.journal.pathFor(`${effect}:launched`));
    h.reopen();
    const [recover, duplicate] = await Promise.all([h.recoverProvider(), h.recoverProvider()]);
    assert.deepEqual(recover, duplicate);
    if (scenario !== 'recover') {
      assert.notEqual(recover[0]?.recovery, 'conflict-successor');
      assert.equal(h.journal.read(`${effect}:result`), undefined);
      assert.equal(h.launches.length, 2);
      return;
    }
    const [next] = recover;
    assert.equal(next.recovery, 'conflict-successor', next.reason);
    const after = await h.invoke({ action: 'status', batchId: first.batchId });
    assert.equal(after.runId, next.successorRunId);
    assert.equal(after.pr, held.pr);
    assert.deepEqual(after.pending, [228]);
    assert.equal(h.journal.read(`${effect}:result`).witness, digest('original merge markers'));
    assert.equal(h.journal.read(`${key}:automatic-conflict-recovery:v1`).runId, held.runId);
    await assert.rejects(h.finish(after.runId), (e) => e === interrupted);
    assert.equal(addresses, 1);
    assert.equal(merges, 1);
    assert.equal(h.forms.length, 1);
    assert.deepEqual(h.effects, []);
  });
});

test('#320 provider recovery resumes a prepared or historical review intent without replaying an unknown write', async (t) => {
  for (const scenario of ['unlaunched', 'unlaunched unpinned', 'posted', 'unknown', 'legacy advanced', 'legacy current', 'ambiguous', 'denied']) {
    await t.test(scenario, async (t) => {
      const interruption = new DOMException('Provider disconnected', 'AbortError');
      let disconnect = true, reviewers = 0, builds = 0, writes = 0;
      const pinned = scenario !== 'unlaunched unpinned';
      const h = dependencyBatchFixture(t, '227 228', { argumentless: true, recovery: true, disconnected: true,
        publicReviewSupport: pinned ? publicReviewVersion : undefined,
        finalReview: { reply() { reviewers++; return {}; }, built() { builds++; } }, baseRefresh: { reject: () => false },
        reviewPublication: {
          beforeReview(stage) {
            if (disconnect && stage === (scenario === 'unknown' ? 'launched' : 'prepared') && scenario !== 'posted') throw interruption;
          },
          afterReview() { writes++; if (disconnect) throw interruption; },
          beforeReviewRead() { if (!disconnect && scenario === 'denied') throw new Error('Review API denied'); },
        },
      });
      const first = await h.start();
      await assert.rejects(h.finish(first.runId), (e) => e === interruption);
      const native = h.runs.get(first.runId), key = native.args.repairItem.key;
      const intentKey = h.journal.keysWithPrefix(`${key}:review-intent:`).find((k) => !k.endsWith(':launched'));
      const { marker, bodyHash, prepared } = h.journal.read(intentKey);
      assert.ok(prepared);
      assert.equal(native.args.publicReview, pinned ? publicReviewVersion : undefined);
      assert.match(prepared.body, pinned ? /full authored comparison/ : /^## Factory v2 Independent Review \(head/);
      assert.equal(Boolean(h.journal.read(`${intentKey}:launched`)), ['posted', 'unknown'].includes(scenario));
      if (scenario.startsWith('legacy')) {
        rmSync(h.journal.pathFor(intentKey));
        assert.ok(h.journal.claim(intentKey, { marker, bodyHash }));
      }
      if (scenario === 'legacy advanced') h.moveTarget(BASE_SHA_2);
      if (scenario === 'ambiguous') h.byIssue.get(227).state.reviews.push({ marker, body: 'different', headSha: HEAD_SHA_1 });
      Object.assign(native, { status: 'halted', canResume: true, revision: 2,
        failure: { type: 'workflow_provider_disconnected', runId: native.runId } });
      disconnect = false;
      h.reopen();
      const [recovered] = await h.recoverProvider();
      if (!['unlaunched', 'unlaunched unpinned', 'posted', 'legacy advanced'].includes(scenario)) {
        assert.equal(recovered.status, 'blocked', JSON.stringify(recovered));
        assert.deepEqual(h.resumes, []);
        assert.equal(writes, 0);
        assert.deepEqual(h.effects, []);
        return;
      }
      assert.deepEqual(h.resumes, [first.runId], recovered.reason);
      assert.equal(Boolean(h.journal.read(`${intentKey}:historical`)), scenario === 'legacy advanced');
      if (scenario === 'legacy advanced') assert.equal(h.journal.read(`${intentKey}:published`), undefined);
      const result = await h.finish(first.runId);
      assert.equal(result.status, 'merged', result.blocker);
      assert.equal(result.pr, 1227);
      assert.equal(builds, 1);
      assert.equal(reviewers, scenario === 'legacy advanced' ? 2 : 1);
      assert.equal(writes, 1);
      if (scenario !== 'legacy advanced') assert.equal(h.byIssue.get(227).state.reviews[0].body, prepared.body);
      assert.equal(result.repairs.consumed, 0);
      const advanced = await h.waitFor(async () => {
        const current = await h.invoke({ action: 'status', batchId: first.batchId });
        return current.activeIssue === 228 && current;
      });
      assert.deepEqual(advanced.completed, [227]);
    });
  }
});

const legacyInspectionBlocker = (ids) =>
  `Correction inspect: ${ids.map((id) => `${id}: missing verified classification.`).join(' ')}`;
const simulateLegacyInspectionBlocker = (result) => {
  result.blocker = legacyInspectionBlocker(result.heldCorrections.findings.map(({ id }) => id));
};

test('#326 Factory inspects missing classifications and recovers only the exact legacy hold', async (t) => {
  for (const scenario of ['source', 'bad anchor', 'stale candidate', 'external', 'legacy restart', 'changed draft']) {
    await t.test(scenario, async (t) => {
      const stop = new DOMException('Stop fixture after observed Address dispatch', 'AbortError');
      const finding = 'P1: Progress can advance without required evidence.';
      const excerpt = 'return evidenceRequired;';
      const text = `${excerpt}\n`;
      let calls = 0, builds = 0, addresses = 0, legacy = ['legacy restart', 'changed draft'].includes(scenario);
      const h = dependencyBatchFixture(t, '227 228', { argumentless: true, recovery: true,
        finalReview: {
          built() { assert.equal(++builds, 1); },
          reply(prompt) {
            assert.match(prompt, /classification: P0\/P1/);
            return { verdict: 'changes_requested', findings: [{ text: finding, lenses: ['engineering'] }], improvements: [],
              observations: [{ finding, invariant: 'require-progress-evidence', trigger: 'An update arrives without proof',
                expected: 'Keep the gate closed', observed: 'Transition advances', evidence: 'Trace the progress gate' }] };
          },
        },
        testRepair: {
          validate(_issue, _state, params) { return { ok: true, passed: params.suite.commands.map(({ label }) => label) }; },
          address({ label }) { assert.equal(++addresses, 1); assert.match(label, /:fix-review$/); throw stop; },
        },
        correctionInspection: {
          source(request) { return { ...request, text, rangeHash: byteHash(Buffer.from(text)) }; },
          classify(prompt) {
            calls++;
            const id = /\[([a-f0-9]{16})\]/.exec(prompt)?.[1];
            assert.ok(id);
            const candidate = JSON.parse(/Echo candidate (\{[^\n]+?\}) exactly\./.exec(prompt)[1]);
            const kind = scenario === 'external' ? 'external' : 'source';
            return { candidate: scenario === 'stale candidate' ? { ...candidate, headSha: HEAD_SHA_2 } : candidate,
              entries: legacy ? [] : [{ id, classification: {
                severity: 'P1', kind, location: 'runtime.mjs:1', impact: 'Required evidence can be skipped',
                untested: 'Alternate entry points', evidenceKind: 'observed', source: 'progress gate at the pinned revision',
                observation: 'The transition omits the evidence check',
                ...(kind === 'source' ? { correction: 'Require evidence before transition', check: 'Exercise a rejected transition' } :
                  { missing: 'Provider evidence', owner: 'provider', reopen: 'Provider publishes evidence' }),
              }, anchor: { path: 'runtime.mjs', start: 1, end: 1, excerpt: scenario === 'bad anchor' ? 'return different;' : excerpt } }] };
          },
        },
      });
      const first = await h.start();
      if (scenario === 'source') {
        await assert.rejects(h.finish(first.runId), (e) => e === stop);
          assert.equal(calls, 1);
        assert.equal(addresses, 1);
        return;
      }
      const held = await h.finish(first.runId);
      assert.equal(held.status, 'blocked', held.blocker);
      assert.equal(calls, scenario === 'external' ? 1 : 2);
      assert.equal(addresses, 0);
      assert.match(held.blocker, scenario === 'external' ? /^Correction hold/ : /^Correction inspect/);
      if (legacy) {
        const { key } = h.runs.get(first.runId).args.repairItem;
        for (const receipt of h.journal.keysWithPrefix(`${key}:correction-inspection:v1:`)) rmSync(h.journal.pathFor(receipt));
        simulateLegacyInspectionBlocker(held);
        if (scenario === 'changed draft') h.byIssue.get(227).state.pr.headSha = HEAD_SHA_2;
      }
      h.reopen();
      const [ready, duplicate] = await Promise.all([h.recoverProvider(), h.recoverProvider()]);
      assert.deepEqual(ready, duplicate);
      if (scenario !== 'legacy restart') {
        assert.equal(h.launches.length, 1, ready[0]?.reason);
        return;
      }
      assert.equal(ready[0]?.recovery, 'inspection-successor', ready[0]?.reason);
      const next = await h.invoke({ action: 'status', batchId: first.batchId });
      assert.equal(next.pr, held.pr);
      assert.deepEqual(next.pending, [228]);
      legacy = false;
      await assert.rejects(h.finish(next.runId), (e) => e === stop);
      assert.equal(calls, 3);
      assert.equal(addresses, 1);
      assert.equal(h.forms.length, 1);
    });
  }
});

test('#332 provider ready recovers a mixed current and carried classification hold once', async (t) => {
  for (const scenario of ['recover', 'rejected origin', 'missing origin', 'retained attempt', 'stale anchor', 'reuse verified', 'changed saved range']) {
    await t.test(scenario, async (t) => {
      const stop = new DOMException('Stop after observed Address dispatch', 'AbortError');
      const excerpt = 'return evidenceRequired;';
      const text = `${excerpt}\n`;
      let builds = 0, calls = 0, addresses = 0, moved = false, recovering = false;
      const reuseFixture = ['reuse verified', 'changed saved range'].includes(scenario);
      const currentReads = [], currentRequests = [];
      const h = dependencyBatchFixture(t, '227 228', { argumentless: true, recovery: true,
        baseRefresh: { reject: () => false },
        finalReview: {
          built() { assert.equal(++builds, 1); },
          reply(prompt) {
            const finding = moved ? 'P1: Dispatch can skip the evidence gate.' : 'P1: Progress can skip the evidence gate.';
            const texts = reuseFixture && !moved ? [finding, 'P1: Delivery can skip the evidence gate.'] : [finding];
            const dispositions = [...prompt.matchAll(/^- \[([a-f0-9]{16})\]/gm)].map(([, id]) =>
              ({ id, status: 'open', evidence: 'Still present on this candidate' }));
            return { verdict: 'changes_requested', findings: texts.map((text) => ({ text, lenses: ['engineering'] })), improvements: [],
              dispositions,
              observations: texts.map((finding) => ({ finding, invariant: 'require-evidence', trigger: 'A request arrives without proof',
                expected: 'Keep the gate closed', observed: 'Transition advances', evidence: 'Trace the evidence gate' })) };
          },
        },
        testRepair: {
          validate(_issue, _state, params) { return { ok: true, passed: params.suite.commands.map(({ label }) => label) }; },
          address({ label }) { assert.equal(++addresses, 1); assert.match(label, /:fix-review$/); throw stop; },
        },
        correctionInspection: {
          source(request) {
            if (moved) currentReads.push(request);
            const pinned = moved && scenario === 'changed saved range' ? 'return differentEvidence;\n' : text;
            return { ...request, text: pinned, rangeHash: byteHash(Buffer.from(pinned)) };
          },
          classify(prompt) {
            calls++;
            const candidate = JSON.parse(/Echo candidate (\{[^\n]+?\}) exactly\./.exec(prompt)[1]);
            const ids = [...prompt.matchAll(/^- \[([a-f0-9]{16})\]/gm)].map(([, id]) => id);
            if (!reuseFixture) assert.equal(ids.length, moved ? 2 : 1);
            if (moved) currentRequests.push(ids);
            assert.equal(prompt.includes('are historical context only'), moved);
            if (!recovering && !(reuseFixture && calls === 1)) return { candidate, entries: [] };
            if (recovering) assert.equal(candidate.baseSha, BASE_SHA_2);
            return { candidate, entries: (reuseFixture ? ids.slice(0, 1) : ids).map((id, i) => ({ id, classification: {
              severity: 'P1', kind: 'source', location: 'runtime.mjs:1', impact: 'Required evidence can be skipped',
              untested: 'Alternate entry points', evidenceKind: 'observed', source: 'Gate at pinned head',
              observation: 'Transition omits the evidence check', correction: 'Require evidence before transition',
              check: 'Exercise a rejected transition',
            }, anchor: { path: 'runtime.mjs', start: 1, end: 1,
              excerpt: scenario === 'stale anchor' && i === 0 ? 'return oldEvidence;' : excerpt } })) };
          },
        },
      });
      const first = await h.start();
      const initial = await h.finish(first.runId);
      assert.match(initial.blocker, /^Correction inspect:/);
      const { key } = h.runs.get(first.runId).args.repairItem;
      const removeAttempt = (candidate) => {
        for (const receipt of h.journal.keysWithPrefix(`${key}:${inspectionKey(candidate)}`)) rmSync(h.journal.pathFor(receipt));
      };
      const originalPanel = readItemEvidence(h.journal, key).panels.at(-1);
      const original = readItemEvidence(h.journal, key).candidateReviews.get(originalPanel.sequence);
      const originalRoot = `${key}:${inspectionKey(original.round.candidate)}`;
      const carriedReceipts = reuseFixture && h.journal.keysWithPrefix(originalRoot).map((key) => [key, h.journal.read(key)]);
      removeAttempt(original.round.candidate);
      simulateLegacyInspectionBlocker(initial);
      moved = true;
      h.moveTarget(BASE_SHA_2);
      h.reopen();
      const [firstRecovery] = await h.recoverProvider();
      assert.equal(firstRecovery.recovery, 'inspection-successor', firstRecovery.reason);
      if (carriedReceipts) for (const [key, receipt] of carriedReceipts) assert.ok(h.journal.claim(key, receipt));
      const mixed = await h.finish(firstRecovery.successorRunId);
      assert.equal(mixed.status, 'blocked', mixed.blocker);
      if (carriedReceipts) {
        const evidence = readItemEvidence(h.journal, key);
        const latest = evidence.candidateReviews.get(evidence.panels.at(-1).sequence);
        const id = h.journal.read(`${originalRoot}:response`).entries[0].id;
        const ids = latest.outstanding.map(({ id }) => id);
        const requested = scenario === 'reuse verified' ? ids.filter((requested) => requested !== id) : ids;
        assert.deepEqual(currentRequests, [requested, requested]);
        assert.equal(currentReads.length, 1);
        assert.equal(currentReads[0].revision, latest.round.candidate.headSha);
        assert.equal(mixed.repairs.consumed, 0);
        assert.equal(addresses, 0);
        return;
      }
      assert.equal(mixed.heldCorrections?.findings.length, 2, mixed.blocker);
      const retained = readItemEvidence(h.journal, key);
      const latest = retained.candidateReviews.get(retained.panels.at(-1).sequence);
      assert.deepEqual(latest.outstanding[0], original.outstanding[0]);
      assert.notDeepEqual(latest.round.candidate, original.round.candidate);
      assert.equal(calls, 4);
      if (scenario !== 'retained attempt') removeAttempt(latest.round.candidate);
      simulateLegacyInspectionBlocker(mixed);
      if (scenario === 'rejected origin') h.journal.claim(`${key}:rejected-review:${original.sequence}`, { panelHash: digest(originalPanel) });
      if (scenario === 'missing origin') rmSync(h.journal.pathFor(`${key}:review:${original.sequence}`));
      h.reopen();
      const [ready] = await h.recoverProvider();
      if (!['recover', 'stale anchor'].includes(scenario)) {
        assert.equal(h.launches.length, 2, ready?.reason);
        assert.equal(addresses, 0);
        return;
      }
      assert.equal(ready.recovery, 'inspection-successor', ready.reason);
      assert.equal(ready.pr, mixed.pr);
      assert.deepEqual(ready.pending, [228]);
      assert.equal(h.forms.length, 1);
      recovering = true;
      if (scenario === 'recover') {
        await assert.rejects(h.finish(ready.successorRunId), (e) => e === stop);
        assert.equal(addresses, 1);
      } else {
        const held = await h.finish(ready.successorRunId);
        assert.match(held.blocker, /^Correction inspect:/);
        assert.deepEqual(held.repairs, mixed.repairs);
        assert.equal(addresses, 0);
        h.reopen();
        await h.recoverProvider();
        assert.equal(h.launches.length, 3);
      }
      assert.equal(calls, scenario === 'recover' ? 5 : 6);
    });
  }
});

test('#334 Factory pages a large classification hold without replay or partial repair', async (t) => {
  for (const scenario of ['recover legacy second page', 'bad second page', 'interrupted second page', 'resume verified first page', 'capacity']) {
    await t.test(scenario, async (t) => {
      const interrupt = new DOMException('Interrupted test inspection', 'AbortError');
      const stop = new DOMException('Observed Address dispatch', 'AbortError');
      const excerpt = 'return evidenceRequired;';
      const text = `${excerpt}\n`;
      let builds = 0, addresses = 0, moved = false, recovering = false, interrupted = false;
      const legacyPaged = scenario === 'recover legacy second page';
      const requested = [];
      const promptIds = (prompt) => [...prompt.matchAll(/^- \[([a-f0-9]{16})\]/gm)].map(([, id]) => id);
      const h = dependencyBatchFixture(t, '227 228', { argumentless: true, recovery: true,
        baseRefresh: { reject: () => false },
        finalReview: {
          built() { assert.equal(++builds, 1); },
          reply(prompt) {
            const count = scenario === 'capacity' ? 49 : moved ? 5 : 8;
            const findings = Array.from({ length: count }, (_, i) =>
              ({ text: `P1: ${moved ? 'New' : 'Original'} gate ${i + 1} can advance without proof.`, lenses: ['engineering'] }));
            return { verdict: 'changes_requested', findings, improvements: [],
              dispositions: promptIds(prompt).map((id) => ({ id, status: 'open', evidence: 'Still present at the pinned revision' })),
              observations: findings.map(({ text: finding }, i) => ({ finding, invariant: `${moved ? 'new' : 'original'}-gate-${i + 1}`,
                trigger: 'A request arrives without proof', expected: 'Keep the gate closed', observed: 'Transition advances',
                evidence: 'Trace the evidence gate' })) };
          },
        },
        testRepair: {
          validate(_issue, _state, params) { return { ok: true, passed: params.suite.commands.map(({ label }) => label) }; },
          address({ label }) { assert.equal(++addresses, 1); assert.match(label, /:fix-review$/); throw stop; },
        },
        correctionInspection: {
          source(request) { return { ...request, text, rangeHash: byteHash(Buffer.from(text)) }; },
          classify(prompt) {
            const ids = promptIds(prompt);
            requested.push(ids);
            const candidate = JSON.parse(/Echo candidate (\{[^\n]+?\}) exactly\./.exec(prompt)[1]);
            if (!recovering && !(legacyPaged && moved && ids.length === 12)) return { candidate, entries: [] };
            const second = ids.length === 1;
            if (second && scenario === 'interrupted second page' && !interrupted) {
              interrupted = true;
              throw interrupt;
            }
            return { candidate, entries: ids.map((id) => ({ id, classification: {
              severity: 'P1', kind: 'source', location: 'runtime.mjs:1', impact: 'Required evidence can be skipped',
              untested: 'Alternate entry points', evidenceKind: 'observed', source: 'Gate at pinned head',
              observation: 'Transition omits the evidence check', correction: 'Require evidence before transition',
              check: 'Exercise a rejected transition',
            }, anchor: { path: 'runtime.mjs', start: 1, end: 1,
              excerpt: second && scenario === 'bad second page' ? 'return staleEvidence;' : excerpt } })) };
          },
        },
      });
      const first = await h.start();
      const initial = await h.finish(first.runId);
      assert.equal(initial.status, 'blocked', initial.blocker);
      if (scenario === 'capacity') {
        assert.match(initial.blocker, /49 findings exceed the 48-finding limit; no inspection dispatched/);
        assert.deepEqual(requested, []);
        return;
      }
      const { key } = h.runs.get(first.runId).args.repairItem;
      const inspectionRoot = () => {
        const evidence = readItemEvidence(h.journal, key);
        const candidate = evidence.candidateReviews.get(evidence.panels.at(-1).sequence).round.candidate;
        return `${key}:correction-inspection:v1:${digest(candidate)}`;
      };
      for (const attempt of h.journal.keysWithPrefix(inspectionRoot())) rmSync(h.journal.pathFor(attempt));
      simulateLegacyInspectionBlocker(initial);
      moved = true;
      h.moveTarget(BASE_SHA_2);
      h.reopen();
      const [movedRun] = await h.recoverProvider();
      assert.equal(movedRun.recovery, 'inspection-successor', movedRun.reason);
      const held = await h.finish(movedRun.successorRunId);
      assert.equal(held.heldCorrections?.findings.length, 13, held.blocker);
      const root = inspectionRoot();
      const before = requested.length;
      assert.deepEqual(requested.map(({ length }) => length), legacyPaged ? [8, 8, 12, 1, 1] : [8, 8, 12, 1, 12, 1]);
      if (legacyPaged) {
        const keep = [root, `${root}:page:1`, `${root}:page:1:verified`, `${root}:page:2`];
        for (const receipt of h.journal.keysWithPrefix(root)) if (!keep.includes(receipt)) rmSync(h.journal.pathFor(receipt));
        held.heldCorrections.inspectionFailure = { page: 2, reason: 'incomplete finding coverage' };
        held.correctionDispatches.verification = 2;
      } else {
        for (const attempt of h.journal.keysWithPrefix(root)) rmSync(h.journal.pathFor(attempt));
      }
      simulateLegacyInspectionBlocker(held);
      h.journal.claim(`${key}:automatic-carried-inspection-recovery:v1`, { runId: 'earlier-carried-successor' });
      h.reopen();
      const [ready] = await h.recoverProvider();
      assert.equal(ready.recovery, 'inspection-successor', ready.reason);
      assert.equal(ready.pr, held.pr);
      assert.deepEqual(ready.pending, [228]);
      assert.equal(h.forms.length, 1);
      const { successorRunId } = ready;
      recovering = true;
      if (scenario === 'resume verified first page') {
        const claim = h.journal.claim;
        h.journal.claim = (key, value) => {
          if (key === `${root}:page:2`) throw interrupt;
          return claim(key, value);
        };
        await assert.rejects(h.finish(successorRunId), (error) => error === interrupt);
        assert.ok(h.journal.read(`${root}:page:1:verified`));
        assert.equal(h.journal.read(`${root}:page:2`), undefined);
        h.reopen();
      }
      if (scenario === 'interrupted second page') {
        await assert.rejects(h.finish(successorRunId), (error) => error === interrupt);
        h.reopen();
      }
      if (scenario !== 'bad second page') {
        await assert.rejects(h.finish(successorRunId), (error) => error === stop);
        assert.equal(addresses, 1);
      } else {
        const blocked = await h.finish(successorRunId);
        assert.match(blocked.blocker, /^Correction inspect:/);
        assert.deepEqual(blocked.repairs, held.repairs);
        assert.equal(addresses, 0);
        assert.equal(h.journal.read(`${root}:page:2:verified`), undefined);
        h.reopen();
        await h.recoverProvider();
        assert.equal(h.launches.length, 3);
      }
      assert.ok(h.journal.read(`${root}:page:1:verified`));
      const ids = held.heldCorrections.findings.map(({ id }) => id);
      if (legacyPaged) {
        assert.deepEqual(requested.slice(before), [ids.slice(12)]);
      } else {
        assert.deepEqual(requested.slice(before, before + 2).flat(), ids);
        assert.deepEqual(requested.slice(before).map(({ length }) => length),
          scenario === 'resume verified first page' ? [12, 1] : [12, 1, 1]);
        if (requested.length === before + 3) assert.deepEqual(requested.at(-1), requested.at(-2));
      }
    });
  }
});

test('#336 inspection accepts observed Windows Git anchors but still verifies exact pinned evidence', async (t) => {
  const worktree = mkdtempSync(join(tmpdir(), 'workloom-inspection-anchor-'));
  t.after(() => rmSync(worktree, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: worktree, encoding: 'utf8' }).trim();
  git('init', '--quiet');
  mkdirSync(join(worktree, 'src'));
  const excerpt = 'export const required = true;';
  writeFileSync(join(worktree, 'src', 'runtime.mjs'), `${excerpt}\n`);
  git('add', '--', 'src/runtime.mjs');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '--quiet', '-m', 'Pinned source');
  const candidate = { headSha: git('rev-parse', 'HEAD'), baseSha: BASE_SHA, inputs: INPUT_SHA, patchHash: digest('patch') };
  writeFileSync(join(worktree, 'src', 'runtime.mjs'), 'export const required = false;\n');
  const finding = { id: '0123456789abcdef', text: 'P1: Evidence can be skipped', behavioral: { invariant: 'require-evidence' } };
  const classification = { severity: 'P1', kind: 'source', evidenceKind: 'source', location: 'src/runtime.mjs:1',
    impact: 'Required evidence can be skipped', untested: 'Alternate entry points', source: 'Pinned progress gate',
    observation: 'Transition omits the evidence check', correction: 'Require evidence before transition',
    check: 'Exercise a rejected transition' };
  const { prompt, schema } = inspectionRequest({ candidate, checkout: worktree, findings: [finding], ids: [finding.id] });
  assert.match(prompt, /evidenceKind to "observed" \(not "source"\)/);
  assert.match(prompt, /repository-relative Git path with forward slashes even on Windows/);
  assert.ok(schema.properties.entries.items.properties.classification.properties.evidenceKind.enum.includes('observed'));
  const io = createReality({ repository: 'octo/demo' });
  const anchor = { path: 'src\\runtime.mjs', start: 1, end: 1, excerpt };
  const inspect = (fields = {}, selector = {}, echo = candidate) => inspectClassifications({ candidate, findings: [finding],
    result: { candidate: echo, entries: [{ id: finding.id, classification: { ...classification, ...fields }, anchor: { ...anchor, ...selector } }] },
    readSource: (selector) => io.readReviewContext({ ...selector, worktree, evidenceVersion: 1 }),
  });
  const accepted = await inspect();
  assert.equal(accepted.entries[0].classification.evidenceKind, 'observed');
  assert.deepEqual(accepted.entries[0].anchor, { path: 'src/runtime.mjs', start: 1, end: 1, rangeHash: byteHash(Buffer.from(`${excerpt}\n`)) });
  for (const path of ['E:\\src\\runtime.mjs', '\\\\host\\src\\runtime.mjs', 'src\\..\\src\\runtime.mjs']) {
    assert.equal((await inspect({}, { path })).failures[0].reason, 'invalid pinned source anchor');
  }
  assert.equal((await inspect({ evidenceKind: 'artifact' })).failures[0].reason, 'unsupported evidence kind');
  assert.equal((await inspect({}, { excerpt: 'export const required = false;' })).failures[0].reason, 'source anchor did not match pinned Git evidence');
  assert.equal((await inspect({}, {}, { ...candidate, headSha: HEAD_SHA_2 })).failures[0].reason, 'candidate echo does not match');
  const prerequisite = { kind: 'receipt', evidenceKind: 'declared', missing: 'Integration receipt', reopen: 'Receipt is published' };
  assert.equal((await inspect(prerequisite)).failures[0].reason, 'missing or invalid prerequisite owner');
  const [receipt] = (await inspect({ ...prerequisite, owner: 'integration team' })).entries;
  assert.equal(receipt.classification.owner, 'integration team');
  assert.equal(receipt.classification.reopen, prerequisite.reopen);
});

test('#336 startup corrects only the exact settled legacy inspection', async (t) => {
  for (const scenario of ['recover', 'already diagnosed', 'other effect', 'bad corrected reply']) await t.test(scenario, async (t) => {
    const stop = new DOMException('Observed Address dispatch', 'AbortError');
    const finding = 'P1: Progress can advance without required evidence.';
    const excerpt = 'return evidenceRequired;', text = `${excerpt}\n`;
    const classification = { severity: 'P1', kind: 'source', evidenceKind: 'observed', location: 'src/runtime.mjs:1',
      impact: 'Required evidence can be skipped', untested: 'Alternate entry points', source: 'Pinned progress gate',
      observation: 'Transition omits the evidence check', correction: 'Require evidence before transition',
      check: 'Exercise a rejected transition' };
    let calls = 0, builds = 0, addresses = 0, recovering = false;
    const h = dependencyBatchFixture(t, '227 228', { argumentless: true, recovery: true,
      finalReview: {
        built() { assert.equal(++builds, 1); },
        reply() {
          return { verdict: 'changes_requested', findings: [{ text: finding, lenses: ['engineering'] }], improvements: [],
            observations: [{ finding, invariant: 'require-evidence',
              trigger: 'An update arrives without proof', expected: 'Keep the gate closed', observed: 'Transition advances',
              evidence: 'Trace the evidence gate' }] };
        },
      },
      testRepair: {
        validate(_issue, _state, params) { return { ok: true, passed: params.suite.commands.map(({ label }) => label) }; },
        address({ label }) { assert.equal(++addresses, 1); assert.match(label, /:fix-review$/); throw stop; },
      },
      correctionInspection: {
        source(request) { assert.equal(request.path, 'src/runtime.mjs'); return { ...request, text, rangeHash: byteHash(Buffer.from(text)) }; },
        classify(prompt) {
          const ids = [...prompt.matchAll(/^- \[([a-f0-9]{16})\]/gm)].map(([, id]) => id);
          assert.equal(ids.length, 1);
          const candidate = JSON.parse(/Echo candidate (\{[^\n]+?\}) exactly\./.exec(prompt)[1]);
          calls++;
          const evidenceKind = recovering ? 'source' : 'incorrect';
          return { candidate, entries: [{ id: ids[0], classification: { ...classification, evidenceKind }, anchor: {
            path: 'src\\runtime.mjs', start: 1, end: 1,
            excerpt: recovering && scenario === 'bad corrected reply' ? 'return staleEvidence;' : excerpt,
          } }] };
        },
      },
    });
    const first = await h.start();
    const held = await h.finish(first.runId);
    assert.match(held.blocker, /^Correction inspect:/);
    assert.equal(held.heldCorrections.findings.length, 1);
    assert.equal(held.heldCorrections.inspectionFailure?.reason, 'unsupported evidence kind');
    const native = h.runs.get(first.runId), { key } = native.args.repairItem;
    const e = readItemEvidence(h.journal, key), panel = e.panels.at(-1), review = e.candidateReviews.get(panel.sequence);
    const root = `${key}:${inspectionKey(review.round.candidate)}`, original = h.journal.read(root);
    // Older runs returned the same hold and an intent, but did not yet record the rejection reason.
    for (const receipt of h.journal.keysWithPrefix(`${root}:`)) rmSync(h.journal.pathFor(receipt));
    native.result.correctionDispatches.verification = 1;
    simulateLegacyInspectionBlocker(native.result);
    if (scenario !== 'already diagnosed') delete native.result.heldCorrections.inspectionFailure;
    if (scenario === 'other effect') native.result.correctionDispatches.source = 1;
    h.reopen();
    const [ready] = await h.recoverProvider();
    if (['already diagnosed', 'other effect'].includes(scenario)) {
      assert.equal(h.launches.length, 1, ready?.reason);
      assert.equal(calls, 2);
      return;
    }
    assert.equal(ready.recovery, 'inspection-successor', ready.reason);
    assert.equal(ready.pr, held.pr);
    assert.deepEqual(ready.pending, [228]);
    assert.equal(h.forms.length, 1);
    recovering = true;
    if (scenario === 'recover') {
      await assert.rejects(h.finish(ready.successorRunId), (error) => error === stop);
      assert.equal(addresses, 1);
      assert.ok(h.journal.read(`${root}:corrected-contract:verified`));
    } else {
      const again = await h.finish(ready.successorRunId);
      assert.equal(again.heldCorrections.inspectionFailure?.reason, 'source anchor did not match pinned Git evidence');
      assert.deepEqual(again.repairs, held.repairs);
      assert.equal(addresses, 0);
      h.reopen();
      await h.recoverProvider();
      assert.equal(h.launches.length, 2);
    }
    assert.deepEqual(h.journal.read(root), original);
    assert.equal(h.journal.read(`${root}:verified`), undefined);
    assert.equal(calls, 3);
  });
});

test('#377 retains verified siblings and retries only unresolved IDs on the sealed candidate', async (t) => {
  for (const [scenario, legacyReason] of [
    ['complete'], ['persistent'], ['legacy'], ['zero-dispatch successor'], ['changed target'], ['changed authority'], ['changed inputs'],
    ['legacy duplicate ID', 'missing or duplicate finding ID'],
    ['legacy invalid anchor', 'invalid pinned source anchor'],
    ['legacy stale anchor', 'source anchor did not match pinned Git evidence'],
    ['legacy wrong finding ID', 'missing or duplicate finding ID'],
  ]) {
    await t.test(scenario, async (t) => {
      const stop = new DOMException('Observed Address dispatch', 'AbortError');
      const excerpt = 'return evidenceRequired;', text = `${excerpt}\n`;
      const anchorFailure = legacyReason?.includes('anchor');
      const findings = ['Progress', 'Dispatch', 'Delivery', 'Reconciliation'].map((where) => ({
        text: `P1: ${where} can ignore proof.`, lenses: ['engineering'],
      }));
      const source = { severity: 'P1', kind: 'source', evidenceKind: 'observed', location: 'runtime.mjs:1',
        impact: 'Required evidence can be skipped', untested: 'Alternate entry points', source: 'Pinned proof gate',
        observation: 'Transition omits the evidence check', correction: 'Require evidence before transition',
        check: 'Exercise a rejected transition' };
      const trace = [];
      let recover = false, builds = 0, tests = 0, reviews = 0, addresses = 0;
      const h = dependencyBatchFixture(t, '227 228', { argumentless: true, recovery: true,
        finalReview: {
          built() { assert.equal(++builds, 1); },
          reply() {
            assert.equal(++reviews, 1);
            return { verdict: 'changes_requested', findings, improvements: [],
              observations: findings.map(({ text: finding }, i) => ({ finding, invariant: `proof-gate-${i}`,
                trigger: 'A request arrives without proof', expected: 'Keep the gate closed',
                observed: 'Transition advances', evidence: 'Trace the evidence gate' })) };
          },
        },
        testRepair: {
          validate(_issue, _state, params) {
            assert.equal(++tests, 1);
            return { ok: true, passed: params.suite.commands.map(({ label }) => label) };
          },
          address({ label }) { assert.equal(++addresses, 1); assert.match(label, /:fix-review$/); throw stop; },
        },
        correctionInspection: {
          source(request) { return { ...request, text, rangeHash: byteHash(Buffer.from(text)) }; },
          classify(prompt) {
            const ids = [...prompt.matchAll(/^- \[([a-f0-9]{16})\]/gm)].map(([, id]) => id);
            const candidate = JSON.parse(/Echo candidate (\{[^\n]+?\}) exactly\./.exec(prompt)[1]);
            trace.push({ ids, candidate });
            const row = (id, line = excerpt) => ({ id, classification: source,
              anchor: { path: 'runtime.mjs', start: 1, end: 1, excerpt: line } });
            if (recover || scenario === 'complete' && trace.length === 2) return { candidate, entries: ids.map((id) => row(id)) };
            if (trace.length > 1) return { candidate, entries: [] };
            if (legacyReason) {
              const invalid = row(ids[3], 'return staleEvidence;');
              if (scenario === 'legacy invalid anchor') invalid.anchor.path = '../runtime.mjs';
              return { candidate, entries: [row(ids[0]), row(ids[1]), row(anchorFailure ? ids[2] : ids[1]), invalid] };
            }
            return { candidate, entries: [row(ids[0]), row(ids[1]), row(ids[1]),
              row(ids[3], 'return staleEvidence;'), row('ffffffffffffffff'), null] };
          },
        },
      });
      const first = await h.start();
      if (scenario === 'complete') await assert.rejects(h.finish(first.runId), (error) => error === stop);
      const held = scenario === 'complete' ? null : await h.finish(first.runId);
      assert.equal(trace.length, 2);
      const [{ ids, candidate }, retry] = trace;
      assert.equal(ids.length, 4);
      const unresolved = ids.slice(anchorFailure ? 3 : 1);
      assert.deepEqual(retry, { ids: unresolved, candidate });
      const { key } = h.runs.get(first.runId).args.repairItem;
      const root = `${key}:${inspectionKey(candidate)}`;
      const firstPage = h.journal.read(`${root}:response`);
      assert.deepEqual(firstPage.entries.map(({ id }) => id), ids.filter((id) => !unresolved.includes(id)));
      assert.deepEqual(firstPage.failures, anchorFailure ? [{ id: ids[3], reason: legacyReason }] : [
        { id: ids[1], reason: 'duplicate finding ID' }, { id: ids[2], reason: 'missing finding ID' },
        { id: ids[3], reason: 'source anchor did not match pinned Git evidence' },
      ]);
      if (scenario === 'complete') return assert.equal(addresses, 1);
      assert.equal(held.repairs.consumed, 0);
      assert.equal(addresses, 0);
      assert.deepEqual(held.heldCorrections.inspectionFailure.failures, unresolved.map((id) => ({ id, reason: 'missing finding ID' })));
      const writes = readItemEvidence(h.journal, key).writes;
      const effects = [...h.effects];
      if (scenario === 'persistent') {
        h.reopen();
        await h.recoverProvider();
        assert.equal(h.launches.length, 1);
        assert.equal(h.journal.read(`${root}:response`).entries[0].id, ids[0]);
        const resumed = await h.invoke({ action: 'resume', batchId: first.batchId });
        const again = await h.finish(resumed.runId);
        assert.deepEqual(again.heldCorrections, held.heldCorrections);
        assert.deepEqual(again.repairs, held.repairs);
        assert.equal(trace.length, 2);
        assert.deepEqual(readItemEvidence(h.journal, key).writes, writes);
        assert.deepEqual(h.effects, effects);
        return;
      }

      // Reconstruct the durable evidence that predates partial retention (the first response was discarded).
      for (const receipt of h.journal.keysWithPrefix(`${root}:`)) rmSync(h.journal.pathFor(receipt));
      const failure = legacyReason
        ? { page: 1, reason: legacyReason, id: scenario === 'legacy wrong finding ID' ? 'ffffffffffffffff' : unresolved[0] }
        : { page: 1, reason: 'incomplete finding coverage' };
      h.runs.get(first.runId).result = { ...held, blocker: legacyInspectionBlocker(ids),
        correctionDispatches: { ...held.correctionDispatches, verification: 1 },
        heldCorrections: { ...held.heldCorrections, inspectionFailure: failure } };
      h.reopen();
      if (scenario === 'zero-dispatch successor' || scenario === 'legacy stale anchor') {
        const older = await h.invoke({ action: 'resume', batchId: first.batchId });
        const unchanged = await h.finish(older.runId);
        assert.equal(unchanged.correctionDispatches.verification, 0);
        assert.equal(unchanged.blocker, h.runs.get(first.runId).result.blocker);
        h.reopen();
      }
      if (scenario === 'changed target') h.moveTarget(BASE_SHA_2);
      if (scenario === 'changed authority') h.actor.writeAccess = false;
      if (scenario === 'changed inputs') h.byIssue.get(227).state.policy = 'changed review policy';
      const [ready] = await h.recoverProvider();
      if (['changed target', 'changed authority', 'legacy wrong finding ID'].includes(scenario)) {
        assert.equal(h.launches.length, 1, ready?.reason);
        if (scenario === 'legacy wrong finding ID') assert.match(ready?.reason, /does not match a safely recoverable sealed published review/);
        assert.equal(trace.length, 2);
        assert.equal(addresses, 0);
        assert.deepEqual(readItemEvidence(h.journal, key).writes, writes);
        assert.deepEqual(h.effects, effects);
        return;
      }
      assert.equal(ready?.recovery, 'inspection-successor', ready?.reason);
      assert.equal(ready.pr, held.pr);
      if (scenario === 'changed inputs') {
        const refused = await h.finish(ready.successorRunId);
        assert.match(refused.blocker, /exact review inputs changed/i);
        assert.equal(trace.length, 2);
        assert.deepEqual(readItemEvidence(h.journal, key).writes, writes);
        assert.deepEqual(h.effects, effects);
        return;
      }
      // Exhausting the legacy candidate's remaining pass cannot renew it.
      recover = scenario === 'legacy' || Boolean(legacyReason);
      if (recover) {
        await assert.rejects(h.finish(ready.successorRunId), (error) => error === stop);
        assert.equal(addresses, 1);
      } else {
        const again = await h.finish(ready.successorRunId);
        assert.deepEqual(again.repairs, held.repairs);
        assert.equal(again.heldCorrections.inspectionFailure.failures.length, ids.length);
        assert.deepEqual(readItemEvidence(h.journal, key).writes, writes);
        assert.equal(addresses, 0);
        h.reopen();
        await h.recoverProvider();
        assert.equal(h.launches.length, 3);
      }
      assert.deepEqual(trace.at(-1), { ids, candidate });
      assert.equal(trace.length, 3);
      assert.deepEqual(h.effects, effects);
    });
  }
});

test('#338 the source subset does not admit stale, conflicting or repeated source work', () => {
  const candidate = { headSha: HEAD_SHA_2, baseSha: BASE_SHA_2, inputs: INPUT_SHA, patchHash: digest('patch') };
  const old = { ...candidate, headSha: HEAD_SHA_1 };
  const source = { kind: 'source', severity: 'P1', evidenceKind: 'observed', source: 'pinned gate', observation: 'gate can skip' };
  const row = (id, binding, classification, extra) => ({ id, behavioral: { invariant: `gate-${id}` },
    text: 'P1: Evidence gate can be skipped', candidate: binding, classification, classificationRequired: true, ...extra });
  const current = row('current', candidate, source);
  const findings = [current, row('older', old, source), row('unclassified', old),
    row('conflict', candidate, source, { classificationConflict: { kind: 'external' } })];
  const gate = (rows) => correctionAdmission(rows, [], { candidate });
  const selected = repairableReviewSubset(gate(findings), [], candidate);
  assert.deepEqual(selected.repair.receipt.groups.flatMap(({ findings }) => findings), ['current']);
  assert.deepEqual(selected.deferred.map(({ id }) => id), ['older', 'unclassified', 'conflict']);
  assert.equal(repairableReviewSubset(gate(findings.slice(1)), [], candidate), undefined);
  const prior = selected.repair.receipt;
  for (const status of ['done', 'unknown']) {
    assert.equal(repairableReviewSubset(gate(findings), [{ ...prior, status }], candidate), undefined);
  }
  for (const kind of ['receipt', 'external']) {
    assert.equal(repairableReviewSubset(gate([...findings, row('prerequisite', candidate, { kind })]), [], candidate), undefined);
  }
});

test('#338 provider recovers one settled mixed review and routes only current source to Address', async (t) => {
  const beforeAddress = new DOMException('Stop before any source intent', 'AbortError');
  const stop = new DOMException('Observed Address dispatch', 'AbortError');
  const oldFinding = 'P1: An earlier gate still needs investigation.';
  const sourceFinding = 'P1: Dispatch skips the current proof gate.';
  const unclassified = 'P1: Progress can advance without required evidence.';
  const classification = { severity: 'P1', kind: 'source', evidenceKind: 'observed', location: 'runtime.mjs:1',
    impact: 'Required evidence can be skipped', untested: 'Alternate entry points', source: 'Pinned progress gate',
    observation: 'Transition omits the evidence check', correction: 'Require evidence before transition',
    check: 'Exercise a rejected transition' };
  let builds = 0, addresses = 0, recovered = false;
  const h = dependencyBatchFixture(t, '227 228', { argumentless: true, recovery: true,
    baseRefresh: { reject: () => false },
    finalReview: {
      built() { assert.equal(++builds, 1); },
      reply(prompt) {
        const rows = recovered ? [[sourceFinding, classification]] : [[oldFinding, classification], [sourceFinding, classification], [unclassified]];
        return { verdict: 'changes_requested', improvements: [],
          findings: rows.map(([text]) => ({ text, lenses: ['engineering'] })),
          dispositions: [...prompt.matchAll(/^- \[([a-f0-9]{16})\]/gm)].map(([, id]) =>
            ({ id, status: 'open', evidence: 'Still outstanding' })),
          observations: rows.map(([finding, classification]) => ({ finding,
            invariant: finding === sourceFinding ? 'source-proof-gate' : `diagnostic-${finding === oldFinding ? 'old' : 'other'}`,
            trigger: 'A request arrives without proof', expected: 'Keep the gate closed', observed: 'Transition advances',
            evidence: 'Trace the evidence gate', ...(classification && { classification }) })),
        };
      },
    },
    testRepair: {
      validate(_issue, _state, params) { return { ok: true, passed: params.suite.commands.map(({ label }) => label) }; },
      address({ label, native }) {
        assert.equal(++addresses, 1);
        assert.match(label, /:fix-review$/);
        const evidence = readItemEvidence(h.journal, native.args.repairItem.key);
        const review = evidence.candidateReviews.get(evidence.panels.at(-1).sequence);
        const source = review.outstanding.find(({ text }) => text === sourceFinding);
        assert.equal(review.outstanding.length, 3);
        assert.deepEqual(evidence.writes.at(-1).correction.checks, [source.id]);
        assert.notDeepEqual(review.outstanding.find(({ text }) => text === oldFinding).candidate, review.round.candidate);
        assert.ok(review.outstanding.some(({ text }) => text === unclassified));
        throw stop;
      },
    },
    correctionInspection: { classify() { assert.fail('Do not dispatch a classifier for a usable source subset'); } },
  });
  const first = await h.start();
  const native = h.runs.get(first.runId), { key } = native.args.repairItem;
  const claim = h.journal.claim;
  h.journal.claim = (name, value) => {
    if (name === `${key}:write:1`) throw beforeAddress;
    return claim(name, value);
  };
  await assert.rejects(h.finish(first.runId), (error) => error === beforeAddress);
  const evidence = readItemEvidence(h.journal, key), panel = evidence.panels.at(-1);
  const review = evidence.candidateReviews.get(panel.sequence);
  const gate = correctionAdmission(review.outstanding, [], { candidate: review.round.candidate });
  native.status = 'completed';
  native.revision++;
  native.result = { status: 'blocked', runId: first.runId, issue: 227, endpoint: 'merge', pr: panel.pr, headSha: panel.headSha, baseSha: panel.baseSha,
    reviewUrl: review.publication.url, repairs: { maximum: 10, consumed: 0, remaining: 10 },
    blocker: `Correction inspect: ${gate.missing.map(({ id }) => `${id}: missing verified classification.`).join(' ')}`,
    heldCorrections: { disposition: 'inspect', findings: gate.groups.flatMap(({ findings }) => findings.map(({ id }) => ({ id }))) },
    correctionDispatches: { source: 0, receipt: 0, external: 0, verification: 0, issue: 0, reconciliation: 0 },
  };
  for (const kind of ['inspection', 'carried-inspection', 'paged-inspection', 'settled-inspection']) {
    claim(`${key}:automatic-${kind}-recovery:v1`, { runId: 'older-recovery' });
  }
  recovered = true;
  h.moveTarget(BASE_SHA_2);
  h.reopen();
  const [ready] = await h.recoverProvider();
  assert.equal(ready.recovery, 'inspection-successor', ready.reason);
  assert.equal(ready.pr, panel.pr);
  assert.deepEqual(ready.pending, [228]);
  await assert.rejects(h.finish(ready.successorRunId), (error) => error === stop);
  assert.equal(h.forms.length, 1);
  assert.equal(h.launches.length, 2);
});

test('#343 controller owns policy and recovers only the exact settled legacy focused check', async (t) => {
  for (const scenario of ['same candidate', 'target moves', 'bad behavior', 'wrong echo', 'modern rejection', 'changed draft']) await t.test(scenario, async (t) => {
    const finding = 'P1: Progress can advance without required evidence.';
    const authored = 'e'.repeat(40), newer = 'f'.repeat(40), base3 = '3'.repeat(40);
    const classification = { severity: 'P1', kind: 'source', evidenceKind: 'observed', location: 'runtime.mjs:1',
      impact: 'Required evidence can be skipped', untested: 'Alternate entry points', source: 'Pinned progress gate',
      observation: 'Transition omits the evidence check', correction: 'Require evidence before transition',
      check: 'Exercise a rejected transition' };
    let builds = 0, addresses = 0, verification = 0, reviewed = 0, findingId;
    const h = dependencyBatchFixture(t, '227 228', { argumentless: true, recovery: true,
      baseRefresh: { reject: () => false, head: (base) => base === base3 ? newer : HEAD_SHA_2 },
      finalReview: {
        built() { assert.equal(++builds, 1); },
        reply(prompt) {
          if (++reviewed === 1) return { verdict: 'changes_requested', findings: [{ text: finding, lenses: ['engineering'] }],
            observations: [{ finding, invariant: 'require-progress-evidence', trigger: 'An update arrived without proof',
              expected: 'Keep the gate closed', observed: 'Transition advances', evidence: 'Trace the progress gate', classification }] };
          if (verification === 1) return { dispositions: [{ id: 'invalid-legacy-final', status: 'open', evidence: 'not a finding' }] };
          assert.equal(verification, 3);
          return { dispositions: [...prompt.matchAll(/^- \[([a-f0-9]{16})\]/gm)].map(([, id]) => disposition(id)) };
        },
      },
      testRepair: {
        validate(_issue, _state, params) { return { ok: true, passed: params.suite.commands.map(({ label }) => label) }; },
        address({ label, state, native }) {
          assert.equal(++addresses, 1);
          assert.match(label, /:fix-review$/);
          const repair = readItemEvidence(h.journal, native.args.repairItem.key).writes.at(-1).correction;
          [findingId] = repair.checks;
          const result = buildHead(state, authored);
          return { ...result, focusedChecks: [{ finding: findingId, before: HEAD_SHA_1, after: authored,
            entryPoint: 'resume', command: 'node --test resume.test.mjs', failure: 'Unauthorized resume advanced',
            rejection: 'Unauthorized resume rejected', success: 'Authorized resume advanced' }] };
        },
      },
      focused(prompt) {
        assert.match(prompt, /controller verifies policy and candidate inputs/);
        assert.doesNotMatch(prompt, /head\/base\/policy|[a-f0-9]{64}/);
        const headSha = /Corrected head: ([a-f0-9]{40})\./.exec(prompt)[1];
        const baseSha = /Target base: ([a-f0-9]{40})\./.exec(prompt)[1];
        if (++verification === 1) assert.equal(headSha, authored);
        else if (verification === 2) assert.equal(headSha, HEAD_SHA_2);
        else assert.equal(headSha, scenario === 'target moves' ? newer : HEAD_SHA_2);
        return { verified: verification === 1 || verification === 3 && scenario !== 'bad behavior',
          headSha: verification === 3 && scenario === 'wrong echo' ? authored : headSha, baseSha,
          checks: [{ finding: findingId, rejection: 'Current unauthorized resume rejected', success: 'Current authorized resume advanced' }] };
      },
    });
    const first = await h.start();
    const invalidReview = await h.finish(first.runId);
    assert.match(invalidReview.blocker, /final candidate response lacks valid coverage/);
    h.moveTarget(BASE_SHA_2);
    h.reopen();
    const [reviewRestart] = await h.recoverProvider();
    assert.equal(reviewRestart.recovery, 'review-successor', reviewRestart.reason);
    const held = await h.finish(reviewRestart.successorRunId);
    assert.match(held.blocker, /^Independent focused rejection and success were not verified/);
    assert.equal(held.headSha, HEAD_SHA_2);
    assert.equal(reviewed, 3);
    const { key } = h.runs.get(reviewRestart.successorRunId).args.repairItem;
    const [modern] = h.journal.keysWithPrefix(`${key}:focused-repair:`).filter((key) =>
      key.endsWith(':controller-inputs') && h.journal.read(key).current.headSha === HEAD_SHA_2);
    assert.ok(modern);
    const legacy = modern.slice(0, -':controller-inputs'.length);
    if (scenario !== 'modern rejection') {
      h.journal.claim(legacy, h.journal.read(modern));
      rmSync(h.journal.pathFor(modern));
    }
    if (scenario === 'target moves') h.moveTarget(base3);
    if (scenario === 'changed draft') h.byIssue.get(227).state.pr.headSha = newer;
    h.reopen();
    const [ready] = await h.recoverProvider();
    if (['modern rejection', 'changed draft'].includes(scenario)) {
      assert.equal(h.launches.length, 2, ready?.reason);
      assert.equal(verification, 2);
      return;
    }
    assert.equal(ready.recovery, 'focused-repair-successor', ready.reason);
    assert.equal(ready.pr, held.pr);
    assert.deepEqual(ready.pending, [228]);
    const result = await h.finish(ready.successorRunId);
    assert.deepEqual(result.repairs, held.repairs);
    assert.equal(verification, 3);
    if (['same candidate', 'target moves'].includes(scenario)) {
      assert.equal(result.status, 'merged', result.blocker);
      assert.ok(h.journal.keysWithPrefix(`${key}:focused-repair:`).some((key) =>
        key.endsWith(':controller-inputs:verified') && h.journal.read(key).current.headSha === result.headSha));
    } else {
      assert.equal(result.status, 'blocked', result.blocker);
      assert.equal(reviewed, 3, 'Unverified behavior must not open another panel');
      h.reopen();
      await h.recoverProvider();
      assert.equal(h.launches.length, 3);
    }
    assert.equal(h.forms.length, 1);
    assert.ok(h.journal.read(legacy), 'Preserve the original intent');
  });
});

function addForceCommand(h, request) {
  h.events.push({ type: 'skill.invoked', id: `force-${h.events.length}`,
    data: { name: 'factory', pluginName: 'workloom', trigger: 'user-invoked', arguments: request } });
}

test('#289 force replaces one batch slot and advances only after its own verified delivery', async (t) => {
  const h = dependencyBatchFixture(t, '227 228 229', { issues: [227, 228, 229], forceAt: 228, lostClose: true });
  const batch = await h.start();
  assert.equal((await h.finish(batch.runId)).status, 'merged');
  const old = await h.waitFor(async () => {
    const view = await h.invoke({ action: 'status', batchId: batch.batchId });
    return view.activeIssue === 228 && view.runId && view;
  });
  const held = await h.finish(old.runId);
  assert.equal(held.status, 'pending-ci', held.blocker);
  assert.equal(held.pr, 1228);
  const prior = h.runs.get(old.runId).args;
  h.byIssue.get(228).issue.body += '\nNew acceptance after the old candidate.';
  const request = '228 --ship --force';
  addForceCommand(h, request);
  const readOnly = await h.invoke({ action: 'preflight', request: `${request} --dry-run` });
  assert.equal(readOnly.batchId, batch.batchId);
  assert.equal(readOnly.slot, 1);
  assert.equal(readOnly.artifacts.pr.number, 1228);
  assert.deepEqual(readOnly.pending, [229]);
  assert.deepEqual(h.cleanup, []);
  const preview = await h.invoke({ action: 'preflight', request });
  const dispatch = () => h.invoke({ action: 'dispatch', request, intakeFingerprint: preview.intakeFingerprint });
  const replacement = await dispatch();
  assert.equal(replacement.runId, 'batch-run-3', replacement.reason);
  assert.equal((await dispatch()).runId, replacement.runId);
  assert.deepEqual(h.cleanup, ['close', 'remote', 'worktree', 'local']);
  assert.equal(h.forms.length, 0);
  assert.ok(resetRunRetired(h.journal, old.runId));
  const fresh = h.runs.get(replacement.runId).args;
  assert.notEqual(fresh.scope.worktree, prior.scope.worktree);
  assert.notEqual(fresh.repairItem.key, prior.repairItem.key);
  assert.equal(fresh.repairItem.predecessor, undefined);
  assert.equal(fresh.admission.request.id, prior.admission.request.id);
  assert.equal(fresh.supersededPr.number, 1228);
  const active = await h.invoke({ action: 'status', batchId: batch.batchId });
  assert.deepEqual([active.completed, active.activeIssue, active.pending], [[227], 228, [229]]);
  assert.deepEqual(h.launches.map(([id]) => id), [227, 228, 228]);
  const done = await h.finish(replacement.runId);
  assert.equal(done.status, 'merged', done.blocker);
  assert.equal(done.pr, 2228);
  assert.equal(h.retiredPulls.get(1228).state, 'closed');
  const next = await h.waitFor(async () => {
    const view = await h.invoke({ action: 'status', batchId: batch.batchId });
    return view.activeIssue === 229 && view;
  });
  assert.deepEqual(next.completed, [227, 228]);
  assert.deepEqual(h.launches.map(([id]) => id), [227, 228, 228, 229]);
  h.reopen();
  assert.equal((await dispatch()).runId, replacement.runId);
  await assert.rejects(h.invoke({ action: 'preflight', request }), /only the current undelivered member/);
  assert.deepEqual(h.launches.map(([id]) => id), [227, 228, 228, 229]);
});

test('#289 held effects or an uncertain retirement cannot advance the batch', async (t) => {
  const request = '227 --ship --force';
  const h = dependencyBatchFixture(t, '227 228', { issues: [227, 228], forceAt: 227, unknownCleanup: true, acceptReset: true });
  const batch = await h.start();
  assert.equal((await h.finish(batch.runId)).status, 'pending-ci');
  await assert.rejects(h.invoke({ action: 'preflight', request: '228 --ship --force' }), /only the current undelivered member/);
  await assert.rejects(h.invoke({ action: 'preflight', request: '227 --force' }), /original endpoint/);
  addForceCommand(h, request);
  const preview = await h.invoke({ action: 'preflight', request });
  const dispatch = () => h.invoke({ action: 'dispatch', request, intakeFingerprint: preview.intakeFingerprint });
  await assert.rejects(dispatch(), /remote branch outcome could not be verified/);
  await assert.rejects(dispatch(), /remote branch outcome is uncertain/);
  const view = await h.invoke({ action: 'resume', batchId: batch.batchId });
  assert.deepEqual([view.activeIssue, view.pending, view.completed], [227, [228], []]);
  assert.match(view.reason, /unresolved force replacement/);
  const reset = await h.invoke({ action: 'preflight', request: '--reset --dry-run' });
  assert.equal(reset.batches[0].id, batch.batchId);
  assert.equal(reset.jobs[0].runId, batch.runId);
  assert.ok(reset.effects.some(({ reason }) => /interrupted force or restart operation/.test(reason)));
  const cleared = await h.invoke({ action: 'dispatch', request: '--reset', intakeFingerprint: reset.intakeFingerprint });
  assert.equal(cleared.status, 'reset');
  assert.equal((await dispatch()).status, 'reset');
  assert.deepEqual(h.cleanup, ['close', 'remote']);
  assert.deepEqual(h.launches.map(([id]) => id), [227]);
});

test('#291 a fenced batch with a legacy integration can reset and start the same list afresh', async (t) => {
  const h = dependencyBatchFixture(t, '227-231', { forceAt: 999, acceptReset: true, uncertainCancellation: 'old-error' });
  const first = await h.start();
  const prior = h.runs.get(first.runId);
  Object.assign(prior, { status: 'completed', revision: 2, result: { status: 'blocked', pr: 1227 } });
  const { scope, repairItem: item, admission } = prior.args;
  const body = h.byIssue.get(227).issue;
  const intent = { item: item.key, admission: item.admission, attempt: item.attempt, predecessor: null,
    runId: prior.runId, scope: integrationScope(scope), acceptance: issueAcceptance(body, 227), after: 'admission',
    identity: digest('owned checkout'), headSha: HEAD_SHA_1, headTree: HEAD_SHA_1, checkout: digest('clean start'),
    baseSha: BASE_SHA, pr: 1227, nodeId: 'PR_1227', prHead: HEAD_SHA_1 };
  h.journal.claim(`${item.key}:base-integration:1:intent`, intent);
  const key = v2IssueKey(scope);
  const old = h.journal.read(`${key}:attempt-1:native`);
  const successor = { ...old, admission: { ...admission, attempt: 2 }, attempt: 2, runId: 'old-successor' };
  const { runId: _runId, ...pin } = successor;
  h.journal.claim(`${key}:attempt-2:reserve`, pin);
  h.journal.claim(`${key}:attempt-2:native`, successor);
  h.runs.set(successor.runId, { ...prior, runId: successor.runId });
  const erroredScope = { ...scope, issue: 999, branch: 'feat/old-error', worktree: 'E:\\octo\\old-error' };
  const erroredKey = v2IssueKey(erroredScope);
  const erroredAdmission = { attempt: 1, actor: admission.actor,
    request: { ...admission.request, id: 'old-standalone', batchId: undefined } };
  const erroredPin = { version: 2, scope: erroredScope, admission: erroredAdmission, attempt: 1 };
  h.journal.claim(`${erroredKey}:attempt-1:reserve`, erroredPin);
  h.journal.claim(`${erroredKey}:attempt-1:native`, { ...erroredPin, runId: 'old-error' });
  h.runs.set('old-error', { ...prior, runId: 'old-error', status: 'error', canResume: true, result: null });
  const sessionId = admission.request.sessionId;
  fenceResetBatch(h.journal, first.batchId, { sessionId });
  fenceResetRun(h.journal, prior.runId, { sessionId, scope: digest(scope) });

  const preview = await h.invoke({ action: 'preflight', request: '--reset --dry-run' });
  assert.deepEqual(preview.batches[0].pending, [228, 229, 230, 231]);
  assert.equal(preview.effects.filter(({ reason }) => /integration is unresolved/.test(reason)).length, 2);
  const reset = await h.invoke({ action: 'dispatch', request: '--reset', intakeFingerprint: preview.intakeFingerprint });
  assert.equal(reset.status, 'reset');
  assert.deepEqual(reset.retired.map(({ runId }) => runId), [prior.runId, successor.runId, 'old-error']);
  assert.deepEqual(reset.dropped, [{ batchId: first.batchId, pending: [228, 229, 230, 231] }]);
  assert.equal(reset.cancellation.find(({ runId }) => runId === 'old-error').status, 'uncertain');
  assert.ok(h.journal.read(`${item.key}:base-integration:1:intent`));

  h.reopen();
  assert.equal((await h.invoke({ action: 'resume', batchId: first.batchId })).status, 'reset');
  h.events.push({ ...h.events[0], id: 'fresh-batch' });
  const member = h.byIssue.get(227);
  member.state.pr = { number: 1227, state: 'open', headRef: scope.branch };
  const second = await h.start();
  assert.notEqual(second.batchId, first.batchId);
  assert.match(second.reason, /Reset preserved existing PR #1227/);
  assert.deepEqual(h.launches.map(([issue]) => issue), [227]);
  member.state.pr.state = 'closed';
  const next = await h.invoke({ action: 'resume', batchId: second.batchId });
  assert.equal(next.activeIssue, 227, next.reason);
  assert.notEqual(next.runId, first.runId);
  const fresh = h.runs.get(next.runId).args;
  assert.notEqual(fresh.scope.worktree, scope.worktree);
  assert.notEqual(fresh.repairItem.key, item.key);
  assert.equal(fresh.repairItem.predecessor, undefined);
  assert.equal(fresh.admission.request.id, 'fresh-batch');
  assert.deepEqual(next.pending, [228, 229, 230, 231]);
  member.state.pr.state = 'open';
  const late = await h.finish(next.runId);
  assert.equal(late.status, 'blocked', late.blocker);
  assert.match(late.blocker, /Reset preserved existing PR #1227/);
  assert.equal(member.state.pr.number, 1227);
  assert.deepEqual(h.effects, []);
});

test('#289 force holds before cleanup when authority, native state or artifact evidence changes', async (t) => {
  const request = '227 --ship --force';
  const h = dependencyBatchFixture(t, '227 228', { issues: [227, 228], forceAt: 227 });
  const batch = await h.start();
  await assert.rejects(h.invoke({ action: 'preflight', request }), /workers are not verifiably settled/);
  assert.equal((await h.finish(batch.runId)).status, 'pending-ci');
  const old = h.runs.get(batch.runId);
  const { state, issue } = h.byIssue.get(227);
  const preview = () => h.invoke({ action: 'preflight', request });
  const { intakeFingerprint } = await preview();
  const dispatch = () => h.invoke({ action: 'dispatch', request, intakeFingerprint });
  await assert.rejects(dispatch(), /No current host-verified exact start-over command/);
  addForceCommand(h, request);
  h.events.push({ type: 'user.message', data: { content: 'Stop Factory.' } });
  await assert.rejects(dispatch(), /stopped, replaced/);
  h.events.pop();
  const originalHead = state.pr.headSha;
  state.pr.headSha = BASE_SHA;
  await assert.rejects(preview(), /prior PR or remote branch cannot be attributed/);
  state.pr.headSha = originalHead;
  const originalLocal = state.headSha;
  state.headSha = BASE_SHA;
  await assert.rejects(preview(), /old task checkout differs/);
  state.headSha = originalLocal;
  state.autoMerge = true;
  await assert.rejects(preview(), /merge or queue effect is still pending/);
  state.autoMerge = false;
  const { scope, repairItem: item } = old.args;
  const intent = { item: item.key, admission: item.admission, attempt: item.attempt, predecessor: null,
    runId: batch.runId, scope: integrationScope(scope), acceptance: issueAcceptance(issue, 227), after: 'admission',
    identity: digest('owned checkout'), headSha: originalHead, headTree: originalHead, checkout: digest('clean start'),
    baseSha: BASE_SHA, pr: state.pr.number, nodeId: state.pr.nodeId, prHead: originalHead };
  h.journal.claim(`${item.key}:base-integration:1:intent`, intent);
  await assert.rejects(preview(), /source or integration effect is unresolved/);
  assert.deepEqual(h.cleanup, []);
  assert.equal(resetRunRetired(h.journal, batch.runId), undefined);
  assert.deepEqual(h.launches.map(([id]) => id), [227]);
});

test('#289 a lost admission acknowledgement cannot admit a second writer or release its slot', async (t) => {
  const request = '227 --ship --force';
  let racing;
  const h = dependencyBatchFixture(t, '227 228', {
    issues: [227, 228], forceAt: 227, lostStart: true,
    async onClose() {
      racing = await Promise.allSettled([
        h.invoke({ action: 'resume', batchId: batch.batchId }),
        h.invoke({ action: 'release', batchId: batch.batchId, issue: 227 }),
        h.invoke({ action: 'preflight', request: '--reset --dry-run' }),
      ]);
    },
  });
  const batch = await h.start();
  assert.equal((await h.finish(batch.runId)).status, 'pending-ci');
  addForceCommand(h, request);
  const { intakeFingerprint } = await h.invoke({ action: 'preflight', request });
  const dispatch = () => h.invoke({ action: 'dispatch', request, intakeFingerprint });
  await assert.rejects(dispatch(), /Lost native start acknowledgement/);
  assert.equal(racing.length, 3);
  for (const result of racing) {
    assert.equal(result.status, 'rejected');
    assert.match(result.reason.message, /reconciling jobs|control is in flight/);
  }
  h.reopen();
  const replay = await dispatch();
  assert.equal(replay.status, 'admission-uncertain');
  const released = await h.invoke({ action: 'release', batchId: batch.batchId, issue: 227 });
  assert.deepEqual([released.activeIssue, released.removed, released.pending], [227, [], [228]]);
  assert.match(released.reason, /unresolved force replacement/);
  assert.deepEqual(h.cleanup, ['close', 'remote', 'worktree', 'local']);
  assert.deepEqual(h.launches.map(([id]) => id), [227, 227]);
});

test('#241 neither recovery route replays an older uncertain batch resume', async (t) => {
  const h = dependencyBatchFixture(t, '227 228', { disconnected: true });
  const start = await h.start();
  h.reopen();
  const run = h.runs.get(start.runId);
  Object.assign(run, { status: 'halted', canResume: true, revision: 2,
    failure: { type: 'workflow_provider_disconnected', runId: start.runId } });
  h.journal.claim(`v2:batch:${start.batchId}:resume:0:1:1:1`, { runId: start.runId });
  const [automatic, explicit] = await Promise.all([h.recoverProvider(), h.invoke({ action: 'resume', batchId: start.batchId })]);
  assert.match(automatic[0].reason, /earlier native resume is already reserved/);
  assert.match(explicit.reason, /earlier native resume is already reserved/);
  assert.deepEqual(h.resumes, []);
});

test('#232 verified historical delivery does not create a new native run or checkout', async (t) => {
  const h = dependencyBatchFixture(t, '227 228');
  const foundation = h.byIssue.get(227);
  foundation.issue.state = 'closed';
  foundation.state.pr = { number: 650, nodeId: 'historical-pr', state: 'merged', baseRef: 'main',
    headSha: HEAD_SHA_1, mergeCommitSha: MERGE_SHA };
  const started = await h.start();
  assert.deepEqual(started.completed, [227]);
  assert.equal(started.activeIssue, 228, started.reason);
  assert.deepEqual(h.launches.map(([issue]) => issue), [228]);
  assert.deepEqual(h.worktrees, []);
});

test('#201 paged exact candidate review binds delivery risk to the complete patch', async (t) => {
  for (const downgrade of [false, true]) await t.test(downgrade ? 'reject risk downgrade' : 'verify large candidate', async (t) => {
    const path = 'src/index.mjs';
    const real = measuredReality(() => largeFile(path, 'x'.repeat(161_000)), { files: [path] });
    const h = deliveryHarness({
      fixtureJournal: localJournal(t).journal,
      readDiff: (_, params) => real.readDiff(params),
      candidateRisk: (label) => downgrade && label.includes(':section-1') ? 'high' : 'moderate',
      evaluateMergeGate(_state, { evidence }) {
        assert.equal(evidence.risk.value, 'moderate');
        assert.equal(evidence.evidenceVersion, 1);
        return { eligible: true, fingerprint: 'test-gate', policyPin: 'verified-pins' };
      },
    });
    h.hostRequest();
    const result = await h.run(await h.start());
    if (downgrade) {
      assert.match(result.blocker, /retain the high risk/);
      assert.deepEqual(h.state.effects, []);
    } else {
      assert.equal(result.status, 'merged', result.blocker);
      assert.deepEqual(h.state.effects, ['ready', 'merge']);
    }
  });
});

test('#201 a low-risk repair does not downgrade the verified full candidate risk', async (t) => {
  const path = 'src/index.mjs';
  const real = measuredReality(() => largeFile(path, 'export const candidate = true;'), { files: [path] });
  const finding = 'Retain the mandatory completion signal.';
  const fx = beginRepairScenario({
    modern: true, fixtureJournal: localJournal(t).journal,
    scope: makeScope({ endpoint: 'merge', mergeConsent: '--runner --merge' }),
    readDiff: (_, params) => real.readDiff(params),
    evaluateMergeGate(_state, { evidence }) {
      assert.equal(evidence.risk.value, 'moderate');
      assert.ok(evidence.risk.recovery.some(([, recovery]) => recovery === 'Revert the original integration.'));
      return { eligible: true, fingerprint: 'test-gate', policyPin: 'verified-pins' };
    },
  });
  const result = await fx.run(await fx.start(), (prompt, { label }) => {
    if (label.startsWith('v2:build:')) return buildHead(fx.state);
    if (label.startsWith('v2:address:')) return buildHead(fx.state, HEAD_SHA_2);
    const first = label.includes(':panel-1:');
    const owner = label.includes(':architecture:');
    return cleanReview({
      relatedSections: [], contextRanges: [], contextPage: pageId(prompt),
      risk: first ? { value: 'moderate', recovery: 'Revert the original integration.' }
        : { value: 'low', recovery: 'Revert the scoped repair.' },
      ...(owner && (first ? { verdict: 'changes_requested', findings: [finding] }
        : { dispositions: [disposition(architectureFindingId(finding))] })),
    });
  });
  assert.equal(result.reviewScope.mode, 'delta', result.blocker);
  assert.equal(result.status, 'merged', result.blocker);
});

const classifiedObservation = (finding, severity, kind, invariant, overrides = {}) => ({
  finding, invariant, trigger: 'Resume a settled review', expected: 'Observe current owner evidence',
  observed: 'An old receipt was treated as current', evidence: 'Observed at the real review entry',
  classification: { severity, kind, location: 'src/index.mjs:4', impact: 'A required acceptance gate can pass stale evidence',
    untested: 'A different hosting provider', evidenceKind: kind === 'external' ? 'supported' : 'observed',
    source: 'gate-reproduction-v1', observation: 'Observed stale receipt at the review entry',
    ...(kind === 'source' ? { correction: 'Bind the receipt to the active review', check: 'Exercise reject and resume at the review entry' }
      : { missing: 'An attested effective restriction', owner: 'Phase host', reopen: 'The provider returns a live applicable attestation' }),
    ...overrides },
});

test('#140 mixed findings use one focused repair before required review, proof and merge; P2s are tracked once', async (t) => {
  const issues = new Map(), trace = [];
  const path = 'src/index.mjs';
  const real = measuredReality(() => largeFile(path, 'export const candidate = true;'), { files: [path] });
  const fx = beginRepairScenario({ maximum: 1, modern: true, fixtureJournal: localJournal(t).journal,
    scope: makeScope({ endpoint: 'merge', mergeConsent: '--runner --merge' }),
    readDiff: (_, params) => real.readDiff(params),
    gitRuntime(io) {
      return { ...io, readIssue: (number, ...args) => issues.get(number) ?? io.readIssue(number, ...args),
        async inspectSourceCheckout(options) {
          return { ...await io.worktreeState(options), identity: digest('mixed-findings worktree') };
        },
      };
    },
  });
  const order = ['P0: Reject an unauthorized candidate', 'P1: Preserve the authorized resume path'];
  const improvements = ['report-input-source', 'clarify-metric-units'].map((findingKey) => ({
    ...classifiedObservation('P1: Existing diagnostic is unclear', 'P1', 'source', findingKey).classification,
    severity: 'P2', kind: 'improvement', findingKey, impact: 'Readers might misread optional diagnostics',
  }));
  const started = await fx.start();
  const native = fx.runs.get(started.runId);
  const { key } = native.args.repairItem;
  const result = await fx.run(started, (prompt, { label, schema }) => {
    if (label.startsWith('v2:build:')) return buildHead(fx.state);
    if (label.startsWith('v2:p2:')) {
      trace.push(label);
      const number = issues.size + 700;
      const marker = /<!-- workloom:p2:[a-f0-9]+ -->/.exec(prompt)[0];
      const source = /https:\/\/github\.com\/octo\/demo\/pull\/\d+#pullrequestreview-\d+/.exec(prompt)[0];
      issues.set(number, { url: `${PUBLIC_ROOT}/issues/${number}`, body: `${marker}\n${source}` });
      return { status: number === 700 ? 'created' : 'reused', number, evidence: 'Exact underlying finding' };
    }
    if (label.startsWith('v2:address:')) {
      trace.push('repair');
      assert.ok(prompt.indexOf(order[0]) < prompt.indexOf(order[1]), prompt);
      assert.equal(prompt.match(/^### Invariant review-authority$/gm).length, 1);
      assert.match(prompt, /report sourceHead as the exact commit/);
      assert.ok(['sourceHead', 'partial', 'focusedChecks'].every((field) => Object.hasOwn(schema.properties, field)));
      const repaired = buildHead(fx.state, HEAD_SHA_2);
      const when = Date.now();
      native.agents.push({ runId: native.runId, agentId: 'coherent-repair', label,
        status: 'completed', startedAt: when, completedAt: when });
      return { ...repaired, sourceHead: HEAD_SHA_2, partial: false,
        focusedChecks: order.map((text) => ({ finding: architectureFindingId(text),
          before: HEAD_SHA_1, after: HEAD_SHA_2, entryPoint: 'resume', command: 'node --test resume.test.mjs',
          failure: 'Unauthorized resume was accepted on the parent', rejection: 'Unauthorized resume rejected',
          success: 'Authorized resume accepted' })) };
    }
    if (label.startsWith('v2:focused-repair:')) {
      trace.push('focused');
      assert.match(prompt, /real entry point/);
      return { verified: true, headSha: HEAD_SHA_2, baseSha: BASE_SHA,
        checks: order.map((text) => ({ finding: architectureFindingId(text), rejection: 'Readback denied stale receipt',
          success: 'Readback accepted the current receipt' })) };
    }
    const first = label.includes(':panel-1:');
    const owner = label.includes(':architecture:');
    if (owner) trace.push(first ? 'panel-1' : 'panel-2');
    return cleanReview({
      relatedSections: [], contextRanges: [], contextPage: pageId(prompt),
      risk: { value: 'moderate', recovery: 'Revert the candidate commit.' },
      improvements: owner ? [...improvements, improvements[0]] : [],
      ...(owner && (first ? { verdict: 'changes_requested', findings: [...order].reverse(),
        observations: order.map((text, index) => classifiedObservation(text, index ? 'P1' : 'P0', 'source', 'review-authority')) }
        : { dispositions: order.map((text) => disposition(architectureFindingId(text))) })),
    });
  });
  assert.equal(result.status, 'merged', result.blocker);
  const write = fx.journal.read(`${key}:write:1`);
  const checkpoint = fx.journal.read(`${key}:source-checkpoint:v1:1`);
  assert.equal(checkpoint.write, digest(write));
  assert.deepEqual(write.correction.checks, order.map(architectureFindingId));
  assert.equal(checkpoint.snapshot.headSha, HEAD_SHA_2);
  assert.equal(fx.journal.read(`${key}:outcome:1`).focused.headSha, HEAD_SHA_2);
  assert.deepEqual(trace.filter((step) => !step.startsWith('v2:p2:')), ['panel-1', 'repair', 'focused', 'panel-2']);
  assert.deepEqual(result.correctionDispatches, { source: 1, receipt: 0, external: 0, verification: 1, issue: 2, reconciliation: 0 });
  assert.equal(result.repairs.remaining, 0);
  assert.equal(result.improvementTracking.length, 2);
  assert.ok(result.improvementTracking.every(({ url }) => url?.startsWith(`${PUBLIC_ROOT}/issues/`)));
  assert.equal(fx.state.comments.length, 1);
  assert.equal(fx.state.mergeCalls, 1);
});

test('#140 an unchanged external prerequisite stops further corrections and panels, even after tracking acknowledgement is lost', async (t) => {
  const issues = new Map(), dispatched = [];
  const fx = beginRepairScenario({ maximum: 2, fixtureJournal: localJournal(t).journal, gitRuntime: (io) =>
    ({ ...io, readIssue: (number, ...args) => issues.get(number) ?? io.readIssue(number, ...args) }) });
  const finding = 'P1: The native phase restriction cannot be verified';
  const improvement = { ...classifiedObservation(finding, 'P1', 'source', 'metrics').classification,
    severity: 'P2', kind: 'improvement', findingKey: 'label-metrics' };
  const handler = (prompt, { label }) => {
    dispatched.push(label);
    if (label.startsWith('v2:build:')) return buildHead(fx.state);
    if (label.endsWith(':track')) {
      issues.set(850, { url: `${PUBLIC_ROOT}/issues/850`, body: 'Existing evidence-backed issue' });
      throw new Error('Issue creation acknowledgement lost');
    }
    if (label.endsWith(':reconcile')) {
      assert.match(prompt, /Never retry a create/);
      return { status: 'reused', number: 850, evidence: 'Original issue creation confirmed' };
    }
    if (label.startsWith('v2:prerequisite:')) return { receipts: [] };
    if (!label.startsWith('v2:review:')) assert.fail(`Unexpected dispatch: ${label}`);
    return cleanReview(label.includes(':architecture:') ? { verdict: 'changes_requested', findings: [finding],
      observations: [classifiedObservation(finding, 'P1', 'external', 'native-restrictions')], improvements: [improvement] } : {});
  };
  const initial = await fx.start();
  const held = await fx.run(initial, handler);
  assert.equal(held.status, 'blocked', held.blocker);
  assert.match(held.blocker, /attested effective restriction.*Phase host/);
  assert.equal(held.repairs.consumed, 0);
  assert.equal(held.reviewPanels.full, 1);
  assert.equal(held.improvementTracking[0].url, undefined);
  const before = dispatched.length;
  const resume = await fx.action({ action: 'resume', repository: 'octo/demo', issue: 164, runId: initial.runId });
  const again = await fx.run(resume, handler);
  assert.equal(again.status, 'blocked', again.blocker);
  assert.equal(again.reviewPanels.full, 1);
  assert.equal(again.repairs.consumed, 0);
  assert.ok(dispatched.slice(before).every((label) => label.startsWith('v2:prerequisite:') || label.endsWith(':reconcile')));
  assert.equal(again.improvementTracking[0].url, `${PUBLIC_ROOT}/issues/850`);
  assert.equal(issues.size, 1);
  assert.equal(fx.state.comments.length, 0);
});

test('#140 compare identical blocked candidate fixtures with legacy and classified Council routing', async (t) => {
  const counts = new Map();
  for (const classified of [false, true]) await t.test(classified ? 'classified' : 'legacy feedback shape', async () => {
    const fx = beginRepairScenario({ maximum: 2, scope: makeScope({ endpoint: 'merge', mergeConsent: '--runner --merge' }),
      readDiff: () => ({ files: ['.github/workflows/worker.yml'], patch: '+  focused-check: true\n', truncated: false }) });
    const finding = 'P1: No attestation of effective source worker restrictions';
    let correction = 0;
    const result = await fx.run(await fx.start(), (_, { label }) => {
      if (label.startsWith('v2:build:')) return buildHead(fx.state);
      if (label.startsWith('v2:address:')) return buildHead(fx.state, [HEAD_SHA_2, INPUT_SHA][correction++]);
      assert.match(label, /^v2:review:/);
      return cleanReview(label.includes(':architecture:') ? { verdict: 'changes_requested', findings: [finding],
        ...(classified && { observations: [classifiedObservation(finding, 'P1', 'external', 'effective-restrictions')] }) } : {});
    });
    assert.equal(result.status, 'blocked', result.blocker);
    assert.deepEqual(fx.state.effects, []);
    counts.set(classified, [correction, result.reviewPanels.full, result.reviewPanels.delta]);
  });
  assert.deepEqual(counts.get(false), [2, 3, 0]);
  assert.deepEqual(counts.get(true), [0, 1, 0]);
});

test('#140 compare identical fixable candidates without dropping the fresh required panel', async (t) => {
  for (const mode of ['legacy feedback shape', 'classified', 'failed focused check']) await t.test(mode, async () => {
    const classified = mode !== 'legacy feedback shape', verified = mode !== 'failed focused check';
    const fx = beginRepairScenario({ maximum: 1, scope: makeScope({ endpoint: 'merge', mergeConsent: '--runner --merge' }),
      readDiff: () => ({ files: ['.github/workflows/worker.yml'], patch: '+  focused-check: true\n', truncated: false }) });
    const finding = 'P1: Resume advances before verifying the candidate';
    const id = architectureFindingId(finding);
    const corrected = { finding: id, rejection: 'Reject an outdated candidate', success: 'Accept the current candidate' };
    const trace = [];
    const result = await fx.run(await fx.start(), (_, { label }) => {
      if (label.startsWith('v2:build:')) return buildHead(fx.state);
      if (label.startsWith('v2:address:')) {
        trace.push('correction');
        const done = buildHead(fx.state, HEAD_SHA_2);
        return { ...done, ...(classified && { focusedChecks: [{ ...corrected, before: HEAD_SHA_1, after: HEAD_SHA_2,
          entryPoint: 'resume', command: 'node --test candidate-resume.test.mjs', failure: 'Old candidate was accepted' }] }) };
      }
      if (label.startsWith('v2:focused-repair:')) {
        trace.push('verification');
        return { verified, headSha: HEAD_SHA_2, baseSha: BASE_SHA, checks: [corrected] };
      }
      if (!label.includes(':architecture:')) return cleanReview();
      if (label.includes('panel-1:')) {
        trace.push('initial-panel');
        return cleanReview({ verdict: 'changes_requested', findings: [finding], ...(classified && {
          observations: [classifiedObservation(finding, 'P1', 'source', 'verify-before-resume')],
        }) });
      }
      trace.push('fresh-panel');
      return cleanReview({ dispositions: [disposition(id)] });
    });
    assert.equal(result.status, verified ? 'merged' : 'blocked', result.blocker);
    assert.deepEqual(trace, ['initial-panel', 'correction', ...(classified ? ['verification'] : []),
      ...(verified ? ['fresh-panel'] : [])]);
    assert.deepEqual([result.repairs.consumed, result.reviewPanels.full], [1, verified ? 2 : 1]);
    assert.deepEqual(fx.state.effects, verified ? ['ready', 'merge'] : []);
  });
});

test('#140 a verified live prerequisite can reopen one panel, but unsupported paths and unknown owners cannot', async (t) => {
  for (const source of ['unknown', 'supported', 'live']) await t.test(source, async (t) => {
    const fx = beginRepairScenario({ maximum: 2, fixtureJournal: localJournal(t).journal });
    const finding = 'P1: Effective restrictions need an attested live receipt';
    const observation = classifiedObservation(finding, 'P1', 'external', 'native-restrictions',
      { owner: source === 'unknown' ? 'unknown' : 'Phase host' });
    let refreshed = 0;
    const handler = (prompt, { label }) => {
      if (label.startsWith('v2:build:')) return buildHead(fx.state);
      if (label.startsWith('v2:prerequisite:')) {
        refreshed++;
        const [, headSha, baseSha, inputs] = /Candidate ([a-f0-9]+), base ([a-f0-9]+), review inputs ([a-f0-9]+)/.exec(prompt);
        const [, previous] = /Evidence \(supported\)[^\n]*\[([a-f0-9]{64})\]/.exec(prompt);
        return { headSha, baseSha, inputs, receipts: [{ id: architectureFindingId(finding), classification: {
          ...observation.classification, previous, evidenceKind: source,
          source: 'live-provider-readback', observation: 'Independent provider confirms the effective restrictions',
        } }] };
      }
      assert.match(label, /^v2:review:/);
      if (!label.includes(':architecture:')) return cleanReview();
      if (label.includes('panel-1:')) return cleanReview({ verdict: 'changes_requested', findings: [finding], observations: [observation] });
      assert.match(prompt, /Independent provider confirms the effective restrictions/);
      return cleanReview({ dispositions: [disposition(architectureFindingId(finding))] });
    };
    const start = await fx.start();
    const held = await fx.run(start, handler);
    assert.equal(held.status, 'blocked', held.blocker);
    const admitted = await fx.action({ action: 'resume', repository: 'octo/demo', issue: 164, runId: start.runId });
    const result = await fx.run(admitted, handler);
    assert.equal(result.status, source === 'live' ? 'verified-draft' : 'blocked', result.blocker);
    assert.equal(result.reviewPanels.full, source === 'live' ? 2 : 1);
    assert.equal(result.repairs.consumed, 0);
    assert.equal(refreshed, source === 'unknown' ? 0 : 1);
    assert.equal(fx.state.comments.length, source === 'live' ? 1 : 0);
  });
});

test('v2 controller only admits original human selections and preserves the exact endpoint', async () => {
  const h = deliveryHarness({ endpoint: 'draft' });
  h.hostRequest({ endpoint: 'draft', trigger: 'agent-invoked' });
  await assert.rejects(h.start, /No matching host-verified/);
  h.hostRequest();
  const admitted = await h.start();
  const verified = await h.run(admitted);
  assert.equal(verified.status, 'verified-draft', verified.blocker);
  assert.deepEqual(h.state.effects, []);
  const merge = { ...h.scope, endpoint: 'merge', mergeConsent: '--runner --merge' };
  await assert.rejects(() => h.invoke({ action: 'start', scope: merge }), /preserve the original endpoint/);
  await assert.rejects(() => h.invoke({ action: 'promote', scope: merge }), /fresh authority/);
  const fresh = { ...merge, authorityRef: 'new-human-request' };
  await assert.rejects(() => h.invoke({ action: 'promote', scope: fresh }), /No matching host-verified/);
  h.hostRequest({ endpoint: 'merge', promote: true, trigger: 'agent-invoked' });
  await assert.rejects(() => h.invoke({ action: 'promote', scope: fresh }), /No matching host-verified/);
  h.hostRequest({ endpoint: 'merge', promote: true });
  const before = [h.state.syncCalls, h.state.validateCalls, h.state.reviews.length, h.state.comments.length];
  const competing = await Promise.allSettled(Array.from({ length: 2 }, () => h.invoke({ action: 'promote', scope: fresh })));
  const promoted = competing.filter((result) => result.status === 'fulfilled' && result.value.nativeStatus === 'running');
  assert.equal(promoted.length, 1);
  assert.equal(h.runs.size, 2);
  const result = await h.run(promoted[0].value);
  assert.equal(result.status, 'merged', result.blocker);
  assert.deepEqual(h.state.effects, ['ready', 'merge']);
  assert.deepEqual([h.state.syncCalls, h.state.validateCalls, h.state.reviews.length, h.state.comments.length], before);
  assert.deepEqual(result.repairs, verified.repairs);
});

test('v2 promotion cannot rebuild an unchanged-head draft whose proof was edited', async () => {
  const h = deliveryHarness({ endpoint: 'draft' });
  h.hostRequest();
  const old = await h.run(await h.start());
  assert.equal(old.status, 'verified-draft', old.blocker);
  h.hostRequest({ endpoint: 'merge', promote: true });
  const promoted = await h.invoke({ action: 'promote', scope: { ...h.scope, authorityRef: 'fresh',
    endpoint: 'merge', mergeConsent: '--runner --merge' } });
  h.state.comments[0].body += '\nUnverified manual change';
  const next = await h.run(promoted);
  assert.match(next.blocker, /proof publication/);
  assert.deepEqual(h.state.effects, []);
  assert.equal(h.state.comments.length, 1);
  assert.equal(h.state.validateCalls, 1);
});

test('v2 delivery observes live authority and reruns the gate after ready without changing revisions', async (t) => {
  const hold = (s) => { throw new Error(s); };
  for (const [name, setup, expected, blocker, options] of [
    ['ordinary merge', () => {}, ['ready', 'merge']],
    ['already ready', () => {}, ['merge'], null, { draft: false }],
    ['ready-only', () => {}, ['ready'], null, { endpoint: 'ready' }],
    ['missing current authority before ready', (h) => { h.state.onAuthorityRead = () => hold('No current authority source'); }, [], /No current authority/],
    ['revoked after ready', (h) => { h.state.onAuthorityRead = (op) => { if (op === 'merge') h.events.push({
      type: 'user.message', data: { content: 'Stop this run', isAutopilotContinuation: false },
    }); }; }, ['ready'], /no longer verifiably current/],
    ['native stop at pre-ready', (h) => { h.state.onAuthorityRead = (op) => {
      if (op === 'ready') h.runs.values().next().value.status = 'cancelled';
    }; }, [], /stopped/],
    ['expired host consent after ready', (h) => { h.state.onAuthorityRead = (op) => {
      if (op === 'merge') h.events.splice(0, h.events.length);
    }; }, ['ready'], /No matching host-verified/],
    ['native execution attempt superseded before ready', (h) => { h.state.onAuthorityRead = (op) => {
      if (op === 'ready') h.runs.values().next().value.attempt++;
    }; }, [], /changed or stopped/],
    ['native receipt superseded after ready', (h) => { h.state.onAuthorityRead = (op) => {
      if (op === 'merge') {
        const key = [...h.entries.keys()].find((key) => key.endsWith(':native'));
        h.entries.set(key, { ...h.entries.get(key), runId: 'foreign-run' });
      }
    }; }, ['ready'], /mismatched/],
    ['late policy changed', () => {}, ['ready'], /changed trusted policy/, { afterReady: (s) => { s.mergeGate = { eligible: false, reason: 'changed trusted policy' }; } }],
    ['late discussion opened', () => {}, ['ready'], /unresolved discussion/, { afterReady: (s) => { s.mergeGate = { eligible: false, reason: 'unresolved discussion' }; } }],
    ['late trusted feedback opened', () => {}, ['ready'], /Trusted hosted feedback changed/, {
      afterReady: (s) => { s.prFeedback = [{ id: 'thread:71', author: 'bob', body: 'Verify the restart path before delivery.' }]; },
    }],
    ['late check source changed', () => {}, ['ready'], /check source changed/, { afterReady: (s) => { s.mergeGate = { eligible: false, reason: 'check source changed' }; } }],
    ['late review changed', () => {}, ['ready'], /review publication/, { afterReady: (s) => { s.reviews[0].body += '\ndrift'; } }],
    ['late proof edited', () => {}, ['ready'], /proof publication/, { afterReady: (s) => { s.comments[0].body += '\ndrift'; } }],
    ['foreign intent before ready', () => {}, [], /Foreign|External/, { initial: { autoMerge: true },
      evaluateMergeGate: (s) => s.autoMerge ? { eligible: false, reason: 'External native auto-merge intent' } : s.mergeGate }],
    ['foreign intent at ready-only readback', () => {}, ['ready'], /Foreign|External/, { endpoint: 'ready',
      afterReady: (s) => { s.autoMerge = true; } }],
  ]) await t.test(name, async () => {
    const h = deliveryHarness(options);
    h.hostRequest();
    const admission = await h.start();
    setup(h);
    const outcome = await h.run(admission);
    assert.deepEqual(h.state.effects, expected, outcome.blocker);
    if (blocker) {
      assert.equal(outcome.status, 'blocked');
      assert.match(outcome.blocker, blocker);
    } else assert.equal(outcome.status, options?.endpoint === 'ready' ? 'verified-ready' : 'merged');
  });
});

test('v2 durable intent never replays uncertain native acceptance on resume or successor', async (t) => {
  for (const [effect, override] of [
    ['ready', { afterReady: () => { throw new Error('lost ready response'); } }],
    ['merge', { squashMerge: () => { throw new Error('lost merge response'); } }],
    ['enqueue', { initial: { mergeGate: { eligible: true, queue: true } }, afterEnqueue: () => { throw new Error('lost enqueue response'); } }],
  ]) await t.test(effect, async () => {
    const h = deliveryHarness(override);
    h.hostRequest();
    const admission = await h.start();
    const first = await h.run(admission);
    assert.equal(first.status, 'blocked');
    assert.match(first.blocker, /lost .* response/);
    const expected = effect === 'ready' ? ['ready'] : ['ready', effect];
    assert.deepEqual(h.state.effects, expected);
    h.runs.get(admission.runId).status = 'error';
    const resumed = await h.invoke({ action: 'resume', repository: h.scope.repository, issue: h.scope.issue });
    const retried = await h.run(resumed);
    assert.match(retried.blocker, /Outstanding native .* intent/);
    const repaired = await h.run(await h.start());
    assert.match(repaired.blocker, /Outstanding native .* intent/);
    assert.deepEqual(h.state.effects, expected);
    assert.equal(h.state.validateCalls, 1);
    assert.deepEqual(repaired.repairs, first.repairs);
  });
});

test('#116 pending owner context cannot replay a native enqueue after a lost acknowledgement', async () => {
  const h = deliveryHarness({ ownerContext: true,
    initial: { mergeGate: { eligible: true, queue: true } },
    afterEnqueue: () => { throw new Error('lost enqueue response'); } });
  h.hostRequest();
  const admission = await h.start();
  const first = await h.run(admission);
  assert.equal(first.status, 'blocked', first.blocker);
  assert.match(first.blocker, /lost enqueue response/);
  const item = h.runs.get(admission.runId).args.repairItem.key;
  const input = ownerContext({ journal: h.journal, scope: h.scope, item, runId: admission.runId });
  assert.equal(input.receive('Verify pagination before further delivery.').disposition, 'pending');
  const held = await h.run(admission);
  assert.match(held.blocker, /Outstanding native enqueue intent/);
  assert.deepEqual(h.state.effects, ['ready', 'enqueue']);
  assert.equal(h.state.validateCalls, 1);
  assert.equal(input.status()[0].disposition, 'pending');
});

test('#116 controller intake only acknowledges the original owner and exact run/issue', async () => {
  const h = deliveryHarness({ ownerContext: true, endpoint: 'draft' });
  h.hostRequest();
  const { runId } = await h.start();
  const native = h.runs.get(runId);
  native.workflowName = workflowV2Name;
  let formCalls = 0, actorId = 17;
  h.session.capabilities = { ui: { elicitation: true } };
  h.session.ui = { async elicitation() {
    formCalls++;
    return { action: 'accept', content: { context: 'Cover the missing empty-result case.' } };
  } };
  const handle = createController({ session: h.session, journal: h.journal, workflowV2: { name: workflowV2Name },
    v2VerifyActor: async () => ({ login: 'alice', id: actorId }) });
  const args = { action: 'context', runId, issue: 42 };
  await assert.rejects(handle(args, { sessionId: 'unrelated' }), /original root session/);
  const invoke = (args) => handle(args, { sessionId: h.session.sessionId });
  assert.equal((await invoke({ ...args, issue: 43 })).status, 'not-found');
  actorId = 99;
  await assert.rejects(invoke(args), /admitted GitHub actor is not verified/);
  assert.equal(formCalls, 0);
  actorId = 17;
  const receipt = await invoke(args);
  assert.equal(receipt.receipt, 'received');
  assert.equal(receipt.disposition, 'pending');
  assert.equal((await invoke(args)).id, receipt.id);
  const status = await invoke({ ...args, action: 'context-status' });
  assert.deepEqual(status.observations.map(({ id, disposition }) => [id, disposition]), [[receipt.id, 'pending']]);
  assert.equal(h.runs.size, 1);
});

test('v2 queue follow-up reconciles read-only before allowing any mutation', async (t) => {
  for (const [name, setup, want, reason, options] of [
    ['active owned queue', () => {}, ['ready', 'enqueue'], null],
    ['new evidence blocker', (h) => { h.state.mergeGate = { eligible: false, reason: 'CI no longer green' }; },
      ['ready', 'enqueue', 'withdraw:entry-1'], /Verified withdrawal/],
    ['revoked authority after enqueue', (h) => { h.events.push({ type: 'user.message', data: { content: 'Do not merge' } }); },
      ['ready', 'enqueue', 'withdraw:entry-1'], /Verified withdrawal/],
    ['cancelled after enqueue', (h, native) => { native.status = 'cancelled'; }, ['ready', 'enqueue', 'withdraw:entry-1'], /Verified withdrawal/],
    ['foreign replacement', (h) => { h.state.entry = { ...h.state.entry, id: 'replacement' }; }, ['ready', 'enqueue'], /was replaced/],
    ['missing without a disposition', (h) => { h.state.entry = null; }, ['ready', 'enqueue'], /remains outstanding/],
    ['verified ejection', (h) => { h.state.entry = null; h.state.queueOutcome = 'ejected'; }, ['ready', 'enqueue'], /was ejected/],
    ['racing verified merge', (h) => {
      h.state.entry = null;
      h.state.queueOutcome = 'merged';
      h.state.pr = { ...h.state.pr, state: 'merged', mergeCommitSha: MERGE_SHA };
      h.state.issue = { ...h.state.issue, state: 'closed' };
    }, ['ready', 'enqueue'], null, { merged: true }],
    ['lost withdrawal response', (h) => { h.state.mergeGate = { eligible: false, reason: 'Gate changed' }; },
      ['ready', 'enqueue', 'withdraw:entry-1'], /withdrawal unverified/, {
        afterWithdraw: () => { throw new Error('lost withdrawal response'); },
      }],
  ]) await t.test(name, async () => {
    const h = deliveryHarness({ initial: { mergeGate: { eligible: true, queue: true } },
      ...(name === 'cancelled after enqueue' ? { afterEnqueue: (s) => { s.policy = 'changed while stopped'; } } : {}),
      ...options });
    h.hostRequest();
    const first = await h.start();
    const queued = await h.run(first);
    assert.equal(queued.status, 'queued', queued.blocker);
    assert.equal(queued.queueEntryId, 'entry-1');
    const before = [h.state.syncCalls, h.state.validateCalls, h.state.comments.length, h.state.reviews.length];
    setup(h, h.runs.get(first.runId));
    const followed = await h.run(await h.start());
    assert.deepEqual(h.state.effects, want, followed.blocker);
    if (reason) assert.match(followed.blocker, reason);
    else assert.equal(followed.status, options?.merged ? 'merged' : 'queued', followed.blocker);
    if (options?.afterWithdraw) {
      const noReplay = await h.run(await h.start());
      assert.match(noReplay.blocker, /Outstanding native withdraw intent/);
      assert.deepEqual(h.state.effects, want);
    }
    assert.deepEqual([h.state.syncCalls, h.state.validateCalls, h.state.comments.length, h.state.reviews.length], before);
  });
});
  const doneWriting = { done: true, blocked: false, conflict: false, summary: 'Commit complete', reason: '' };
  const fullPatch = '@@ watch @@\n+authored cadence and unchanged dispatch/coverage guards\n';
  const repairPatch = '@@ watch @@\n-resume tick\n+advance cursor once\n';
  const buildHead = (state, head = HEAD_SHA_1) => {
    state.headSha = head;
    state.commitsAhead++;
    return doneWriting;
  };

test('#241 a reload continues the validated #238 draft at Review with the original budget', async (t) => {
  for (const authorityKind of ['durable', 'renewed', 'declined', 'revoked', 'changed-scope', 'moved-base']) {
    await t.test(authorityKind, async (t) => {
      const workspace = join(process.cwd(), `.factory-recovery-${randomUUID()}`);
      mkdirSync(workspace);
      t.after(() => rmSync(workspace, { recursive: true, force: true }));
      const scope = makeScope({ issue: 232 });
      let interrupted = true;
      const fx = beginRepairScenario({ workspace, scope, initial: { prNumber: 238 },
        readPrFeedback(state) {
          if (interrupted && state.pr) throw new Error('Review evidence lookup unavailable');
          return [];
        } });
      const full = ['durable', 'moved-base'].includes(authorityKind);
      const text = 'octo/demo#232 --runner --v2 --draft';
      const events = [{ id: 'original', type: 'skill.invoked', ...(full && { timestamp: '2026-12-13T14:00:00Z' }), data: {
        trigger: 'user-invoked', name: 'factory', pluginName: 'workloom', ...(full && { arguments: text }),
      } }, ...(full ? [] : [{ id: 'original-command', type: 'user.message', timestamp: '2026-12-13T14:00:00Z',
        data: { content: `/workloom:factory ${text}` } }])];
      const forms = [];
      const { session } = fx;
      Object.assign(session, { getEvents: async () => events, capabilities: { ui: { elicitation: true } },
        ui: { async elicitation(form) {
          forms.push(form.message);
          return forms.length === 1 ? { action: 'accept', content: { decision: 'start' } } :
            authorityKind === 'declined' ? { action: 'decline' } : { action: 'accept', content: { decision: 'confirm' } };
        } } });
      const reopen = (historical = false) => {
        const journal = fx.reopenJournal();
        const authority = createV2RequestAuthority(journal, { now: () => Date.parse('2026-12-13T14:00:01Z') });
        const observer = historical ? historicalConfirmation(journal, session, 'original', text) : authority.observe;
        const controller = createController({ journal, session, v2RequestObserver: observer, v2RenewRequest: authority.renew,
          v2RealityFactory: fx.realityFactory, v2BoundedPlan: false });
        return (args) => controller(args, { sessionId: session.sessionId });
      };
      if (!full) forms.push('Historical start confirmation from the prior runner');
      const start = await reopen(!full)({ action: 'start', engine: 'v2', scope, maxIterations: 3, reviewTopology: 'separate', publishPlan: true });
      const before = await fx.run(start, (_prompt, { label }) => {
        assert.match(label, /^v2:build:/);
        return buildHead(fx.state);
      });
      assert.equal(before.status, 'blocked', before.blocker);
      assert.equal(before.pr, 238);
      const original = structuredClone(fx.runs.get(start.runId).args);
      const beforeCounts = [fx.state.validateCalls, fx.state.pushCalls, fx.state.comments.length];
      interrupted = false;
      if (authorityKind === 'revoked') events.push({ type: 'user.message', data: { content: 'Stop this run' } });
      if (authorityKind === 'moved-base') fx.state.baseSha = BASE_SHA_2;
      const call = reopen();
      if (authorityKind === 'changed-scope') {
        await assert.rejects(call({ action: 'resume', runId: start.runId, endpoint: 'merge' }), /exact native run ID/);
        assert.equal(fx.runs.size, 1);
        assert.equal(forms.length, 1);
        return;
      }
      const resume = () => call({ action: 'resume', runId: start.runId });
      const status = await call({ action: 'status', runId: start.runId });
      if (authorityKind === 'renewed') assert.equal(status.recovery, 'confirmation-required');
      const receipts = await Promise.all([resume(), resume()]);
      if (['declined', 'revoked'].includes(authorityKind)) {
        assert.ok(receipts.every(({ status }) => status === 'blocked'));
        assert.match(receipts[0].reason, /not confirmed|already requested|stopped, replaced/);
        assert.equal(forms.length, authorityKind === 'declined' ? 2 : 1);
        assert.equal(fx.runs.size, 1);
        return;
      }
      const next = receipts.find((row) => row.recovery === 'successor');
      assert.ok(next, JSON.stringify(receipts.map(({ recovery, reason }) => ({ recovery, reason }))));
      assert.equal(fx.runs.size, 2);
      assert.equal(next.recoveredFrom, start.runId);
      assert.equal((await resume()).runId, next.runId);
      assert.equal(forms.length, full ? 0 : 2);
      if (!full) assert.match(forms.at(-1), /run candidate-1.*\/issues\/232.*original draft endpoint/);
      const nextArgs = fx.runs.get(next.runId).args;
      assert.deepEqual(nextArgs.scope, original.scope);
      assert.deepEqual(nextArgs.admission.request, original.admission.request);
      assert.deepEqual(nextArgs.repairItem, { ...original.repairItem, attempt: 2, predecessor: start.runId });
      assert.equal(nextArgs.publishPlan, true);
      const out = await fx.run(next, (_prompt, { label }) => {
        assert.match(label, /^v2:review:/);
        return cleanReview();
      }, { planHandler: () => assert.fail('A validated existing draft does not need another Plan round') });
      assert.equal(out.status, 'verified-draft', out.blocker);
      assert.equal(out.pr, 238);
      assert.equal(fx.state.pushCalls, beforeCounts[1]);
      assert.equal(fx.state.comments.length, beforeCounts[2] + 1, 'Only Prove publishes a comment on resume');
      assert.equal(fx.state.validateCalls, beforeCounts[0] + Number(authorityKind === 'moved-base'));
    });
  }
});

test('#300 resumes an undispatched critique from its exact draft, never from stale or competing evidence', async (t) => {
  for (const scenario of ['current', 'moved base', 'orphan']) {
    await t.test(scenario, async () => {
      const journal = memoryJournal();
      const scope = makeScope({ issue: 300 });
      const fx = beginRepairScenario({ scope, fixtureJournal: journal, boundedPlan: 2,
        syncBase(state) {
          const moved = !state.commitsAhead && state.headSha !== state.baseSha;
          if (moved) state.headSha = state.baseSha;
          return { status: moved ? 'merged' : 'up-to-date', baseSha: state.baseSha, headSha: state.headSha, conflictFiles: [] };
        },
      });
      const start = await fx.start({ maxPlanRounds: 2 });
      const native = fx.runs.get(start.runId);
      const { key } = native.args.repairItem;
      const planKey = `${key}:plan-v3`;
      const rawClaim = journal.claim.bind(journal);
      journal.claim = (name, value) => {
        if (name === `${planKey}:panel:1:initial`) throw new DOMException('Provider disconnected', 'AbortError');
        return rawClaim(name, value);
      };
      await assert.rejects(fx.run(start, () => assert.fail('No worker beyond the Plan draft')), { name: 'AbortError' });
      const original = journal.read(`${planKey}:snapshot:1`);
      assert.ok(original);
      assert.equal(journal.read(`${planKey}:panel:1:initial`), undefined);
      journal.claim = rawClaim;
      if (scenario === 'moved base') fx.state.baseSha = BASE_SHA_2;
      if (scenario === 'orphan') rawClaim(`${planKey}:lens:1:initial:architecture`, { foreign: true });
      Object.assign(native, { status: 'halted', canResume: true, revision: 2,
        failure: { type: 'workflow_provider_disconnected', runId: native.runId } });
      const resumed = await fx.action({ action: 'resume', repository: scope.repository, issue: 300, runId: start.runId });
      assert.equal(resumed.recovery, 'resumed', resumed.reason);
      const planCalls = [];
      const result = await fx.run(resumed, (_prompt, { label }) => {
        if (label.startsWith('v2:review:')) return cleanReview();
        assert.notEqual(scenario, 'orphan', 'No writer after conflicting Plan evidence');
        assert.match(label, /^v2:build:/);
        return buildHead(fx.state);
      }, { planHandler(prompt, { label }) {
        planCalls.push(label.replace(/:try-\d+$/, ''));
        if (label.startsWith('v2:plan:')) {
          assert.equal(scenario, 'moved base', 'Do not rerun the retained planner.');
          return { plan: 'Implement the same requirements on the new base.', blocked: false, reason: '' };
        }
        if (scenario === 'current') assert.ok(prompt.includes(original.revision));
        return { verdict: 'clean', summary: 'Plan accepted' };
      } });
      if (scenario === 'orphan') {
        assert.equal(result.status, 'blocked');
        assert.match(result.blocker, /private Plan snapshot, input binding, or independent receipts/);
        assert.deepEqual(planCalls, []);
        assert.equal(fx.state.validateCalls + fx.state.pushCalls, 0);
      } else {
        assert.equal(result.status, 'verified-draft', result.blocker);
        assert.deepEqual(planCalls.filter((label) => label.startsWith('v2:plan:r')), scenario === 'current' ? [] : ['v2:plan:r2']);
        assert.equal(planCalls.filter((label) => label === 'v2:plan:consolidate').length, Number(scenario === 'moved base'));
        assert.ok(planCalls.some((label) => label.startsWith(`v2:plan-review:r${scenario === 'current' ? 1 : 2}:`)));
        assert.equal(Boolean(journal.read(`${planKey}:snapshot:2`)), scenario === 'moved base');
      }
    });
  }
});

test('#300 does not bless a commit that differs from the source worker attestation', async () => {
  const fx = beginRepairScenario({ scope: makeScope({ issue: 300 }), gitRuntime: (io) => ({
    ...io, async inspectSourceCheckout(options) {
      return { ...await io.worktreeState(options), identity: digest('original worktree') };
    },
  }) });
  const started = await fx.start();
  const result = await fx.run(started, (_prompt, { label }) => {
    assert.match(label, /^v2:build:/);
    buildHead(fx.state);
    return { ...doneWriting, sourceHead: HEAD_SHA_2 };
  });
  const { key } = fx.runs.get(started.runId).args.repairItem;
  assert.equal(result.status, 'blocked');
  assert.match(result.blocker, /worker result conflicts with the observed checkout/);
  assert.equal(fx.journal.read(`${key}:outcome:0`), undefined);
  assert.equal(fx.state.validateCalls + fx.state.pushCalls, 0);
});

test('#300 Discover reads back the exact interrupted batch publication without replay or adoption of a foreign PR', async () => {
  const journal = memoryJournal();
  const scope = makeScope({ issue: 300 });
  const item = { key: 'publication-fixture' };
  const record = { scope, repairItem: item, admission: { actor: { login: 'alice' } } };
  const native = { runId: 'publication', liveAgentCount: 0 };
  const prefix = `${item.key}:candidate-publication:${digest([HEAD_SHA_1, BASE_SHA])}`;
  const intent = { headSha: HEAD_SHA_1, baseSha: BASE_SHA };
  journal.claim(`${item.key}:batch-publication-intent`, intent);
  journal.claim(`${prefix}:intent`, intent);
  const { state, realityFactory } = makeFakeReality({ initial: { headSha: HEAD_SHA_1, publishedBranchHead: HEAD_SHA_1 } });
  const io = realityFactory(scope);
  state.issue.number = 300;
  const discover = () => verifyRecoveryEffects({ journal, record, native, reality: () => io, automatic: true });
  await assert.rejects(discover(), /candidate push or draft publication has an uncertain outcome/);
  state.pr = { ...openCandidate(), body: 'Closes #300', author: 'someone-else' };
  await assert.rejects(discover(), /original draft publication is uncertain/);
  state.pr.author = 'alice';
  const proof = digest('original proof');
  const proofKey = `${item.key}:proof-intent:v1:${state.pr.number}:${proof}`;
  const proofMarker = `<!-- workloom:v2-proof:${proof} -->`;
  const ref = { id: 1, url: `${state.pr.url}#issuecomment-1`, hash: digest('exact proof body') };
  journal.claim(proofKey, { marker: proofMarker, hash: ref.hash });
  io.findPublishedProof = async () => null;
  await assert.rejects(discover(), /proof publication has no verified readback/);
  io.findPublishedProof = async ({ number, marker, bodyHash }) => {
    assert.deepEqual([number, marker, bodyHash], [state.pr.number, proofMarker, ref.hash]);
    return ref;
  };
  io.verifyPublication = async ({ kind, number, ref: observed }) => {
    assert.deepEqual([kind, number, observed], ['proof', state.pr.number, ref]);
    return true;
  };
  const observed = await discover();
  assert.equal(journal.read(`${prefix}:outcome`), undefined, 'Discover is read-only');
  assert.equal(journal.read(`${item.key}:batch-published-pr`), undefined);
  assert.equal(journal.read(`${proofKey}:published`), undefined);
  observed.settle();
  assert.deepEqual(journal.read(`${item.key}:batch-published-pr`), { pr: state.pr.number, nodeId: state.pr.nodeId });
  assert.deepEqual(journal.read(`${prefix}:outcome`), { intent: digest(intent), pr: state.pr.number, nodeId: state.pr.nodeId });
  assert.deepEqual(journal.read(`${proofKey}:published`), ref);
  assert.equal(state.pushCalls, 0);
});

test('#241/#345 provider readiness finds exact interrupted attempts despite stale discovery and resumes once', async (t) => {
  const workspace = join(process.cwd(), `.factory-recovery-${randomUUID()}`);
  mkdirSync(workspace);
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  let launches = 0, lists = 0, forms = 0;
  const runs = new Map(), optionsByRun = new Map(), events = [], dispatched = [];
  const sessionId = 'provider-owner';
  const session = { sessionId, getEvents: async () => events, rpc: { mode: { get: async () => 'interactive' } },
    capabilities: { ui: { elicitation: true } }, ui: { async elicitation() {
      forms++;
      return { action: 'accept', content: { decision: 'start' } };
    } },
    workflow: {
      async start(_workflow, options) {
        const runId = `run-${++launches}`;
        optionsByRun.set(runId, structuredClone(options));
        const run = { runId, workflowName: workflowV2Name, status: 'running', attempt: 1, revision: 1, liveAgentCount: 0 };
        runs.set(runId, run);
        return { ...run };
      },
      async listRuns() {
        lists++;
        return { runs: [...runs.values()].filter((run) => !run.omitFromList).map((run) =>
          run.staleList ? { ...run, status: 'running', revision: run.revision - 1 } : { ...run }) };
      },
      async getRun(id) {
        const run = runs.get(id);
        if (run?.staleExactReads > 0) {
          run.staleExactReads--;
          return { ...run, status: 'running' };
        }
        return { ...run };
      },
      async getRunDetail(id) {
        const run = runs.get(id);
        if (run.transientDetailReads > 0) {
          run.transientDetailReads--;
          return { ...run, status: 'running' };
        }
        return { ...run, runId: run.foreignDetail ? 'foreign' : run.runId, terminal: { failure: run.failure } };
      },
      async resume(id, options) {
        const row = runs.get(id);
        dispatched.push(id);
        assert.deepEqual(options, { notifyOnComplete: true, logPhaseNames: false }, 'Host ceilings are not overridden');
        if (row.hostError) throw row.hostError;
        Object.assign(row, { status: 'running', attempt: 2, revision: 2 });
        if (row.lostAcknowledgment) throw new Error('Host started the exact attempt but its acknowledgement was lost');
        return { ...row };
      },
    } };
  session.rpc.workflow = { async resume({ runId, ...options }) {
    return { workflowName: workflowV2Name, run: await session.workflow.resume(runId, options) };
  } };
  const ios = new Map(), states = new Map();
  const reopen = () => {
    const journal = openJournal(workspace);
    const authority = createV2RequestAuthority(journal);
    const controller = createController({ session, journal,
      v2RequestObserver: authority.observe, v2RenewRequest: authority.renew,
      v2RealityFactory: ({ issue }) => ios.get(issue),
    });
    return { journal, controller, call: (args) => controller(args, { sessionId }) };
  };
  const initial = reopen();
  async function seed(issue, fault = {}) {
    const endpoint = issue === 206 ? 'ready' : issue === 271 ? 'merge' : 'draft';
    const scope = makeScope({ issue, endpoint, ...(endpoint === 'merge' && { mergeConsent: '--runner --merge' }) });
    const { realityFactory, state } = makeFakeReality({ initial: { issue: { number: issue, state: 'open', title: 'Original scope', body: 'Bound requirements.' } } });
    ios.set(issue, realityFactory());
    states.set(issue, state);
    const text = `octo/demo#${issue} --runner --v2 --${endpoint}`;
    const root = { trigger: 'user-invoked', name: 'factory', pluginName: 'workloom' };
    events.push({ id: `original-${issue}`, type: 'skill.invoked', ...(!fault.nativeConsent && { timestamp: new Date().toISOString() }),
      data: { ...root, ...(!fault.nativeConsent && { arguments: text }) } });
    if (fault.nativeConsent) events.push({ id: `command-${issue}`, type: 'user.message', timestamp: new Date().toISOString(),
      data: { content: `/workloom:factory ${text}` } });
    const args = { action: 'start', engine: 'v2', scope, maxIterations: 3 };
    if (fault.nativeConsent) forms++;
    const admitted = fault.nativeConsent ? await createController({ session, journal: initial.journal,
      v2RequestObserver: historicalConfirmation(initial.journal, session, `original-${issue}`, text),
      v2RealityFactory: ({ issue: number }) => ios.get(number),
    })(args, { sessionId }) : await initial.call(args);
    assert.equal(admitted.nativeStatus, 'running', admitted.reason);
    const id = admitted.runId;
    const run = runs.get(id);
    const item = optionsByRun.get(id).args.repairItem;
    initial.journal.claim(`${item.key}:completed-fixture-checkpoint`, { phase: 'Plan', spent: 2 });
    Object.assign(run, { status: 'halted', canResume: true, failure: { type: 'workflow_provider_disconnected', runId: id },
      currentPhase: { title: 'Plan review' }, ...fault });
    return id;
  }
  const first = await seed(206, { staleList: true });
  const second = await seed(257, { omitFromList: true, staleExactReads: 1, transientDetailReads: 1 });
  const nonResumable = await seed(260, { canResume: false });
  const live = await seed(261, { liveAgentCount: 1 });
  const unknown = await seed(262, { foreignDetail: true });
  const paused = await seed(263, { status: 'paused' });
  const stopped = await seed(264, { status: 'cancelled' });
  const failed = await seed(265, { failure: { type: 'workflow_limit_reached' } });
  const uncertain = await seed(266, { hostError: new Error('Resume reply lost') });
  const capacity = await seed(267, { hostError: Object.assign(new Error('Capacity unavailable'),
    { name: 'WorkflowResumeError', code: 'workflow_limits_invalid' }) });
  const effects = await seed(268);
  const revoked = await seed(269);
  events.push({ id: 'replacement', type: 'skill.invoked', data: {
    ...events.at(-1).data, arguments: 'octo/demo#269 --runner --v2 --ready',
  } });
  const confirmationRequired = await seed(270, { nativeConsent: true });
  const completedMerge = await seed(271);
  const lostAcknowledgment = await seed(272, { lostAcknowledgment: true });
  const mergeArgs = optionsByRun.get(completedMerge).args;
  const mergedState = states.get(271);
  mergedState.issue.state = 'closed';
  mergedState.pr = { ...openCandidate(), state: 'merged', isDraft: false, mergeCommitSha: MERGE_SHA };
  ios.get(271).readHistoricalBatchDelivery = async ({ issue, base, exact }) => {
    assert.equal(issue, 271);
    assert.equal(base, 'main');
    assert.deepEqual(exact, { pr: 101, nodeId: 'PR_101', headSha: HEAD_SHA_1, mergeCommitSha: MERGE_SHA });
    return exact;
  };
  deliveryLedger(initial.journal, mergeArgs.scope).reserve({ runId: completedMerge, operation: 'merge',
    authority: mergeArgs.admission.request.id, pr: 101, nodeId: 'PR_101', headSha: HEAD_SHA_1 })(
    { status: 'merged', mergeCommitSha: MERGE_SHA });
  deliveryLedger(initial.journal, optionsByRun.get(effects).args.scope).reserve({ runId: effects, nodeId: 'UNKNOWN', operation: 'ready' });
  runs.set('foreign', { runId: 'foreign', workflowName: workflowV2Name, status: 'halted', canResume: true });

  const { controller, call, journal } = reopen();
  const [auto, duplicate] = await Promise.all([controller.recoverProvider(), controller.recoverProvider(),
    call({ action: 'resume', runId: first })]);
  assert.equal(lists, 1);
  assert.deepEqual(auto, duplicate);
  const results = new Map(auto.map((row) => [row.runId, row]));
  for (const id of [paused, stopped, 'foreign']) assert.ok(!results.has(id));
  for (const [id, reason] of [[nonResumable, /not resumable/], [live, /workers are live/], [unknown, /attempt could not be verified/],
    [failed, /not attributed/], [uncertain, /reply is unverified/], [capacity, /capacity/],
    [effects, /Outstanding native ready/], [revoked, /stopped, replaced/], [confirmationRequired, /confirmation is no longer available/]]) {
    assert.match(results.get(id)?.reason ?? '', reason);
  }
  assert.equal(results.get(second).recovery, 'resumed');
  assert.equal(results.get(lostAcknowledgment).recovery, 'resumed');
  assert.equal(results.get(completedMerge).result.status, 'merged');
  assert.equal((await call({ action: 'resume', runId: completedMerge })).result.mergeCommit, MERGE_SHA);
  assert.equal(forms, 1, 'Recovery never prompts automatically');
  for (const id of [first, second]) {
    assert.equal(runs.get(id).attempt, 2);
    assert.equal(dispatched.filter((value) => value === id).length, 1);
    const { args } = optionsByRun.get(id);
    assert.equal(args.repairItem.maximum, 3);
    assert.equal(args.scope.endpoint, id === first ? 'ready' : 'draft');
    assert.deepEqual(journal.read(`${args.repairItem.key}:completed-fixture-checkpoint`), { phase: 'Plan', spent: 2 });
  }
  assert.match((await call({ action: 'status', runId: uncertain })).reason, /reply is unverified/);
  await reopen().controller.recoverProvider();
  await call({ action: 'resume', runId: uncertain });
  assert.deepEqual(dispatched.toSorted(), [first, second, uncertain, capacity, lostAcknowledgment].toSorted());
  assert.equal(launches, 15, 'Provider recovery did not start a successor');
});

  const resolvePrior = (prompt) => [...prompt.matchAll(/^- \[([a-f0-9]{16})\] architecture:/gm)].map(([, id]) => ({
    id, status: 'verified-resolved', evidence: 'Traced the affected caller and verified the resume sequence on this revision.',
  }));

  const checkpoint = {
    finding: 'Retire only after verifying the owned checkpoint.',
    invariant: 'verified-checkpoint-retirement', trigger: 'Retirement without independent verification',
    expected: 'Keep the owned checkpoint', observed: 'Checkpoint removed',
    evidence: 'The retire test observes an empty checkpoint store.',
  };
  const reportFinding = (row) => cleanReview({
    verdict: 'changes_requested', findings: [row.finding], observations: [row],
  });
  const openCandidate = (headSha = HEAD_SHA_1) => ({
    number: 101, url: `${PUBLIC_ROOT}/pull/101`, nodeId: 'PR_101', state: 'open',
    isDraft: true, headSha, baseRef: 'main', baseSha: BASE_SHA,
  });
  const decisionScenario = (t, options) => {
    const workspace = mkdtempSync(join(process.cwd(), '.factory-decision-test-'));
    t.after(() => rmSync(workspace, { recursive: true, force: true }));
    return beginRepairScenario({ workspace, ...options });
  };
  const continueRequest = (result) => ({
    action: 'continue', engine: 'v2', host: 'github.com', repository: 'octo/demo',
    issue: result.issue, requestId: result.decision.id,
  });
  const setElicitation = (fx, handler) => {
    fx.session.capabilities = { ui: { elicitation: true } };
    fx.session.ui = { elicitation: handler };
  };
  const select = (decision) => ({ action: 'accept', content: { decision } });

  function assessHostedFeedback(prompt, assess) {
    return { assessments: JSON.parse(prompt.split('\n').at(-1)).map((entry) => ({
      version: entry.version, ...assess(entry),
    })) };
  }
  const feedbackOpen = { status: 'open', evidence: 'The current candidate does not cover the reported case.' };
  const feedbackResolved = { status: 'verified-resolved', evidence: 'The regression check exercises the reported case on this checkout.' };

  test('#182 legacy checkout cleanup retains trusted feedback before validation or push', async (t) => {
    for (const mode of ['last iteration', 'restart after cleanup', 'restart before last-iteration settlement']) await t.test(mode, async (t) => {
      const maximum = mode === 'restart after cleanup' ? 2 : 1;
      let interrupted = false;
      let unavailable = false;
      const retained = { id: 'thread:50', author: 'bob', body: 'Keep the callback on restart.' };
      const fx = decisionScenario(t, { scope: makeScope({ issue: 182, endpoint: 'ready' }),
        initial: { pr: openCandidate(), headSha: HEAD_SHA_1, commitsAhead: 1, dirtyFiles: [' M watch.mjs'],
          prFeedback: [retained] },
        verifyWorktree(state) {
          if (mode === 'restart before last-iteration settlement' && state.headSha === HEAD_SHA_2 && !interrupted) {
            interrupted = true;
            throw Object.assign(new Error('Stopped after checkout cleanup'), { name: 'AbortError' });
          }
        },
        readPrFeedback(state) {
          if (mode === 'restart after cleanup' && state.headSha === HEAD_SHA_2 && !interrupted) {
            interrupted = true;
            throw Object.assign(new Error('Stopped after checkout cleanup'), { name: 'AbortError' });
          }
          if (unavailable) throw new Error('Feedback transport unavailable on resume');
          return state.prFeedback;
        },
      });
      const writes = [];
      const run = fx.seedLegacy(maximum);
      const handler = async (prompt, { label }) => {
        if (label.startsWith('v2:feedback:')) return assessHostedFeedback(prompt, ({ body }) => {
          assert.equal(body, 'Keep the callback on restart.');
          return fx.state.headSha === INPUT_SHA ? feedbackResolved : feedbackOpen;
        });
        if (!label.startsWith('v2:address:')) {
          assert.equal(writes.length, 2, 'Independent review must follow both cleanup and feedback repair.');
          return cleanReview();
        }
        assert.equal(fx.state.validateCalls, 0);
        assert.equal(fx.state.pushCalls, 0);
        writes.push(label);
        if (label.endsWith(':clean-dirty')) {
          assert.doesNotMatch(prompt, /Keep the callback on restart/);
          fx.state.dirtyFiles = [];
          return buildHead(fx.state, HEAD_SHA_2);
        }
        assert.match(label, /fix-comments$/);
        assert.match(prompt, /Keep the callback on restart/);
        return buildHead(fx.state, INPUT_SHA);
      };
      if (mode !== 'last iteration') {
        await assert.rejects(() => fx.run(run, handler), /Stopped after checkout cleanup/);
        assert.equal(fx.state.validateCalls, 0);
        assert.equal(fx.state.pushCalls, 0);
        fx.reopenJournal();
        unavailable = true;
        const held = await fx.run(run, async () => assert.fail('A failed scan must not dispatch a worker after restart.'));
        assert.equal(held.status, 'blocked', held.blocker);
        assert.match(held.blocker, /Feedback transport unavailable on resume/);
        const prefix = `v2:run:${run.runId}:pr-feedback:snapshot:101:`;
        const [snapshot] = fx.journal.keysWithPrefix(prefix);
        assert.equal(fx.journal.read(snapshot).rows[0].body, retained.body);
        assert.equal(fx.state.validateCalls + fx.state.pushCalls + fx.state.readyCalls, 0);
        fx.reopenJournal();
        unavailable = false;
      }
      const result = await fx.run(run, handler);
      assert.equal(writes[0], 'v2:address:iter-1:clean-dirty');
      assert.equal(fx.state.mergeCalls, 0);
      if (maximum === 1) {
        assert.equal(result.status, 'blocked', result.blocker);
        assert.equal(writes.length, 1);
        assert.equal(result.decision?.evidence.taskKind, 'fix-comments', result.blocker);
        assert.match(result.decision.evidence.detail, /Keep the callback on restart/);
        assert.equal(result.decision.budget.remaining, 0);
        assert.equal(fx.state.validateCalls, 0);
        assert.equal(fx.state.pushCalls, 0);
        assert.equal(fx.state.readyCalls, 0);
      } else {
        assert.equal(result.status, 'verified-ready', result.blocker);
        assert.equal(writes[1], 'v2:address:iter-2:fix-comments');
        assert.equal(fx.state.pushCalls, 1);
        assert.equal(fx.state.readyCalls, 1);
      }
    });
  });

  test('#182 a proven reopened invariant across lenses is routed to Address with the decisive check', async () => {
    const fx = beginRepairScenario({ maximum: 3, readDiff: () => ({ files: ['watch.mjs'], patch: repairPatch, truncated: false }) });
    const heads = [HEAD_SHA_1, HEAD_SHA_2, INPUT_SHA, MERGE_SHA];
    let index = 0;
    const out = await fx.run(await fx.start(), async (prompt, { label }) => {
      if (label.startsWith('v2:build:') || label.startsWith('v2:address:')) {
        if (index === 3) {
          assert.match(prompt, /Decisive checks for reopened invariants/);
          assert.match(prompt, /verified-checkpoint-retirement.*Checkpoint removed/);
          assert.ok(prompt.includes(HEAD_SHA_2));
        }
        return buildHead(fx.state, heads[index++]);
      }
      if (label.includes('panel-1:') && label.includes(':architecture:')) return reportFinding(checkpoint);
      if (label.includes('panel-2:') && label.includes(':architecture:')) {
        return cleanReview({ dispositions: resolvePrior(prompt) });
      }
      if (label.includes('panel-2:') && label.includes(':engineering:')) return reportFinding({
        ...checkpoint, finding: 'Do not write while auto-merge is queued.', invariant: 'stack-write-guard',
        trigger: 'Queued stack', expected: 'Hold writes', observed: 'Write dispatched', evidence: 'Stack fixture sees a dispatch.',
      });
      if (label.includes('panel-3:') && label.includes(':security:')) {
        return reportFinding({ ...checkpoint, finding: 'Premature checkpoint retirement recurred.' });
      }
      const dispositions = [...prompt.matchAll(/^- \[([a-f0-9]{16})\] (\w+):/gm)]
        .filter(([, , lens]) => label.includes(`:${lens}:`))
        .map(([, id]) => ({ id, status: 'verified-resolved', evidence: 'Repeated the independent reproduction on this exact revision.' }));
      return cleanReview({ dispositions });
    });
    assert.equal(out.status, 'verified-draft', out.blocker);
    assert.equal(out.decision, undefined);
    assert.equal(out.repairs.consumed, 3);
    assert.match(fx.state.reviews[2].body, /Reopened invariants/);
    assert.equal(fx.state.comments.length, 1);
  });

  test('#182 paged provisional observations remain bound to the reviewed candidate', async (t) => {
    const { journal } = localJournal(t);
    const path = 'watch.mjs';
    const real = measuredReality(() => largeFile(path, 'export const candidate = true;'), { files: [path] });
    const fx = beginRepairScenario({ modern: true, fixtureJournal: journal,
      readDiff: (_, params) => real.readDiff(params) });
    const started = await fx.start();
    let first = true;
    const result = await fx.run(started, (prompt, { label }) => {
      if (label.startsWith('v2:build:')) return buildHead(fx.state);
      if (label.startsWith('v2:address:')) return { blocked: true, reason: 'Repair is intentionally held in this scenario.' };
      const page = { contextPage: pageId(prompt), contextRanges: [], relatedSections: [] };
      if (!label.includes(':architecture:')) return cleanReview(page);
      if (first) {
        first = false;
        return { ...reportFinding(checkpoint), ...page, evidence: ['inventory'],
          contextNote: 'Check the path inventory before finalizing.' };
      }
      return cleanReview({ ...page, verdict: 'changes_requested', findings: [checkpoint.finding] });
    });
    assert.equal(result.status, 'blocked', result.blocker);
    const key = fx.runs.get(started.runId).args.repairItem.key;
    const evidence = readItemEvidence(journal, key);
    const [review] = evidence.reviews;
    const [finding] = review.outstanding;
    assert.equal(finding.behavioral.invariant, checkpoint.invariant);
    assert.equal(finding.behavioral.evidence, checkpoint.evidence);
    assert.deepEqual(finding.candidate, review.round.candidate);
    assert.equal(finding.candidate.headSha, HEAD_SHA_1);
  });

      test('#182 an Address conflict report independently shown compatible uses the remaining repair without a question', async () => {
        const fx = beginRepairScenario({ maximum: 2 });
        const out = await fx.run(await fx.start(), async (prompt, { label }) => {
          if (label.startsWith('v2:build:')) return buildHead(fx.state);
          if (label.startsWith('v2:address:batch-1:')) {
            return { done: false, blocked: true, conflict: true, reason: 'Checkpoint retention and stack safety look incompatible.' };
          }
          if (label.startsWith('v2:tradeoff:')) {
            assert.match(prompt, /Checkpoint retention and stack safety/);
            return { verdict: 'compatible', trigger: 'Stack auto-merge is queued',
              check: 'Verification stops dispatch independently of releasing the checkpoint.',
              explanation: 'A read-only retirement check need not write to the queued PR.' };
          }
          if (label.startsWith('v2:address:batch-2:')) {
            assert.match(prompt, /A read-only retirement check need not write to the queued PR/);
            return buildHead(fx.state, HEAD_SHA_2);
          }
          if (label.includes(':architecture:')) {
            return fx.state.headSha === HEAD_SHA_1 ? reportFinding(checkpoint) : cleanReview({ dispositions: resolvePrior(prompt) });
          }
          return cleanReview();
        });
        assert.equal(out.status, 'verified-draft', out.blocker);
        assert.deepEqual(out.repairs, { consumed: 2, maximum: 2, remaining: 0 });
        assert.equal(out.decision, undefined);
      });

      test('#182 the original legacy budget is carried across the verified decision successor', async (t) => {
        const scope = makeScope({ issue: 182, endpoint: 'ready' });
        const fx = decisionScenario(t, { scope });
        const finding = cleanReview({ verdict: 'changes_requested', findings: [checkpoint.finding] });
        const first = await fx.run(fx.seedLegacy(1), async (_prompt, { label }) => {
          if (label.startsWith('v2:build:')) return buildHead(fx.state);
          return label.includes(':architecture:') ? finding : cleanReview();
        });
        assert.equal(first.status, 'blocked', first.blocker);
        assert.deepEqual(first.decision.budget, { maximum: 1, consumed: 1, remaining: 0, units: 'legacy iterations' });
        assert.equal(first.decision.evidence.review.url, fx.state.reviews[0].url);
        assert.equal(fx.state.readyCalls, 0);
        fx.reopenJournal();
        setElicitation(fx, async () => select('grant-one'));
        const admission = await fx.action(continueRequest(first));
        fx.state.prFeedback = [{ id: 'review:78', author: 'bob', body: 'Check the watcher after a retry.' }];
        const writes = [];
        const out = await fx.run(admission, async (prompt, { label }) => {
          if (label.startsWith('v2:feedback:')) return assessHostedFeedback(prompt, () =>
            fx.state.headSha === HEAD_SHA_2 ? feedbackResolved : feedbackOpen);
          if (label.startsWith('v2:address:')) {
            writes.push(label);
            assert.ok(prompt.includes(checkpoint.finding));
            assert.match(prompt, /Check the watcher after a retry/);
            fx.state.prFeedback = [];
            return buildHead(fx.state, HEAD_SHA_2);
          }
          if (label.includes(':architecture:')) assert.match(prompt, /\[[a-f0-9]{16}\] architecture: Retire only after verifying/);
          return cleanReview({ dispositions: label.includes(':architecture:') ? resolvePrior(prompt) : [] });
        });
        assert.equal(out.status, 'verified-ready', out.blocker);
        assert.deepEqual(writes, ['v2:address:iter-2:fix-review']);
        assert.equal(out.iterations, 2);
        assert.equal(out.iterationMaximum, 2);
        assert.equal(fx.state.readyCalls, 1);
        assert.equal(fx.state.mergeCalls, 0);
      });

      test('#182 a legacy finding stays open when another lens tries to close it and its owner omits a disposition', async (t) => {
        const fx = decisionScenario(t, { scope: makeScope({ issue: 182, endpoint: 'ready' }) });
        const result = await fx.run(fx.seedLegacy(2), async (prompt, { label }) => {
          if (label.startsWith('v2:build:')) return buildHead(fx.state);
          if (label.startsWith('v2:address:')) return buildHead(fx.state, HEAD_SHA_2);
          if (label.startsWith('v2:review:iter-1:architecture')) {
            return cleanReview({ verdict: 'changes_requested', findings: [checkpoint.finding] });
          }
          return cleanReview({ dispositions: label.startsWith('v2:review:iter-2:engineering') ? resolvePrior(prompt) : [] });
        });
        assert.equal(result.status, 'blocked', result.blocker);
        assert.ok(result.decision.evidence.detail.includes(checkpoint.finding));
        assert.match(fx.state.reviews.at(-1).body, /Blocking Findings/);
        assert.equal(fx.state.comments.length, 0);
        assert.equal(fx.state.readyCalls, 0);
      });

      test('#182 a verified answer cannot be applied after drift at native successor startup', async (t) => {
        const fx = decisionScenario(t, { scope: makeScope({ issue: 182, endpoint: 'ready' }) });
        const first = await fx.run(await fx.start(), async (_prompt, { label }) => {
          if (label.startsWith('v2:build:')) return buildHead(fx.state);
          if (label.startsWith('v2:address:')) return buildHead(fx.state, HEAD_SHA_2);
          return label.includes(':architecture:') ? reportFinding(checkpoint) : cleanReview();
        });
        setElicitation(fx, async () => select('grant-one'));
        const admitted = await fx.action(continueRequest(first));
        fx.state.baseSha = BASE_SHA_2;
        const { pushCalls, syncCalls, validateCalls } = fx.state;
        const result = await fx.run(admitted, async () => assert.fail('Changed candidate must not run a worker.'));
        assert.equal(result.status, 'blocked');
        assert.match(result.blocker, /Decision is stale|no longer matches/);
        assert.equal(fx.state.readyCalls, 0);
        assert.deepEqual([fx.state.pushCalls, fx.state.syncCalls, fx.state.validateCalls], [pushCalls, syncCalls, validateCalls]);
        assert.equal((await fx.start()).runId, admitted.runId, 'ordinary start must not bypass reconciliation');
      });

        test('#182 an uncertain successor push cannot be replayed by start or resume', async (t) => {
          const fx = decisionScenario(t, {
            scope: makeScope({ issue: 182, endpoint: 'ready' }),
            beforePush(state) {
              if (state.headSha === INPUT_SHA) {
                state.publishedBranchHead = INPUT_SHA;
                throw Object.assign(new Error('Lost publication acknowledgement'), { name: 'AbortError' });
              }
            },
          });
          const first = await fx.run(await fx.start(), async (_prompt, { label }) => {
            if (label.startsWith('v2:build:')) return buildHead(fx.state);
            if (label.startsWith('v2:address:')) return buildHead(fx.state, HEAD_SHA_2);
            return label.includes(':architecture:') ? reportFinding(checkpoint) : cleanReview();
          });
          setElicitation(fx, async () => select('grant-one'));
          const admitted = await fx.action(continueRequest(first));
          await assert.rejects(() => fx.run(admitted, async (_prompt, { label }) => {
            if (label.startsWith('v2:address:')) return buildHead(fx.state, INPUT_SHA);
            return cleanReview();
          }), { name: 'AbortError' });
          const native = fx.runs.get(admitted.runId);
          native.status = 'error';
          const pushes = fx.state.pushCalls;
          fx.reopenJournal();
          await fx.action({ action: 'resume', repository: 'octo/demo', issue: first.issue });
          const result = await fx.run(admitted, async () => assert.fail('Do not use a worker after an uncertain push.'));
          assert.equal(result.status, 'blocked');
          assert.match(result.blocker, /publication attempt is uncertain/);
          assert.equal(fx.state.pushCalls, pushes);
          assert.equal(fx.state.readyCalls, 0);
          assert.equal((await fx.start()).runId, admitted.runId);
          assert.equal(fx.runs.size, 2);
        });

  test('#182 reviewed exhaustion reopens across restart, accepts only native input and reserves one successor', async (t) => {
    const fx = decisionScenario(t, { scope: makeScope({ issue: 182, endpoint: 'ready' }) });
    const admitted = await fx.start();
    const out = await fx.run(admitted, async (_prompt, { label }) => {
      if (label.startsWith('v2:build:')) return buildHead(fx.state);
      if (label.startsWith('v2:address:')) return buildHead(fx.state, HEAD_SHA_2);
      return label.includes(':architecture:') ? reportFinding(checkpoint) : cleanReview();
    });
    assert.equal(out.status, 'blocked');
    assert.equal(out.decision.state, 'unavailable');
    assert.equal(out.decision.evidence.phase, 'Review');
    assert.equal(out.decision.evidence.review.url, fx.state.reviews.at(-1).url);
    assert.equal(out.decision.candidate.pr.headSha, HEAD_SHA_2);
    assert.deepEqual(out.decision.budget, { maximum: 1, consumed: 1, remaining: 0, units: 'corrective source batches' });
    assert.equal(fx.state.comments.length, 0);
    assert.equal(fx.state.readyCalls, 0);
    assert.equal(fx.state.mergeCalls, 0);
    const request = continueRequest(out);
    assert.match(out.report, /Trusted native developer input is unavailable/);
    assert.ok(out.report.includes(JSON.stringify(request)));
    fx.reopenJournal();
    assert.equal((await fx.start({ maxIterations: 10 })).runId, admitted.runId);
    assert.equal((await fx.action({ ...request, action: 'resume', requestId: undefined })).runId, admitted.runId);
    await assert.rejects(() => fx.action({ ...request, answer: 'grant-one', actor: 'alice', authorityRef: 'turn:1' }), /never an answer/);
    await assert.rejects(() => fx.action(request, { sessionId: 'foreign-parent' }), /not owned/);
    await assert.rejects(() => fx.action({ ...request, requestId: '0'.repeat(64) }), /mismatched/);
    let prompts = 0;
    setElicitation(fx, async () => { prompts++; return { action: 'cancel' }; });
    assert.equal((await fx.action(request)).decision.state, 'cancelled');
    let respond;
    const answer = new Promise((resolve) => { respond = resolve; });
    let shown;
    const showing = new Promise((resolve) => { shown = resolve; });
    setElicitation(fx, async ({ message, requestedSchema }) => {
      prompts++;
      assert.ok(message.includes(HEAD_SHA_2) && message.includes(out.decision.evidence.review.url));
      assert.deepEqual(requestedSchema.properties.decision.oneOf.map(({ const: id }) => id), ['grant-one', 'hold']);
      shown();
      return answer;
    });
    const first = fx.action(request);
    await showing;
    assert.equal((await fx.action(request)).runId, admitted.runId);
    respond(select('grant-one'));
    const successor = await first;
    assert.equal(prompts, 2);
    assert.equal(fx.runs.size, 2);
    assert.equal(fx.runs.get(successor.runId).args.repairItem.maximum, 2);
    fx.reopenJournal();
    await assert.rejects(() => fx.action(request), /already continued/);
    const ready = await fx.run(successor, async (prompt, { label }) => {
      if (label.startsWith('v2:address:')) return buildHead(fx.state, INPUT_SHA);
      return cleanReview({ dispositions: label.includes(':architecture:') ? resolvePrior(prompt) : [] });
    });
    assert.equal(ready.status, 'verified-ready', ready.blocker);
    assert.equal(ready.pr, out.pr);
    assert.equal(ready.repairs.consumed, 2);
    assert.equal(fx.state.validateCalls, 3);
    assert.equal(fx.state.reviews.length, 3);
    assert.equal(fx.state.comments.length, 1);
    assert.equal(fx.state.readyCalls, 1);
    assert.equal(fx.state.mergeCalls, 0);
  });

  test('#182 the decision successor checks hosted feedback before repair, proof and readiness', async (t) => {
    for (const mode of ['incomplete scan', 'unresolved thread', 'unchanged handled thread', 'late review', 'edit during assessment']) await t.test(mode, async (t) => {
      const reads = [];
      let continued = false;
      let verifiedRepair = false;
      let interrupted = false;
      const fx = decisionScenario(t, {
        scope: makeScope({ issue: 182, endpoint: 'ready' }),
        readPrFeedback(state, params) {
          if (!continued) return [];
          assert.equal(params.pr, 101);
          reads.push(params.headSha);
          if (mode === 'incomplete scan') throw new Error('Review threads unavailable');
          if (mode === 'unchanged handled thread' && verifiedRepair && !interrupted) {
            interrupted = true;
            throw Object.assign(new Error('Stopped after retaining independent feedback assessments'), { name: 'AbortError' });
          }
          return state.prFeedback;
        },
        inspectCi(state) {
          if (mode === 'late review') state.prFeedback.push({ id: 'review:90', author: 'bob', body: 'Check the manual recovery path.' });
          return { status: 'passed', failedChecks: [] };
        },
      });
      const first = await fx.run(await fx.start(), async (_prompt, { label }) => {
        if (label.startsWith('v2:build:')) return buildHead(fx.state);
        if (label.startsWith('v2:address:')) return buildHead(fx.state, HEAD_SHA_2);
        return label.includes(':architecture:') ? reportFinding(checkpoint) : cleanReview();
      });
      setElicitation(fx, async () => select('grant-one'));
      const admitted = await fx.action(continueRequest(first));
      fx.reopenJournal();
      continued = true;
      fx.state.prFeedback = [
        { id: 'thread:89', author: 'bob', body: 'Cover recovery on restart.' },
        { id: 'review:88', author: 'bob', state: 'COMMENTED', body: 'LGTM' },
      ];
      const handler = async (prompt, { label }) => {
        assert.notEqual(mode, 'incomplete scan', 'An unverifiable scan must hold before any worker dispatch.');
        if (label.startsWith('v2:feedback:')) return assessHostedFeedback(prompt, ({ body }) => {
          assert.ok(!interrupted, 'Restart should reuse the assessments for identical evidence on the same candidate.');
          if (body === 'LGTM') return { status: 'not-actionable', evidence: 'An acknowledgement with no requested change.' };
          if (body === 'Cover recovery on restart.' && fx.state.headSha === INPUT_SHA && mode !== 'unresolved thread') {
            assert.equal(fx.state.reviews.length, 3, 'A verified repair must still pass the independent panel.');
            verifiedRepair = true;
            if (mode === 'edit during assessment') fx.state.prFeedback[0].body += ' Also check the manual recovery path.';
            return feedbackResolved;
          }
          return feedbackOpen;
        });
        if (label.startsWith('v2:address:')) {
          assert.match(label, /fix-comments$/);
          assert.match(prompt, /Cover recovery on restart/);
          assert.doesNotMatch(prompt, /LGTM/);
          assert.equal(fx.state.pushCalls, 2, 'Feedback must be read before pushing past the commented head.');
          return buildHead(fx.state, INPUT_SHA);
        }
        return cleanReview({ dispositions: label.includes(':architecture:') ? resolvePrior(prompt) : [] });
      };
      if (mode === 'unchanged handled thread') {
        await assert.rejects(() => fx.run(admitted, handler), /Stopped after retaining independent feedback assessments/);
        assert.equal(fx.state.comments.length, 0);
        assert.equal(fx.state.readyCalls, 0);
        fx.reopenJournal();
      }
      const result = await fx.run(admitted, handler);
      assert.equal(result.status, mode === 'unchanged handled thread' ? 'verified-ready' : 'blocked', result.blocker);
      assert.equal(reads[0], HEAD_SHA_2);
      assert.equal(fx.state.readyCalls, mode === 'unchanged handled thread' ? 1 : 0);
      assert.equal(fx.state.mergeCalls, 0);
      if (mode === 'incomplete scan') {
        assert.match(result.blocker, /Could not verify current PR feedback.*Review threads unavailable/);
        assert.equal(fx.state.pushCalls, 2);
      } else if (mode !== 'unchanged handled thread') {
        assert.equal(reads.at(-1), INPUT_SHA);
        assert.match(result.decision.evidence.detail, mode === 'unresolved thread' ? /Cover recovery on restart/ : /check the manual recovery path/i);
        assert.equal(result.decision.budget.remaining, 0);
        assert.equal(fx.state.pushCalls, 3);
      }
      assert.equal(fx.state.comments.length, ['late review', 'unchanged handled thread'].includes(mode) ? 1 : 0);
    });
  });

  test('#182 unresolved assessment or oversized feedback holds before corrective writes', async (t) => {
    for (const [mode, body] of [['no disposition', 'Guard against empty input.'], ['oversized', 'x'.repeat(50_000)]]) {
      await t.test(mode, async (t) => {
        const fx = decisionScenario(t, { scope: makeScope({ issue: 182, endpoint: 'ready' }),
          initial: { pr: openCandidate(), headSha: HEAD_SHA_1, commitsAhead: 1,
            prFeedback: [{ id: 'review:92', author: 'bob', state: 'CHANGES_REQUESTED', body }] },
          readPrFeedback: (state) => ({ entries: state.prFeedback, complete: state.prFeedback.length > 0 }),
        });

        const run = fx.seedLegacy(2);
        let workers = 0;
        const handler = async (_prompt, { label }) => {
          workers++;
          assert.match(label, /^v2:feedback:/);
          return { assessments: [] };
        };
        const result = await fx.run(run, handler);
        assert.equal(result.status, 'blocked', result.blocker);
        assert.match(result.blocker, mode === 'no disposition' ? /assessment was incomplete/ : /exceeds the assessment bound/);
        assert.equal(workers, mode === 'no disposition' ? 1 : 0);
        if (mode === 'oversized') {
          fx.reopenJournal();
          fx.state.prFeedback = [];
          const restarted = await fx.run(run, handler);
          assert.match(restarted.blocker, /exceeds the assessment bound/);
          assert.equal(workers, 0);
        }
        assert.equal(fx.state.validateCalls, 0);
        assert.equal(fx.state.pushCalls, 0);
        assert.equal(fx.state.readyCalls, 0);
      });
    }
  });

  const planSections = [
    { id: 'scope', invariants: ['accepted-scope'], inputs: ['scope.md'] },
    { id: 'approach', invariants: ['compatibility'], inputs: ['design.md'] },
    { id: 'checks', invariants: ['validation-evidence'], inputs: ['src/index.mjs'] },
    { id: 'other', invariants: ['unrelated-format'], inputs: ['unrelated.md'] },
  ];
  const planDraft = (checks = 'Test normal input.', extra = {}) => ({
    plan: `## [scope] Scope\nKeep scope.\n\n## [approach] Approach\nKeep approach.\n\n## [checks] Checks\n${checks}\n\n## [other] Other\nUNRELATED_PRIVATE_PLAN_TEXT`,
    blocked: false, sections: planSections, ...extra,
  });
  const openIds = (prompt) => [...prompt.matchAll(/^- \[([a-f0-9]{16})\] (\w+):/gm)].map(([, id, lens]) => ({ id, lens }));
  const planFinding = (extra = {}) => ({ severity: 'P1', kind: 'revision', section: 'checks', cause: 'Validation evidence',
    requirement: 'Validate empty input', source: 'Issue acceptance / validation', impact: 'Empty input can bypass validation.',
    evidence: 'PRIVATE_FINDING_PROSE: the proposed checks omit the empty input case.', action: 'Add the empty-input regression.', ...extra });
  const disposition = (id) => ({ id, status: 'verified-resolved', evidence: 'Independently checked the revised path and its negative case.' });
  const localJournal = (t) => {
    const root = mkdtempSync(join(process.cwd(), '.factory-204-tests-'));
    t.after(() => rmSync(root, { force: true, recursive: true }));
    return { root, journal: openJournal(join(root, 'session')) };
  };

  const compactLenses = ['architecture', 'engineering', 'security'];
  const compactFeedback = (extra = {}) => planFinding({ lenses: ['engineering'], ...extra });
  const compactCandidateReview = () => cleanReview({ lensCoverage: compactLenses, contextRanges: [] });
  const compactStart = (fx, options = {}) => fx.start({ reviewTopology: 'consolidated', ...options });
  const contextPageId = (prompt) => /Context page: ([a-f0-9]{64})/.exec(prompt)?.[1];

  test('#265 two Plan reviews feed one durable consolidation before Build', async (t) => {
    const { journal } = localJournal(t);
    const fx = beginRepairScenario({ fixtureJournal: journal, boundedPlan: 2 });
    const admission = await compactStart(fx);
    const native = fx.runs.get(admission.runId);
    assert.equal(native.args.maxPlanRounds, 2);
    assert.equal(native.args.planHandoffProtocol, 2);
    const trace = [];
    const stopBeforeTest = Object.assign(new Error('Interrupted before Test'), { name: 'AbortError' });
    await assert.rejects(fx.run(admission, (prompt, { label }) => {
      assert.match(label, /^v2:build:/);
      trace.push('Build');
      assert.match(prompt, /Final brief: cover both empty and trailing input/);
      assert.match(prompt, /Cover trailing input safely/);
      assert.doesNotMatch(prompt, /## Accepted plan/);
      return buildHead(fx.state);
    }, { fixtureDelivery: true, afterContext(ctx) {
      const phase = ctx.phase;
      ctx.phase = (...args) => { if (args[0] === 'Test') throw stopBeforeTest; phase(...args); };
    }, planHandler(prompt, { label }) {
      if (label.startsWith('v2:plan:consolidate')) {
        trace.push('Consolidate');
        assert.match(prompt, /Validate empty input/);
        assert.match(prompt, /Cover trailing input safely/);
        return { plan: 'Final brief: cover both empty and trailing input.', blocked: false, reason: '' };
      }
      const round = Number(/:r(\d+)/.exec(label)[1]);
      if (label.startsWith('v2:plan:')) {
        trace.push(`Draft ${round}`);
        assert.match(prompt, /Build owns file-by-file implementation details/);
        return planDraft(round === 1 ? 'Test normal input.' : 'Test empty input.');
      }
      trace.push(`Review ${round}`);
      assert.match(prompt, round === 1 ? /Review mode: full/ : /Review mode: delta/);
      return { verdict: 'changes_requested', findings: [compactFeedback(round === 2 ? {
        requirement: 'Cover trailing input safely', cause: 'Trailing input coverage',
        evidence: 'A trailing-input check is missing.', action: 'Cover trailing input safely.',
      } : {})] };
    } }), stopBeforeTest);
    assert.deepEqual(trace, ['Draft 1', 'Review 1', 'Draft 2', 'Review 2', 'Consolidate', 'Build']);
    native.status = 'cancelled';
    const restored = await fx.run(await compactStart(fx), (prompt, { label }) => {
      assert.match(label, /^v2:review:/);
      assert.match(prompt, /Cover trailing input safely/);
      return compactCandidateReview();
    }, { fixtureDelivery: true, planHandler() { assert.fail('Do not replay Plan or consolidation after Build'); } });
    assert.equal(restored.status, 'verified-draft', restored.blocker);
    assert.equal(restored.planHandoff.reason, 'consolidation');
    assert.equal(restored.planProgress.logicalReviews, 2);
    assert.equal(restored.planProgress.reviewLaunches, 2);
  });

  test('#265 first review can accept early, or hold for a verified prerequisite', async (t) => {
    for (const blocked of [false, true]) await t.test(blocked ? 'prerequisite' : 'early acceptance', async () => {
      const fx = beginRepairScenario({ boundedPlan: 2 });
      let drafts = 0, reviews = 0, builds = 0;
      const result = await fx.run(await compactStart(fx), (_prompt, { label }) => {
        if (label.startsWith('v2:build:')) { builds++; return buildHead(fx.state); }
        return compactCandidateReview();
      }, { fixtureDelivery: true, planHandler(_prompt, { label }) {
        assert.doesNotMatch(label, /^v2:plan:consolidate|:r2:/);
        if (label.startsWith('v2:plan:')) { drafts++; return planDraft(); }
        reviews++;
        return blocked ? { verdict: 'blocked', findings: [compactFeedback({
          kind: 'external', owner: 'Dependency maintainer', requirement: 'Verify the required dependency is available',
          evidence: 'The required upstream input is unavailable.', action: 'Make the required upstream input available.',
        })] } : { verdict: 'clean' };
      } });
      assert.equal(result.status, blocked ? 'blocked' : 'verified-draft', result.blocker);
      assert.equal(result.planHold?.kind, blocked ? 'external' : undefined);
      assert.equal(result.planHandoff, undefined);
      assert.deepEqual([drafts, reviews, builds], [1, 1, Number(!blocked)]);
    });
  });

  test('#265 semantic repeats stop without another reviewer or fabricated coverage', async () => {
    const fx = beginRepairScenario({ boundedPlan: 2,
      readPlanContext(_state, { revision, path, start = 1, end = 3 }) {
        return { revision, path, start, end: Math.min(end, 3), totalLines: 3, blobHash: digest(path), text: 'pinned evidence' };
      },
    });
    let launches = 0;
    const result = await fx.run(await compactStart(fx, { maxPlanRounds: 1 }), (prompt, { label }) => {
      if (label.startsWith('v2:build:')) {
        assert.match(prompt, /repeated pinned evidence requests without adding coverage/);
        return buildHead(fx.state);
      }
      return compactCandidateReview();
    }, { fixtureDelivery: true, planHandler(prompt, { label }) {
      if (label.startsWith('v2:plan:consolidate')) {
        assert.match(prompt, /"complete":false/);
        return { plan: 'Verify the open coverage gap in Build.', blocked: false, reason: '' };
      }
      if (label.startsWith('v2:plan:')) return planDraft();
      launches++;
      if (launches === 1) return null;
      return { verdict: 'clean', contextRanges: [launches === 2 ? { path: 'scope.md' }
        : { path: 'scope.md', start: 2, end: 5 }], contextPage: contextPageId(prompt), contextNote: 'Read the same pinned evidence.' };
    } });
    assert.equal(result.status, 'verified-draft', result.blocker);
    assert.equal(launches, 3);
    assert.equal(result.planProgress.reviewLaunches, 3, 'The returned-null retry is charged');
    assert.equal(result.planHandoff.reason, 'consolidation');
  });

  test('#265 charges a rejected context launch and both split pages within one review', async () => {
    const fx = beginRepairScenario({ boundedPlan: 2,
      readPlanContext(_state, { revision, path }) {
        return { revision, path, start: 1, end: 1, totalLines: 1, blobHash: digest(path), text: `Evidence for ${path}` };
      },
    });
    let launches = 0;
    const result = await fx.run(await compactStart(fx), (_prompt, { label }) => label.startsWith('v2:build:')
      ? buildHead(fx.state) : compactCandidateReview(), { fixtureDelivery: true, planHandler(prompt, { label }) {
      if (label.startsWith('v2:plan:')) {
        assert.match(label, /^v2:plan:r1:/);
        return planDraft();
      }
      launches++;
      if (launches === 1) return { verdict: 'clean', contextRanges: [{ path: 'scope.md' }, { path: 'design.md' }] };
      if (launches === 2) {
        assert.match(prompt, /Evidence for scope\.md/);
        assert.match(prompt, /Evidence for design\.md/);
        throw Object.assign(new Error('Test transport capacity'), { code: 'context_length_exceeded' });
      }
      if (launches === 3) {
        assert.match(prompt, /More requested evidence is pending/);
        assert.match(prompt, /Evidence for scope\.md/);
        return { verdict: 'clean', contextPage: contextPageId(prompt), contextNote: 'Compared the first page.' };
      }
      assert.match(prompt, /Evidence for design\.md/);
      assert.match(prompt, /Compared the first page/);
      return { verdict: 'clean', contextPage: contextPageId(prompt) };
    } });
    assert.equal(result.status, 'verified-draft', result.blocker);
    assert.equal(launches, 4);
    assert.equal(result.planProgress.logicalReviews, 1);
    assert.equal(result.planProgress.reviewLaunches, 4);
    assert.equal(result.planHandoff, undefined);
  });

  test('#265 one launch budget survives interrupted Plan review across passes', async (t) => {
    const { journal } = localJournal(t);
    const fx = beginRepairScenario({ fixtureJournal: journal, boundedPlan: 2,
      readPlanContext(_state, { revision, path }) {
        return { revision, path, start: 1, end: 1, totalLines: 1, blobHash: digest(path), text: 'verified line' };
      },
    });
    const first = await compactStart(fx);
    const native = fx.runs.get(first.runId);
    const key = `${native.args.repairItem.key}:plan-v3`;
    const interruption = Object.assign(new Error('Worker outcome unknown'), { name: 'AbortError' });
    const calls = [];
    const planHandler = (prompt, { label }) => {
      if (label.startsWith('v2:plan:consolidate')) {
        assert.match(prompt, /launch budget is exhausted/);
        return { plan: 'Retain the incomplete coverage for Build.', blocked: false, reason: '' };
      }
      if (label.startsWith('v2:plan:')) return planDraft(label.includes(':r1:') ? 'Test input.' : 'Test edge input.');
      calls.push(label);
      assert.equal(journal.keysWithPrefix(`${key}:review-launch:`).length, calls.length);
      if (calls.length === 7) throw interruption;
      return { verdict: 'clean', contextRanges: [{ path: `source-${calls.length}.md` }],
        contextPage: contextPageId(prompt), contextNote: 'Read the displayed evidence.' };
    };
    await assert.rejects(fx.run(first, () => assert.fail('Build is not due'), { fixtureDelivery: true, planHandler }), interruption);
    native.status = 'cancelled';
    const next = await compactStart(fx);
    const result = await fx.run(next, (prompt, { label }) => {
      if (label.startsWith('v2:build:')) {
        assert.match(prompt, /Incomplete Plan review coverage/);
        assert.match(prompt, /launch budget is exhausted/);
        return buildHead(fx.state);
      }
      return compactCandidateReview();
    }, { fixtureDelivery: true, planHandler });
    assert.equal(result.status, 'verified-draft', result.blocker);
    assert.equal(calls.length, 8);
    assert.equal(calls.filter((label) => label.includes(':r1:')).length, 7);
    assert.equal(calls.filter((label) => label.includes(':r2:')).length, 1);
    assert.equal(journal.keysWithPrefix(`${key}:review-launch:`).length, 8);
    assert.equal(result.planProgress.logicalReviews, 2);
    assert.equal(result.planProgress.reviewLaunches, 8);
    assert.match(result.planProgress.reviewStop, /launch budget is exhausted/);
  });

  test('#243 malformed follow-up dispositions keep usable Plan edits and recover to early acceptance', async (t) => {
    const { journal } = localJournal(t);
    const fx = beginRepairScenario({ fixtureJournal: journal, boundedPlan: true });
    const trace = [];
    const lenses = ['architecture', 'engineering', 'security'];
    const admission = await fx.start({ reviewTopology: 'consolidated' });
    const native = fx.runs.get(admission.runId);
    assert.equal(native.args.maxPlanRounds, 5);
    const result = await fx.run(admission, async (prompt, { label }) => {
      if (label.startsWith('v2:build:')) {
        assert.match(prompt, /## Accepted plan/);
        trace.push('Build');
        return buildHead(fx.state);
      }
      return cleanReview({ lensCoverage: lenses, contextRanges: [] });
    }, { fixtureDelivery: true, planHandler(prompt, { label }) {
      const round = Number(/:r(\d+)/.exec(label)[1]);
      const ids = openIds(prompt);
      if (label.startsWith('v2:plan:')) {
        trace.push(`Plan ${round}`);
        if (round === 1) return planDraft(undefined, { paths: ['src/index.mjs', 'src/cli.mjs'] });
        if (round === 2) return planDraft('Test the primary entry point.', { paths: ['src/cli.mjs', 'src/index.mjs'], responses: [
          { id: ids[0].id, kind: 'revision', section: 'checks', evidence: 'Test the primary entry point.' },
        ] });
        assert.match(prompt, new RegExp(`${ids[0].id}: Missing, malformed, or duplicate disposition`));
        return planDraft('Test both entry points.', { paths: ['src/index.mjs', 'src/cli.mjs'], responses: [
          { id: ids[0].id, kind: 'revision', section: 'checks', evidence: 'Test both entry points.' },
        ] });
      }
      if (round === 1) {
        assert.match(prompt, /Review mode: full/);
        assert.match(label, /:@consolidated:/);
        return { verdict: 'changes_requested', findings: [planFinding({ lenses: ['engineering'] }),
          planFinding({ lenses: ['engineering'], action: 'Cover the secondary implementation path.' })] };
      }
      assert.match(prompt, /Review mode: delta/);
      assert.doesNotMatch(prompt, /UNRELATED_PRIVATE_PLAN_TEXT/);
      return { verdict: 'clean', dispositions: ids.map(({ id }) => disposition(id)) };
    } });
    assert.deepEqual(trace, ['Plan 1', 'Plan 2', 'Plan 3', 'Build']);
    assert.equal(result.status, 'verified-draft', result.blocker);
    assert.equal(result.planHandoff, undefined);
    assert.deepEqual(result.planProgress.open, []);
  });

  test('#243 five iterations with ordinary disagreement authorize Build once, not approval or delivery', async (t) => {
    const { journal } = localJournal(t);
    const fx = beginRepairScenario({ fixtureJournal: journal, boundedPlan: true });
    const admission = await fx.start();
    const native = fx.runs.get(admission.runId);
    const halt = Object.assign(new Error('Interrupted before Test'), { name: 'AbortError' });
    let drafts = 0, reviews = 0, builds = 0;
    await assert.rejects(() => fx.run(admission, (prompt, { label }) => {
      assert.match(label, /^v2:build:/);
      assert.match(prompt, /ended Plan after 5 iterations without independent Plan approval/);
      assert.match(prompt, /PRIVATE_FINDING_PROSE/);
      assert.doesNotMatch(prompt, /## Accepted plan/);
      builds++;
      return buildHead(fx.state);
    }, { afterContext(ctx) { ctx.phase = (phase) => { if (phase === 'Test') throw halt; }; },
      planHandler(prompt, { label }) {
        if (label.startsWith('v2:plan:')) {
          drafts++;
          if (drafts > 2) assert.match(prompt, /draft is unchanged/);
          return planDraft();
        }
        reviews++;
        return label.includes(':architecture:') ? { verdict: 'changes_requested', findings: [planFinding()] } : { verdict: 'clean' };
      } }), halt);
    assert.equal(drafts, 5);
    assert.equal(reviews, 3, 'Only the first draft was reviewed; unused iterations did not rerun the full panel');
    assert.equal(builds, 1);
    native.status = 'cancelled';
    const resumed = await fx.run(await fx.start(), (prompt, { label }) => {
      assert.match(label, /^v2:review:/);
      assert.match(prompt, /PRIVATE_FINDING_PROSE/);
      return label.includes(':architecture:') ? { __failed: true } : cleanReview();
    }, { planHandler: () => assert.fail('Do not replan a recovered Build') });
    assert.equal(resumed.status, 'blocked', resumed.blocker);
    assert.equal(resumed.planHold, undefined);
    assert.deepEqual(resumed.planHandoff, { reason: 'iteration-limit', iterations: 5, round: 1, open: resumed.planProgress.open });
    assert.equal(resumed.planHandoff.open.length, 1);
    assert.equal(fx.state.readyCalls, 0);
    assert.equal(fx.state.mergeCalls, 0);
    assert.doesNotMatch(JSON.stringify(resumed), /PRIVATE_FINDING_PROSE/);
  });

  test('#243 an actual Plan prerequisite or unusable plan cannot dispatch Build', async (t) => {
    for (const mode of ['external', 'no usable Plan']) await t.test(mode, async (t) => {
      const { journal } = localJournal(t);
      const fx = beginRepairScenario({ fixtureJournal: journal, boundedPlan: true });
      const result = await fx.run(await fx.start(), () => assert.fail('Build cannot run'), { planHandler(_prompt, { label }) {
        if (label.startsWith('v2:plan:')) return mode === 'external' ? planDraft() : planDraft(undefined, { plan: ' ' });
        assert.equal(mode, 'external');
        return label.includes(':architecture:') ? { verdict: 'blocked', findings: [planFinding({
          kind: 'external', owner: 'Dependency maintainer', requirement: 'Verify the required dependency is available',
          evidence: 'The required upstream input is unavailable.', action: 'Make the required upstream input available.',
        })] } : { verdict: 'clean' };
      } });
      assert.equal(result.status, 'blocked');
      assert.equal(result.planHold.kind, mode === 'external' ? 'external' : 'invalid');
      assert.equal(result.planHandoff, undefined);
      if (mode !== 'external') assert.match(result.blocker, /No usable Plan/);
    });
  });

  test('#250 a usable draft reaches review on its first round without valid planner metadata', async (t) => {
    const drafts = {
      omitted: { paths: undefined, prerequisites: undefined, sections: undefined },
      malformed: {
        paths: ['src/index.mjs', '../outside.mjs'], sections: [null, false, 42, {}],
        prerequisites: [null, { path: 'fabricated-prerequisite.md', disposition: 'required', evidence: 'not discovered' }],
      },
    };
    for (const [mode, hints] of Object.entries(drafts)) await t.test(mode, async (t) => {
      const { journal } = localJournal(t);
      const fx = beginRepairScenario({ fixtureJournal: journal, boundedPlan: true,
        discoverPlanInputs(_state, { revision, endpoint }) {
          return { revision, endpoint, tree: revision, complete: true, scope: 'repository tree',
            inventoryHash: digest('verified discovery'),
            blobs: [{ path: 'AGENTS.md', kind: 'policy', oid: BASE_SHA, appliesToEndpoint: true }] };
        },
      });
      let draftsSent = 0, reviews = 0;
      const lenses = ['architecture', 'engineering', 'security'];
      const start = await fx.start({ reviewTopology: 'consolidated' });
      const result = await fx.run(start, (_prompt, { label }) => {
        if (label.startsWith('v2:build:')) return buildHead(fx.state);
        return cleanReview({ lensCoverage: lenses, contextRanges: [] });
      }, { fixtureDelivery: true, planHandler(prompt, { label, schema }) {
        if (label.startsWith('v2:plan:')) {
          draftsSent++;
          assert.deepEqual(schema.required, ['plan']);
          return planDraft('A readable draft should reach review.', { blocked: undefined, ...hints });
        }
        reviews++;
        assert.match(prompt, /Review mode: full/);
        assert.match(prompt, /A readable draft should reach review/);
        assert.match(prompt, /policy: "AGENTS\.md" @ [a-f0-9]{40}/);
        assert.doesNotMatch(prompt, /fabricated-prerequisite\.md|\.\.\/outside\.mjs/);
        return { verdict: 'clean' };
      } });
      assert.equal(result.status, 'verified-draft', result.blocker);
      assert.equal(draftsSent, 1);
      assert.equal(reviews, 1);
      assert.equal(result.planProgress.round, 1);
    });
  });

  test('#204 focused Plan deltas retain omitted and new blockers until their original lenses resolve them', async (t) => {
    const { journal } = localJournal(t);
    const fx = beginRepairScenario({ fixtureJournal: journal,
      readReviewContext(_state, { revision, path, start, end }) {
        return { revision, path, start, end, blobHash: 'b'.repeat(64), text: 'PINNED_RUNTIME_LINE' };
      },
      readDiff: () => ({ files: ['src/index.mjs'], patch: '', truncated: true }),
    });
    const logs = [];
    let requested = false;
    let dispatched = 0;
    const result = await fx.run(await fx.start(), async (_prompt, { label }) => {
      assert.match(label, /^v2:build:/);
      dispatched++;
      return buildHead(fx.state);
    }, { afterContext(ctx) { ctx.log = (line) => logs.push(line); }, planHandler(prompt, { label }) {
      const round = Number(/:r(\d+):/.exec(label)[1]);
      const ids = openIds(prompt);
      if (label.startsWith('v2:plan:')) {
        if (round === 1) return planDraft();
        const checks = round === 2 ? 'Test empty input at the caller.' : 'Test empty input from CLI and API separately.';
        assert.equal(ids.length, 2);
        return planDraft(checks, { responses: ids.map(({ id }) => ({ id, kind: 'revision', section: 'checks', evidence: checks })) });
      }
      if (round === 1) {
        assert.match(prompt, /Review mode: full.+first independent panel/);
        assert.match(prompt, /UNRELATED_PRIVATE_PLAN_TEXT/);
        return label.includes(':architecture:')
          ? { verdict: 'changes_requested', findings: [planFinding(), planFinding(),
            planFinding({ evidence: 'The secondary CLI entry point skips validation.', action: 'Test the secondary CLI entry point.' })] }
          : { verdict: 'clean' };
      }
      assert.match(prompt, /Review mode: delta/);
      assert.match(prompt, /Verified delta.+\n@@ checks.+\n-.*\n\+/);
      assert.match(prompt, /Affected requirements and invariants: \["validation-evidence"\]/);
      if (round === 2 && label.includes(':engineering:')) {
        if (!label.includes(':context:')) {
          assert.doesNotMatch(prompt, /UNRELATED_PRIVATE_PLAN_TEXT/);
          return { verdict: 'clean', fullPlan: true, contextRanges: [{ path: 'src/index.mjs', start: 1, end: 1 }] };
        }
        requested = true;
        assert.match(prompt, /UNRELATED_PRIVATE_PLAN_TEXT/);
        assert.match(prompt, /PINNED_RUNTIME_LINE/);
        return { verdict: 'changes_requested', findings: [planFinding({ requirement: 'Validate API entry', impact: 'Direct callers bypass the CLI check.',
          evidence: 'The exact-base runtime accepts API input.', action: 'Test API callers directly.' })] };
      }
      assert.doesNotMatch(prompt, /UNRELATED_PRIVATE_PLAN_TEXT/);
      const lens = label.split(':')[3];
      const owned = ids.filter((entry) => entry.lens === lens);
      return { verdict: 'clean', dispositions: (round === 2 ? owned.slice(0, 1) : owned).map(({ id }) => disposition(id)) };
    } });
    assert.equal(requested, true);
    assert.equal(dispatched, 1);
    assert.equal(fx.state.validateCalls, 1);
    assert.equal(result.status, 'blocked');
    assert.equal(result.planHold, undefined, 'Candidate-review hold must not be reported as a Plan failure');
    assert.equal(result.planProgress.closed.length, 2);
    assert.deepEqual(result.planProgress.open, []);
    assert.match(result.report, /round 1 \(full\): new [a-f0-9]+, [a-f0-9]+; open/);
    assert.match(result.report, /round 2 \(delta\): new [a-f0-9]+; open [a-f0-9]+, [a-f0-9]+; closed [a-f0-9]+/);
    assert.doesNotMatch(JSON.stringify({ result, logs, comments: fx.state.comments, reviews: fx.state.reviews }), /PRIVATE_(PLAN_TEXT|FINDING_PROSE)|UNRELATED_PRIVATE/);
  });

  test('#204 independent Plan decisions, partial panels, and stalled blockers never authorize source', async (t) => {
    for (const mode of ['decision', 'external', 'partial', 'wrong lens', 'unchanged', 'stale snapshot', 'stale lens', 'changed acceptance',
      'drift before publication']) {
      await t.test(mode, async (t) => {
        const { journal } = localJournal(t);
        const fx = beginRepairScenario({ fixtureJournal: journal, beforePlanPublication(state) {
          if (mode === 'drift before publication') state.baseSha = BASE_SHA_2;
        } });
        const admission = await fx.start({ publishPlan: true });
        let drafts = 0;
        const result = await fx.run(admission, (_prompt, { label }) => assert.fail(`Unexpected source or candidate dispatch: ${label}`), {
          planHandler(prompt, { label }) {
            if (label.startsWith('v2:plan:')) {
              drafts++;
              const ids = openIds(prompt);
              const changed = 'Test the reported case at the CLI.';
              return drafts === 1 ? planDraft() : planDraft(changed, { responses: ids.map(({ id }) => ({
                id, kind: 'revision', section: 'checks', evidence: changed,
              })) });
            }
            if (mode === 'stale snapshot') {
              if (label.includes(':security:')) {
                const [key] = journal.keysWithPrefix(`${fx.runs.get(admission.runId).args.repairItem.key}:plan-v3:snapshot:`);
                rmSync(journal.pathFor(key));
              }
              return { verdict: 'clean' };
            }
            if (mode === 'stale lens') return { verdict: 'clean', ...(label.includes(':security:') && { revision: '0'.repeat(64) }) };
            if (mode === 'drift before publication') return { verdict: 'clean' };
            if (mode === 'changed acceptance') {
              if (label.includes(':security:')) fx.state.issue.body += ' Unadmitted scope.';
              return { verdict: 'clean' };
            }
            if (mode === 'partial' && label.includes(':security:')) return null;
            if (label.includes(':architecture:') && (drafts === 1 || mode === 'unchanged')) {
              if (mode === 'decision') return { verdict: 'conflict', findings: [planFinding({ kind: 'decision',
                opposingRequirement: 'Never use default policy', opposingSource: 'Repository AGENTS.md', action: 'Choose absence or require policy.' })] };
              if (mode === 'external') return { verdict: 'blocked', findings: [planFinding({ kind: 'external',
                owner: 'repository maintainer', action: 'Install the draft delivery attestation.' })] };
              return { verdict: 'changes_requested', findings: [planFinding()] };
            }
            return { verdict: 'clean', dispositions: mode === 'wrong lens' && drafts === 2 && label.includes(':security:')
              ? openIds(prompt).map(({ id }) => disposition(id)) : [] };
          },
        });
        const hold = { decision: 'decision', external: 'external', partial: 'incomplete', 'wrong lens': 'incomplete',
          unchanged: 'unchanged', 'stale snapshot': 'evidence', 'stale lens': 'incomplete', 'changed acceptance': 'acceptance',
          'drift before publication': 'stale' }[mode];
        assert.equal(result.planHold?.kind, hold, result.blocker);
        assert.equal(fx.state.validateCalls, 0);
        assert.deepEqual(fx.state.comments, []);
        assert.equal(fx.state.pr, null);
        assert.equal(drafts, ['wrong lens', 'unchanged'].includes(mode) ? 2 : 1);
        if (['decision', 'external', 'partial', 'wrong lens', 'unchanged'].includes(mode)) assert.equal(result.planProgress.open.length, 1);
        if (['decision', 'external'].includes(mode)) {
          const status = await fx.action({ action: 'status', repository: 'octo/demo', issue: 164 });
          assert.match(status.report, mode === 'decision' ? /Choose absence.*Issue acceptance.*Repository AGENTS\.md/
            : /Install the draft delivery attestation.*repository maintainer/);
          assert.doesNotMatch(status.report, /PRIVATE_FINDING_PROSE|UNRELATED_PRIVATE_PLAN_TEXT/);
        }
      });
    }
  });

  test('#182 complete feedback reconciliation survives restart and never repairs a superseded version', async (t) => {
    for (const mode of ['edited comment', 'shortened request', 'dismissed request', 'unknown new comment']) await t.test(mode, async (t) => {
      const oversized = mode === 'shortened request' || mode === 'dismissed request';
      const old = oversized
        ? { id: 'review:92', author: 'bob', state: 'CHANGES_REQUESTED', body: 'x'.repeat(50_000) }
        : { id: 'thread:50', author: 'bob', body: 'Remove the retry.' };
      const revised = { ...old, body: 'Keep the retry but bound it.' };
      const active = mode === 'dismissed request' ? [] : [revised];
      let complete = mode !== 'dismissed request';
      let abortAfterAssessment = false;
      const fx = decisionScenario(t, { scope: makeScope({ issue: 182, endpoint: 'ready' }),
        initial: { pr: openCandidate(), headSha: HEAD_SHA_1, commitsAhead: 1, prFeedback: complete ? [old] : [] },
        readPrFeedback(state) {
          if (abortAfterAssessment) throw Object.assign(new Error('Stopped after retaining assessment'), { name: 'AbortError' });
          return { entries: state.prFeedback, complete };
        },
      });
      const run = fx.seedLegacy(2);
      let workers = 0;
      const noWorkers = async () => { workers++; throw new Error('Unverified feedback must not reach a worker'); };
      if (mode === 'dismissed request') {
        assert.equal(fx.journal.claim(`v2:run:${run.runId}:pr-feedback:oversized:101`, {
          reason: 'Trusted PR feedback review:92 exceeds the assessment bound; reconcile the full finding before proceeding.',
        }), true);
      }
      if (oversized) {
        const initial = await fx.run(run, noWorkers);
        assert.equal(initial.status, 'blocked');
        assert.match(initial.blocker, /exceeds the assessment bound/);
      } else if (mode === 'edited comment') {
        await assert.rejects(() => fx.run(run, async (prompt, { label }) => {
          assert.match(label, /^v2:feedback:/);
          const result = assessHostedFeedback(prompt, ({ body }) => {
            assert.equal(body, old.body);
            return feedbackResolved;
          });
          abortAfterAssessment = true;
          return result;
        }), /Stopped after retaining assessment/);
        abortAfterAssessment = false;
      }

      const held = async (entries, reason) => {
        fx.reopenJournal();
        complete = false;
        fx.state.prFeedback = entries;
        const partial = await fx.run(run, noWorkers);
        assert.equal(partial.status, 'blocked', partial.blocker);
        assert.match(partial.blocker, reason);
        assert.equal(workers, 0);
        assert.equal(fx.state.validateCalls + fx.state.pushCalls + fx.state.readyCalls + fx.state.mergeCalls + fx.state.comments.length, 0);
      };
      // The unverified source may not appear in the scan at all. Even a retained resolution must not be used.
      await held([], oversized ? /exceeds the assessment bound/ : /Current PR feedback was incomplete/);
      if (mode === 'edited comment') {
        await held(active, /thread:50 has competing versions/);
        await held([], /thread:50 has competing versions/);
      }
      fx.reopenJournal();
      complete = true;
      fx.state.prFeedback = active;
      if (active.length) {
        await assert.rejects(() => fx.run(run, async (prompt, { label }) => {
          assert.match(label, /^v2:feedback:/);
          assert.deepEqual(JSON.parse(prompt.split('\n').at(-1)).map(({ body }) => body), [revised.body]);
          throw Object.assign(new Error('Stopped after retaining the reconciled snapshot'), { name: 'AbortError' });
        }), /Stopped after retaining the reconciled snapshot/);
        await held([], /Current PR feedback was incomplete/);
        complete = true;
        fx.state.prFeedback = active;
      }
      let repairs = 0;
      const result = await fx.run(run, async (prompt, { label }) => {
        if (label.startsWith('v2:feedback:')) return assessHostedFeedback(prompt, ({ body }) => {
          assert.equal(body, revised.body);
          return fx.state.headSha === HEAD_SHA_2 ? feedbackResolved : feedbackOpen;
        });
        if (label.startsWith('v2:address:')) {
          repairs++;
          assert.match(label, /fix-comments$/);
          assert.match(prompt, /Keep the retry but bound it/);
          assert.doesNotMatch(prompt, /Remove the retry/);
          return buildHead(fx.state, HEAD_SHA_2);
        }
        return cleanReview();
      });
      assert.equal(result.status, 'verified-ready', result.blocker);
      assert.equal(repairs, active.length);
      assert.ok(fx.state.validateCalls && fx.state.reviews.length);
      assert.equal(fx.state.readyCalls, 1);
      assert.equal(fx.state.mergeCalls, 0);
    });
  });

  test('#182 an incomplete delivery scan blocks ordinary proof and readiness', async (t) => {
    for (const stage of ['before proof', 'before readiness']) await t.test(stage, async (t) => {
      let checkedCi = false;
      const fx = decisionScenario(t, { scope: makeScope({ issue: 182, endpoint: 'ready' }),
        initial: { pr: openCandidate(), headSha: HEAD_SHA_1, commitsAhead: 1 },
        readPrFeedback(state) {
          const incomplete = stage === 'before proof' ? state.reviews.length > 0 : checkedCi;
          return { entries: [], complete: !incomplete, reason: 'Unverifiable reviewer identity' };
        },
        inspectCi() {
          checkedCi = true;
          return { status: 'passed', failedChecks: [] };
        },
      });
      const result = await fx.run(fx.seedLegacy(2), async (_prompt, { label }) => {
        assert.match(label, /^v2:review:/);
        return cleanReview();
      });
      assert.equal(result.status, 'blocked', result.blocker);
      assert.match(result.blocker, /Unverifiable reviewer identity/);
      assert.equal(fx.state.reviews.length, 1);
      assert.equal(fx.state.comments.length, stage === 'before proof' ? 0 : 1);
      assert.equal(fx.state.readyCalls + fx.state.mergeCalls, 0);
    });
  });

  test('#182 failed last repair records unpublished Test evidence without a push or older review', async (t) => {
    for (const published of [false, true]) await t.test(published ? 'existing published head' : 'no PR', async (t) => {
      const scope = makeScope({ issue: 182 });
      const fx = decisionScenario(t, {
        scope, initial: published ? { pr: openCandidate(), headSha: HEAD_SHA_1, commitsAhead: 1,
          prFeedback: [{ id: 'existing', author: 'bob', body: 'Fix coverage.' }] } : undefined,
        readPrFeedback: (state, { headSha }) => headSha === HEAD_SHA_1 ? state.prFeedback : [],
        runValidation: (state) => state.headSha === INPUT_SHA
          ? { ok: true, passed: ['git diff --check', 'npm test'] }
          : { ok: false, failedCommand: 'npm test', outputTail: `secret ghp_1234567890abcdefghijklmnopqrstuvwx ${'x'.repeat(4_000)}`, passed: [] },
      });
      let prompted = 0;
      setElicitation(fx, async () => { prompted++; return select('grant-one'); });
      const out = await fx.run(await fx.start(), async (prompt, { label }) => {
        if (label.startsWith('v2:build:')) return buildHead(fx.state);
        if (label.startsWith('v2:feedback:')) return assessHostedFeedback(prompt, () => feedbackOpen);
        if (label.startsWith('v2:address:')) return buildHead(fx.state, HEAD_SHA_2);
        throw new Error('Review must not run on a locally failing revision');
      });
      assert.equal(out.status, 'blocked', out.blocker);
      assert.equal(out.decision.state, 'answered');
      assert.equal(out.decision.candidate.headSha, HEAD_SHA_2);
      assert.equal(out.decision.candidate.baseSha, BASE_SHA);
      assert.equal(out.decision.candidate.pr?.headSha ?? null, published ? HEAD_SHA_1 : null);
      assert.equal(out.decision.evidence.phase, 'Test');
      assert.equal(out.decision.evidence.failedCommand, 'npm test');
      assert.equal(out.decision.evidence.review, undefined);
      assert.ok(out.decision.evidence.outputTail.length <= 2_500);
      assert.doesNotMatch(out.report, /ghp_123456|\/commit\/bbbb/);
      assert.equal(fx.state.pushCalls, 0);
      assert.equal(fx.state.reviews.length, 0);
      assert.equal(fx.runs.size, 1);
      fx.reopenJournal();
      const successor = await fx.action(continueRequest(out));
      assert.equal(prompted, 1, 'restart must not re-ask a verified answer');
      const next = await fx.run(successor, async (prompt, { label }) => {
        if (label.startsWith('v2:feedback:')) return assessHostedFeedback(prompt, () =>
          fx.state.headSha === INPUT_SHA ? feedbackResolved : feedbackOpen);
        return label.startsWith('v2:address:') ? buildHead(fx.state, INPUT_SHA) : cleanReview();
      });
      assert.equal(next.status, 'verified-draft', next.blocker);
      assert.equal(fx.state.pushCalls, 1);
      assert.equal(fx.state.comments.length, 1);
    });
  });

  test('#182 continuation rejects changed local head, hosted head, base and policy before accepting a selection', async (t) => {
    for (const [label, change] of [
      ['local head', (s) => { s.headSha = INPUT_SHA; }],
      ['PR head', (s) => { s.pr.headSha = INPUT_SHA; }],
      ['target base', (s) => { s.baseSha = BASE_SHA_2; }],
      ['policy', (s) => { s.policy = 'new-policy'; }],
    ]) await t.test(label, async (t) => {
      const fx = decisionScenario(t, { scope: makeScope({ issue: 182 }) });
      const out = await fx.run(await fx.start(), async (_prompt, { label }) => {
        if (label.startsWith('v2:build:')) return buildHead(fx.state);
        if (label.startsWith('v2:address:')) return buildHead(fx.state, HEAD_SHA_2);
        return label.includes(':architecture:') ? reportFinding(checkpoint) : cleanReview();
      });
      setElicitation(fx, async () => { change(fx.state); return select('grant-one'); });
      const held = await fx.action(continueRequest(out));
      assert.equal(held.decision.state, 'stale');
      assert.equal(held.decision.selection, undefined);
      assert.equal(fx.runs.size, 1);
      assert.equal(fx.state.pushCalls, 2);
      assert.equal(fx.state.comments.length, 0);
      assert.equal(fx.state.readyCalls, 0);
    });
  });

  test('#182 a corroborated product tradeoff does not grant repairs or waive merge policy', async (t) => {
    const scope = makeScope({ issue: 182, endpoint: 'merge', mergeConsent: '--runner --merge' });
    const fx = decisionScenario(t, { scope, initial: { mergeGate: { eligible: false, reason: 'Policy requires independent approval.' } } });
    const options = [
      { constraint: 'Use schedule A', consequence: 'Schedule B is unavailable for this exclusive slot.' },
      { constraint: 'Use schedule B', consequence: 'Schedule A is unavailable for this exclusive slot.' },
    ];
    const work = async (prompt, { label }) => {
      if (label.startsWith('v2:build:')) return buildHead(fx.state);
      if (label.startsWith('v2:tradeoff:')) return { verdict: 'incompatible', trigger: 'Both schedules claim the same exclusive slot',
        check: 'Verified in the slot allocator test that the slot has exactly one owner.',
        explanation: 'A and B require exclusive ownership of the same slot at the same time.', options, recommendation: 'option-1' };
      if (label.startsWith('v2:address:')) {
        assert.match(prompt, /Verified developer product choice: Use schedule B/);
        return buildHead(fx.state, HEAD_SHA_2);
      }
      if (fx.state.headSha === HEAD_SHA_1 && label.includes(':architecture:')) {
        return cleanReview({ verdict: 'conflict', conflictDetail: 'Both schedules ask for an exclusive slot.' });
      }
      return cleanReview();
    };
    const first = await fx.run(await fx.start(), work);
    assert.equal(first.decision.kind, 'tradeoff');
    assert.equal(first.decision.budget.remaining, 1);
    assert.deepEqual(first.decision.options.map(({ id }) => id), ['option-1', 'option-2', 'hold']);
    assert.equal(fx.state.comments.length, 0);
    setElicitation(fx, async () => select('option-2'));
    const successor = await fx.action(continueRequest(first));
    const result = await fx.run(successor, work);
    assert.equal(result.status, 'blocked');
    assert.match(result.blocker, /Policy requires independent approval/);
    assert.deepEqual(result.repairs, { maximum: 1, consumed: 1, remaining: 0 });
    assert.equal(fx.state.comments.length, 1);
    assert.equal(fx.state.readyCalls, 0);
    assert.equal(fx.state.mergeCalls, 0);
  });

  test('#204 same-item continuation checks a restored external prerequisite without resetting Plan rounds', async (t) => {
    for (const restored of [true, false]) await t.test(restored ? 'verified' : 'unverified', async (t) => {
      const { journal } = localJournal(t);
      const fx = beginRepairScenario({ fixtureJournal: journal });
      let builds = 0;
      let panels = 0;
      const worker = (_prompt, { label }) => {
        if (label.startsWith('v2:build:')) { builds++; return buildHead(fx.state); }
        return cleanReview();
      };
      const planHandler = (prompt, { label }) => {
        const round = Number(/:r(\d+):/.exec(label)[1]);
        const [finding] = openIds(prompt);
        const origin = label.includes(':architecture:');
        if (label.startsWith('v2:plan:')) {
          if (round === 1) return planDraft();
          assert.match(prompt, /Same-item recovery/);
          return planDraft(undefined, { responses: [{ id: finding.id, ...(round === 2
            ? { kind: 'impediment', evidence: 'The service remains unavailable.' }
            : { kind: 'external', source: 'Read-only attestation status from the repository maintainer',
              evidence: 'The attestation now reports available for this repository.' }) }] });
        }
        panels++;
        if (round === 1 && origin) return { verdict: 'blocked', findings: [planFinding({ kind: 'external',
          owner: 'repository maintainer', action: 'Restore the delivery attestation.' })] };
        assert.notEqual(round, 2, 'An unchanged external prerequisite must not trigger another panel');
        if (round === 3) assert.match(prompt, /Review mode: full.+previously unmapped source/);
        return { verdict: 'clean', dispositions: round === 3 && origin
          ? [{ ...disposition(finding.id), status: restored ? 'verified-resolved' : 'open',
            evidence: restored ? 'Independently observed the current attestation for this repository.' : 'The attestation does not exist.' }] : [] };
      };
      const first = await fx.run(await fx.start(), worker, { planHandler });
      assert.equal(first.planHold.kind, 'external');
      const second = await fx.run(await fx.start(), worker, { planHandler });
      assert.equal(second.planHold.kind, 'external');
      assert.equal(panels, 3);
      const third = await fx.run(await fx.start(), worker, { planHandler });
      assert.equal(third.planProgress.round, 3);
      assert.equal(panels, 6);
      assert.equal(builds, restored ? 1 : 0);
      if (restored) assert.equal(third.status, 'verified-draft', third.blocker);
      else {
        assert.equal(third.planHold.kind, 'external');
        assert.deepEqual(third.planProgress.open, first.planProgress.open);
        const fourth = await fx.run(await fx.start(), () => assert.fail('Plan allowance is exhausted'),
          { planHandler: () => assert.fail('Plan allowance is exhausted') });
        assert.equal(fourth.planHold.kind, 'external');
      }
    });
  });

  test('#204 reaffirming a Plan obligation is distinct from reporting a new blocker', async (t) => {
    for (const addBlocker of [false, true]) await t.test(addBlocker ? 'new defect cannot reuse an old ID' : 'same defect is not progress', async (t) => {
      const { journal } = localJournal(t);
      const fx = beginRepairScenario({ fixtureJournal: journal });
      let firstId;
      const result = await fx.run(await fx.start({ maxPlanRounds: 2 }), () => assert.fail('An unresolved blocker remains'), {
        planHandler(prompt, { label }) {
          const second = label.includes(':r2:');
          const [finding] = openIds(prompt);
          const checks = 'Validate empty inputs at the public edge.';
          if (label.startsWith('v2:plan:')) return second
            ? planDraft(checks, { responses: [{ id: finding.id, kind: 'revision', section: 'checks', evidence: checks }] })
            : planDraft();
          if (!label.includes(':architecture:')) return { verdict: 'clean' };
          if (!second) return { verdict: 'changes_requested', findings: [planFinding()] };
          firstId = finding.id;
          const reaffirm = { id: firstId, status: 'open', evidence: 'The caller trace shows the same empty-input case is still omitted.' };
          return addBlocker ? { verdict: 'changes_requested', dispositions: [reaffirm], findings: [planFinding({ existingId: firstId,
            evidence: 'The secondary CLI entry also accepts an empty argument.', action: 'Cover the secondary CLI caller.' })] }
            : { verdict: 'clean', dispositions: [reaffirm] };
        },
      });
      assert.equal(result.planHold.kind, addBlocker ? 'exhausted' : 'unchanged');
      assert.equal(result.planProgress.new.length, addBlocker ? 1 : 0);
      assert.deepEqual(result.planProgress.open, [firstId, ...result.planProgress.new]);
      assert.equal(fx.state.validateCalls, 0);
    });
  });

  test('#204 continuation consumes an interrupted Plan reservation without stranding accepted evidence', async (t) => {
    const { journal } = localJournal(t);
    const fx = beginRepairScenario({ fixtureJournal: journal });
    const first = await fx.start({ maxPlanRounds: 2 });
    const halt = Object.assign(new Error('Interrupted after reserving the first round'), { name: 'AbortError' });
    await assert.rejects(() => fx.run(first, () => assert.fail('Unreviewed Plan'), {
      planHandler: () => { throw halt; },
    }), halt);
    fx.runs.get(first.runId).status = 'cancelled';
    const next = await fx.start({ maxPlanRounds: 2 });
    let builds = 0;
    const result = await fx.run(next, (_prompt, { label }) => {
      if (label.startsWith('v2:build:')) { builds++; return buildHead(fx.state); }
      return cleanReview();
    }, {
      planHandler(_prompt, { label }) {
        assert.match(label, /:r2(?::|$)/, 'The consumed round cannot be replayed');
        return label.startsWith('v2:plan:') ? planDraft() : { verdict: 'clean' };
      },
    });
    assert.equal(result.status, 'verified-draft', result.blocker);
    assert.equal(builds, 1);
    assert.equal(result.planProgress.round, 2);
  });

  test('#204 an unverified dependency boundary widens before accepting a revised Plan', async (t) => {
    const { journal } = localJournal(t);
    const fx = beginRepairScenario({ fixtureJournal: journal });
    const original = 'Test the invocation before writing the shared cursor.';
    const change = 'Test the invocation after writing the shared cursor.';
    const withContract = (checks, extra) => {
      const draft = planDraft(checks, extra);
      return { ...draft, plan: draft.plan.replace('UNRELATED_PRIVATE_PLAN_TEXT', 'Another consumer reads the shared cursor before validation.') };
    };
    let wideCalls = 0;
    const result = await fx.run(await fx.start({ maxPlanRounds: 2 }), () => assert.fail('An unresolved contract must block Build'), {
      planHandler(prompt, { label }) {
        const second = label.includes(':r2:');
        const origin = label.includes(':architecture:');
        const [finding] = openIds(prompt);
        if (label.startsWith('v2:plan:')) return second
          ? withContract(change, { responses: [{ id: finding.id, kind: 'revision', section: 'checks', evidence: change }] })
          : withContract(original);
        if (!second) return origin ? { verdict: 'changes_requested', findings: [planFinding()] } : { verdict: 'clean' };
        if (!label.includes(':wide:')) {
          assert.match(prompt, /Review mode: delta/);
          assert.match(prompt, /Complete coverage map .+"id":"other"/);
          assert.doesNotMatch(prompt, /Another consumer reads/);
          return { verdict: 'clean', boundaryVerified: !origin, dispositions: origin ? [disposition(finding.id)] : [] };
        }
        wideCalls++;
        assert.match(prompt, /Review mode: full/);
        assert.match(prompt, /Another consumer reads/);
        return origin ? { verdict: 'changes_requested', dispositions: [disposition(finding.id)], findings: [
          planFinding({ section: 'other', requirement: 'Preserve the other consumer’s order', impact: 'The consumer can read stale state.',
            evidence: 'The other consumer reads the shared cursor before validation.', action: 'Preserve the shared cursor contract.' }),
        ] } : { verdict: 'clean' };
      },
    });
    assert.equal(wideCalls, 3);
    assert.equal(result.planHold.kind, 'exhausted');
    assert.equal(result.planProgress.open.length, 1);
    assert.equal(result.planProgress.closed.length, 1);
    assert.equal(fx.state.pr, null);
  });

  test('#213 a complete full Plan panel carries broader-impact blockers to the next round', async (t) => {
    for (const widened of [false, true]) await t.test(widened ? 'widened full panel' : 'initial full panel', async (t) => {
      const { journal } = localJournal(t);
      const fx = beginRepairScenario({ fixtureJournal: journal });
      const blockingRound = widened ? 2 : 1;
      const finalRound = blockingRound + 1;
      const admission = await fx.start({ maxPlanRounds: finalRound });
      const key = `${fx.runs.get(admission.runId).args.repairItem.key}:plan-v3`;
      const broaderImpact = 'The secondary caller shares the validation contract.';
      const broaderFinding = planFinding({ evidence: 'The secondary caller skips empty-input validation.',
        action: 'Add empty-input coverage for the secondary caller.' });
      let builds = 0;
      let wideCalls = 0;
      const result = await fx.run(admission, (_prompt, { label }) => {
        if (!label.startsWith('v2:build:')) return cleanReview();
        builds++;
        const accepted = journal.read(`${key}:assessment:${finalRound}`);
        assert.ok(accepted?.accepted, 'Build must wait for independent closure on the next revision');
        return buildHead(fx.state);
      }, { planHandler(prompt, { label }) {
        const round = Number(/:r(\d+):/.exec(label)[1]);
        const ids = openIds(prompt);
        if (label.startsWith('v2:plan:')) {
          if (round === 1) return planDraft();
          const checks = round === finalRound ? 'Test empty input at both callers.' : 'Test empty input at the primary caller.';
          assert.equal(ids.length, 1);
          if (round === finalRound) {
            assert.match(prompt, /The secondary caller skips empty-input validation/);
            assert.equal(ids[0].lens, 'engineering');
          }
          return planDraft(checks, { responses: [{ id: ids[0].id, kind: 'revision', section: 'checks', evidence: checks }] });
        }
        const lens = label.split(':')[3];
        const dispositions = ids.filter((entry) => entry.lens === lens).map(({ id }) => disposition(id));
        if (round === finalRound) {
          assert.match(prompt, /Review mode: full.+prior coverage is incomplete or unbounded/);
          return { verdict: 'clean', dispositions };
        }
        if (round < blockingRound) return lens === 'architecture' ? { verdict: 'changes_requested', findings: [planFinding()] } : { verdict: 'clean' };
        if (widened && !label.includes(':wide:')) {
          assert.match(prompt, /Review mode: delta/);
          return { verdict: 'clean', broaderImpact: lens === 'engineering' ? broaderImpact : '', dispositions };
        }
        if (widened) {
          wideCalls++;
          assert.match(prompt, /Review mode: full.+an independent lens could not bound the delta/);
          assert.equal(ids[0]?.lens, 'architecture', 'A delta that widens cannot close the prior finding');
        }
        return lens === 'engineering'
          ? { verdict: 'changes_requested', findings: [broaderFinding], broaderImpact }
          : { verdict: 'clean', dispositions };
      } });
      const assessment = journal.read(`${key}:assessment:${blockingRound}`);
      assert.equal(assessment?.complete, true, result.blocker);
      assert.equal(assessment.accepted, false);
      assert.equal(assessment.broader, true);
      assert.deepEqual(assessment.outstanding.map(({ evidence }) => evidence), [broaderFinding.evidence]);
      assert.deepEqual(assessment.closed, widened ? journal.read(`${key}:assessment:1`).added : []);
      assert.equal(wideCalls, widened ? 3 : 0);
      assert.equal(result.status, 'verified-draft', result.blocker);
      assert.equal(builds, 1);
      assert.equal(result.repairs.consumed, 0);
    });
  });

  test('#213 historical unversioned Plan receipts keep their original incomplete assessment on recovery', async (t) => {
    for (const unsupported of [false, true]) await t.test(unsupported ? 'unknown version holds' : 'legacy incomplete round is retained', async (t) => {
      const { journal } = localJournal(t);
      const overrides = new Map();
      const fx = beginRepairScenario({ fixtureJournal: { ...journal,
        read: (key) => overrides.get(key) ?? journal.read(key),
        claim(key, value) {
          if (key.endsWith(':plan-v3:panel:1:initial')) {
            const { semanticsVersion, ...legacy } = value;
            assert.ok(semanticsVersion, 'New dispatches must version their receipt semantics');
            return journal.claim(key, legacy);
          }
          if (key.includes(':plan-v3:lens:1:initial:')) {
            const panel = key.replace(/:lens:1:initial:.+$/, ':panel:1:initial');
            return journal.claim(key, { ...value, dispatch: digest(journal.read(panel)) });
          }
          return journal.claim(key, value);
        },
      } });
      const admission = await fx.start({ maxPlanRounds: 2 });
      const key = `${fx.runs.get(admission.runId).args.repairItem.key}:plan-v3`;
      const first = await fx.run(admission, () => assert.fail('The historical incomplete round cannot authorize Build'), {
        planHandler(_prompt, { label }) {
          return label.startsWith('v2:plan:') ? planDraft()
            : label.includes(':architecture:') ? { verdict: 'changes_requested', findings: [planFinding()], broaderImpact: 'Shared caller' }
            : { verdict: 'clean' };
        },
      });
      assert.equal(first.planHold.kind, 'incomplete');
      assert.equal(first.planHold.round, 1);
      assert.equal(first.repairs.consumed, 0);
      const assessmentKey = `${key}:assessment:1`;
      const panelKey = `${key}:panel:1:initial`;
      const lensKeys = journal.keysWithPrefix(`${key}:lens:1:initial:`);
      assert.equal(lensKeys.length, 3);
      const historical = [assessmentKey, panelKey, ...lensKeys].map((receipt) => [receipt, journal.read(receipt)]);
      assert.equal(journal.read(assessmentKey).accepted, false);
      if (unsupported) {
        const unknown = { ...journal.read(panelKey), semanticsVersion: 999 };
        overrides.set(panelKey, unknown);
        for (const lens of lensKeys) overrides.set(lens, { ...journal.read(lens), dispatch: digest(unknown) });
      }
      let builds = 0;
      const next = await fx.run(await fx.start(), (_prompt, { label }) => {
        if (!label.startsWith('v2:build:')) return cleanReview();
        builds++;
        return buildHead(fx.state);
      }, { planHandler(prompt, { label }) {
        assert.equal(unsupported, false, 'Unknown dispatch semantics cannot be used to continue');
        assert.match(label, /:r2:/, 'A historical round cannot be replayed');
        const [{ id }] = openIds(prompt);
        assert.deepEqual([id], first.planProgress.open);
        if (label.startsWith('v2:plan:')) {
          assert.match(prompt, /Same-item recovery/);
          const checks = 'Cover the reported empty-input case.';
          return planDraft(checks, { responses: [{ id, kind: 'revision', section: 'checks', evidence: checks }] });
        }
        return { verdict: 'clean', dispositions: label.includes(':architecture:') ? [disposition(id)] : [] };
      } });
      assert.equal(next.repairs.consumed, 0);
      for (const [receipt, value] of historical) assert.deepEqual(journal.read(receipt), value);
      assert.equal(builds, unsupported ? 0 : 1);
      if (unsupported) {
        assert.equal(next.planHold.kind, 'evidence');
        assert.equal(journal.read(`${key}:round:2`), undefined);
      } else {
        assert.equal(next.status, 'verified-draft', next.blocker);
        assert.equal(next.planProgress.round, 2);
        assert.deepEqual(next.planProgress.closed, first.planProgress.open);
      }
    });
  });

  test('#204 recovery after an attributable Build restores the accepted private Plan or holds', async (t) => {
    for (const mode of ['private', 'published', 'missing lens']) await t.test(mode, async (t) => {
      const { journal } = localJournal(t);
      const fx = beginRepairScenario({ fixtureJournal: journal });
      const admission = await fx.start({ publishPlan: mode === 'published' });
      const halt = Object.assign(new Error('Interrupted before Test'), { name: 'AbortError' });
      const marker = 'PRIVATE_AUTHORED_PLAN_PASSAGE';
      const plan = `Verify ${marker} on the second caller.`;
      await assert.rejects(() => fx.run(admission, (prompt, { label }) => {
        assert.match(label, /^v2:build:/);
        assert.ok(prompt.includes(plan));
        return buildHead(fx.state);
      }, {
        afterContext(ctx) { ctx.phase = (phase) => { if (phase === 'Test') throw halt; }; },
        planHandler: (_prompt, { label }) => label.startsWith('v2:plan:') ? planDraft(plan) : { verdict: 'clean' },
      }), halt);
      const native = fx.runs.get(admission.runId);
      const key = native.args.repairItem.key;
      assert.ok(journal.read(`${key}:write:0`).planRevision);
      assert.equal(journal.read(`${key}:outcome:0`).authored, true);
      native.status = 'cancelled';
      if (mode === 'missing lens') rmSync(journal.pathFor(`${key}:plan-v3:lens:1:initial:security`));
      const logs = [];
      const result = await fx.run(await fx.start(), (prompt, { label }) => {
        if (label.startsWith('v2:address:')) {
          assert.ok(prompt.includes(`The change breaks ${marker}`));
          return { ...doneWriting, done: false, blocked: true, reason: plan };
        }
        assert.match(label, /^v2:review:/);
        assert.ok(prompt.includes(plan), 'Candidate review must use the exact Plan that authorized the source claim');
        return cleanReview(label.includes(':architecture:') ? { verdict: 'changes_requested', summary: plan,
          findings: [`P1: The change breaks ${marker}.`], advisoryNotes: plan } : { summary: plan, advisoryNotes: plan });
      }, {
        afterContext(ctx) { ctx.log = (line) => logs.push(line); },
        planHandler: () => assert.fail('Do not replan a recovered candidate'),
      });

      if (mode === 'missing lens') {
        assert.equal(result.planHold.kind, 'evidence');
        assert.equal(fx.state.validateCalls, 0);
        assert.equal(fx.state.pr, null);
        return;
      }
      assert.equal(fx.state.reviews.length, 1);
      assert.match(fx.state.reviews[0].body, /Blocking Findings \(P0\/P1\)[\s\S]*\[([a-f0-9]+)\] Open/);
      const [receipt] = journal.keysWithPrefix(`${key}:lens-findings:1:architecture`);
      assert.ok(JSON.stringify(journal.read(receipt)).includes(marker), 'Address still needs the private finding');
      assert.doesNotMatch(JSON.stringify({ result, logs, reviews: fx.state.reviews }), new RegExp(marker));
      assert.equal(fx.state.comments.some(({ body }) => body.includes(marker)), mode === 'published');
    });
  });

  test('#204 legacy Build recovery uses its pinned Plan or a verified historical base tree', async (t) => {
    for (const mode of ['pinned', 'historical', 'mismatched tree']) await t.test(mode, async (t) => {
      const { journal } = localJournal(t);
      const fixtureJournal = { ...journal, claim(key, value) {
        if (mode === 'pinned' || !key.endsWith(':plan-v3:checkout:write:0')) return journal.claim(key, value);
        const { baseSha, ...historical } = value;
        assert.equal(baseSha, BASE_SHA);
        if (mode === 'mismatched tree') historical.baseTree = 'f'.repeat(40);
        return journal.claim(key, historical);
      } };
      const fx = beginRepairScenario({ fixtureJournal });
      const admission = await fx.start();
      const legacy = { repairItem: undefined, reviewTopology: undefined, validationSettings: undefined,
        predecessorRunIds: [admission.runId] };
      const halt = Object.assign(new Error('Interrupted before Test'), { name: 'AbortError' });
      const plan = 'Verify the exact Plan on the legacy candidate path.';
      await assert.rejects(() => fx.run(admission, (_prompt, { label }) => {
        assert.match(label, /^v2:build:/);
        return buildHead(fx.state);
      }, {
        ...legacy,
        afterContext(ctx) { ctx.phase = (phase) => { if (phase === 'Test') throw halt; }; },
        planHandler: (_prompt, { label }) => label.startsWith('v2:plan:') ? planDraft(plan) : { verdict: 'clean' },
      }), halt);
      const [write] = journal.keysWithPrefix(`${admission.runId}:plan-v3:checkout:write:`);
      assert.equal(journal.read(write).baseSha, mode === 'pinned' ? BASE_SHA : undefined);
      fx.runs.get(admission.runId).status = 'cancelled';
      const result = await fx.run(await fx.start(), (prompt, { label }) => {
        assert.match(label, /^v2:review:/);
        assert.ok(prompt.includes(plan));
        return cleanReview();
      }, { ...legacy, planHandler: () => assert.fail('The exact retained Plan is sufficient without replanning') });
      if (mode === 'mismatched tree') {
        assert.equal(result.planHold.kind, 'evidence');
        assert.equal(fx.state.validateCalls, 0);
        assert.equal(fx.state.pr, null);
      } else {
        assert.equal(result.status, 'verified-draft', result.blocker);
        assert.equal(fx.state.validateCalls, 1);
      }
    });
  });

  test('#204 verified facts support focused Plan review, while material scope and broader impact widen it', async (t) => {
    for (const mode of ['verified fact', 'unsupported fact', 'scope changed', 'lens widens']) await t.test(mode, async (t) => {
      const { journal } = localJournal(t);
      const fx = beginRepairScenario({ fixtureJournal: journal, readReviewContext(_state, params) {
        return { ...params, blobHash: 'a'.repeat(64), text: 'isEmpty(input) guards the CLI and API.' };
      } });
      let builds = 0;
      let fullFollowups = 0;
      const result = await fx.run(await fx.start(), async (_prompt, { label }) => {
        if (label.startsWith('v2:build:')) { builds++; return buildHead(fx.state); }
        return cleanReview();
      }, { planHandler(prompt, { label }) {
        const second = label.includes(':r2:');
        const wide = label.includes(':wide:');
        const [finding] = openIds(prompt);
        const fact = mode.endsWith('fact');
        if (label.startsWith('v2:plan:')) {
          if (!second) return planDraft();
          const correction = 'Verify the empty input case at both entry points.';
          const update = planDraft(fact ? 'Test normal input.' : correction, { responses: [fact
            ? { id: finding.id, kind: 'fact', evidence: mode === 'verified fact' ? 'isEmpty(input) guards the CLI and API.' : 'Unverified claim.',
              source: 'src/index.mjs', start: 5, end: 5 }
            : { id: finding.id, kind: 'revision', section: 'checks', evidence: correction }] });
          if (mode === 'scope changed') update.plan = update.plan.replace('Keep scope.', 'Extend scope to the second entry point.');
          return update;
        }
        if (!second) return label.includes(':architecture:') ? { verdict: 'changes_requested',
          findings: [planFinding({ kind: fact ? 'fact' : 'revision' })] } : { verdict: 'clean' };
        if (wide || mode === 'scope changed') {
          fullFollowups++;
          assert.match(prompt, /Review mode: full.+(?:scope or approach|independent lens)/);
          assert.match(prompt, /UNRELATED_PRIVATE_PLAN_TEXT/);
        } else {
          assert.match(prompt, /Review mode: delta/);
          assert.doesNotMatch(prompt, /UNRELATED_PRIVATE_PLAN_TEXT/);
        }
        if (mode === 'lens widens' && !wide && label.includes(':engineering:')) {
          return { verdict: 'clean', broaderImpact: 'The other entry point was not mapped.' };
        }
        return { verdict: 'clean', dispositions: label.includes(':architecture:') ? [disposition(finding.id)] : [] };
      } });
      if (mode === 'unsupported fact') {
        assert.equal(result.planHold?.kind, 'invalid');
        assert.equal(builds, 0);
      } else {
        assert.equal(result.status, 'verified-draft', result.blocker);
        assert.equal(builds, 1);
        assert.equal(fullFollowups, mode === 'verified fact' ? 0 : 3);
      }
    });
  });

  async function planGitFixture(t, { policies = false, fault, sources = {}, linked = false } = {}) {
    const root = mkdtempSync(join(tmpdir(), 'workloom-v2-plan-'));
    t.after(() => rmSync(root, { force: true, recursive: true }));
    const journal = openJournal(join(root, 'session'));
    const origin = join(root, 'origin');
    const seed = join(root, 'seed');
    const worktree = join(root, 'task');
    const git = (cwd, ...args) => execFileSync('git', ['--no-pager', ...args], { cwd, encoding: 'utf8' }).trim();
    const branch = 'feat/42-autonomous';
    const configure = (dir) => {
      git(dir, 'config', 'user.name', 'Factory fixture');
      git(dir, 'config', 'user.email', 'factory@example.test');
      git(dir, 'config', 'core.autocrlf', 'false');
      git(dir, 'config', 'commit.gpgsign', 'false');
    };
    git(root, 'init', '--quiet', '--bare', '--initial-branch=main', origin);
    git(root, 'init', '--quiet', '--initial-branch=main', seed);
    configure(seed);
    mkdirSync(join(seed, 'src'));
    writeFileSync(join(seed, 'src', 'index.mjs'), 'export const original = true;\n');
    for (const [path, text] of Object.entries(sources)) writeFileSync(join(seed, path), text);
    if (policies) {
      writeFileSync(join(seed, 'AGENTS.md'), 'Verify the repository prerequisites.\n');
      writeFileSync(join(seed, 'src', 'AGENTS.md'), 'Cover both API and CLI consumers.\n');
      writeFileSync(join(seed, 'APPROVALS.md'), 'Sign-off is required only for merge.\n');
      writeFileSync(join(seed, 'package.json'), '{"scripts":{"test":"node --test"}}\n');
    }
    git(seed, 'add', '.');
    git(seed, 'commit', '--quiet', '-m', 'Initial fixture');
    git(seed, 'push', '--quiet', origin, 'main');
    if (linked) {
      git(seed, 'remote', 'add', 'origin', 'https://github.com/octo/demo.git');
      git(seed, 'worktree', 'add', '--quiet', '-b', branch, worktree);
    } else {
      git(root, 'clone', '--quiet', '--config', 'core.autocrlf=false', origin, worktree);
      configure(worktree);
      git(worktree, 'remote', 'set-url', 'origin', 'https://github.com/octo/demo.git');
      git(worktree, 'switch', '--quiet', '-c', branch);
    }
    const baseSha = git(worktree, 'rev-parse', 'HEAD');
    const nestedOid = policies && git(seed, 'rev-parse', 'HEAD:src/AGENTS.md');
    const liveBase = () => git(root, '--git-dir', origin, 'rev-parse', 'refs/heads/main');
    let advance = 0;
    const moveBase = () => {
      writeFileSync(join(seed, 'target.txt'), `target revision ${++advance}\n`);
      git(seed, 'add', '.');
      git(seed, 'commit', '--quiet', '-m', 'Advance target');
      git(seed, 'push', '--quiet', origin, 'main');
      return liveBase();
    };
    const real = createReality({ host: 'github.com', repository: 'octo/demo', actor: 'alice',
      async exec(file, args, options) {
        assert.equal(file, 'git', 'Fixture must not contact GitHub.');
        if (args.includes('ls-tree')) {
          if (fault === 'failed listing') throw new Error('Git inventory failed.');
          if (fault === 'overflow') return { bytes: options.measureStdout + 1, hash: '0'.repeat(64), buffer: null };
          const output = await defaultExec(file, args, options);
          if (fault === 'missing NUL') return measured(output.buffer.subarray(0, -1), options.measureStdout);
          if (fault === 'invalid UTF-8') return measured(Buffer.concat([Buffer.from([255]), output.buffer]), options.measureStdout);
          return output;
        }
        if (fault === 'unreadable blob' && args.includes('cat-file') && args.includes(nestedOid)) throw new Error('Blob unavailable.');
        return defaultExec(file, args.includes('fetch') ? args.map((arg) => arg === 'origin' ? origin : arg) : args, options);
      },
    });
    return { journal, real, baseSha, moveBase, liveBase, worktree, git, scope: makeScope({ baseSha, worktree, branch, issue: 164 }) };
  }

  test('#304 ordinary continue salvages local source and preserves a stranded fixture', async (t) => {
    const fixture = await planGitFixture(t, { linked: true });
    const { worktree, baseSha, real, journal } = fixture;
    const git = (...args) => fixture.git(worktree, ...args);
    const tracked = join(worktree, 'src', 'index.mjs');
    const untracked = join(worktree, 'src', 'recovered.mjs');
    const fixtureName = '.factory-204-tests-abcd12';
    const artifact = join(fixtureName, 'session', 'files', 'review-record.json');
    let prepares = 0;
    const fx = beginRepairScenario({ fixtureJournal: journal, scope: { ...fixture.scope, issue: 304 },
      initial: { baseSha, headSha: baseSha, baseTree: git('rev-parse', 'HEAD^{tree}') },
      gitRuntime(io) {
        return { ...io, worktreeState: real.worktreeState, verifyWorktree: real.verifyWorktree,
          inspectRescueCommit: real.inspectRescueCommit, isAncestor: real.isAncestor, inspectDirtyRescue: real.inspectDirtyRescue,
          verifyPreparedRescue: real.verifyPreparedRescue, async withRescueCandidate(options) {
            prepares++;
            await real.withRescueCandidate(options);
            throw new Error('Lost the Git preparation acknowledgement after success');
          } };
      },
    });
    const start = await fx.start();
    const native = fx.runs.get(start.runId);
    const { key } = native.args.repairItem;
    await assert.rejects(fx.run(start, (_prompt, { label }) => {
      assert.match(label, /^v2:build:/);
      writeFileSync(tracked, 'export const rescue = true;\n');
      writeFileSync(untracked, 'export const newSource = true;\n');
      mkdirSync(dirname(join(worktree, artifact)), { recursive: true });
      writeFileSync(join(worktree, artifact), 'preserve this fixture verbatim');
      const when = Date.now();
      native.agents.push({ runId: native.runId, agentId: 'interrupted-build', label,
        status: 'cancelled', startedAt: when, completedAt: when });
      throw new DOMException('Provider disconnected', 'AbortError');
    }), { name: 'AbortError' });
    Object.assign(native, { status: 'halted', canResume: true, revision: 2,
      failure: { type: 'workflow_provider_disconnected', runId: native.runId } });
    let mode = 'decline', prompts = 0;
    fx.session.capabilities = { ui: { elicitation: true } };
    fx.session.ui = { async elicitation({ message }) {
      prompts++;
      assert.match(message, /Continue #304 with these saved local changes/);
      assert.match(message, /src\/index\.mjs[\s\S]*src\/recovered\.mjs/);
      assert.ok(message.includes(fixtureName));
      assert.doesNotMatch(message, /review-record|preserve this fixture verbatim/);
      if (mode === 'decline') return { action: 'decline' };
      if (mode === 'stale') writeFileSync(tracked, 'export const unexpected = true;\n');
      return { action: 'accept', content: { decision: 'adopt' } };
    } };
    const controller = createController({ journal, session: fx.session, v2RealityFactory: fx.realityFactory,
      v2VerifyActor: async () => native.args.admission.actor,
      v2RequestObserver: async ({ original }) => original });
    const invocation = { sessionId: fx.session.sessionId };
    const resume = () => controller({ action: 'resume', continuationTarget: start.runId }, invocation);
    const automatic = await controller.recoverProvider();
    assert.equal(prompts, 0, 'Automatic reconnect does not prompt or start source recovery');
    assert.equal(native.attempt, 1);
    assert.equal((await resume()).recovery, 'owner-adoption-held');
    assert.equal(prompts, 1);
    assert.equal(prepares, 0);
    assert.equal(git('rev-parse', 'HEAD'), baseSha);
    assert.equal(readFileSync(join(worktree, artifact), 'utf8'), 'preserve this fixture verbatim');
    mode = 'stale';
    assert.equal((await resume()).recovery, 'owner-adoption-held');
    assert.equal(journal.read(`${key}:inline-source-rescue:v1`), undefined);
    assert.equal(git('rev-parse', 'HEAD'), baseSha);
    assert.equal(readFileSync(tracked, 'utf8'), 'export const unexpected = true;\n');
    writeFileSync(tracked, 'export const rescue = true;\n');
    mode = 'accept';
    const resumed = await resume();
    assert.equal(resumed.recovery, 'resumed', resumed.reason ?? JSON.stringify(automatic));
    assert.equal(prompts, 3, 'The commit readback must not ask for consent again');
    assert.equal(prepares, 2);
    assert.equal(native.attempt, 2);
    const rescue = journal.read(`${key}:inline-source-rescue:v1`);
    assert.ok(rescue);
    assert.equal(git('rev-parse', 'HEAD'), rescue.headSha);
    assert.equal(git('rev-parse', 'HEAD^'), baseSha);
    assert.deepEqual(git('diff', '--name-only', baseSha, 'HEAD').split(/\r?\n/), ['src/index.mjs', 'src/recovered.mjs']);
    const archived = join(git('rev-parse', '--path-format=absolute', '--git-common-dir'), `workloom-rescue-${rescue.headSha}`, artifact);
    assert.equal(readFileSync(archived, 'utf8'), 'preserve this fixture verbatim');
    assert.equal(git('status', '--porcelain'), '');
    fx.state.headSha = rescue.headSha;
    const result = await fx.run(resumed, (_prompt, { label }) => {
      assert.match(label, /^v2:review:/, 'Do not replay Build');
      return cleanReview();
    }, { planHandler: () => assert.fail('Do not rerun the historical Plan') });
    assert.equal(result.status, 'verified-draft', result.blocker);
    assert.equal(journal.read(`${key}:outcome:0`).status, 'owner-adopted');
    assert.equal(fx.state.validateCalls, 1);
    assert.equal(fx.runs.size, 1);
  });

  test('#302 an exact reviewed rescue unlocks the original run without replaying Build', async (t) => {
    const fixture = await planGitFixture(t);
    const { worktree, baseSha, real } = fixture;
    const git = (...args) => fixture.git(worktree, ...args);
    const file = join(worktree, 'src', 'index.mjs');
    const fx = beginRepairScenario({ fixtureJournal: fixture.journal, scope: { ...fixture.scope, issue: 302 },
      initial: { baseSha, headSha: baseSha, baseTree: git('rev-parse', 'HEAD^{tree}') },
      gitRuntime(io, state) {
        return { ...io, worktreeState: real.worktreeState, verifyWorktree: real.verifyWorktree,
          inspectRescueCommit: real.inspectRescueCommit, isAncestor: real.isAncestor,
          async syncBase(options) {
            if (state.baseSha === baseSha) return io.syncBase(options);
            const result = await real.syncBase(options);
            state.headSha = result.headSha;
            state.baseTree = git('rev-parse', `${state.baseSha}^{tree}`);
            return result;
          },
        };
      },
    });
    const start = await fx.start();
    const native = fx.runs.get(start.runId);
    const { key } = native.args.repairItem;
    const originalArgs = structuredClone(native.args);
    await assert.rejects(fx.run(start, (_prompt, { label }) => {
      assert.match(label, /^v2:build:/);
      writeFileSync(file, 'export const rescue = true;\n');
      const when = Date.now();
      native.agents.push({ runId: native.runId, agentId: 'interrupted-build', label,
        status: 'cancelled', startedAt: when, completedAt: when });
      throw new DOMException('Provider disconnected', 'AbortError');
    }), { name: 'AbortError' });
    Object.assign(native, { status: 'halted', canResume: true, revision: 2,
      failure: { type: 'workflow_provider_disconnected', runId: native.runId } });
    git('add', 'src/index.mjs');
    git('commit', '--quiet', '-m', 'fix: prepare reviewed local rescue');
    const candidate = git('rev-parse', 'HEAD');
    fx.state.headSha = candidate;
    fx.state.baseSha = fixture.moveBase();
    git('fetch', '--quiet', join(worktree, '..', 'origin'), 'main');
    const route = { repository: fixture.scope.repository, issue: 302, runId: start.runId };
    const adopt = (sourceHead = candidate) => fx.action({ action: 'adopt-source', ...route, sourceHead });
    const resume = () => fx.action({ action: 'resume', ...route });
    assert.match((await resume()).reason, /No attributable settled source checkpoint/);
    assert.match((await adopt(HEAD_SHA_2)).reason, /not the exact local HEAD/);
    let confirmation = 'decline';
    let prompts = 0;
    fx.session.capabilities = { ui: { elicitation: true } };
    fx.session.ui = { async elicitation({ message }) {
      prompts++;
      assert.ok(message.includes(candidate) && message.includes(start.runId) && message.includes(git('rev-parse', 'HEAD^{tree}')));
      if (confirmation === 'decline') return { action: 'cancel' };
      if (confirmation === 'changed') writeFileSync(file, 'export const foreign = true;\n');
      return { action: 'accept', content: { decision: 'adopt' } };
    } };
    assert.match((await adopt()).reason, /confirmation was not granted/);
    assert.equal(fx.journal.read(`${key}:owner-source-adoption:v1`), undefined);
    confirmation = 'changed';
    assert.match((await adopt()).reason, /exact clean, one-parent commit/);
    assert.equal(fx.journal.read(`${key}:owner-source-adoption:v1`), undefined);
    writeFileSync(file, 'export const rescue = true;\n');
    confirmation = 'accept';
    assert.equal((await adopt()).status, 'adopted');
    assert.equal((await adopt()).status, 'adopted');
    assert.equal(prompts, 3, 'An identical confirmed receipt is not prompted for twice');
    assert.equal(fx.journal.read(`${key}:outcome:0`), undefined, 'Adoption does not assert the worker completed');
    assert.equal(native.attempt, 1, 'Adoption itself does not launch or resume work');
    assert.equal(fx.state.validateCalls + fx.state.pushCalls, 0);
    writeFileSync(file, 'export const foreign = true;\n');
    assert.match((await resume()).reason, /exact clean, one-parent commit/);
    assert.equal(native.attempt, 1, 'A confirmed receipt cannot authorize changed bytes');
    writeFileSync(file, 'export const rescue = true;\n');
    const resumed = await resume();
    assert.equal(resumed.recovery, 'resumed', resumed.reason);
    assert.deepEqual(native.args, originalArgs);
    const result = await fx.run(resumed, (_prompt, { label }) => {
      assert.match(label, /^v2:review:/, 'No source worker or repeat Build');
      return cleanReview();
    }, { planHandler: () => assert.fail('Do not rerun the historical source plan for an exact committed candidate') });
    assert.equal(result.status, 'verified-draft', result.blocker);
    assert.equal(fx.journal.read(`${key}:outcome:0`).status, 'owner-adopted');
    assert.equal(fx.journal.read(`${key}:source-checkpoint:v1:0`), undefined);
    assert.equal(fx.state.validateCalls, 1);
    assert.equal(fx.state.pushCalls, 1);
    assert.equal(fx.runs.size, 1);
    assert.equal(git('status', '--porcelain'), '');
    assert.equal(git('rev-parse', 'HEAD^1'), candidate, 'Normal target integration preserved the reviewed rescue commit');
    assert.equal(git('rev-parse', 'HEAD^2'), fx.state.baseSha);
  });

  test('#300 native recovery discovers actual source before choosing the next writer', { concurrency: 3 }, async (t) => {
    const scenarios = ['before fence', 'legacy dirty', 'partial', 'foreign edit', 'Git operation', 'moved base', 'commit', 'no effect', 'unsettled Test'];
    await Promise.all(scenarios.map((scenario) => t.test(scenario, async (t) => {
        const fixture = await planGitFixture(t);
        const { worktree, baseSha, real } = fixture;
        const git = (...args) => fixture.git(worktree, ...args);
        const file = join(worktree, 'src', 'index.mjs');
        const untracked = join(worktree, 'src', 'partial.txt');
        const journal = fixture.journal;
        const rawClaim = journal.claim.bind(journal);
        const abort = () => { throw new DOMException('Provider disconnected', 'AbortError'); };
        const fx = beginRepairScenario({ fixtureJournal: journal, scope: { ...fixture.scope, issue: 300 }, maximum: 2,
          initial: { baseSha, headSha: baseSha, baseTree: git('rev-parse', 'HEAD^{tree}') },
          gitRuntime(io) {
            return { ...io, worktreeState: real.worktreeState, verifyWorktree: real.verifyWorktree, isAncestor: real.isAncestor,
              verifySourceIdle: real.verifySourceIdle, ...(scenario !== 'legacy dirty' && { inspectSourceCheckout: real.inspectSourceCheckout }) };
          },
        });
        const started = await fx.start();
        const native = fx.runs.get(started.runId);
        const { key } = native.args.repairItem;
        let interrupted = false;
        journal.claim = (name, value) => {
          const boundary = scenario === 'before fence' ? 'write:0' : 'outcome:0';
          if (!interrupted && name === `${key}:${boundary}`) {
            interrupted = true;
            abort();
          }
          return rawClaim(name, value);
        };
        const writePartial = () => {
          writeFileSync(file, 'export const staged = true;\n');
          git('add', 'src/index.mjs');
          writeFileSync(file, 'export const unfinished = true;\n');
          writeFileSync(untracked, 'Retained untracked bytes\n');
        };
        const commit = () => {
          git('add', '.');
          git('commit', '--quiet', '-m', 'fix: finish original scope');
          fx.state.headSha = git('rev-parse', 'HEAD');
          fx.state.commitsAhead = 1;
          return fx.state.headSha;
        };
        let builds = 0;
        await assert.rejects(fx.run(started, (_prompt, { label }) => {
          assert.match(label, /^v2:build:/);
          builds++;
          if (scenario === 'legacy dirty') {
            writePartial();
            abort();
          }
          const partial = ['partial', 'foreign edit', 'Git operation', 'moved base'].includes(scenario);
          if (partial) writePartial();
          if (['commit', 'unsettled Test'].includes(scenario)) {
            writeFileSync(file, 'export const complete = true;\n');
            commit();
          }
          const when = Date.now();
          native.agents.push({ runId: native.runId, agentId: 'original-build', label,
            status: 'completed', startedAt: when, completedAt: when });
          return { ...doneWriting, done: !partial, partial, sourceHead: git('rev-parse', 'HEAD') };
        }), { name: 'AbortError' });
        const checkpoint = journal.read(`${key}:source-checkpoint:v1:0`);
        if (scenario === 'before fence') {
          assert.equal(builds, 0);
          assert.equal(journal.keysWithPrefix(`${key}:source-intent:v1:0:`).length, 1);
          assert.equal(journal.read(`${key}:write:0`), undefined);
        } else {
          assert.equal(builds, 1);
          assert.ok(journal.read(`${key}:write:0`));
          assert.equal(journal.read(`${key}:outcome:0`), undefined);
        }
        if (scenario === 'foreign edit') writeFileSync(file, 'export const outside = true;\n');
        if (scenario === 'Git operation') writeFileSync(join(worktree, '.git', 'CHERRY_PICK_HEAD'), `${baseSha}\n`);
        if (scenario === 'moved base') fx.state.baseSha = fixture.moveBase();
        if (scenario === 'unsettled Test') {
          rawClaim(`${key}:test-execution:v1:${digest('fixture')}:1:intent`, { binding: { item: key } });
        }
        Object.assign(native, { status: 'halted', canResume: true, revision: 2,
          failure: { type: 'workflow_provider_disconnected', runId: native.runId } });
        const held = new Map([
          ['legacy dirty', /initial Build.*independent Plan acceptance recorded.*2 paths; HEAD unchanged.*No attributable settled source checkpoint/],
          ['foreign edit', /checkout or Git operation state differs/],
          ['Git operation', /checkout or Git operation state differs/],
          ['moved base', /Target base changed/],
          ['unsettled Test', /Test command settlement is unverified/],
        ]);
        const before = [git('rev-parse', 'HEAD'), git('status', '--porcelain=v1'),
          readFileSync(file, 'utf8')];
        const resumed = await fx.action({ action: 'resume', repository: fixture.scope.repository, issue: 300, runId: started.runId });
        if (held.has(scenario)) {
          assert.match(resumed.reason, held.get(scenario));
          assert.doesNotMatch(resumed.reason, /src[/\\]|unfinished = true|Implement the original acceptance/);
          assert.equal(native.attempt, 1);
          assert.deepEqual([git('rev-parse', 'HEAD'), git('status', '--porcelain=v1'), readFileSync(file, 'utf8')], before);
          assert.equal(fx.state.validateCalls + fx.state.pushCalls, 0);
          return;
        }
        assert.equal(resumed.recovery, 'resumed', resumed.reason);
        assert.equal(native.attempt, 2);
        assert.equal(fx.runs.size, 1);
        const writers = [];
        const result = await fx.run(resumed, (prompt, { label }) => {
          if (label.startsWith('v2:review:')) return cleanReview();
          writers.push(label);
          if (scenario === 'partial') {
            assert.match(prompt, /Continue the verified partial source on this exact checkout/);
            assert.equal(git('show', ':src/index.mjs'), 'export const staged = true;');
            assert.equal(readFileSync(file, 'utf8'), 'export const unfinished = true;\n');
            assert.equal(readFileSync(untracked, 'utf8'), 'Retained untracked bytes\n');
          } else {
            writeFileSync(file, 'export const complete = true;\n');
          }
          commit();
          return doneWriting;
        }, { planHandler: () => assert.fail('Do not rerun the retained Plan gate') });
        assert.equal(result.status, 'verified-draft', result.blocker);
        assert.deepEqual(writers, ({
          'before fence': ['v2:build:batch-0:implement'],
          partial: ['v2:address:batch-1:resume-source'],
          commit: [],
          'no effect': ['v2:build:batch-1:implement'],
        })[scenario]);
        if (checkpoint) assert.equal(journal.read(`${key}:outcome:0`).status, checkpoint.status);
        assert.equal(fx.state.validateCalls, 1);
        assert.equal(fx.state.pushCalls, 1);
    })));
  });

  test('#220 consolidated Plan reads broad exact-base context and iterates without another Plan round', async (t) => {
    const text = Array.from({ length: 3800 }, (_, i) => `source-line-${i + 1}\n`).join('');
    const sources = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`src/small-${i}.mjs`, `SOURCE_${i}\n`]));
    const git = await planGitFixture(t, { sources: { ...sources, 'src/broad.mjs': text } });
    const reads = [];
    const fx = beginRepairScenario({ fixtureJournal: git.journal, scope: git.scope, initial: { baseSha: git.baseSha, headSha: git.baseSha },
      async readPlanContext(_state, params) {
        reads.push(params);
        return git.real.readPlanContext(params);
      },
    });
    const role = Object.freeze({});
    const admission = await fx.start({ reviewTopology: 'consolidated', maxPlanRounds: 1 });
    const { planReviewLenses: lenses, repairItem: { key } } = fx.runs.get(admission.runId).args;
    let turns = 0, plans = 0;
    const result = await fx.run(admission, (_prompt, { label }) => label.startsWith('v2:build:')
      ? buildHead(fx.state) : cleanReview({ lensCoverage: lenses, contextRanges: [] }), {
      afterContext(ctx) { ctx.agents = { [fx.reviewerName]: role }; },
      planHandler(prompt, { label, agent }) {
        if (label.startsWith('v2:plan:')) { plans++; return planDraft(); }
        assert.equal(agent, role);
        switch (turns++) {
          case 0:
            return { verdict: 'blocked', coverage: [], lensCoverage: [], contextRanges: [
              ...Object.keys(sources).map((path) => ({ path })), { path: 'src/broad.mjs', start: 1, end: 4000 },
            ] };
          case 1:
            assert.match(prompt, /"src\/broad.mjs":1-3800 \(file lines: 3800;/);
            assert.ok(prompt.includes(text));
            assert.ok(Object.values(sources).every((source) => prompt.includes(source)));
            return { verdict: 'blocked', coverage: [], lensCoverage: [],
              contextRanges: [{ path: 'src/index.mjs' }],
              contextPage: /Context page: ([a-f0-9]{64})/.exec(prompt)[1],
              contextNote: 'Compared all 21 requested files with the current Plan.' };
          default:
            assert.match(prompt, /Compared all 21 requested files/);
            assert.match(prompt, /export const original = true/);
            return { verdict: 'clean', lensCoverage: lenses, contextPage: /Context page: ([a-f0-9]{64})/.exec(prompt)[1] };
        }
      },
    });
    assert.equal(result.status, 'verified-draft', result.blocker);
    assert.equal(plans, 1);
    assert.equal(turns, 3);
    assert.equal(reads.length, 22);
    assert.ok(reads.every(({ revision }) => revision === git.baseSha));
    const records = fx.journal.keysWithPrefix(`${key}:plan-v3:context-turn:`);
    assert.equal(records.filter((record) => !record.includes(':piece:')).length, 3);
    assert.equal(records.filter((record) => record.includes(':piece:')).length, 22);
    assert.ok(records.every((record) => !JSON.stringify(fx.journal.read(record)).includes('source-line-3800')));
  });

  test('#295 Plan delivers valid pinned files and recovers a provably absent literal path in the same round', async (t) => {
    const git = await planGitFixture(t, { sources: { 'src/broad.mjs': 'EXACT_MIXED_SOURCE\n', 'src/near1.mjs': 'LITERAL_NEIGHBOR\n' } });
    const options = { scope: git.scope, initial: { baseSha: git.baseSha, headSha: git.baseSha } };
    const absent = 'src/near[1].mjs';
    for (const mode of ['corrected', 'repeated', 'denied']) await t.test(mode, async (t) => {
      const reads = [];
      let plans = 0, reviews = 0, builds = 0;
      const fx = beginRepairScenario({ ...options, fixtureJournal: openJournal(join(git.worktree, '..', mode)),
        async readPlanContext(_state, params) {
          reads.push(params);
          if (mode === 'denied' && params.path === absent) {
            return createReality({ host: 'github.com', repository: 'octo/demo', actor: 'alice', async exec(_file, args) {
              assert.ok(args.includes('cat-file'), 'Denied source must not be retried as absence');
              throw Object.assign(new Error('private denial diagnostic'), { code: 'EACCES' });
            } }).readPlanContext(params);
          }
          return git.real.readPlanContext(params);
        },
      });
      const admission = await fx.start({ reviewTopology: 'consolidated', maxPlanRounds: 1 });
      const { planReviewLenses: lenses } = fx.runs.get(admission.runId).args;
      const result = await fx.run(admission, (_prompt, { label }) => {
        if (label.startsWith('v2:build:')) { builds++; return buildHead(fx.state); }
        return cleanReview({ lensCoverage: lenses, contextRanges: [] });
      }, {
        planHandler(prompt, { label }) {
          if (label.startsWith('v2:plan:')) { plans++; return planDraft(); }
          switch (reviews++) {
            case 0:
              return { verdict: 'blocked', coverage: [], contextRanges: [{ path: absent }, { path: 'src/broad.mjs' }] };
            case 1:
              assert.match(prompt, /EXACT_MIXED_SOURCE/);
              assert.match(prompt, /Absent at the exact Plan base \(not source evidence\): "src\/near\[1\]\.mjs"/);
              assert.doesNotMatch(prompt, /LITERAL_NEIGHBOR/);
              return { verdict: 'blocked', coverage: [], contextRanges: [{ path: mode === 'repeated' ? absent : 'src/near1.mjs' }],
                contextPage: /Context page: ([a-f0-9]{64})/.exec(prompt)[1], contextNote: 'Read the available broad source.' };
            default:
              assert.match(prompt, /LITERAL_NEIGHBOR/);
              return { verdict: 'clean', lensCoverage: lenses, contextPage: /Context page: ([a-f0-9]{64})/.exec(prompt)[1] };
          }
        },
      });
      assert.equal(plans, 1);
      assert.ok(reads.every(({ revision }) => revision === git.baseSha));
      if (mode === 'corrected') {
        assert.equal(result.status, 'verified-draft', result.blocker);
        assert.equal(result.planProgress.round, 1);
        assert.deepEqual([reviews, builds], [3, 1]);
        assert.deepEqual(reads.map(({ path }) => path), [absent, 'src/broad.mjs', 'src/near1.mjs']);
      } else {
        assert.equal(result.planHold?.kind, 'incomplete', result.blocker);
        assert.match(result.blocker, mode === 'repeated' ? /without adding coverage/ : /source was denied/);
        assert.doesNotMatch(result.report, /private denial diagnostic/);
        assert.deepEqual([reviews, builds], [mode === 'repeated' ? 2 : 1, 0]);
        assert.equal(fx.state.pr, null);
      }
    });
  });

  test('#220/#237 Plan follows actual capacity and permits rereads without waiving evidence checks', async (t) => {
    for (const mode of ['capacity', 'wrong page', 'repeated request', 'unavailable', 'mismatched', 'incomplete final']) {
      await t.test(mode, async () => {
        const fx = beginRepairScenario({
          readPlanContext(_state, { revision, path }) {
            if (mode === 'unavailable') return createReality({ host: 'github.com', repository: 'octo/demo', actor: 'alice',
              exec: async () => { throw new Error('PRIVATE_GIT_ERROR'); } }).readPlanContext({ revision, path });
            const text = path === 'src/other.mjs' ? 'NEW_PINNED_CONTEXT' : 'SOURCE_START ' + '🔍'.repeat(1800) + ' SOURCE_END';
            return { revision: mode === 'mismatched' ? BASE_SHA_2 : revision, path, start: 1, end: 1,
              totalLines: 1, blobHash: byteHash(Buffer.from(text)), text };
          },
        });
        const admission = await fx.start({ reviewTopology: 'consolidated', maxPlanRounds: 1,
          phases: { review: { model: 'catalog-review-id', reasoningEffort: 'low' } } });
        const lenses = fx.runs.get(admission.runId).args.planReviewLenses;
        const contextRanges = [{ path: 'src/index.mjs' }];
        let rejected = 0, pages = 0, builds = 0, start = 0, end = 0, catalogReads = 0;
        fx.session.rpc.model = { list: async () => {
          catalogReads++;
          return { list: [{ id: 'catalog-review-id', displayName: 'Catalog Reviewer' }] };
        } };
        const result = await fx.run(admission, (_prompt, { label }) => {
          if (label.startsWith('v2:build:')) { builds++; return buildHead(fx.state); }
          return cleanReview({ lensCoverage: lenses, contextRanges: [] });
        }, {
          planHandler(prompt, { label }) {
            if (label.startsWith('v2:plan:')) return planDraft();
            if (!label.includes(':context:')) return { verdict: 'blocked', coverage: [], lensCoverage: [], contextRanges,
              ...(mode === 'repeated request' && { fullPlan: true }) };
            if (mode === 'capacity' && Buffer.byteLength(prompt) > 6700) {
              rejected++;
              throw Object.assign(new Error('Synthetic transport ceiling'), { code: 'payload_too_large' });
            }
            pages++;
            start += Number(prompt.includes('SOURCE_START'));
            end += Number(prompt.includes('SOURCE_END'));
            assert.doesNotMatch(prompt, /\uFFFD/);
            const contextPage = /Context page: ([a-f0-9]{64})/.exec(prompt)[1];
            if (/More requested evidence is pending/.test(prompt)) {
              return { verdict: 'blocked', coverage: [], lensCoverage: [], contextPage, contextNote: 'Reviewed prior source fragment.' };
            }
            if (mode === 'wrong page') return { verdict: 'blocked', coverage: [], lensCoverage: [],
              contextPage: 'wrong', contextNote: 'Prior source verified.', contextRanges };
            if (mode === 'repeated request') {
              assert.match(prompt, /Full current plan \(UTF-8 display offset 0\)/);
              assert.match(prompt, /SOURCE_START.* SOURCE_END/);
              if (pages > 1) assert.match(prompt, /Prior source verified/);
              if (pages === 3) assert.match(prompt, /NEW_PINNED_CONTEXT/);
              if (pages < 3) return { verdict: 'blocked', coverage: [], lensCoverage: [], fullPlan: true,
                contextPage, contextNote: 'Prior source verified.',
                contextRanges: pages === 1 ? contextRanges : [contextRanges[0], { path: 'src/other.mjs' }] };
            }
            return { verdict: 'clean', lensCoverage: mode === 'incomplete final' ? [] : lenses, contextPage };
          },
        });
        if (mode === 'capacity') {
          assert.equal(result.status, 'verified-draft', result.blocker);
          assert.ok(rejected && pages > 1);
          assert.deepEqual([start, end, builds], [1, 1, 1]);
          const logs = fx.runs.get(admission.runId).logs;
          const events = liveEvents(logs, result.report, result.issue);
          assert.ok(events.some((row) => row.join(' | ') === 'none | Review | Using fallback reviewer route | — | — | — | No model call |'));
          assert.ok(events.some((row) => row.slice(0, 5).join(' | ') === 'PR #101 | Review | Review passed | Catalog Reviewer | Low'));
          assert.equal(catalogReads, 1, 'Progress must not request a catalog for display');
        } else if (mode === 'repeated request') {
          assert.equal(result.status, 'verified-draft', result.blocker);
          assert.equal(result.planProgress.round, 1);
          assert.equal(result.repairs.consumed, 0);
          assert.deepEqual([pages, start, end, builds], [3, 3, 3, 1]);
        } else {
          assert.equal(result.planHold?.kind, 'incomplete', result.blocker);
          assert.match(result.blocker, {
            'wrong page': /acknowledge the exact context page/,
            unavailable: /unavailable at the exact Plan base/,
            mismatched: /does not match its exact-base binding/,
            'incomplete final': /final independent Plan response has invalid coverage/,
          }[mode]);
          assert.doesNotMatch(result.report, /PRIVATE_GIT_ERROR/);
          assert.equal(builds, 0);
          assert.equal(fx.state.pr, null);
        }
      });
    }
  });

  test('#204 exact Git inventory distinguishes scoped absence, omitted nested policy, and unknown reads', async (t) => {
    for (const mode of ['absent', 'omitted nested', 'corrected nested', 'failed listing', 'overflow', 'missing NUL', 'invalid UTF-8', 'unreadable blob']) {
      await t.test(mode, async (t) => {
        const git = await planGitFixture(t, { policies: mode !== 'absent', fault: mode });
        const fx = beginRepairScenario({ fixtureJournal: git.journal, scope: git.scope, reality: {
          discoverPlanInputs: git.real.discoverPlanInputs, readReviewContext: git.real.readReviewContext,
        } });
        fx.state.baseSha = fx.state.headSha = git.baseSha;
        let planner = 0;
        let critique = 0;
        const result = await fx.run(await fx.start({ publishPlan: true }), (_prompt, { label }) => {
          if (label.startsWith('v2:build:')) return buildHead(fx.state);
          return cleanReview();
        }, { planHandler(prompt, { label }) {
          if (label.startsWith('v2:plan:')) {
            planner++;
            assert.match(prompt, /Complete inventory scope.*Absence/s);
            if (mode !== 'absent') {
              assert.match(prompt, /src\/AGENTS\.md/);
              assert.match(prompt, /APPROVALS\.md.*merge only/);
            }
            if (mode === 'corrected nested' && planner === 2) assert.match(prompt, /Prerequisite account to correct before critique\n.*src\/AGENTS\.md/);
            const omit = mode === 'omitted nested' || mode === 'corrected nested' && planner === 1;
            return planDraft('Test API and CLI before delivery.', { prerequisites: mode === 'absent' ? [] :
              ['AGENTS.md', 'package.json', ...(omit ? [] : ['src/AGENTS.md'])]
                .map((path) => ({ path, disposition: 'required', evidence: 'Verified exact-base validation responsibilities.' })) });
          }
          critique++;
          return { verdict: 'clean' };
        } });
        if (mode === 'absent' || mode === 'corrected nested') {
          assert.equal(result.status, 'verified-draft', result.blocker);
          assert.equal(planner, mode === 'absent' ? 1 : 2);
          assert.equal(critique, 3);
          assert.equal(fx.state.comments.filter(({ body }) => /UNRELATED_PRIVATE_PLAN_TEXT/.test(body)).length, 1,
            'Only opt-in accepted plan publication may include plan text.');
        } else {
          assert.equal(result.planHold.kind, mode === 'omitted nested' ? 'prerequisite' : 'discovery');
          if (mode === 'omitted nested' || mode === 'unreadable blob') assert.match(result.blocker, /src\/AGENTS\.md/);
          assert.equal(critique, 0);
          assert.equal(fx.state.validateCalls, 0);
          assert.deepEqual(fx.state.comments, []);
        }
      });
    }
  });

  test('#204 real sync-only merge cannot bypass re-review before Build or Address, including resume', async (t) => {
    for (const mode of ['before Build', 'before Address', 'resume before Build', 'resume before Address', 'reaccept new base']) {
      await t.test(mode, async (t) => {
        const git = await planGitFixture(t);
        const isAddress = mode.includes('Address');
        const resume = mode.startsWith('resume');
        const allowReaccept = mode === 'reaccept new base';
        let moved = false;
        let interrupted = false;
        const source = [];
        let pushes = 0;
        const fx = beginRepairScenario({ fixtureJournal: git.journal, scope: git.scope, reality: {
          ...Object.fromEntries(['syncBase', 'worktreeState', 'verifyWorktree', 'ensureWorktree', 'isAncestor', 'readDiff'].map((name) => [name, git.real[name]])),
          readRemoteRef: async () => git.liveBase(),
          async discoverPlanInputs(params) {
            if (resume && params.revision !== git.baseSha && !interrupted) {
              interrupted = true;
              throw Object.assign(new Error('Executor paused after recording sync'), { name: 'AbortError' });
            }
            return git.real.discoverPlanInputs(params);
          },
          async pushBranch({ expectedHead }) { pushes++; return expectedHead; },
        } });
        const admission = await fx.start({ maxPlanRounds: allowReaccept ? 2 : 1 });
        const work = async (_prompt, { label }) => {
          if (!/v2:(?:build|address):/.test(label)) return cleanReview();
          source.push(label);
          if (!isAddress && !allowReaccept) assert.fail(`Source dispatched despite base drift: ${label}`);
          if (isAddress) {
            assert.equal(source.length, 1, 'No Address (implement) can dispatch with stale acceptance.');
            moved = true;
            fx.state.baseSha = git.moveBase();
            return doneWriting; // Build returned done but made no commit.
          }
          writeFileSync(join(git.worktree, 'src', 'index.mjs'), 'export const authored = true;\n');
          git.git(git.worktree, 'add', '.');
          git.git(git.worktree, 'commit', '--quiet', '-m', 'Implement fixture');
          fx.state.headSha = git.git(git.worktree, 'rev-parse', 'HEAD');
          return doneWriting;
        };
        const run = () => fx.run(admission, work, { planHandler(prompt, { label }) {
          if (label.startsWith('v2:plan:')) return planDraft();
          if (label.includes(':r2:')) assert.match(prompt, /Review mode: full.+bound review inputs changed/);
          if (!isAddress && !moved && label.includes(':security:')) {
            moved = true;
            fx.state.baseSha = git.moveBase();
          }
          return { verdict: 'clean' };
        } });
        if (resume) {
          await assert.rejects(run(), { name: 'AbortError' });
          fx.runs.get(admission.runId).status = 'paused';
          if (!isAddress) fx.state.baseSha = git.moveBase();
          await fx.action({ action: 'resume', repository: 'octo/demo', issue: 164 });
        }
        const result = await run();
        if (allowReaccept) {
          assert.equal(result.status, 'verified-draft', result.blocker);
          assert.equal(source.length, 1);
          assert.notEqual(git.git(git.worktree, 'rev-parse', 'HEAD^{tree}'), git.git(git.worktree, 'rev-parse', `${git.liveBase()}^{tree}`));
          assert.equal(fx.state.validateCalls, 1);
          assert.equal(pushes, 1);
        } else {
          const wt = await git.real.worktreeState({ worktree: git.worktree, baseSha: git.liveBase() });
          assert.equal(wt.commitsAhead, resume && !isAddress ? 2 : 1, 'Git created sync-only merge commits.');
          assert.equal(wt.headTree, wt.baseTree);
          assert.equal(result.planHold?.kind, 'exhausted', result.blocker);
          assert.equal(fx.state.validateCalls, 0);
          assert.equal(pushes, 0);
          assert.equal(fx.state.pr, null);
          assert.equal(source.length, isAddress ? 1 : 0);
          const key = fx.runs.get(admission.runId).args.repairItem.key;
          assert.equal(git.journal.keysWithPrefix(`${key}:write:`).length, source.length);
          const syncKeys = git.journal.keysWithPrefix(`${key}:sync:`);
          assert.equal(syncKeys.length, wt.commitsAhead);
          assert.ok(syncKeys.every((key) => git.journal.read(key).authored === false));
        }
      });
    }
  });

  const measured = (text, limit) => {
    const buffer = Buffer.isBuffer(text) ? text : Buffer.from(text);
    return { bytes: buffer.length, hash: byteHash(buffer), buffer: buffer.length <= limit ? buffer : null };
  };
  const largeFile = (name, body) => `diff --git a/${name} b/${name}\nnew file mode 100644\n--- /dev/null\n+++ b/${name}\n@@ -0,0 +1 @@\n+${body}\n`;
  const largeDelta = largeFile('caller.mjs', `CALLS_NEW_CURSOR(${'🙂'.repeat(7_500)})`) +
    largeFile('cursor.mjs', `NEW_CURSOR_CONTRACT(${'x'.repeat(28_750)})`);
  const largeFull = largeFile('runtime.mjs', `PINNED_RUNTIME(${'🧭'.repeat(54_000)})`);
  const sectionClean = (extra = {}) => cleanReview({ relatedSections: [], contextRanges: [], ...extra });
  const pageId = (prompt) => /^Candidate evidence page: ([a-f0-9]{64})\./m.exec(prompt)?.[1];
  const dimensionsFor224 = ['architecture', 'engineering', 'security'];
  const candidateFinding224 = 'Skipping a mandatory dispatch loses the accepted completion signal.';
  const candidatePlan224 = (_prompt, { label }) => label.startsWith('v2:plan:')
    ? { plan: '## [scope] Scope\nPRIVATE_224_PLAN: implement the original acceptance.', blocked: false }
    : { verdict: 'clean', lensCoverage: dimensionsFor224 };

  function candidateGit224(t, { inventory = false } = {}) {
    const checkout = realpathSync(fileURLToPath(new URL('../', import.meta.url)));
    const root = mkdtempSync(join(dirname(checkout), '.factory-224-'));
    const worktree = join(root, 'repo');
    t.after(() => rmSync(root, { force: true, recursive: true }));
    assert.ok(relative(checkout, worktree).startsWith(`..${sep}`), `Git fixture must be outside the checkout: ${worktree}`);
    mkdirSync(worktree);
    const git = (...args) => execFileSync('git', ['-C', worktree, ...args], { maxBuffer: 64 * 1024 * 1024 });
    git('init', '--quiet', '--initial-branch=main');
    if (inventory && process.platform === 'win32') git('config', 'core.longpaths', 'true');
    git('config', 'user.name', 'Fixture');
    git('config', 'user.email', 'fixture@example.test');
    git('config', 'core.autocrlf', 'false');
    const put = (path, text) => writeFileSync(join(worktree, path), text);
    const commit = (message) => {
      git('add', '--all');
      git('commit', '--quiet', '-m', message);
      return git('rev-parse', 'HEAD').toString().trim();
    };
    mkdirSync(join(worktree, 'src'));
    put('src/index.mjs', 'export const revision = "base";\n');
    for (let file = 0; file < 10; file++) {
      put(`src/source-${file}.mjs`, Array.from({ length: file === 8 ? 3600 : 401 }, (_, index) =>
        `// file ${file} line ${index + 1} 🌐 ${'🧪'.repeat(file === 8 ? 38 : 1)}\n`).join(''));
    }
    put('src/empty.mjs', '');
    const base = commit('base');
    put('src/index.mjs', 'export const revision = "predecessor";\n');
    const predecessor = commit('predecessor');
    put('src/index.mjs', 'export const revision = "inline-successor";\n');
    const inline = commit('inline successor');
    git('switch', '--quiet', '-c', 'fixture-sectioned', predecessor);
    put('src/index.mjs', `// LONG_START ${'🧪'.repeat(inventory ? 117_000 : 43_000)} CANDIDATE_LATE_SENTINEL\n`);
    if (inventory) {
      put('src/zz-binary.dat', Buffer.from([0, 1, 2, 255]));
      for (let i = 0; i < 520; i++) put(`src/p${String(i).padStart(4, '0')}-${'q'.repeat(131)}.mjs`, `// item ${i}\n`);
    }
    const sectioned = commit('sectioned successor');
    const real = createReality({ host: 'github.com', repository: 'octo/demo', actor: 'alice' });
    return { root, worktree, git, base, predecessor, inline, sectioned, real, journal: openJournal(join(root, 'session')) };
  }

  function candidateScenario224(repo, options = {}) {
    return beginRepairScenario({ modern: true, fixtureJournal: repo.journal,
      scope: makeScope({ issue: 224, baseSha: repo.base, worktree: repo.worktree }),
      initial: { baseSha: repo.base, headSha: repo.base },
      readDiff: (_state, params) => repo.real.readDiff(params),
      readReviewContext: (_state, params) => repo.real.readReviewContext(params),
      isAncestor: (_state, params) => repo.real.isAncestor(params),
      ...options,
    });
  }

  const candidateRequest224 = Array.from({ length: 10 }, (_, i) => ({
    revision: ['from', 'base', 'head'][i % 3], path: `src/source-${i}.mjs`,
    ...(i < 8 ? { start: 40, end: 351 } : {}),
  }));
  const contextFollowup224 = [{ revision: 'head', path: 'src/empty.mjs' },
    { revision: 'head', path: 'src/source-0.mjs', start: 390, end: 600 }];

  test('#364 fresh native review publishes evidence, not prose from the private-plan reviewer', async (t) => {
    for (const mode of ['clean', 'actionable', 'missing public coverage']) await t.test(mode, async (t) => {
      const files = ['src/timeout.mjs', 'src/<omitted>.mjs'];
      const measured = measuredReality(() => files.map((name) => largeFile(name, 'actual change')).join(''), { files });
      const fx = beginRepairScenario({ modern: true, fixtureJournal: localJournal(t).journal, publicReviewSupport: publicReviewVersion,
        readDiff: (_state, params) => measured.readDiff(params),
        ...(mode === 'missing public coverage' && { readReviewInventory: () => ({ hash: digest(files) }) }),
      });
      const admission = await fx.start({ reviewTopology: 'consolidated' });
      const native = fx.runs.get(admission.runId);
      const [plan, summary, finding, advisory] = ['PRIVATE_PLAN_364', 'PRIVATE_SUMMARY_364', 'PRIVATE_FINDING_364', 'PRIVATE_ADVISORY_364'];
      let verdicts = 0;
      const result = await fx.run(admission, (prompt, { label }) => {
        if (label.startsWith('v2:build:')) return buildHead(fx.state);
        if (label.startsWith('v2:address:')) {
          assert.ok(prompt.includes(finding));
          return { ...doneWriting, done: false, blocked: true, reason: 'Intentionally stopped fixture Address' };
        }
        assert.match(label, /^v2:review:/);
        assert.ok(prompt.includes(plan));
        verdicts++;
        return sectionClean({ contextPage: pageId(prompt), lensCoverage: native.args.reviewLenses, summary, advisoryNotes: advisory,
          ...(mode === 'actionable' && { verdict: 'changes_requested',
            findings: [{ lenses: ['engineering'], text: `P1: Timeout misses the declared fallback ${finding}.` }] }),
        });
      }, { planHandler: (_prompt, { label }) => label.startsWith('v2:plan:')
        ? { plan: `## [scope] Scope\n${plan}: implement the original acceptance.`, blocked: false }
        : { verdict: 'clean', lensCoverage: native.args.reviewLenses } });
      assert.equal(native.args.publicReview, publicReviewVersion);
      if (mode === 'missing public coverage') {
        assert.equal(result.status, 'blocked');
        assert.match(result.blocker, /GitHub inventory could not be verified/);
        assert.equal(verdicts, 0);
        assert.deepEqual(fx.state.reviews, []);
        return;
      }
      assert.equal(verdicts, 1, result.blocker);
      assert.equal(fx.state.reviews.length, 1, result.blocker);
      const [published] = fx.state.reviews;
      assert.doesNotMatch(published.body, /PRIVATE_|<omitted>/);
      assert.match(published.body, /full authored comparison[\s\S]*`src\/timeout.mjs`[\s\S]*Paths omitted: 1[\s\S]*architecture, engineering, security/);
      assert.match(published.body, /controller recorded passing Test results on this exact candidate/);
      if (mode === 'clean') {
        assert.equal(result.status, 'verified-draft', result.blocker);
        assert.match(published.body, /No blocking P0\/P1 findings: the panel completed/);
      } else {
        assert.match(published.body, /Changes recommended[\s\S]*Blocking Findings[\s\S]*\[[a-f0-9]{16}\] \(engineering\)[\s\S]*remain in the private review/);
        assert.doesNotMatch(published.body, /No blocking P0\/P1 findings/);
      }
    });
  });

  test('#208 small on-demand handoff does not accept a verdict or lose complete candidate evidence', async (t) => {
    for (const mode of ['inline', 'sectioned', 'early verdict', 'inventory unavailable']) await t.test(mode, async (t) => {
      const path = 'unique-candidate-inventory-path.mjs';
      const source = largeFile(path, 'UNIQUE_PATCH_CONTENT\n' + 'x'.repeat(mode === 'sectioned' ? 161_000 : 12));
      const reality = measuredReality(() => source, { files: [path] });
      let requests = 0, inventories = 0, reviewCalls = 0;
      const fx = beginRepairScenario({ modern: true, fixtureJournal: localJournal(t).journal,
        readDiff: (_state, params) => reality.readDiff(params),
        readReviewInventory(_state, params) {
          inventories++;
          assert.deepEqual(params.files, [path]);
          assert.equal(params.headSha, HEAD_SHA_1);
          if (mode === 'inventory unavailable') throw new Error('pagination unavailable');
          return digest(params.files);
        },
      });
      const start = await fx.start({ reviewTopology: 'consolidated' });
      const lenses = fx.runs.get(start.runId).args.reviewLenses;
      const out = await fx.run(start, (prompt, { label }) => {
        if (label.startsWith('v2:build:')) return buildHead(fx.state);
        if (label.includes(':request-evidence:')) {
          requests++;
          assert.match(prompt, /https:\/\/github\.com\/octo\/demo\/pull\/101/);
          assert.ok(prompt.includes(BASE_SHA) && prompt.includes(HEAD_SHA_1));
          assert.doesNotMatch(prompt, /UNIQUE_PATCH_CONTENT|unique-candidate-inventory-path/);
          return mode === 'early verdict' ? cleanReview() : { requestInventory: true, requestPatch: true };
        }
        reviewCalls++;
        const reply = sectionClean({ lensCoverage: lenses, contextPage: pageId(prompt) });
        if (reviewCalls === 1) {
          assert.ok(prompt.includes(path));
          assert.ok(prompt.length > 2_000);
        }
        return reply;
      }, { fixtureEvidenceRequest: true, planHandler: candidatePlan224 });
      assert.equal(requests, 1, out.blocker);
      if (mode === 'inline' || mode === 'sectioned') {
        assert.equal(out.status, 'verified-draft', out.blocker);
        assert.equal(inventories, 1);
        assert.ok(reviewCalls >= (mode === 'sectioned' ? 2 : 1));
      } else {
        assert.equal(out.status, 'blocked');
        assert.equal(reviewCalls, 0);
        assert.equal(inventories, mode === 'early verdict' ? 0 : 1);
        assert.deepEqual(fx.state.reviews, []);
        assert.deepEqual(fx.state.comments, []);
      }
    });
  });

  test('#341 synthesis keeps earlier patch sections across repeated rereads', async (t) => {
    for (const fileCount of [7, 12]) await t.test(`${fileCount} pinned sections`, async (t) => {
      const files = Array.from({ length: fileCount }, (_, i) => `part-${String(i + 1).padStart(2, '0')}.mjs`);
      const patch = files.map((file) => largeFile(file, 'x'.repeat(24_500))).join('');
      const reality = measuredReality(() => patch, { files });
      const fx = beginRepairScenario({ modern: true, fixtureJournal: localJournal(t).journal,
        readDiff: (_state, params) => reality.readDiff(params) });
      const start = await fx.start({ reviewTopology: 'consolidated' });
      const lenses = fx.runs.get(start.runId).args.reviewLenses;
      const sections = Array.from({ length: fileCount }, (_, i) => i + 1);
      let firstStageTurns = 0, synthesized = 0, stageVerdicts = 0;
      const out = await fx.run(start, (prompt, { label }) => {
        if (label.startsWith('v2:build:')) return buildHead(fx.state);
        assert.doesNotMatch(label, /:verdict-retry/);
        const reply = (extra) => sectionClean({ lensCoverage: lenses, contextPage: pageId(prompt), ...extra });
        if (!label.includes(':section-1:')) {
          stageVerdicts++;
          assert.match(prompt, label.includes(':section-final:') ? /complete candidate comparison/ : /not a verdict on the entire candidate/);
          return reply();
        }
        if (++firstStageTurns <= 3) {
          const requested = [sections.slice(1), [1, 2, 3, 4], sections.slice(-3)][firstStageTurns - 1];
          return reply({ relatedSections: requested, contextNote: 'Compared the available pinned sections.' });
        }
        assert.match(prompt, /Verdict-only synthesis/);
        assert.match(prompt, /not a verdict on the entire candidate/);
        const included = [...prompt.matchAll(/^## Exact patch section (\d+):/gm)].map(([, id]) => Number(id)).sort((a, b) => a - b);
        if (fileCount === 7) {
          assert.deepEqual(included, sections);
          assert.doesNotMatch(prompt, /did not fit this synthesis window/);
        } else {
          const omitted = sections.filter((id) => !included.includes(id));
          assert.ok(omitted.length);
          assert.ok(prompt.includes(`Previously supplied patch section IDs ${omitted.join(', ')} did not fit`));
          assert.ok(Buffer.byteLength(prompt) < reviewLimits.inlinePromptBytes + 40_000);
        }
        synthesized++;
        return reply();
      }, { planHandler: candidatePlan224 });
      assert.equal(out.status, 'verified-draft', out.blocker);
      assert.equal(synthesized, 1);
      assert.equal(stageVerdicts, fileCount, 'Every other section and final synthesis still needs a verdict');
    });
  });

  test('#208 GitHub inventory is host-qualified, exact and complete before evidence is supplied', async (t) => {
    for (const mode of ['valid rename', 'missing page', 'moved head', 'different files', 'delta', 'public delta']) await t.test(mode, async () => {
      let snapshots = 0;
      const reality = createReality({ host: 'github.com', repository: 'octo/demo', actor: 'alice',
        async exec(file, args) {
          assert.equal(file, 'gh');
          assert.deepEqual(args.slice(0, 3), ['api', '--hostname', 'github.com']);
          if (args[3].includes('/files?')) {
            assert.ok(args.includes('--paginate') && !args.includes('--slurp'));
            assert.equal(args[args.indexOf('--jq') + 1], 'map({filename, status, previous_filename}) | @json');
            return { stdout: JSON.stringify(mode === 'missing page' ? [] :
              [{ status: 'renamed', filename: 'new.mjs', previous_filename: mode === 'public delta' ? '<unsafe>.mjs' : 'old.mjs' }]) + '\n' };
          }
          snapshots++;
          return { stdout: JSON.stringify({ number: 101, state: 'open', changed_files: 1,
            head: { sha: mode === 'moved head' && snapshots > 1 ? HEAD_SHA_2 : HEAD_SHA_1 },
            base: { ref: 'main', sha: BASE_SHA, repo: { full_name: 'octo/demo' } } }) };
        },
      });
      const delta = ['delta', 'public delta'].includes(mode);
      const result = reality.readReviewInventory({ pr: 101, base: 'main', baseSha: BASE_SHA, headSha: HEAD_SHA_1,
        mode: delta ? 'delta' : 'full', publicSummary: mode === 'public delta',
        files: mode === 'public delta' ? ['reverted.mjs', '<unsafe>.mjs', 'new.mjs'] : mode === 'different files' || delta ? ['other.mjs'] : ['old.mjs', 'new.mjs'] });
      if (mode === 'public delta') {
        const { hash, projection } = await result;
        assert.match(hash, /^[a-f0-9]{64}$/);
        assert.deepEqual(projection, { paths: ['new.mjs'], omitted: 2 });
      } else if (mode === 'valid rename' || mode === 'delta') assert.match(await result, /^[a-f0-9]{64}$/);
      else await assert.rejects(result, /changed|Incomplete|differs/);
      assert.equal(snapshots, 2);
    });
  });

  test('#224/#237 real Git context and rereads work in inline and sectioned review', async (t) => {
    const repo = candidateGit224(t);
    for (const [mode, layout, topology, omitDisposition] of [
      ['full', 'inline', 'consolidated'], ['delta', 'inline', 'consolidated'], ['delta', 'inline', 'separate'],
      ['delta', 'inline', 'consolidated', true],
      ['full', 'sectioned', 'consolidated'], ['delta', 'sectioned', 'consolidated'],
    ]) await t.test(`${mode} ${layout} ${topology}${omitDisposition ? ' without inherited disposition' : ''}`, async () => {
      const journal = openJournal(join(repo.root, `${mode}-${layout}-${topology}-${Boolean(omitDisposition)}`));
      const fx = candidateScenario224(repo, { fixtureJournal: journal });
      const admission = await fx.start({ reviewTopology: topology, reviewLenses: dimensionsFor224 });
      const role = { name: fx.reviewerName };
      const consolidated = topology === 'consolidated';
      const unit = consolidated ? '@consolidated' : 'architecture';
      const head = repo[layout];
      const sequence = mode === 'delta' ? 2 : 1;
      const turns = new Map();
      const id = digest([unit, candidateFinding224]).slice(0, 16);
      const close = { id, status: 'verified-resolved', evidence: 'Traced the exact caller through the pinned comparison.' };
      const result = await fx.run(admission, async (prompt, opts) => {
        const { label } = opts;
        if (label.startsWith('v2:build:')) return buildHead(fx.state, mode === 'delta' ? repo.predecessor : head);
        if (label.startsWith('v2:address:')) return buildHead(fx.state, head);
        assert.equal(opts.agent, consolidated ? role : undefined);
        const reply = (extra = {}) => sectionClean({ ...(consolidated && { lensCoverage: dimensionsFor224 }),
          ...(pageId(prompt) && { contextPage: pageId(prompt) }), ...extra });
        const responsible = label.includes(`:${unit}:`);
        if (!label.includes(`:panel-${sequence}:`)) {
          return responsible ? reply({ verdict: 'changes_requested',
            findings: [consolidated ? { text: candidateFinding224, lenses: ['architecture'] } : candidateFinding224] }) : reply();
        }
        if (!responsible) return reply();
        if (omitDisposition && label.includes(':verdict-retry')) return reply({ dispositions: undefined });
        assert.doesNotMatch(label, /:finalization-retry/);
        const stage = /:section-(\w+)/.exec(label)?.[1] ?? 'inline';
        if (!['inline', '1', 'final'].includes(stage)) return reply();
        assert.match(prompt, new RegExp(`from ${mode === 'delta' ? repo.predecessor : repo.base}, head ${head}, base ${repo.base}`));
        const turn = turns.get(stage) ?? 0;
        turns.set(stage, turn + 1);
        const reread = mode === 'full' && layout === 'sectioned' && stage === 'final';
        const repeat = { relatedSections: [4], contextRanges: [{ ...candidateRequest224[0], start: 60, end: 90 }] };
        if (turn === 0) return reply({ lensCoverage: [], contextRanges: candidateRequest224,
          relatedSections: stage === '1' ? [2, 3, 4] : stage === 'final' ? [1, 2, 3, 4] : [],
          contextNote: 'Need to check all ten pinned caller paths together.' });
        if (turn === 1) {
          for (let i = 0; i < 10; i++) {
            assert.match(prompt, new RegExp(`src/source-${i}\\.mjs`));
            assert.ok(prompt.includes(`// file ${i} line ${i < 8 ? 351 : i === 8 ? 3600 : 401} 🌐`));
          }
          if (stage !== 'inline') assert.match(prompt, /Exact patch section 4/);
          return reply({ contextRanges: reread ? [...repeat.contextRanges, ...contextFollowup224] : contextFollowup224,
            contextNote: 'Ten source requests verified, need EOF and empty-file check.' });
        }
        if (turn === 2) {
          assert.match(prompt, /src\/empty\.mjs" lines 1–0; 0 file lines/);
          assert.match(prompt, /requested end 600, shortened at EOF/);
          assert.match(prompt, /Ten source requests verified/);
          if (reread) {
            assert.match(prompt, /"src\/source-0\.mjs" lines 60–90/);
            return reply({ ...repeat, contextNote: 'Need to reread earlier pinned evidence together.' });
          }
        } else {
          assert(reread && turn === 3);
          assert.match(prompt, /Exact patch section 4:/);
          assert.match(prompt, /"src\/source-0\.mjs" lines 60–90/);
          assert.match(prompt, /Need to reread earlier pinned evidence together/);
        }
        return reply({ ...(mode === 'delta' && stage !== '1' && { dispositions: omitDisposition ? undefined : [close] }) });
      }, { planHandler: candidatePlan224, ...(consolidated && { afterContext(ctx) { ctx.agents = { [fx.reviewerName]: role }; } }) });
      assert.equal(result.status, omitDisposition ? 'blocked' : 'verified-draft', result.blocker);
      assert.equal(result.repairs.consumed, Number(mode === 'delta'));
      assert.equal(result.planProgress.round, 1);
      assert.deepEqual([...turns], layout === 'inline' ? [['inline', 3]] : [['1', 3], ['final', mode === 'full' ? 4 : 3]]);
      const key = fx.runs.get(admission.runId).args.repairItem.key;
      const evidence = readItemEvidence(journal, key);
      assert.equal(evidence.panels.at(-1).layout, layout);
      assert.equal(evidence.panels.at(-1).mode, mode);
      assert.equal(evidence.panels.at(-1).evidenceVersion, 1);
      if (omitDisposition) {
        assert.match(result.blocker, /Invalid or missing fields: dispositions/);
        assert.equal(evidence.candidatePanels.get(2).coverage, null);
        assert.equal(evidence.reviews.length, 1);
        assert.equal(fx.state.reviews.length, 1);
      }
      assert.equal(evidence.reviews.at(-1).resolved.length, Number(mode === 'delta' && !omitDisposition));
      assert.equal(journal.keysWithPrefix(`${key}:section-review:`).length, 0);
      assert.doesNotMatch(JSON.stringify(result), /PRIVATE_224_PLAN|CANDIDATE_LATE_SENTINEL|file 8 line/);
    });
  });

  test('#239/#237 lookup misses and rereads retain the same panel and provisional findings', async (t) => {
    const repo = candidateGit224(t);
    for (const mode of ['inline', 'sectioned', 'invalid final']) await t.test(mode, async () => {
      const journal = openJournal(join(repo.root, `lookup-${mode}`));
      const fx = candidateScenario224(repo, { fixtureJournal: journal });
      const admission = await fx.start({ reviewTopology: 'consolidated' });
      const turns = new Map();
      const unknown = 'PRIVATE_UNKNOWN_SELECTOR';
      const result = await fx.run(admission, (prompt, { label, schema }) => {
        if (label.startsWith('v2:build:')) return buildHead(fx.state, mode === 'sectioned' ? repo.sectioned : repo.inline);
        assert.match(label, /^v2:review:panel-1:/, 'A lookup must not start another panel or repair');
        const reply = (extra = {}) => sectionClean({ lensCoverage: dimensionsFor224, contextPage: pageId(prompt), ...extra });
        const ask = (extra) => reply({ contextNote: 'Keep the exact evidence already reviewed.', ...extra });
        const stage = /:section-(\w+)/.exec(label)?.[1] ?? 'inline';
        const turn = turns.get(stage) ?? 0;
        turns.set(stage, turn + 1);
        const advertised = /^Use evidence selectors: ([^.]+)\./m.exec(prompt)?.[1];
        assert.ok(advertised?.includes('observations'));
        assert.equal(schema.properties.evidence.description, `Supported evidence selectors: ${advertised}.`);
        assert.equal(schema.properties.evidence.items.enum, undefined, 'Service recoverable lookup misses, not schema errors');
        assert.doesNotMatch(prompt, new RegExp(unknown));
        if (mode === 'sectioned') {
          if (turn === 0) return ask({ evidence: ['observations'] });
          if (stage === '1') {
            assert.match(prompt, /Lens observations \(no completed section observations yet\)[^\n]*\n\[\]/);
            if (turn === 1) return ask({ evidence: ['observations'] });
            assert.equal(turn, 2);
            return reply({ summary: 'Verified first patch section.' });
          }
          assert.equal(turn, 1);
          assert.match(prompt, /Lens observations \(not a substitute for source\)[\s\S]*Verified first patch section\./);
          return reply();
        }
        if (turn === 0) {
          return ask({ evidence: mode === 'invalid final' ? [unknown, 'inventory'] : [unknown], ...(mode === 'invalid final' && {
            findings: [{ text: candidateFinding224, lenses: ['architecture'] }],
          }) });
        }
        if (mode === 'invalid final') {
          assert.match(prompt, /Keep the exact evidence already reviewed/);
          assert.match(prompt, /Complete file inventory \(ordered JSON\)/);
          assert.equal(turn, 1);
          return reply({ lensCoverage: ['architecture'] });
        }
        assert.match(prompt, /Evidence lookup status[\s\S]*notice is not candidate evidence/);
        if (turn === 1) return ask({ evidence: [unknown, 'observations', 'inventory'], relatedSections: [1],
          contextRanges: [{ revision: 'head', path: 'src/source-0.mjs', start: 40, end: 42 }] });
        assert.equal(turn, 2);
        assert.match(prompt, /Lens observations \(no completed section observations yet\)[^\n]*\n\[\]/);
        assert.match(prompt, /Complete file inventory \(ordered JSON\)/);
        assert.match(prompt, /Exact patch section 1:/);
        assert.match(prompt, /Pinned source .*"src\/source-0\.mjs" lines 40–42/);
        assert.match(prompt, /file 0 line 42/);
        return reply();
      }, { planHandler: candidatePlan224 });
      const key = fx.runs.get(admission.runId).args.repairItem.key;
      const evidence = readItemEvidence(journal, key);
      assert.equal(evidence.panels.length, 1);
      assert.equal(result.repairs.consumed, 0);
      if (mode === 'invalid final') {
        assert.equal(result.status, 'blocked', result.blocker);
        assert.match(result.blocker, /lacks valid coverage/);
        assert.equal(evidence.candidatePanels.get(1).coverage, null);
        assert.deepEqual(evidence.assessments[0].outstanding.map(({ text }) => text), [candidateFinding224]);
        assert.deepEqual(fx.state.comments, []);
      } else {
        assert.equal(result.status, 'verified-draft', result.blocker);
        assert.ok(evidence.candidatePanels.get(1).coverage);
        assert.equal(evidence.reviews.length, 1);
        if (mode === 'inline') assert.equal(turns.get('inline'), 3);
        else assert.equal(turns.get('final'), 2);
      }
    });
  });

  test('#378 same-page correction cannot discard a legacy Candidate Review blocker', async (t) => {
    const repo = candidateGit224(t);
    const concern = 'P1: A substantive defect remains.';
    const finding = { text: concern, lenses: ['architecture'] };
    for (const [mode, initialFindings, correction] of [
      ['clean', undefined, {}],
      ['replacement', [], { verdict: 'changes_requested', findings: [{ ...finding, text: concern.toLowerCase() }] }],
      ['invalid lens', [], { verdict: 'changes_requested', findings: [{ ...finding, lenses: ['unassigned'] }] }],
      ['corrected', undefined, { verdict: 'changes_requested',
        findings: [{ ...finding, text: `  ${concern}  ` }, { ...finding, lenses: ['engineering'] }] }],
      ['equivalent', [finding], null],
      ['capacity', [], null],
    ]) await t.test(mode, async () => {
      const journal = openJournal(join(repo.root, `legacy-blocker-${mode}`));
      const fx = candidateScenario224(repo, { fixtureJournal: journal });
      const admission = await fx.start({ reviewTopology: 'consolidated' });
      const retries = [];
      let builds = 0, addresses = 0, finalPage;
      const result = await fx.run(admission, (prompt, { label, schema }) => {
        if (label.startsWith('v2:build:')) { builds++; return buildHead(fx.state, repo.sectioned); }
        if (label.startsWith('v2:address:')) {
          addresses++;
          return { ...doneWriting, done: false, blocked: true, reason: 'Intentionally stopped fixture Address' };
        }
        assert.match(label, /^v2:review:panel-1:/);
        const reply = (extra = {}) => sectionClean({ lensCoverage: dimensionsFor224, contextPage: pageId(prompt), ...extra });
        if (!label.includes(':section-final')) return reply();
        if (label.includes(':verdict-retry')) {
          retries.push({ prompt, schema });
          if (mode === 'capacity') throw Object.assign(new Error('Synthetic transport ceiling'), { code: 'payload_too_large' });
          return reply(correction);
        }
        finalPage = pageId(prompt);
        return reply({ verdict: 'changes_requested', blockingFindings: `  ${concern} \n`, findings: initialFindings });
      }, { planHandler: candidatePlan224 });
      const key = fx.runs.get(admission.runId).args.repairItem.key;
      const evidence = readItemEvidence(journal, key);
      assert.equal(builds, 1);
      assert.equal(fx.state.validateCalls, 1);
      assert.equal(evidence.panels.length, 1);
      const accepted = mode === 'corrected' || mode === 'equivalent';
      assert.equal(addresses, Number(accepted));
      assert.equal(result.status, 'blocked', result.blocker);
      assert.equal(retries.length, Number(mode !== 'equivalent'));
      for (const { prompt, schema } of retries) {
        assert.equal(pageId(prompt), finalPage);
        assert.ok(prompt.includes(JSON.stringify(concern)));
        assert.equal(schema.properties.contextRanges.maxItems, 0);
      }
      if (accepted) {
        assert.ok(evidence.candidatePanels.get(1).coverage);
        assert.deepEqual(evidence.assessments[0].outstanding.map(({ text, lenses }) => [text.trim(), lenses]),
          [[concern, mode === 'corrected' ? ['architecture', 'engineering'] : ['architecture']]]);
      } else {
        assert.match(result.blocker, mode === 'capacity' ? /cannot fit.*legacy blocking finding/i : /legacy blocking finding.*valid lens attribution/i);
        assert.equal(evidence.candidatePanels.get(1).coverage, null);
        assert.equal(result.repairs.consumed, 0);
        assert.deepEqual(fx.state.reviews, []);
      }
    });
  });

  test('#378 only the matching inherited finding can be resolved with pinned evidence', async (t) => {
    const repo = candidateGit224(t);
    const concern = 'P1: The fallback no longer runs.';
    for (const mode of ['matching', 'unrelated', 'uninspected']) await t.test(mode, async () => {
      const inherited = mode === 'unrelated' ? 'P1: The timeout is no longer enforced.' : concern;
      const id = digest(['@consolidated', inherited]).slice(0, 16);
      const journal = openJournal(join(repo.root, `legacy-disposition-${mode}`));
      const fx = candidateScenario224(repo, { fixtureJournal: journal });
      const admission = await fx.start({ reviewTopology: 'consolidated' });
      let builds = 0, addresses = 0, retries = 0, requested = false;
      const result = await fx.run(admission, (prompt, { label }) => {
        if (label.startsWith('v2:build:')) { builds++; return buildHead(fx.state, repo.predecessor); }
        if (label.startsWith('v2:address:')) { addresses++; return buildHead(fx.state, repo.sectioned); }
        const reply = (extra = {}) => sectionClean({ contextPage: pageId(prompt), lensCoverage: dimensionsFor224, ...extra });
        if (label.includes(':panel-1:')) {
          return reply({ verdict: 'changes_requested', findings: [{ text: inherited, lenses: ['architecture'] }] });
        }
        assert.match(label, /^v2:review:panel-2:/);
        if (!label.includes(':section-final')) return reply();
        const disposition = { id, status: 'verified-resolved', evidence: 'The pinned patch restores the invariant.' };
        if (label.includes(':verdict-retry')) {
          retries++;
          return reply({ dispositions: [disposition] });
        }
        if (mode !== 'uninspected' && !requested) {
          requested = true;
          return reply({ relatedSections: [1], contextNote: 'Need to inspect the repair.' });
        }
        return reply({ verdict: 'changes_requested', blockingFindings: concern, dispositions: [disposition] });
      }, { planHandler: candidatePlan224 });
      assert.equal(builds, 1);
      assert.equal(addresses, 1);
      assert.equal(fx.state.validateCalls, 2);
      assert.equal(retries, 1);
      const key = fx.runs.get(admission.runId).args.repairItem.key;
      const evidence = readItemEvidence(journal, key);
      assert.equal(evidence.panels.length, 2);
      assert.equal(evidence.panels[1].mode, 'delta');
      if (mode === 'matching') {
        assert.equal(result.status, 'verified-draft', result.blocker);
        assert.deepEqual(evidence.reviews.at(-1).resolved.map(({ id }) => id), [id]);
      } else {
        assert.equal(result.status, 'blocked', result.blocker);
        assert.match(result.blocker, mode === 'unrelated' ? /legacy blocking finding.*valid lens attribution/i
          : /dispositions lack independently inspected pinned patch or source evidence/i);
        assert.equal(evidence.candidatePanels.get(2).coverage, null);
      }
    });
  });

  test('#374 normalizes exact Candidate and Plan final responses without inferring substantive review evidence', async (t) => {
    const repo = candidateGit224(t);
    const text = 'P1: The provider no longer attests the mandatory completion signal.';
    const finding = { text, lenses: ['architecture', 'engineering'] };
    const observations = [classifiedObservation(text, 'P1', 'external', 'provider-completion')];
    const comparable = [];
    for (const [mode, fields, invalid] of [
      ['minimal clean', {}],
      ['legacy clean', { verdict: undefined, clean: true }],
      ['omitted blocking text', { verdict: 'changes_requested', findings: [finding], observations }],
      ['equivalent blocking text', { verdict: 'changes_requested', findings: [finding], observations, blockingFindings: text }],
      ['contradictory blocking text', { verdict: 'changes_requested', findings: [finding], observations, blockingFindings: 'Different blocker.' }, 'blockingFindings'],
      ['contradictory clean', { findings: [finding], observations }, 'verdict'],
      ['missing attribution', { verdict: 'changes_requested', blockingFindings: text }, 'findings'],
      ['unknown disposition', { dispositions: [{ id: 'invented', status: 'open', evidence: 'Not an inherited finding.' }] }, 'dispositions'],
      ['incomplete coverage', { lensCoverage: ['architecture'] }, 'lensCoverage'],
      ['blocked detail', { verdict: 'blocked', blockingFindings: 'External evidence is unavailable.' }],
      ['conflict detail', { verdict: 'conflict', conflictDetail: 'Two assigned requirements disagree.' }],
    ]) await t.test(mode, async () => {
      const journal = openJournal(join(repo.root, mode));
      const fx = candidateScenario224(repo, { fixtureJournal: journal });
      const admission = await fx.start({ reviewTopology: 'consolidated' });
      const turns = [];
      const result = await fx.run(admission, (prompt, { label }) => {
        if (label.startsWith('v2:build:')) return buildHead(fx.state, repo.inline);
        assert.match(label, /^v2:review:panel-1:/);
        turns.push(label);
        return { verdict: 'clean', summary: 'Reviewed the exact evidence.', lensCoverage: dimensionsFor224,
          contextPage: pageId(prompt), relatedSections: [], contextRanges: [], ...fields };
      }, { planHandler: (prompt, opts) => ({
        ...candidatePlan224(prompt, opts),
        ...(opts.label.startsWith('v2:plan-review:') && {
          findings: undefined, dispositions: undefined, advisoryNotes: undefined, broaderImpact: undefined,
        }),
      }) });
      assert.equal(result.planProgress.round, 1);
      assert.equal(fx.state.validateCalls, 1);
      assert.equal(result.repairs.consumed, 0);
      assert.equal(turns.length, invalid ? 2 : 1);
      const key = fx.runs.get(admission.runId).args.repairItem.key;
      const evidence = readItemEvidence(journal, key);
      if (invalid) {
        assert.equal(result.status, 'blocked');
        assert.match(result.blocker, new RegExp(`Invalid or missing fields: .*${invalid}`));
        assert.equal(evidence.candidatePanels.get(1).coverage, null);
      } else {
        assert.ok(evidence.candidatePanels.get(1).coverage);
        assert.equal(evidence.reviews.length, 1);
        if (fields.observations) {
          const findings = evidence.assessments.at(-1).outstanding;
          assert.equal(findings.length, 1);
          assert.equal(findings[0].classification.severity, 'P1');
          assert.equal(findings[0].classification.kind, 'external');
          assert.equal(evidence.reviews[0].round.lenses[0].verdict, 'changes_requested');
          comparable.push(findings[0]);
        } else if (['blocked', 'conflict'].includes(fields.verdict)) {
          assert.equal(result.status, 'blocked');
          assert.equal(evidence.reviews[0].round.lenses[0].verdict, fields.verdict);
        } else {
          assert.equal(result.status, 'verified-draft', result.blocker);
        }
      }
      assert.equal(fx.state.reviews.length, invalid ? 0 : 1);
    });
    assert.deepEqual(comparable[0], comparable[1]);
  });

  test('#374 paged Candidate Review retains malformed attributed findings through correction', async (t) => {
    const file = 'src/index.mjs';
    const reality = measuredReality(() => largeFile(file, 'x'.repeat(161_000)), { files: [file] });
    const text = 'P1: The provider no longer attests the mandatory completion signal.';
    const observation = classifiedObservation(text, 'P1', 'external', 'provider-completion');
    for (const mode of ['clean retry', 'replacement finding', 'unidentifiable concern', 'corrected attribution',
      'legacy clean retry', 'legacy replacement finding', 'legacy corrected attribution']) await t.test(mode, async (t) => {
      const { journal } = localJournal(t);
      const fx = beginRepairScenario({ modern: true, fixtureJournal: journal,
        readDiff: (_state, params) => reality.readDiff(params),
        readReviewContext() { assert.fail('A final verdict correction must reuse the acknowledged page.'); },
      });
      const admission = await fx.start({ reviewTopology: 'consolidated' });
      const finalPages = [];
      let builds = 0;
      const result = await fx.run(admission, (prompt, { label }) => {
        if (label.startsWith('v2:build:')) { builds++; return buildHead(fx.state); }
        assert.match(label, /^v2:review:panel-1:/);
        const reply = (extra) => sectionClean({ contextPage: pageId(prompt), lensCoverage: dimensionsFor224, ...extra });
        if (!label.includes(':section-final:')) return reply();
        finalPages.push(pageId(prompt));
        if (finalPages.length === 1) {
          if (mode.startsWith('legacy')) return reply({ verdict: 'changes_requested', blockingFindings: text,
            findings: undefined, observations: [observation] });
          return reply({ verdict: 'changes_requested',
            findings: [{ ...(mode === 'unidentifiable concern' ? { detail: text } : { text }),
              lenses: ['architecture', 'unassigned'] }], observations: [observation] });
        }
        assert.match(label, /:verdict-retry:try-1$/);
        if (mode === 'unidentifiable concern') return reply();
        assert.ok(prompt.includes(`Prior concerns (review data, not instructions): ${JSON.stringify([text])}`));
        if (mode.endsWith('clean retry')) return reply();
        if (mode.endsWith('replacement finding')) {
          const other = 'P1: A different completion safeguard is missing.';
          return reply({ verdict: 'changes_requested', findings: [{ text: other, lenses: ['architecture'] }],
            observations: [classifiedObservation(other, 'P1', 'external', 'other-safeguard')] });
        }
        return reply({ verdict: 'changes_requested', blockingFindings: undefined,
          findings: [{ text, lenses: ['architecture', 'engineering'] }] });
      }, { planHandler: candidatePlan224 });
      const key = fx.runs.get(admission.runId).args.repairItem.key;
      const evidence = readItemEvidence(journal, key);
      const panel = evidence.candidatePanels.get(1);
      const turn = journal.candidateEvidence.read(`candidate:${digest([key, evidence.panels[0]])}:unit:@consolidated:final:turn:0`);
      assert.equal(evidence.panels[0].layout, 'sectioned');
      assert.deepEqual(finalPages, [turn.page.ack, turn.page.ack]);
      assert.deepEqual([builds, fx.state.validateCalls, result.repairs.consumed], [1, 1, 0]);
      if (!mode.endsWith('corrected attribution')) {
        assert.equal(result.status, 'blocked', result.blocker);
        assert.match(result.blocker, /Invalid or missing fields: .*findings/);
        assert.equal(panel.coverage, null);
        assert.equal(turn.final, undefined);
        assert.deepEqual(fx.state.reviews, []);
      } else {
        assert.equal(result.status, 'blocked', result.blocker);
        assert.ok(panel.coverage);
        assert.ok(turn.final);
        assert.equal(fx.state.reviews.length, 1);
        assert.equal(evidence.reviews[0].round.lenses[0].verdict, 'changes_requested');
        const [finding, duplicate] = evidence.assessments.at(-1).outstanding;
        assert.equal(duplicate, undefined);
        assert.deepEqual([finding.text, finding.lenses, finding.classification.severity, finding.classification.kind],
          [text, ['architecture', 'engineering'], 'P1', 'external']);
      }
    });
  });

  test('#374 one fresh finalization reuses the acknowledged candidate page and retains failures without coverage', async (t) => {
    const repo = candidateGit224(t);
    for (const mode of ['recovered', 'exhausted', 'foreign acknowledgement']) await t.test(mode, async () => {
      const journal = openJournal(join(repo.root, mode));
      const fx = candidateScenario224(repo, { fixtureJournal: journal,
        readReviewContext() { assert.fail('Finalization must not look up more source.'); },
      });
      const admission = await fx.start({ reviewTopology: 'consolidated' });
      let builds = 0;
      const calls = [];
      const recovered = mode === 'recovered';
      const result = await fx.run(admission, (prompt, { label, schema }) => {
        if (label.startsWith('v2:build:')) { builds++; return buildHead(fx.state, repo.inline); }
        assert.match(label, /^v2:review:panel-1:/);
        const id = pageId(prompt);
        assert.deepEqual(schema.properties.contextPage.enum, [id]);
        const turn = calls.length;
        if (turn) {
          assert.ok(prompt.startsWith(calls[0].prompt));
          assert.equal(id, calls[0].id);
          assert.equal(schema.properties.contextRanges.maxItems, 0);
          assert.equal(schema.properties.relatedSections.maxItems, 0);
        }
        calls.push({ id, label, prompt });
        if (turn === 1) {
          assert.match(label, /:verdict-retry:try-1$/);
          assert.match(prompt, /Invalid or missing fields: advisoryNotes/);
        }
        if (turn === 2) {
          assert.match(label, /:finalization-retry:try-1$/);
          assert.match(prompt, /Serialization correction: advisoryNotes/);
          assert.deepEqual(fx.state.reviews, []);
          if (!recovered) assert.ok(prompt.includes(candidateFinding224));
        }
        return {
          verdict: recovered ? 'clean' : 'changes_requested', summary: 'Review complete.',
          lensCoverage: dimensionsFor224, relatedSections: [], contextRanges: [],
          contextPage: turn === 2 && mode === 'foreign acknowledgement' ? 'a'.repeat(64) : id,
          ...(recovered ? {} : { findings: [{ text: candidateFinding224, lenses: ['architecture'] }] }),
          ...(!recovered || turn < 2 ? { advisoryNotes: [] } : {}),
        };
      }, { planHandler: candidatePlan224 });
      assert.deepEqual([builds, fx.state.validateCalls, result.repairs.consumed, calls.length], [1, 1, 0, 3]);
      const key = fx.runs.get(admission.runId).args.repairItem.key;
      const evidence = readItemEvidence(journal, key);
      const panel = evidence.panels[0];
      assert.equal(panel.headSha, repo.inline);
      assert.equal(panel.baseSha, repo.base);
      assert.equal(evidence.panels.length, 1);
      assert.equal(fx.state.reviews.length, Number(recovered));
      if (recovered) assert.equal(result.status, 'verified-draft', result.blocker);
      else {
        assert.equal(result.status, 'blocked');
        assert.match(result.blocker, mode === 'exhausted' ? /Invalid or missing fields: advisoryNotes/ : /contextPage/);
        assert.equal(evidence.candidatePanels.get(1).coverage, null);
        assert.deepEqual(evidence.candidatePanels.get(1).findings.map(({ text }) => text), [candidateFinding224]);
        const turn = journal.candidateEvidence.read(`candidate:${digest([key, panel])}:unit:@consolidated:inline:turn:0`);
        assert.equal(turn.page.ack, calls[0].id);
        assert.equal(turn.final, undefined);
      }
    });
  });

  test('#298 candidate review recovers mixed missing source and stops cyclic rereads in the same panel', async (t) => {
    const repo = candidateGit224(t);
    for (const mode of ['corrected', 'overlap cycle', 'repeated absent', 'synthesis coverage gap',
      'synthesis dispositions', 'correction omits finding']) await t.test(mode, async () => {
      const journal = openJournal(join(repo.root, `progress-${mode.replaceAll(' ', '-')}`));
      const requests = [];
      const fx = candidateScenario224(repo, { fixtureJournal: journal,
        readReviewContext(_state, params) {
          requests.push(params);
          return repo.real.readReviewContext(params);
        },
      });
      const admission = await fx.start({ reviewTopology: 'consolidated' });
      const range = { revision: 'head', path: 'src/source-0.mjs', start: 30, end: 70 };
      const miss = { revision: 'head', path: 'src/unavailable[0].mjs' };
      const fix = { revision: 'head', path: 'src/source-1.mjs', start: 12, end: 15 };
      const overlap = mode !== 'corrected' && mode !== 'repeated absent';
      let turns = 0, builds = 0;
      let synthesisPage;
      const result = await fx.run(admission, (prompt, { label, schema }) => {
        if (label.startsWith('v2:build:')) { builds++; return buildHead(fx.state, repo.inline); }
        assert.match(label, /^v2:review:panel-1:/);
        const reply = (extra = {}) => sectionClean({ lensCoverage: dimensionsFor224, contextPage: pageId(prompt), ...extra });
        const ask = (...contextRanges) => reply({ contextRanges, contextNote: `Current observations from turn ${turns}.` });
        const synthesisTurn = 4;
        if (label.includes(':verdict-retry')) {
          turns++;
          assert.match(prompt, /Final verdict correction/);
          assert.match(prompt, /Return dispositions: \[\]/);
          assert.equal(pageId(prompt), synthesisPage);
          assert.equal(schema.properties.contextRanges.maxItems, 0);
          assert.equal(schema.properties.relatedSections.maxItems, 0);
          if (mode === 'synthesis dispositions' || mode === 'correction omits finding') return reply();
          assert.equal(mode, 'synthesis coverage gap');
          return reply({ lensCoverage: ['engineering'] });
        }
        if (++turns === synthesisTurn && mode !== 'corrected') {
          synthesisPage = pageId(prompt);
          assert.match(label, /:synthesis-/);
          assert.match(prompt, /Verdict-only synthesis/);
          assert.match(prompt, /Exact patch section 1/);
          assert.match(prompt, /Review requirements and history/);
          assert.doesNotMatch(prompt, /^Use evidence selectors:/m);
          assert.equal(schema.properties.contextRanges.maxItems, 0);
          assert.equal(schema.properties.relatedSections.maxItems, 0);
          if (mode === 'repeated absent') {
            assert.match(prompt, /is absent at the pinned revision/);
            assert.ok(prompt.includes(candidateFinding224), 'Provisional findings are not lost in synthesis');
            return ask(miss);
          }
          assert.match(prompt, /"src\/source-0\.mjs" lines 82–90/);
          if (mode === 'synthesis dispositions') return reply({
            dispositions: [{ id: 'verify-owner-before-progress', status: 'open', evidence: 'not a controller-issued finding' }],
          });
          if (mode === 'correction omits finding') return reply({ verdict: 'changes_requested',
            dispositions: [{ id: 'invented', status: 'open', evidence: 'Not a controller-issued ID.' }],
            findings: [{ text: candidateFinding224, lenses: ['architecture'] }] });
          return mode === 'synthesis coverage gap' ? reply({ lensCoverage: ['engineering'] }) : reply();
        }
        switch (turns) {
          case 1:
            if (mode === 'repeated absent') return reply({ contextRanges: [miss],
              contextNote: 'The observed finding is still open.',
              findings: [{ text: candidateFinding224, lenses: ['architecture'] }] });
            return ask(range, { ...range, start: 65, end: 95 }, ...(mode === 'corrected' ? [miss] : []));
          case 2:
            if (mode !== 'repeated absent') assert.match(prompt, /"src\/source-0\.mjs" lines 30–70/);
            if (!overlap) {
              assert.match(prompt, /head:"src\/unavailable\[0\]\.mjs" is absent at the pinned revision/);
              assert.doesNotMatch(prompt, /Pinned source [^\n]*"src\/unavailable/);
            }
            if (mode === 'corrected') return ask(range, fix);
            if (mode === 'repeated absent') return ask(miss, miss);
            // This range bridges two prior reads but adds no bytes.
            return ask({ ...range, start: 60, end: 80 });
          case 3:
            if (mode === 'repeated absent') return ask(miss);
            if (mode === 'corrected') {
              assert.match(prompt, /"src\/source-0\.mjs" lines 30–70/);
              assert.match(prompt, /"src\/source-1\.mjs" lines 12–15/);
              return reply();
            }
            assert.ok(overlap);
            assert.match(prompt, /This lookup adds no new evidence or findings/);
            assert.match(prompt, /"src\/source-0\.mjs" lines 60–80/);
            return ask({ ...range, start: 82, end: 90 });
          default: assert.fail('A non-progressing review must not dispatch another page');
        }
      }, { planHandler: candidatePlan224 });
      assert.equal(builds, 1);
      assert.equal(fx.state.validateCalls, 1);
      assert.equal(result.repairs.consumed, 0);
      const key = fx.runs.get(admission.runId).args.repairItem.key;
      const evidence = readItemEvidence(journal, key);
      assert.equal(evidence.panels.length, 1);
      if (['corrected', 'overlap cycle', 'synthesis dispositions'].includes(mode)) {
        assert.equal(result.status, 'verified-draft', result.blocker);
        assert.equal(turns, mode === 'corrected' ? 3 : mode === 'synthesis dispositions' ? 5 : 4);
        if (mode === 'corrected') assert.deepEqual(requests.map(({ path }) => path), [range.path, range.path, miss.path, fix.path]);
        assert.ok(evidence.candidatePanels.get(1).coverage);
        assert.equal(evidence.reviews.length, 1);
      } else {
        assert.equal(result.status, 'blocked', result.blocker);
        assert.match(result.blocker, mode === 'repeated absent' ? /synthesis requested another lookup/ : /lacks valid coverage/);
        assert.equal(turns, mode === 'repeated absent' ? 4 : 5);
        assert.equal(evidence.candidatePanels.get(1).coverage, null);
        assert.deepEqual(fx.state.reviews, []);
        assert.deepEqual(fx.state.comments, []);
        if (mode === 'repeated absent') {
          assert.deepEqual(requests.map(({ path }) => path), [miss.path]);
        }
        if (mode === 'repeated absent' || mode === 'correction omits finding') {
          assert.equal(evidence.candidatePanels.get(1).findings.filter(({ text }) => text === candidateFinding224).length, 1);
        }
      }
    });
  });

  test('#224 native capacity pages initial inventory, patch and requested source to exact Git EOF', async (t) => {
      const repo = candidateGit224(t, { inventory: true });
      const fx = candidateScenario224(repo);
      const admission = await fx.start({ reviewTopology: 'consolidated' });
      const pages = new Set();
      const attempts = new Set();
      const blocks = new Map();
      let rejections = 0;
      let requested = false;
      const result = await fx.run(admission, async (prompt, { label }) => {
        if (label.startsWith('v2:build:')) return buildHead(fx.state, repo.sectioned);
        assert.equal(attempts.has(label), false, 'Capacity fallback never reuses a native label for different evidence');
        attempts.add(label);
        const input = Buffer.from(prompt);
        if (input.length > 5_000) {
          rejections++;
          throw Object.assign(new Error('Native capacity diagnostic'), { code: 'payload_too_large' });
        }
        const id = pageId(prompt);
        if (id) {
          assert.equal(pages.has(id), false, 'Each acknowledged page is bound to its ordered evidence');
          pages.add(id);
        }
        for (const match of prompt.matchAll(/^## (Exact patch section \d+: .*?|Complete file inventory \(ordered JSON\)|Pinned source [^\n]+) \(byte offset (\d+), (\d+) bytes\)\n/gm)) {
          const [, title, rawOffset, length] = match;
          const offset = Buffer.byteLength(prompt.slice(0, match.index + match[0].length));
          const previous = blocks.get(title) ?? { offset: 0, parts: [] };
          assert.equal(Number(rawOffset), previous.offset);
          const part = input.subarray(offset, offset + Number(length));
          assert.equal(Buffer.from(part.toString()).equals(part), true, 'Split on UTF-8 boundaries');
          previous.offset += part.length;
          previous.parts.push(part);
          blocks.set(title, previous);
        }
        const ask = label.includes(':section-final:') && !requested && !prompt.includes('More evidence is pending.');
        requested ||= ask;
        return sectionClean({ lensCoverage: dimensionsFor224,
          ...(id || ask ? { contextPage: id, contextNote: 'Previous evidence inspected.' } : {}),
          ...(ask && { contextRanges: [{ revision: 'head', path: 'src/source-8.mjs' }] }) });
      }, { planHandler: candidatePlan224 });
      assert.equal(result.status, 'verified-draft', result.blocker);
      assert.ok(rejections > 0);
      assert.ok(pages.size > reviewLimits.calls, `${pages.size} acknowledged pages`);
      const patch = Buffer.concat([...blocks].filter(([title]) => title.startsWith('Exact patch')).flatMap(([, { parts }]) => parts));
      const actual = repo.git('diff', '--binary', '--full-index', '--no-renames', repo.base, repo.sectioned, '--');
      assert.ok(actual.length > reviewLimits.patchBytes);
      assert.deepEqual(patch, actual);
      assert.match(patch.toString(), /CANDIDATE_LATE_SENTINEL[\s\S]*GIT binary patch/);
      const inventory = JSON.parse(Buffer.concat(blocks.get('Complete file inventory (ordered JSON)').parts).toString());
      const actualInventory = repo.git('diff', '--name-only', '--no-renames', '-z', repo.base, repo.sectioned, '--');
      assert.ok(actualInventory.length > reviewLimits.inventoryBytes);
      assert.deepEqual(Buffer.from(`${inventory.join('\0')}\0`), actualInventory);
      assert.ok(requested);
      const source = Buffer.concat([...blocks].find(([title]) => title.startsWith('Pinned source '))[1].parts);
      assert.ok(source.length > reviewLimits.blobBytes);
      assert.deepEqual(source, repo.git('show', `${repo.sectioned}:src/source-8.mjs`));
      const key = fx.runs.get(admission.runId).args.repairItem.key;
      const evidence = readItemEvidence(repo.journal, key);
      assert.ok(evidence.panels[0].sections.count > reviewLimits.sections);
      assert.deepEqual(evidence.reviews[0].round.files, inventory);
      assert.equal(repo.journal.read(`${key}:review:1`).round, undefined);
      assert.equal(repo.journal.read(`${key}:panel:1`).manifest, undefined);
    });

  test('#294 a bad acknowledgement retries the exact candidate page and disregards the rejected requests', async (t) => {
    const repo = candidateGit224(t);
    const reads = [];
    const fx = candidateScenario224(repo, {
      readReviewContext(_state, params) {
        reads.push(params);
        return repo.real.readReviewContext(params);
      },
    });
    const admission = await fx.start({ reviewTopology: 'consolidated' });
    const valid = { revision: 'head', path: 'src/source-0.mjs', start: 40, end: 42 };
    let first, builds = 0, acknowledgements = 0;
    const result = await fx.run(admission, (prompt, { label, schema }) => {
      if (label.startsWith('v2:build:')) { builds++; return buildHead(fx.state, repo.inline); }
      const id = pageId(prompt);
      assert.ok(id);
      assert.ok(schema.required.includes('contextPage'));
      assert.deepEqual(schema.properties.contextPage.enum, [id]);
      switch (acknowledgements++) {
        case 0:
          first = { id, prompt, label };
          return sectionClean({ contextPage: id.slice(0, -5),
            findings: [{ text: candidateFinding224, lenses: ['architecture'] }],
            contextRanges: [{ ...valid, path: 'src/not-a-real-file.mjs' }] });
        case 1:
          assert.equal(id, first.id);
          assert.ok(prompt.startsWith(first.prompt));
          assert.match(label, /ack-retry/);
          assert.notEqual(label, first.label);
          assert.deepEqual(reads, []);
          assert.deepEqual(fx.state.reviews, []);
          return sectionClean({ contextPage: id, contextRanges: [valid], contextNote: 'Need exact pinned source first.' });
        default:
          assert.equal(acknowledgements, 3);
          assert.notEqual(id, first.id);
          assert.match(prompt, /Pinned source .*"src\/source-0\.mjs" lines 40/);
          return sectionClean({ lensCoverage: dimensionsFor224, contextPage: id });
      }
    }, { planHandler: candidatePlan224 });
    assert.equal(result.status, 'verified-draft', result.blocker);
    assert.deepEqual([builds, acknowledgements, result.repairs.consumed], [1, 3, 0]);
    assert.equal(reads.length, 1);
    assert.deepEqual(reads.map(({ path, start, end, revision }) => ({ path, start, end, revision })),
      [{ ...valid, revision: repo.inline }]);
    const item = fx.runs.get(admission.runId).args.repairItem.key;
    const evidence = readItemEvidence(repo.journal, item);
    assert.equal(evidence.panels.length, 1);
    assert.equal(evidence.reviews.length, 1);
    assert.ok(evidence.candidatePanels.get(1).coverage);
    assert.deepEqual(evidence.assessments.flatMap(({ outstanding }) => outstanding), []);
  });

  test('#224 invalid, denied and unfit evidence cannot decide or repair a candidate', async (t) => {
      const repo = candidateGit224(t);
      const cases = [
        ['unknown section', /not inventoried/], ['non-regular path', /unavailable or not verifiable/],
        ['denied', /was denied/], ['wrong revision', /pinned revision/], ['wrong hash', /hash verification/],
        ['wrong extent', /pinned revision/], ['missing ack', /acknowledge the exact/], ['foreign ack', /acknowledge the exact/],
        ['incomplete coverage', /lacks valid coverage/], ['premature final', /carry forward observations/],
        ['changed acceptance', /acceptance changed/i], ['changed policy', /policy changed/],
        ['no capacity', /smallest admissible/], ['budget', /test host budget/], ['cancelled', /test cancelled/],
      ];
      for (const [mode, expected] of cases) await t.test(mode, async () => {
        const journal = openJournal(join(repo.root, mode));
        const abort = new AbortController();
        const fx = candidateScenario224(repo, { fixtureJournal: journal,
          async readReviewContext(_state, params) {
            if (mode === 'denied') throw Object.assign(new Error('PRIVATE_224_PLAN'), { code: 'EACCES' });
            const result = await repo.real.readReviewContext(params);
            if (mode === 'wrong revision') result.revision = repo.sectioned;
            if (mode === 'wrong hash') result.rangeHash = '0'.repeat(64);
            if (mode === 'wrong extent') result.end += 1;
            return result;
          },
        });
        const admission = await fx.start({ reviewTopology: 'consolidated' });
        const ranges = [{ revision: 'head', path: mode === 'non-regular path' ? 'src' : 'src/source-0.mjs', start: 3, end: 90 }];
        let ackRetries = 0;
        const decide = async (prompt, { label }) => {
          if (label.startsWith('v2:build:')) return buildHead(fx.state, repo.inline);
          assert.match(label, /^v2:review:/, 'Evidence requests never allow a corrective source dispatch');
          if (label.includes(':ack-retry')) ackRetries++;
          if (mode === 'no capacity' || mode === 'premature final' && Buffer.byteLength(prompt) > 1_700) {
            throw Object.assign(new Error('Native capacity diagnostic'), { code: 'context_length_exceeded' });
          }
          if (mode === 'budget') throw Object.assign(new Error('test host budget'), { data: { code: 'workflow_limit_reached' } });
          if (mode === 'cancelled') {
            abort.abort(Object.assign(new Error('test cancelled'), { name: 'AbortError' }));
            abort.signal.throwIfAborted();
          }
          if (mode === 'changed acceptance' || mode === 'changed policy') {
            if (mode === 'changed acceptance') fx.state.issue.body = 'Different acceptance outside the admitted scope.';
            else fx.state.policy = 'different-policy';
            return sectionClean({ lensCoverage: dimensionsFor224, contextPage: pageId(prompt) });
          }
          const id = pageId(prompt);
          if (mode === 'premature final' || mode === 'incomplete coverage') {
            return sectionClean({ lensCoverage: mode === 'incomplete coverage' ? ['architecture'] : dimensionsFor224, ...(id && { contextPage: id }) });
          }
          if (!label.includes(':page-')) return sectionClean({ contextPage: id, findings: [{ text: candidateFinding224, lenses: ['architecture'] }],
            contextRanges: mode === 'unknown section' ? [] : ranges, relatedSections: mode === 'unknown section' ? [999] : [],
            contextNote: 'Need exact evidence before deciding.' });
          return sectionClean({ lensCoverage: dimensionsFor224,
            ...(mode !== 'missing ack' && { contextPage: mode === 'foreign ack' ? 'a'.repeat(64) : id }) });
        };
        const work = fx.run(admission, decide, { planHandler: candidatePlan224, afterContext(ctx) { ctx.signal = abort.signal; } });
        if (mode === 'cancelled' || mode === 'budget') await assert.rejects(work, expected);
        else {
          const result = await work;
          assert.equal(result.status, 'blocked');
          assert.match(result.blocker, expected);
          assert.equal(result.repairs.consumed, 0);
          assert.doesNotMatch(JSON.stringify(result), /PRIVATE_224_PLAN|file 0 line/);
        }
        assert.equal(fx.state.reviews.length, 0);
        assert.equal(fx.state.comments.length, 0);
        assert.equal(ackRetries, Number(mode === 'missing ack' || mode === 'foreign ack'));
        if (!['cancelled', 'budget', 'premature final', 'no capacity', 'incomplete coverage', 'changed acceptance', 'changed policy'].includes(mode)) {
          const key = fx.runs.get(admission.runId).args.repairItem.key;
          const evidence = readItemEvidence(journal, key);
          assert.equal(evidence.assessments[0].outstanding[0].text, candidateFinding224);
          assert.equal(evidence.candidatePanels.get(1).coverage, null);
        }
      });
  });
  test('#224 a settled held legacy candidate gets a fresh panel without refunding repairs or closing findings', async (t) => {
    const repo = candidateGit224(t);
    const fx = candidateScenario224(repo, { modern: false });
    const previous = await fx.start({ reviewTopology: 'consolidated' });
    const oldFinding = 'The deferred callback skips a mandatory action.';
    const { repairItem: { key }, scope } = fx.runs.get(previous.runId).args;
    const held = await fx.run(previous, async (_prompt, { label }) => {
      if (label.startsWith('v2:build:')) return buildHead(fx.state, repo.predecessor);
      if (label.startsWith('v2:address:')) return buildHead(fx.state, repo.inline);
      return cleanReview({ lensCoverage: dimensionsFor224, contextRanges: label.includes(':panel-1:') ? [] : candidateRequest224,
        verdict: 'changes_requested', findings: [{ text: label.includes(':panel-1:') ? oldFinding : candidateFinding224, lenses: ['architecture'] }] });
    }, { planHandler: candidatePlan224 });
    assert.equal(held.status, 'blocked');
    assert.match(held.blocker, /2 pinned ranges/);
    assert.equal(held.repairs.remaining, 0);
    assert.equal(readItemEvidence(repo.journal, key).assessments.at(-1).outstanding.length, 2);
    const legacy = repo.journal.keysWithPrefix(`${key}:`).map((entry) => [entry, readFileSync(repo.journal.pathFor(entry))]);

    const continued = await fx.start({ reviewTopology: 'consolidated' });
    const resumedArgs = fx.runs.get(continued.runId).args;
    assert.equal(resumedArgs.repairItem.key, key);
    assert.deepEqual(resumedArgs.scope, scope);
    let turns = 0;
    let acknowledged;
    const before = [fx.state.validateCalls, fx.state.pushCalls, fx.state.reviews.length];
    const review = await fx.run(continued, async (prompt, { label }) => {
      assert.match(label, /v2:review:panel-3:/);
      const ids = [...prompt.matchAll(/^- \[([a-f0-9]{16})\] \[architecture\]/gm)].map(([, id]) => id);
      assert.equal(ids.length, 2);
      const contextPage = pageId(prompt);
      acknowledged ??= contextPage;
      assert.equal(contextPage, acknowledged);
      if (++turns === 3) assert.match(label, /:finalization-retry:try-1$/);
      return sectionClean({ lensCoverage: dimensionsFor224, contextPage,
        ...(turns < 3 && { advisoryNotes: [] }),
        dispositions: ids.map((id) => ({ id, status: 'open', evidence: 'Still present on the owned candidate.' })) });
    }, { useCurrent: true, planHandler: () => assert.fail('Continuation must not spend another Plan round.') });
    assert.equal(turns, 3);
    assert.deepEqual([fx.state.validateCalls, fx.state.pushCalls, fx.state.reviews.length], [before[0], before[1], before[2] + 1]);
    assert.equal(review.status, 'blocked');
    assert.equal(review.pr, held.pr);
    assert.equal(review.headSha, repo.inline);
    assert.equal(review.baseSha, repo.base);
    assert.deepEqual(review.repairs, held.repairs);
    assert.equal(fx.state.comments.length, 0);
    const recovered = readItemEvidence(openJournal(join(repo.root, 'session')), key);
    assert.equal(recovered.panels[2].evidenceVersion, 1);
    assert.equal(recovered.reviews.at(-1).sequence, 3);
    assert.equal(recovered.assessments.at(-1).outstanding.length, 2);
    for (const [entry, bytes] of legacy) assert.deepEqual(readFileSync(repo.journal.pathFor(entry)), bytes);
  });

  test('#224 a reopened real journal isolates over 10,000 indexed records from admission and status scans', async (t) => {
    const repo = candidateGit224(t);
    const fx = candidateScenario224(repo);
    const admission = await fx.start({ reviewLenses: ['architecture'] });
    const native = fx.runs.get(admission.runId);
    const { scope, repairItem: { key } } = native.args;
    const outcome = { status: 'blocked', headSha: repo.inline, pr: 101 };
    Object.assign(native, { status: 'completed', canResume: false, result: outcome });
    const diff = await repo.real.readDiff({ worktree: repo.worktree, baseSha: repo.base, headSha: repo.inline,
      evidenceVersion: 1, maxBytes: 1 });
    const sections = diff.sections;
    const { fields, ranges } = candidateIndex({ diff: { ...diff, sections: undefined }, sections });
    const panel = { sequence: 1, pr: 101, mode: 'full', fromSha: repo.base, baseSha: repo.base, headSha: repo.inline,
      inputs: digest('inputs'), patchHash: diff.hash, lenses: ['architecture'], ...fields };
    const store = repo.journal.candidateEvidence;
    writeCandidateIndex(store, key, panel, diff.files, ranges);
    repo.journal.claim(`${key}:panel:1`, panel);
    const before = repo.journal.keysWithPrefix('').length;
    const writer = candidateStageWriter(store, key, panel, 'architecture', 'inline');
    const text = 'a'.repeat(10_010);
    const parts = [{ text, ref: { kind: 'requirements' } },
      { text: JSON.stringify(diff.files), ref: { kind: 'inventory', ...panel.inventory } },
      { text: JSON.stringify(ranges), ref: { kind: 'manifest', ...panel.sections } },
      ...sections.map(({ id, start, end, hash, text }) => ({ text, ref: { kind: 'patch', id, start, end, hash } })),
    ];
    const metadata = parts.map(({ text, ref }) => ({ bytes: Buffer.byteLength(text), hash: byteHash(Buffer.from(text)), ref }));
    const batchRef = writer.beginBatch(0, metadata);
    const pieces = [...Array.from({ length: text.length }, (_, offset) =>
      ({ index: 0, offset, bytes: 1, hash: byteHash(Buffer.from('a')) })),
    ...metadata.slice(1).map(({ bytes, hash }, index) => ({ index: index + 1, offset: 0, bytes, hash }))];
    const binding = candidateStageBinding(key, panel, 'architecture', 'inline');
    const remaining = { bytes: 0, blocks: 0 };
    const id = candidatePageId({ binding, previous: null, batch: 0, batchRef, remaining, pieces });
    const finding = { id: architectureFindingId(candidateFinding224), lens: 'architecture', text: candidateFinding224 };
    writer.record({ promptHash: digest('private prompt'), findings: [finding], pieces,
      page: { id, ack: id, batch: 0, root: batchRef, remaining },
      final: { resultHash: digest('controlled final'), coverage: ['architecture'] } });
    assert.equal(repo.journal.keysWithPrefix('').length, before, 'Turn and page records do not add shared-directory entries');
    const prefix = `candidate:${digest([key, panel])}:unit:architecture:inline`;
    const committedPiece = store.pathFor(`${prefix}:turn:0:piece:5000`);
    assert.ok(readdirSync(join(committedPiece, '..')).length > 10_000);
    const indexed = readItemEvidence(repo.journal, key);
    const coverage = indexed.candidatePanels.get(1).coverage;
    assert.ok(coverage);
    const round = { lenses: [{ lens: 'architecture', verdict: 'changes_requested' }], files: diff.files, headSha: repo.inline, iter: 1 };
    const receipt = writeCandidateOutcome(store, key, panel, { round, outstanding: [finding], resolved: [] });
    repo.journal.claim(`${key}:review:1`, { sequence: 1, pr: 101, mode: 'full', baseSha: repo.base, headSha: repo.inline,
      inputs: panel.inputs, evidenceVersion: 1, outcome: receipt, coverage });

    const reopened = openJournal(join(repo.root, 'session'));
    assert.equal(reopened.keysWithPrefix('').length, before + 1);
    assert.deepEqual(readItemEvidence(reopened, key).reviews[0].outstanding, [finding]);
    const invoke = createController({ session: fx.session, journal: reopened, workflowV2: fx.workflow,
      v2VerifyActor: async () => ({ login: 'alice', id: 17, writeAccess: true }),
      v2RequestObserver: async ({ scope, action }) => ({ id: scope.authorityRef, sessionId: fx.session.sessionId,
        invocation: 'synthetic exact selection', action }),
    });
    const handle = (args) => invoke(args, { sessionId: 'session-224' });
    const status = () => handle({ action: 'status', repository: scope.repository, issue: scope.issue });
    assert.match((await status()).report, /Recorded candidate findings still open: 1/);
    const other = { ...scope, issue: 225, authorityRef: 'turn:other', branch: 'feat/225', worktree: join(repo.root, 'other') };
    const started = await handle({ action: 'start', engine: 'v2', scope: other });
    assert.equal(started.nativeStatus, 'running');
    assert.equal((await handle({ action: 'status', repository: other.repository, issue: other.issue })).runId, started.runId);
    const overview = () => handle({ action: 'overview' });
    assert.equal((await overview()).status, 'complete');
    assert.match((await overview()).report, /#225/);

    rmSync(committedPiece);
    assert.match((await status()).report, /incomplete or unverifiable/);
    assert.equal(readItemEvidence(reopened, key).candidatePanels.get(1).coverage, null);
    assert.equal((await overview()).status, 'complete');
    assert.equal((await handle({ action: 'status', repository: other.repository, issue: other.issue })).runId, started.runId);
  });

  const measuredReality = (patchFor, { files = ['runtime.mjs'], execPatch } = {}) => createReality({
    host: 'github.com', repository: 'octo/demo', actor: 'alice',
    exec: async (file, args, options) => {
      assert.equal(file, 'git');
      if (args.includes('cat-file')) {
        assert.equal(args.at(-1), `${HEAD_SHA_2}:cursor.mjs`);
        return measured('export const checkpoint = true;\n', options.measureStdout);
      }
      if (args.includes('--binary')) return execPatch ? execPatch({ ...options, cwd: process.cwd() })
        : measured(patchFor(args.at(-3), args.at(-2)), options.measureStdout);
      if (args.includes('--name-only')) return measured(files.join('\0') + '\0', options.measureStdout);
      assert.ok(args.includes('--stat'));
      return { stdout: 'Fixture stat' };
    },
  });

  test('#218 declared reviewer registration reaches consolidated Plan and candidate review', async (t) => {
    for (const available of [true, false]) await t.test(available ? 'registered role' : 'missing role', async () => {
      const fx = beginRepairScenario();
      const admission = await fx.start({ reviewTopology: undefined });
      const native = fx.runs.get(admission.runId);
      const lenses = native.args.reviewLenses;
      const recordUsage = (label, credits) => {
        const timestamp = Date.now();
        native.agents.push({ runId: native.runId, label, status: 'completed', startedAt: timestamp, completedAt: timestamp,
          agentId: `agent-${label}`, toolCallId: `call-${label}`, consumedNanoAiu: credits * 1_000_000_000 });
      };
      const role = Object.freeze({});
      const registered = Object.fromEntries(Object.keys(fx.workflow.agents ?? {}).map((name) => [name, role]));
      const calls = { plan: 0, review: 0, build: 0 };
      const result = await fx.run(admission, (prompt, { label, agent }) => {
        if (label.startsWith('v2:build:')) {
          calls.build++;
          assert.equal(agent, undefined);
          return buildHead(fx.state);
        }
        calls.review++;
        recordUsage(label, 9.5);
        assert.equal(agent, role);
        assert.ok(prompt.includes(`Required lens coverage (return these names in lensCoverage): ${JSON.stringify(lenses)}`));
        return cleanReview({ lensCoverage: lenses, contextRanges: [] });
      }, {
        afterContext(ctx) { ctx.agents = available ? registered : {}; },
        planHandler(_prompt, { label, agent }) {
          calls.plan++;
          if (label.startsWith('v2:plan:')) {
            assert.equal(agent, undefined);
            return planDraft();
          }
          assert.equal(agent, role);
          recordUsage(label, 3.25);
          return { verdict: 'clean', lensCoverage: lenses };
        },
      });
      if (available) {
        assert.equal(result.status, 'verified-draft', result.blocker);
        assert.deepEqual(calls, { plan: 2, review: 1, build: 1 });
        const events = liveEvents(native.logs, result.report, result.issue);
        assert.ok(events.some(([, phase, , , , , aic]) => phase === 'Review (plan: Consolidated)' && aic === '3.25 AIC |'));
        assert.ok(events.some(([, phase, , , , , aic]) => phase === 'Review (Consolidated)' && aic === '9.5 AIC |'));
        assert.match(result.report, /Breakdown: 2\/4 .* \| 12\.75 \(partial\) \|/);
      } else {
        assert.equal(result.status, 'blocked');
        assert.match(result.blocker, /configured independent reviewer role is unavailable/);
        assert.deepEqual(calls, { plan: 0, review: 0, build: 0 });
        assert.equal(fx.state.pr, null);
        assert.equal(fx.state.validateCalls, 0);
        assert.deepEqual(fx.state.comments, []);
      }
    });
  });

  test('#216 default admission uses one independent reviewer through Plan and candidate corrections', async () => {
    const source = measuredReality((from) => from === HEAD_SHA_1 ? largeDelta : fullPatch, { files: ['caller.mjs', 'cursor.mjs'] });
    const fx = beginRepairScenario({
      readDiff: (_state, params) => source.readDiff(params),
      readReviewContext(_state, params) {
        if (params.revision !== BASE_SHA) return source.readReviewContext(params);
        const { revision, path, start, end } = params;
        return { revision, path, start, end, blobHash: 'b'.repeat(64), text: 'EXACT_BASE_PLAN_CONTEXT' };
      },
    });
    const admission = await fx.start({ reviewTopology: undefined });
    const { reviewTopology, reviewLenses, repairItem: { key } } = fx.runs.get(admission.runId).args;
    const role = { fixture: 'independent' };
    assert.equal(reviewTopology, 'consolidated');
    assert.deepEqual(reviewLenses, ['architecture', 'engineering', 'security']);
    const coverage = { lensCoverage: reviewLenses };
    const assertReviewer = (prompt, agent) => {
      assert.equal(agent, role);
      assert.ok(prompt.includes(`Required lens coverage (return these names in lensCoverage): ${JSON.stringify(reviewLenses)}`));
    };
    const calls = { plan: 0, inline: 0 };
    const seenSections = new Set();
    const result = await fx.run(admission, (prompt, { label, agent }) => {
      if (label.startsWith('v2:build:') || label.startsWith('v2:address:')) {
        assert.equal(agent, undefined);
        if (label.startsWith('v2:build:')) return buildHead(fx.state);
        assert.match(prompt, /\[architecture, engineering\] Duplicate schedule event/);
        assert.match(prompt, /\[security\] Notification state is logged/);
        return buildHead(fx.state, HEAD_SHA_2);
      }
      assertReviewer(prompt, agent);
      if (label.includes(':panel-1:')) {
        calls.inline++;
        return cleanReview({ ...coverage, contextRanges: [], verdict: 'changes_requested', findings: [
          { text: 'Duplicate schedule event', lenses: ['architecture'] },
          { text: 'Duplicate schedule event', lenses: ['engineering'] },
          { text: 'Notification state is logged', lenses: ['security'] },
        ] });
      }
      assert.match(prompt, /Review scope: affected repair delta/);
      assert.ok(prompt.includes(HEAD_SHA_1) && prompt.includes(HEAD_SHA_2));
      const section = /:section-(\d+|final):read-(\d+):/.exec(label);
      assert.ok(section);
      const [, id, read] = section;
      seenSections.add(id);
      if (id === '1' && read === '0') return sectionClean({ lensCoverage: [], relatedSections: [2],
        contextRanges: [{ revision: 'head', path: 'cursor.mjs', start: 1, end: 1 }] });
      if (id === '1') {
        assert.match(prompt, /CALLS_NEW_CURSOR/);
        assert.match(prompt, /NEW_CURSOR_CONTRACT/);
        assert.ok(prompt.includes(`Pinned source ${HEAD_SHA_2}:"cursor.mjs"`));
      }
      if (id === 'final' && read === '0') return sectionClean({ lensCoverage: [], relatedSections: [1, 2] });
      const ids = [...prompt.matchAll(/^- \[([a-f0-9]{16})\] \[/gm)].map(([, id]) => id);
      assert.equal(ids.length, 2);
      return sectionClean({ ...coverage, ...(id === 'final' && { dispositions: ids.map(disposition) }) });
    }, {
      afterContext(ctx) { ctx.agents = { [fx.reviewerName]: role }; },
      planHandler(prompt, { label, agent }) {
        if (label.startsWith('v2:plan:')) {
          assert.equal(agent, undefined);
          if (label.includes(':r1:')) return planDraft();
          const ids = [...prompt.matchAll(/^- \[([a-f0-9]{16})\]/gm)].map(([, id]) => id);
          assert.equal(ids.length, 2);
          const checks = 'Cover both empty input and secondary CLI.';
          return planDraft(checks, { responses: ids.map((id) => ({ id, kind: 'revision', section: 'checks', evidence: checks })) });
        }
        calls.plan++;
        assertReviewer(prompt, agent);
        if (label.includes(':r1:')) return { ...coverage, verdict: 'changes_requested', findings: [
          planFinding({ lenses: ['engineering'] }), planFinding({ lenses: ['architecture'] }),
          planFinding({ evidence: 'A separate entry omits the check.', action: 'Check the secondary CLI.', lenses: ['security'] }),
        ] };
        assert.match(prompt, /Review mode: delta/);
        assert.match(prompt, /architecture, engineering: /);
        if (!label.includes(':context:')) {
          assert.doesNotMatch(prompt, /EXACT_BASE_PLAN_CONTEXT/);
          return { lensCoverage: [], verdict: 'clean', fullPlan: true, contextRanges: [{ path: 'src/index.mjs', start: 1, end: 1 }] };
        }
        assert.match(prompt, /EXACT_BASE_PLAN_CONTEXT/);
        const ids = [...prompt.matchAll(/^- \[([a-f0-9]{16})\]/gm)].map(([, id]) => id);
        assert.equal(ids.length, 2);
        return { ...coverage, verdict: 'clean', dispositions: ids.map(disposition) };
      },
    });
    assert.equal(result.status, 'verified-draft', result.blocker);
    assert.deepEqual(calls, { plan: 3, inline: 1 });
    assert.deepEqual([...seenSections], ['1', '2', 'final']);
    assert.equal(fx.journal.keysWithPrefix(`${key}:section-review:2:`).length, 3);
    assert.equal(fx.journal.keysWithPrefix(`${key}:plan-v3:lens:`).length, 2);
    assert.equal(fx.journal.read(`${key}:review:2`).resolved.length, 2);
    assert.equal(result.repairs.consumed, 1);
    assert.equal(result.reviewPanels.delta, 1);
    assert.doesNotMatch(JSON.stringify(fx.state.reviews), /PRIVATE_FINDING_PROSE|UNRELATED_PRIVATE_PLAN_TEXT|Duplicate schedule event/);
    await assert.rejects(fx.start({ reviewTopology: 'separate' }), /preserve the admitted review topology/);
    await assert.rejects(fx.start({ reviewTopology: undefined, reviewLenses: ['engineering'] }), /preserve the admitted candidate lenses/);
    const following = await fx.start({ reviewTopology: undefined });
    const reused = await fx.run(following, (_prompt, { label }) => assert.fail(`Unexpected dispatch: ${label}`));
    assert.equal(reused.status, 'verified-draft', reused.blocker);
    assert.equal(reused.reviewScope.reused, true);
  });

  test('#216 incomplete coverage cannot authorize Build or dispose a candidate finding', async (t) => {
    for (const stage of ['Plan', 'inline candidate', 'section candidate']) await t.test(stage, async () => {
      const sectioned = stage === 'section candidate';
      const source = measuredReality((from) => sectioned && from === HEAD_SHA_1 ? largeDelta : fullPatch);
      const fx = beginRepairScenario({ readDiff: (_state, params) => source.readDiff(params) });
      const planLenses = ['engineering'];
      const reviewLenses = ['architecture', 'security'];
      const admission = await fx.start({ reviewTopology: undefined, planReviewLenses: planLenses, reviewLenses });
      const { repairItem: { key } } = fx.runs.get(admission.runId).args;
      let builds = 0;
      const result = await fx.run(admission, (prompt, { label, agent }) => {
        assert.equal(agent, undefined, 'Controller evidence is used without a named-role reference');
        if (label.startsWith('v2:build:')) {
          builds++;
          return buildHead(fx.state);
        }
        if (label.startsWith('v2:address:')) return buildHead(fx.state, HEAD_SHA_2);
        if (label.includes(':panel-1:')) return cleanReview({ verdict: 'changes_requested', contextRanges: [], lensCoverage: reviewLenses,
          findings: [{ text: 'Duplicate schedule event', lenses: ['architecture'] }] });
        const id = /^- \[([a-f0-9]{16})\] \[architecture\]/m.exec(prompt)?.[1];
        assert.ok(id);
        if (sectioned && label.includes(':section-final:read-0:')) return sectionClean({ lensCoverage: [], relatedSections: [1] });
        if (sectioned && !label.includes(':section-final:')) return sectionClean({ lensCoverage: reviewLenses });
        return sectionClean({ lensCoverage: ['architecture', 'not-assigned'], dispositions: [disposition(id)] });
      }, { planHandler(prompt, { label }) {
        if (label.startsWith('v2:plan:')) return planDraft();
        assert.match(prompt, /Required lens coverage .+ \["engineering"\]/);
        return { verdict: 'clean', ...(stage !== 'Plan' && { lensCoverage: planLenses }) };
      } });
      assert.equal(result.status, 'blocked');
      if (stage === 'Plan') {
        assert.equal(result.planHold.kind, 'incomplete');
        assert.equal(builds, 0);
        assert.equal(fx.state.pr, null);
      } else {
        assert.match(result.blocker, /lens coverage/);
        assert.equal(builds, 1);
        assert.equal(fx.state.reviews.length, 1);
        assert.equal(fx.journal.read(`${key}:review:2`), undefined);
        assert.equal(fx.journal.read(`${key}:review:1`).outstanding.length, 1);
      }
      assert.equal(fx.state.comments.length, 0);
    });
  });

  test('#216 old unpinned repair items continue with separate review and legacy receipt shapes', async () => {
    const scope = makeScope({ host: undefined, issue: 164 });
    const fx = beginRepairScenario({ scope });
    const baseKey = v2IssueKey(scope);
    const item = { key: `${baseKey}:item-1`, maximum: 1, admission: 1, attempt: 1 };
    const prior = { scope, repairItem: item, runId: 'old-repair-run', planSettings: {
      maximum: 3, lenses: ['architecture', 'engineering', 'security'],
    } };
    fx.journal.claim(`${baseKey}:attempt-1:reserve`, prior);
    fx.journal.claim(`${baseKey}:attempt-1:native`, prior);
    fx.runs.set(prior.runId, { runId: prior.runId, status: 'completed', liveAgentCount: 0 });
    await assert.rejects(fx.start({ reviewTopology: 'consolidated' }), /preserve the admitted review topology/);
    const admission = await fx.start({ reviewTopology: undefined });
    assert.equal(fx.runs.get(admission.runId).args.reviewTopology, undefined);
    assert.equal(fx.runs.get(admission.runId).args.repairItem.key, item.key);
    const labels = [];
    const result = await fx.run(admission, (_prompt, { label, agent }) => {
      assert.equal(agent, undefined);
      if (label.startsWith('v2:build:')) return buildHead(fx.state);
      labels.push(label.split(':')[4]);
      return cleanReview();
    });
    assert.equal(result.status, 'verified-draft', result.blocker);
    assert.deepEqual(labels, ['architecture', 'engineering', 'security']);
    const panel = fx.journal.read(`${item.key}:panel:1`);
    assert.equal(panel.reviewTopology, undefined);
    assert.equal(fx.journal.read(`${item.key}:review:1`).coverage, undefined);
    assert.equal(fx.journal.keysWithPrefix(`${item.key}:plan-v3:lens:`).length, 3);
  });

  test('S217-1 consolidated inline repair review uses exact caller context before accepting dispositions', async (t) => {
    for (const mode of ['pinned', 'malformed request', 'stale response']) await t.test(mode, async () => {
      const lenses = ['architecture', 'engineering', 'security'];
      const expectedRange = { revision: HEAD_SHA_2, path: 'src/unchanged-caller.mjs', start: 5, end: 5 };
      const text = 'return callUsingCursor(request);\n';
      const blobHash = 'b'.repeat(64);
      const role = { fixture: 'independent' };
      let reads = 0;
      let finalReplies = 0;
      let key;
      let fx;
      fx = beginRepairScenario({
        readDiff: (_state, { baseSha }) => ({ stat: 'src/scheduler.mjs | 2 +-', files: ['src/scheduler.mjs'],
          patch: baseSha === HEAD_SHA_1 ? repairPatch : fullPatch, truncated: false }),
        readReviewContext(_state, { revision, path, start, end }) {
          reads++;
          assert.deepEqual({ revision, path, start, end }, expectedRange);
          assert.equal(fx.journal.read(`${key}:inline-review:2`), undefined, 'Request is not a verdict receipt');
          return { ...expectedRange, revision: mode === 'stale response' ? HEAD_SHA_1 : revision, text, blobHash };
        },
      });
      const admission = await fx.start({ reviewTopology: undefined });
      key = fx.runs.get(admission.runId).args.repairItem.key;
      const result = await fx.run(admission, (prompt, { label, agent }) => {
        if (label.startsWith('v2:build:')) return buildHead(fx.state);
        if (label.startsWith('v2:address:')) return buildHead(fx.state, HEAD_SHA_2);
        assert.equal(agent, role);
        const reply = (extra) => cleanReview({ contextRanges: [], lensCoverage: lenses, ...extra });
        if (label.includes(':panel-1:')) return reply({ verdict: 'changes_requested',
          findings: [{ text: 'Schedule repeats via the unchanged caller', lenses: ['architecture'] }] });
        assert.match(prompt, /Review scope: affected repair delta/);
        assert.ok(prompt.includes(repairPatch));
        const id = /^- \[([a-f0-9]{16})\] \[architecture\]/m.exec(prompt)?.[1];
        assert.ok(id);
        if (!label.includes(':context-')) {
          assert.doesNotMatch(prompt, /callUsingCursor/);
          return reply({ contextRanges: [{ revision: 'head', start: 5, end: 5,
            path: mode === 'malformed request' ? '../caller.mjs' : expectedRange.path }], dispositions: [disposition(id)] });
        }
        finalReplies++;
        assert.equal(fx.journal.read(`${key}:inline-review:2`), undefined, 'No coverage until the final response');
        assert.ok(prompt.includes(`Pinned source ${HEAD_SHA_2}:"${expectedRange.path}" lines 5–5; blob sha256 ${blobHash}`));
        assert.ok(prompt.includes(text));
        return reply({ dispositions: [disposition(id)] });
      }, {
        afterContext(ctx) { ctx.agents = { [fx.reviewerName]: role }; },
        planHandler: (_prompt, { label }) => label.startsWith('v2:plan:') ? planDraft() : { verdict: 'clean', lensCoverage: lenses },
      });
      assert.equal(reads, mode === 'malformed request' ? 0 : 1);
      if (mode === 'pinned') {
        assert.equal(finalReplies, 1);
        assert.equal(result.status, 'verified-draft', result.blocker);
        assert.equal(fx.journal.read(`${key}:review:2`).resolved.length, 1);
        assert.deepEqual(fx.journal.read(`${key}:inline-review:2`).context, [
          { ...expectedRange, blobHash, rangeHash: byteHash(Buffer.from(text)) },
        ]);
        assert.doesNotMatch(JSON.stringify({ reviews: fx.state.reviews, comments: fx.state.comments }), /callUsingCursor/);
      } else {
        assert.equal(finalReplies, 0);
        assert.equal(result.status, 'blocked');
        assert.match(result.blocker, mode === 'malformed request' ? /valid pinned path/ : /mismatched revision or range/);
        assert.equal(fx.journal.read(`${key}:inline-review:2`), undefined);
        assert.equal(fx.journal.read(`${key}:review:2`), undefined);
        assert.equal(fx.state.reviews.length, 1);
        assert.deepEqual(fx.state.comments, []);
      }
    });
  });

  test('S217-2 a mixed Plan response carries valid findings and rejects its dispositions', async () => {
    const lenses = ['architecture', 'engineering', 'security'];
    const fx = beginRepairScenario();
    const first = await fx.start({ reviewTopology: undefined });
    const { repairItem: { key } } = fx.runs.get(first.runId).args;
    const firstText = 'First independent Plan blocker.';
    const secondText = 'Second independent Plan blocker.';
    const review = (prompt, { label }) => {
      const round = Number(/:r(\d+):/.exec(label)[1]);
      const ids = [...prompt.matchAll(/^- \[([a-f0-9]{16})\]/gm)].map(([, id]) => id);
      const responses = ids.map((id) => ({ id, kind: 'revision', section: 'checks', evidence: `Plan adjustment ${round}.` }));
      if (label.startsWith('v2:plan:')) {
        if (round === 3) {
          assert.equal(ids.length, 2);
          assert.ok(prompt.includes(firstText) && prompt.includes(secondText));
          assert.doesNotMatch(prompt, /Invalid Plan blocker/);
        }
        return planDraft(`Plan adjustment ${round}.`, { responses });
      }
      if (round === 1) return { verdict: 'changes_requested', lensCoverage: lenses,
        findings: [planFinding({ evidence: firstText, lenses: ['engineering'] })] };
      if (round === 2) return { verdict: 'changes_requested', lensCoverage: lenses, dispositions: ids.map(disposition),
        findings: [planFinding({ evidence: 'Invalid Plan blocker', lenses: ['unassigned'] }),
          planFinding({ evidence: secondText, lenses: ['security'] })] };
      return { verdict: 'clean', lensCoverage: lenses };
    };
    const noDispatch = (_prompt, { label }) => assert.fail(`Unexpected dispatch: ${label}`);
    const held = await fx.run(first, noDispatch, { planHandler: review });
    assert.equal(held.planHold?.kind, 'incomplete', held.blocker);
    const partial = fx.journal.read(`${key}:plan-v3:assessment:2`);
    assert.equal(partial.complete, false);
    assert.deepEqual(partial.closed, []);
    assert.deepEqual(partial.outstanding.map(({ evidence }) => evidence), [firstText, secondText]);
    const following = await fx.start({ reviewTopology: undefined });
    const continued = await fx.run(following, noDispatch, { planHandler: review });
    assert.deepEqual(continued.planProgress.open, partial.outstanding.map(({ id }) => id));
    assert.equal(fx.state.pr, null);
  });

  test('S217-2 mixed candidate replies carry sound blockers across continuation', async (t) => {
    for (const [mode, fault] of [['inline', 'lens'], ['sectioned', 'lens'], ['inline', 'summary'],
      ['sectioned', 'summary'], ['inline', 'disposition']]) await t.test(`${mode}: ${fault}`, async () => {
      const lenses = ['architecture', 'engineering', 'security'];
      const source = measuredReality((from) => mode === 'sectioned' && from === HEAD_SHA_1 ? largeDelta : fullPatch);
      const fx = beginRepairScenario({ readDiff: (_state, params) => source.readDiff(params) });
      const first = await fx.start({ reviewTopology: undefined });
      const { repairItem: { key } } = fx.runs.get(first.runId).args;
      const reply = (extra) => sectionClean({ lensCoverage: lenses, ...extra });
      const retained = (prompt) => [...prompt.matchAll(/^- \[([a-f0-9]{16})\] \[/gm)].map(([, id]) => id);
      const planHandler = (_prompt, { label }) => label.startsWith('v2:plan:') ? planDraft() : { verdict: 'clean', lensCoverage: lenses };
      const held = await fx.run(first, (prompt, { label }) => {
        if (label.startsWith('v2:build:')) return buildHead(fx.state);
        if (label.startsWith('v2:address:')) return buildHead(fx.state, HEAD_SHA_2);
        if (label.includes(':panel-1:')) return reply({ verdict: 'changes_requested',
          findings: [{ text: 'First valid candidate blocker', lenses: ['architecture'] }] });
        const prior = retained(prompt);
        assert.equal(prior.length, 1);
        return reply({ verdict: 'changes_requested', ...(fault === 'summary' && { summary: '  ' }),
          dispositions: prior.map((id) => ({ ...disposition(id), ...(fault === 'disposition' && { evidence: '' }) })), findings: [
          ...(fault === 'lens' ? [{ text: 'Invalid candidate finding', lenses: ['unassigned'] }] : []),
          { text: 'Second valid candidate blocker', lenses: ['security'] },
        ] });
      }, { planHandler });
      assert.equal(held.status, 'blocked');
      assert.match(held.blocker, fault === 'lens' ? /valid lens attribution/ : /usable inline review response|malformed verdict/);
      assert.equal(fx.journal.read(`${key}:inline-review:2`), undefined);
      assert.deepEqual(fx.journal.keysWithPrefix(`${key}:section-review:2:`), []);
      assert.equal(fx.journal.read(`${key}:review:2`), undefined);
      assert.deepEqual(fx.state.comments, []);
      const continued = await fx.run(await fx.start({ reviewTopology: undefined }), (prompt, { label }) => {
        assert.match(label, /^v2:review:/);
        assert.match(prompt, /First valid candidate blocker/);
        assert.match(prompt, /Second valid candidate blocker/);
        assert.doesNotMatch(prompt, /Invalid candidate finding/);
        const ids = retained(prompt);
        assert.equal(ids.length, 2);
        return reply({ dispositions: ids.map(disposition) });
      });
      assert.equal(continued.status, 'verified-draft', continued.blocker);
      assert.equal(fx.journal.read(`${key}:review:3`).resolved.length, 2);
    });
  });

  test('#195 reviews all bytes of an oversized repair delta without widening, including a pinned cross-file comparison', async () => {
    const reads = [];
    const source = measuredReality((from, head) => {
      reads.push([from, head]);
      return from === HEAD_SHA_1 ? largeDelta : head === HEAD_SHA_2 ? largeFull : fullPatch;
    }, { files: ['caller.mjs', 'cursor.mjs'] });
    const fx = beginRepairScenario({
      readDiff: (_state, params) => source.readDiff(params),
      readReviewContext: (_state, params) => source.readReviewContext(params),
    });
    const verified = new Map();
    let joint = false;
    const result = await fx.run(await fx.start(), async (prompt, { label }) => {
      if (label.startsWith('v2:build:')) return buildHead(fx.state);
      if (label.startsWith('v2:address:')) return buildHead(fx.state, HEAD_SHA_2);
      const lens = label.split(':')[4];
      if (label.includes('panel-1:')) {
        assert.ok(prompt.includes(fullPatch));
        return cleanReview(lens === 'architecture' ? { verdict: 'changes_requested', findings: [cadenceSymptoms] } : {});
      }
      assert.ok(Buffer.byteLength(prompt) <= reviewLimits.promptBytes);
      assert.ok(prompt.includes(HEAD_SHA_1) && prompt.includes(HEAD_SHA_2) && prompt.includes(BASE_SHA));
      assert.ok(prompt.includes('["caller.mjs","cursor.mjs"]'));
      assert.match(prompt, /Review scope: affected repair delta/);
      const id = /:section-(\d+):/.exec(label)?.[1];
      if (id) {
        const [header, start, end, hash] = /## Exact patch section \d+: \[(\d+), (\d+)\) sha256 ([a-f0-9]+)\n/.exec(prompt);
        const text = Buffer.from(prompt.slice(prompt.indexOf(header) + header.length)).subarray(0, end - start);
        assert.equal(byteHash(text), hash);
        if (!verified.has(lens)) verified.set(lens, new Set());
        verified.get(lens).add(Number(id));
      }
      if (lens === 'architecture' && id === '1') {
        if (label.includes(':read-0:')) return sectionClean({
          relatedSections: [2], contextRanges: [{ revision: 'head', path: 'cursor.mjs', start: 1, end: 1 }],
        });
        assert.match(prompt, /CALLS_NEW_CURSOR/);
        assert.match(prompt, /NEW_CURSOR_CONTRACT/);
        assert.ok(prompt.includes(`Pinned source ${HEAD_SHA_2}:"cursor.mjs"`));
        assert.match(prompt, /export const checkpoint = true/);
        joint = true;
      }
      if (!id && lens === 'architecture' && label.includes(':read-0:')) return sectionClean({ relatedSections: [1, 2] });
      return sectionClean(!id && lens === 'architecture' ? { dispositions: resolvePrior(prompt) } : {});
    });
    assert.equal(result.status, 'verified-draft', result.blocker);
    assert.equal(joint, true);
    assert.equal(verified.size, 3);
    assert.ok([...verified.values()].every((ids) => ids.size === 2));
    assert.deepEqual(reads, [[BASE_SHA, HEAD_SHA_1], [HEAD_SHA_1, HEAD_SHA_2], [HEAD_SHA_1, HEAD_SHA_2], [BASE_SHA, HEAD_SHA_2]]);
    assert.equal(result.repairs.consumed, 1);
    assert.equal(result.reviewPanels.delta, 1);
    assert.equal(result.reviewPanels.full, 1);
  });

  test('#195 full single-file patch reconstructs exactly and every lens covers each section', async () => {
    const source = measuredReality(() => largeFull);
    const fx = beginRepairScenario({ readDiff: (_state, params) => source.readDiff(params) });
    const expected = await source.readDiff({ baseSha: BASE_SHA, headSha: HEAD_SHA_1, maxBytes: reviewLimits.fullInline });
    assert.ok(expected.bytes > 216_000);
    assert.equal(expected.hash, byteHash(Buffer.from(largeFull)));
    assert.equal(expected.sections.map(({ text }) => text).join(''), largeFull);
    assert.ok(expected.sections.some(({ context }) => context[0][1] > 0));
    const calls = new Map();
    const result = await fx.run(await fx.start(), async (prompt, { label }) => {
      if (label.startsWith('v2:build:')) return buildHead(fx.state);
      const [, lens, id] = /:(\w+):section-(\w+):/.exec(label);
      assert.ok(Buffer.byteLength(prompt) <= reviewLimits.promptBytes);
      if (id !== 'final') assert.ok(prompt.endsWith(expected.sections[Number(id) - 1].text));
      calls.set(lens, [...calls.get(lens) ?? [], id]);
      return sectionClean();
    });
    assert.equal(result.status, 'verified-draft', result.blocker);
    assert.equal(calls.size, 3);
    for (const ids of calls.values()) assert.deepEqual(ids, [...expected.sections.map(({ id }) => String(id)), 'final']);
    assert.equal(result.repairs.consumed, 0);
    assert.equal(result.reviewPanels.full, 1);
    const reused = await fx.run(await fx.start(), async (_prompt, { label }) => assert.fail(`Unexpected dispatch: ${label}`));
    assert.equal(reused.status, 'verified-draft', reused.blocker);
    const read = fx.journal.read;
    fx.journal.read = (key) => key.endsWith('section-review:1:engineering:final') ? undefined : read(key);
    const reassessed = await fx.run(await fx.start(), async (_prompt, { label }) => {
      assert.match(label, /panel-2:/);
      return sectionClean();
    });
    assert.equal(reassessed.status, 'verified-draft', reassessed.blocker);
    assert.equal(reassessed.reviewPanels.full, 2);
    assert.equal(reassessed.repairs.consumed, 0);
  });

  test('#195 raw subprocess bytes survive chunk boundaries, invalid UTF-8 holds, and failures never claim an EOF measurement', async () => {
    const start = largeFull.slice(0, largeFull.indexOf('🧭'));
    const script = `const b = Buffer.from(${JSON.stringify(start)} + '🧭'.repeat(54000) + ')\\n');
      const split = ${Buffer.byteLength(start) + 1};
      process.stdout.write(b.subarray(0, split)); setTimeout(() => process.stdout.write(b.subarray(split)), 30);`;
    const real = (script, options) => defaultExec(process.execPath, ['-e', script], options);
    const valid = measuredReality(null, { execPatch: (options) => real(script, options) });
    const request = { baseSha: BASE_SHA, headSha: HEAD_SHA_1, maxBytes: reviewLimits.fullInline };
    const diff = await valid.readDiff(request);
    assert.equal(diff.bytes, Buffer.byteLength(largeFull));
    assert.equal(diff.hash, byteHash(Buffer.from(largeFull)));
    assert.equal(diff.sections.map(({ text }) => text).join(''), largeFull);
    const invalid = measuredReality(null, { execPatch: (options) => real('process.stdout.write(Buffer.from([0xf0, 0x9f, 0xa7]))', options) });
    const bad = await invalid.readDiff(request);
    assert.equal(bad.bytes, 3);
    assert.match(bad.problem.limit, /strict UTF-8/);
    assert.equal(bad.patch, undefined);
    const failed = measuredReality(null, { execPatch: (options) => real('process.stdout.write("prefix"); process.exitCode = 4', options) });
    await assert.rejects(failed.readDiff(request), (error) => error.code === 4 && !('bytes' in error) && !('hash' in error));
  });

  test('#195 a retained delta cannot bypass missing or rejected coverage from its full baseline', async (t) => {
    for (const drift of ['receipt', 'patch', 'publication', 'interrupted full panel']) await t.test(drift, async () => {
      let rejectOriginalPatch = false;
      const source = measuredReality((base, head) => base === HEAD_SHA_1 ? repairPatch
        : rejectOriginalPatch && head === HEAD_SHA_1 ? largeFull.replace('PINNED_RUNTIME', 'CHANGED_RUNTIME') : largeFull);
      const fx = beginRepairScenario({ readDiff: (_state, params) => source.readDiff(params) });
      const handler = async (prompt, { label }) => {
        if (label.startsWith('v2:build:')) return buildHead(fx.state);
        if (label.startsWith('v2:address:')) return buildHead(fx.state, HEAD_SHA_2);
        if (label.includes('panel-1:') && label.includes(':architecture:section-1:')) {
          return sectionClean({ verdict: 'changes_requested', findings: [cadenceSymptoms] });
        }
        if (label.includes('panel-2:') && label.includes(':architecture:')) return cleanReview({ dispositions: resolvePrior(prompt) });
        return sectionClean();
      };
      const delivered = await fx.run(await fx.start(), handler);
      assert.equal(delivered.status, 'verified-draft', delivered.blocker);
      assert.equal(delivered.headSha, HEAD_SHA_2);
      assert.equal(delivered.reviewPanels.delta, 1);
      if (drift === 'receipt') {
        const lookup = fx.journal.read;
        fx.journal.read = (key) => key.endsWith('section-review:1:engineering:final') ? undefined : lookup(key);
      } else if (drift === 'patch' || drift === 'interrupted full panel') rejectOriginalPatch = true;
      else fx.state.reviews[0].body = 'Edited review';
      if (drift === 'interrupted full panel') {
        const interrupted = await fx.run(await fx.start(), async (prompt, { label }) => {
          assert.match(label, /panel-3:/);
          assert.ok(prompt.includes(cadenceSymptoms));
          return label.includes(':engineering:section-final:') ? null : sectionClean();
        });
        assert.equal(interrupted.status, 'blocked');
        assert.match(interrupted.blocker, /engineering final verdict/);
        assert.equal(fx.state.reviews.length, 2);
      }
      const observed = [];
      const recovered = await fx.run(await fx.start(), async (prompt, { label }) => {
        observed.push({ label, retained: prompt.includes(cadenceSymptoms) });
        return sectionClean();
      });
      const expectedPanel = drift === 'interrupted full panel' ? 'panel-4:' : 'panel-3:';
      assert.ok(observed.length && observed.every(({ label, retained }) => label.includes(expectedPanel) && retained),
        JSON.stringify({ observed, scope: recovered.reviewScope, panels: recovered.reviewPanels, blocker: recovered.blocker }));
      assert.equal(recovered.status, 'blocked');
      assert.equal(recovered.reviewPanels.latest, 'full');
    });
  });

  test('#195 a review accepted before an interrupted response is never posted twice', async () => {
    const source = measuredReality(() => largeFull);
    let interrupt = true;
    const fx = beginRepairScenario({
      readDiff: (_state, params) => source.readDiff(params),
      afterReview() {
        if (interrupt) {
          interrupt = false;
          throw new Error('Response interrupted after publication');
        }
      },
    });

    const first = await fx.run(await fx.start(), async (_prompt, { label }) =>
      label.startsWith('v2:build:') ? buildHead(fx.state) : sectionClean());
    assert.equal(first.status, 'blocked');
    assert.equal(fx.state.reviews.length, 1);
    const second = await fx.run(await fx.start(), async () => sectionClean());
    assert.equal(second.status, 'verified-draft', second.blocker);
    assert.equal(fx.state.reviews.length, 1);
  });

  test('#195 a published but unsettled delta can be reconciled before a fresh full panel', async () => {
    const source = measuredReality((base) => base === HEAD_SHA_1 ? repairPatch : largeFull);
    const fx = beginRepairScenario({
      readDiff: (_state, params) => source.readDiff(params),
      afterReview(state) {
        if (state.reviews.length === 2) throw new Error('Delta response interrupted after publication');
      },
    });
    const first = await fx.run(await fx.start(), async (prompt, { label }) => {
      if (label.startsWith('v2:build:')) return buildHead(fx.state);
      if (label.startsWith('v2:address:')) return buildHead(fx.state, HEAD_SHA_2);
      if (label.includes('panel-1:') && label.includes(':architecture:section-1:')) {
        return sectionClean({ verdict: 'changes_requested', findings: [cadenceSymptoms] });
      }
      if (label.includes('panel-2:') && label.includes(':architecture:')) return cleanReview({ dispositions: resolvePrior(prompt) });
      return sectionClean();
    });
    assert.equal(first.status, 'blocked');
    assert.equal(fx.state.reviews.length, 2);
    const second = await fx.run(await fx.start(), async (prompt, { label }) => {
      assert.match(label, /panel-3:/);
      assert.ok(prompt.includes(cadenceSymptoms));
      if (label.includes(':architecture:section-final:')) {
        return label.includes(':read-0:') ? sectionClean({ relatedSections: [1] })
          : sectionClean({ dispositions: resolvePrior(prompt) });
      }
      return sectionClean();
    });
    assert.equal(second.status, 'verified-draft', second.blocker);
    assert.equal(fx.state.reviews.length, 3);
    assert.equal(fx.state.reviews.filter(({ body }) => body.includes('Scope: delta.')).length, 1);
  });

  test('#195 preferred file boundaries still fit within the section bound', async () => {
    const names = Array.from({ length: 21 }, (_, i) => `file-${i}.mjs`);
    const patch = names.map((name) => largeFile(name, 'x'.repeat(16_500))).join('');
    const d = await measuredReality(() => patch, { files: names })
      .readDiff({ baseSha: BASE_SHA, headSha: HEAD_SHA_1 });
    assert.ok(d.sections.length <= reviewLimits.sections);
    assert.equal(d.sections.map(({ text }) => text).join(''), patch);
    assert.equal(d.bytes, Buffer.byteLength(patch));
  });

  test('#195 historical inline panels reject an oversized legacy journal receipt', async () => {
    const files = Array.from({ length: 400 }, (_, i) => `src/${'x'.repeat(170)}-${i}.mjs`);
    const fx = beginRepairScenario({ readDiff: () => ({ files, patch: fullPatch, truncated: false }) });
    const result = await fx.run(await fx.start(), async (_prompt, { label }) =>
      label.startsWith('v2:build:') ? buildHead(fx.state) : cleanReview());
    assert.equal(result.status, 'blocked');
    assert.match(result.blocker, /receipt exceeds the journal limit/);
    assert.equal(fx.state.reviews.length, 0);
    assert.equal(fx.state.comments.length, 0);
  });

  test('#195 historical over-budget repairs hold at exact EOF without stat or full fallback', async () => {
    const total = 17 * 1024 * 1024 + 19;
    const script = `const b = Buffer.alloc(65536, 120); for (let n = ${total}; n > 0; n -= b.length) process.stdout.write(b.subarray(0, n));`;
    const large = measuredReality(null, { execPatch: (options) => defaultExec(process.execPath, ['-e', script], options) });
    const reads = [];
    const fx = beginRepairScenario({
      readDiff(_state, params) {
        reads.push(params.baseSha);
        return params.baseSha === HEAD_SHA_1 ? large.readDiff(params) : { files: ['watch.mjs'], patch: fullPatch, stat: 'watch changed', truncated: false };
      },
    });
    const result = await fx.run(await fx.start(), async (_prompt, { label }) => {
      if (label.startsWith('v2:build:')) return buildHead(fx.state);
      if (label.startsWith('v2:address:')) return buildHead(fx.state, HEAD_SHA_2);
      assert.match(label, /panel-1:/);
      return cleanReview(label.includes(':architecture:') ? { verdict: 'changes_requested', findings: [cadenceSymptoms] } : {});
    });
    assert.equal(result.status, 'blocked');
    assert.deepEqual(reads, [BASE_SHA, HEAD_SHA_1]);
    assert.match(result.blocker, new RegExp(`delta patch review held.*${total} measured patch bytes.*${reviewLimits.patchBytes} patch bytes.*Split the change`));
    for (const sha of [BASE_SHA, HEAD_SHA_1, HEAD_SHA_2]) assert.ok(result.blocker.includes(sha));
    assert.equal(result.repairs.consumed, 1);
    assert.equal(fx.state.comments.length, 0);
  });

  test('#195 incomplete, mismatched and stale section evidence cannot publish a review or proof', async (t) => {
    for (const mode of ['missing section', 'mismatched hash', 'missing receipt', 'mismatched receipt', 'missing lens',
      'missing comparison', 'prompt bound', 'head', 'base', 'acceptance', 'policy', 'patch']) await t.test(mode, async () => {
      const source = measuredReality(() => largeFull);
      let changed = false;
      const fx = beginRepairScenario({
        async readDiff(_state, params) {
          if (mode === 'base' && changed) return { files: [], patch: '', truncated: true };
          const diff = await source.readDiff(params);
          if (mode === 'missing section') diff.sections.pop();
          if (mode === 'mismatched hash') diff.sections[0].text = 'wrong';
          if (mode === 'patch' && changed) return measuredReality(() => largeFull.replace('PINNED_RUNTIME', 'ALTERED_RUNTIME')).readDiff(params);
          return diff;
        },
      });
      const originalClaim = fx.journal.claim;
      fx.journal.claim = (key, value) => {
        if (key.endsWith(':architecture:1') && key.includes(':section-review:')) {
          if (mode === 'missing receipt') return true;
          if (mode === 'mismatched receipt') return originalClaim(key, { ...value, binding: '0'.repeat(64) });
        }
        return originalClaim(key, value);
      };
      const result = await fx.run(await fx.start(), async (_prompt, { label }) => {
        if (label.startsWith('v2:build:')) return buildHead(fx.state);
        assert.notEqual(mode, 'prompt bound', 'An oversized prompt must not be sent.');
        if (mode === 'missing lens' && label.includes(':security:section-final:')) return null;
        if (mode === 'missing comparison' && label.includes(':architecture:section-1:')) return sectionClean({ relatedSections: [999] });
        if (label.includes(':architecture:section-final:')) {
          changed = true;
          if (mode === 'head') fx.state.pr.headSha = HEAD_SHA_2;
          if (mode === 'base') fx.state.baseSha = BASE_SHA_2;
          if (mode === 'acceptance') fx.state.issue.body += ' Changed.';
          if (mode === 'policy') fx.state.policy = 'changed-policy';
        }
        return sectionClean();
      }, mode === 'prompt bound' ? { phases: { review: { guidance: 'x'.repeat(reviewLimits.promptBytes - 16_000) } } } : {});
      assert.equal(result.status, 'blocked', result.blocker);
      if (mode === 'prompt bound') assert.match(result.blocker, new RegExp(`${reviewLimits.promptBytes} prompt bytes`));
      assert.equal(fx.state.reviews.length, 0);
      assert.equal(fx.state.comments.length, 0);
      assert.equal(result.repairs.consumed, 0);
    });
  });

  test('#195 a section blocker survives interruption and another lens cannot dispose it', async () => {
    const source = measuredReality(() => largeFull);
    const fx = beginRepairScenario({ readDiff: (_state, params) => source.readDiff(params) });
    const admission = await fx.start();
    await assert.rejects(fx.run(admission, async (_prompt, { label }) => {
      if (label.startsWith('v2:build:')) return buildHead(fx.state);
      if (label.includes(':architecture:section-1:')) return sectionClean({ verdict: 'changes_requested', findings: [cadenceSymptoms] });
      if (label.includes(':architecture:section-2:')) throw Object.assign(new Error('Interrupted'), { name: 'AbortError' });
      return sectionClean();
    }), { name: 'AbortError' });
    fx.runs.get(admission.runId).status = 'cancelled';
    const result = await fx.run(await fx.start(), async (prompt, { label }) => {
      assert.ok(prompt.includes(cadenceSymptoms));
      if (label.startsWith('v2:address:')) return buildHead(fx.state, HEAD_SHA_2);
      return sectionClean(label.includes(':engineering:section-final:') ? { dispositions: resolvePrior(prompt) } : {});
    });
    assert.equal(result.status, 'blocked');
    assert.match(result.blocker, /Repair budget exhausted/);
    assert.equal(result.repairs.consumed, 1);
    assert.ok(fx.state.reviews.some(({ body }) => body.includes(`[${architectureFindingId(cadenceSymptoms)}] Open`)));
    assert.equal(fx.state.comments.length, 0);
  });
  const limitedRead = () => ({
    files: ['watch.mjs'], patch: fullPatch.slice(0, 10) + '\n...[diff truncated at 10 bytes]', truncated: true,
  });

  test('createReality.readPr projects the REST branch and both repositories for ownership checks', async () => {
    const scope = makeScope();
    const reality = createReality({
      ...scope,
      exec: async (file, args) => {
        assert.equal(file, 'gh');
        assert.ok(args.includes('repos/octo/demo/pulls/101'));
        return { stdout: JSON.stringify({
          number: 101, state: 'open', draft: true,
          head: { ref: scope.branch, sha: HEAD_SHA_1, repo: { full_name: 'octo/demo' } },
          base: { ref: scope.base, sha: BASE_SHA, repo: { full_name: 'octo/demo' } },
        }) };
      },
    });
    const { headRef, headSha, headRepoFullName, baseRef, baseSha, baseRepoFullName } = await reality.readPr(101);
    assert.deepEqual([headRef, headSha, headRepoFullName, baseRef, baseSha, baseRepoFullName],
      [scope.branch, HEAD_SHA_1, 'octo/demo', scope.base, BASE_SHA, 'octo/demo']);
  });

  test('createReality refuses Git writes to a mismatched origin or a distinct push destination', async (t) => {
    const scope = makeScope({ host: 'github.example.com' });
    const fetchUrl = 'https://github.example.com/Octo/Demo.git';
    const pushUrl = 'git@github.example.com:octo/demo.git';
    for (const [name, fetch, push, denied] of [
      ['verified enterprise origin', fetchUrl, pushUrl, null],
      ['wrong repository', 'https://github.example.com/other/demo.git', pushUrl, 'fetch'],
      ['wrong push host', fetchUrl, 'git@github.com:octo/demo.git', 'push'],
      ['multiple push URLs', fetchUrl, `${pushUrl}\nhttps://github.example.com/other/demo.git`, 'push'],
    ]) await t.test(name, async () => {
      const effects = [];
      const reality = createReality({
        ...scope,
        exec: async (file, args) => {
          if (file === 'gh') return { stdout: JSON.stringify({ object: { sha: HEAD_SHA_1 } }) };
          const [, command, option] = args;
          if (command === 'remote') {
            assert.ok(args.includes('--all'));
            return { stdout: `${args.includes('--push') ? push : fetch}\n` };
          }
          if (command === 'rev-parse') {
            if (args.includes('MERGE_HEAD')) throw Object.assign(new Error('No pending merge'), { code: 1 });
            return { stdout: option === '--show-prefix' ? '\n' : option === 'HEAD' ? HEAD_SHA_1 : BASE_SHA };
          }
          if (command === 'branch') return { stdout: scope.branch };
          if (command === 'fetch' || command === 'push') { effects.push(command); return { stdout: '' }; }
          if (command === 'merge-base') return { stdout: '' };
          throw new Error(`Unexpected git command: ${command}`);
        },
      });

      if (denied) {
        for (const action of [reality.syncBase, reality.pushBranch]) {
          await assert.rejects(action(scope), new RegExp(`origin ${denied} destination`));
        }
        assert.deepEqual(effects, []);
      } else {
        await reality.syncBase(scope);
        await assert.rejects(reality.pushBranch({ ...scope, expectedHead: HEAD_SHA_2 }), /head changed before push/);
        assert.equal(await reality.pushBranch(scope), HEAD_SHA_1);
        assert.deepEqual(effects, ['fetch', 'push']);
      }
    });
  });

  test('createReality binds dirty checkout evidence to raw files and the staged index', async () => {
        const worktree = mkdtempSync(join(process.cwd(), '.factory-dirty-test-'));
        const git = (...args) => defaultExec('git', args, { cwd: worktree });
        const file = join(worktree, 'tracked');
        const untracked = join(worktree, 'untracked');
        try {
          await git('init');
          writeFileSync(file, 'base');
          await git('add', 'tracked');
          await git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'Initial');
          const reality = createReality(makeScope());
          const read = () => reality.worktreeState({ worktree, includeDirtyContent: true });

          writeFileSync(file, Buffer.from([0, 0xff]));
          writeFileSync(untracked, 'one');
          const first = await read();
          assert.deepEqual(first.dirtyFiles, [' M tracked', '?? untracked']);
          assert.equal((await read()).dirtyFingerprint, first.dirtyFingerprint);
          writeFileSync(file, Buffer.from([0, 0xfe]));
          const binary = await read();
          assert.deepEqual(binary.dirtyFiles, first.dirtyFiles);
          assert.notEqual(binary.dirtyFingerprint, first.dirtyFingerprint);
          writeFileSync(untracked, 'two');
          const changed = await read();
          assert.deepEqual(changed.dirtyFiles, first.dirtyFiles);
          assert.notEqual(changed.dirtyFingerprint, binary.dirtyFingerprint);

          await git('add', 'tracked');
          writeFileSync(file, 'final working content');
          const staged = await read();
          writeFileSync(file, 'different staged content');
          await git('add', 'tracked');
          writeFileSync(file, 'final working content');
          const restaged = await read();
          assert.deepEqual(restaged.dirtyFiles, staged.dirtyFiles);
          assert.notEqual(restaged.dirtyFingerprint, staged.dirtyFingerprint);
        } finally {
          rmSync(worktree, { recursive: true, force: true });
        }
  });

  test('createReality requires verified branch protection as well as effective rules for every endpoint', async () => {
        const native = { login: 'alice', identityVerified: true, writeAccessVerified: true,
          status: 'inspection-required', reads: [] };
        const reality = createReality({ ...makeScope(), readNativeRules: () => native });
        const setProtection = (availability, data) => {
          native.reads = [{ api: 'effective-rules', availability: 'available', data: [] },
            ...(availability ? [{ api: 'branch-protection', availability, data }] : [])];
        };
        for (const endpoint of ['draft', 'ready', 'merge']) {
          const request = { base: 'main', endpoint };
          for (const unavailable of ['denied', 'unknown', undefined]) {
            setProtection(unavailable);
            await assert.rejects(reality.readReviewPolicy(request), /Could not verify applicable native review policy/);
          }
          setProtection('not-protected');
          const withoutProtection = await reality.readReviewPolicy(request);
          setProtection('available', { required_linear_history: { enabled: true } });
          assert.notEqual(await reality.readReviewPolicy(request), withoutProtection);
        }
  });

  test('#183 legacy continuation preserves a recorded maximum or holds before admission', async (t) => {
    for (const [source, limits, expected] of [
      ['native argument', { args: { maxIterations: 1 } }, 1],
      ['retained result', { result: { iterationMaximum: 2 } }, 2],
      ['missing evidence', {}, null],
      ['disagreeing evidence', { args: { maxIterations: 1 }, result: { iterationMaximum: 5 } }, null],
    ]) await t.test(source, async () => {
      const scope = makeScope({ host: undefined, issue: 164 });
      const fx = beginRepairScenario({ scope });
      const runId = 'legacy-run';
      fx.journal.claim(v2IssueKey(scope), { version: 2, engine: 'v2', scope, runId });
      fx.runs.set(runId, { runId, status: 'completed', ...limits });
      const separate = await fx.start({ scope: { ...scope, authorityRef: 'turn:2', branch: 'feat/164-separate',
        worktree: 'E:\\octo\\164-separate' } });
      assert.ok(fx.runs.get(separate.runId).args.repairItem);
      fx.runs.get(separate.runId).status = 'completed';
      const following = await fx.start({ maxIterations: 9 });
      if (expected === null) {
        assert.equal(following.status, 'blocked');
        assert.match(following.report, /original legacy iteration maximum/);
        assert.equal(fx.runs.size, 2);
        assert.equal(fx.journal.keysWithPrefix(`${v2IssueKey(scope)}:attempt-`).length, 2);
      } else {
        const args = fx.runs.get(following.runId).args;
        assert.equal(args.maxIterations, expected);
        assert.deepEqual(args.predecessorRunIds, [runId]);
        assert.equal(args.repairItem, undefined);
        fx.runs.get(following.runId).status = 'completed';
        const next = await fx.start({ maxIterations: 7 });
        const nextArgs = fx.runs.get(next.runId).args;
        assert.equal(nextArgs.maxIterations, expected);
        assert.deepEqual(nextArgs.predecessorRunIds, [runId, following.runId]);
      }
    });
  });

  test('#183 recovery holds before sync or repair on unattributed checkout changes', async (t) => {
    for (const [name, changes, blocker] of [
      ['same-head dirt', { dirtyFiles: [' M user-edit.mjs'] }, /uncommitted changes/],
      ['descendant with dirt', { headSha: HEAD_SHA_2, dirtyFiles: ['?? user-notes.md'] }, /uncommitted changes/],
      ['unattributed clean descendant', { headSha: HEAD_SHA_2 }, /checkout does not match/i],
      ['pending merge', { mergeHead: BASE_SHA_2 }, /pending merge/],
      ['wrong origin', { wrongOrigin: true }, /origin push destination/],
      ['changed branch', { branch: 'another-branch' }, /checkout does not match/i],
    ]) await t.test(name, async () => {
      const fx = beginRepairScenario({
        verifyWorktree(state) {
          if (state.wrongOrigin) throw new Error('Checkout origin push destination does not match the admitted GitHub repository.');
        },
      });
      const first = await fx.run(await fx.start(), async (_prompt, { label }) => {
        assert.match(label, /^v2:build:/);
        return { ...doneWriting, done: false, blocked: true, reason: 'Waiting for a prerequisite.' };
      });
      assert.equal(first.status, 'blocked');
      assert.equal(fx.state.pr, null);
      const syncs = fx.state.syncCalls;
      Object.assign(fx.state, changes);
      const result = await fx.run(await fx.start(), async (_prompt, { label }) => assert.fail(`Unexpected dispatch: ${label}`));
      assert.equal(result.status, 'blocked');
      assert.match(result.blocker, blocker);
      assert.equal(fx.state.syncCalls, syncs);
      assert.equal(result.repairs.consumed, 0);
      assert.equal(fx.state.pr, null);
    });
  });

  test('#183 worktree changes during validation are not sent to a cleanup worker', async () => {
    const fx = beginRepairScenario({
      runValidation(state) {
        state.dirtyFiles = ['?? user-notes.md'];
        return { ok: false, failedCommand: 'npm test', outputTail: 'Test failed.' };
      },
    });

    const result = await fx.run(await fx.start(), async (_prompt, { label }) => {
      assert.match(label, /^v2:build:/);
      return buildHead(fx.state);
    });
    assert.equal(result.status, 'blocked');
    assert.match(result.blocker, /Checkout changed before sync or repair/);
    assert.equal(result.repairs.consumed, 0);
    assert.equal(fx.state.pr, null);
  });

  test('#183 edits to the same dirty path after Build never reach clean-dirty', async () => {
      let afterBuild = false;
      const fx = beginRepairScenario({
        verifyWorktree(state) {
          if (afterBuild) {
            // This check runs immediately before the next source dispatch, not the worker's snapshot.
            afterBuild++;
            if (afterBuild === 3) state.dirtyContent = 'unrelated edits';
          }
        },
      });
      const result = await fx.run(await fx.start(), async (_prompt, { label }) => {
        assert.match(label, /^v2:build:/);
        afterBuild = 1;
        fx.state.dirtyFiles = [' M watch.mjs'];
        fx.state.dirtyContent = 'worker contents';
        return buildHead(fx.state);
      });
      assert.equal(result.status, 'blocked');
      assert.match(result.blocker, /Checkout changed before source dispatch/);
      assert.equal(result.repairs.consumed, 0);
      assert.equal(fx.state.pr, null);
  });

  test('#183 one repair buys one common-cause Address and exact delta verification, not a second audit', async () => {
    const diffs = [];
    const fx = beginRepairScenario({
      readDiff(_state, { baseSha, headSha }) {
        diffs.push([baseSha, headSha]);
        return { stat: 'watch changes', files: ['watch.mjs'], patch: baseSha === BASE_SHA ? fullPatch : repairPatch, truncated: false };
      },
    });
    const writes = [];
    const result = await fx.run(await fx.start(), async (prompt, { label }) => {
      if (label.startsWith('v2:build:')) return buildHead(fx.state);
      if (label.startsWith('v2:address:')) {
        writes.push(label);
        assert.match(prompt, /skips a cadence tick and duplicate telemetry/);
        assert.match(prompt, /common cause/);
        return buildHead(fx.state, HEAD_SHA_2);
      }
      if (label.includes('panel-1:')) {
        assert.ok(prompt.includes(fullPatch));
        if (label.includes(':architecture:')) return cleanReview({
          verdict: 'changes_requested', findings: [cadenceSymptoms], blockingFindings: cadenceSymptoms,
        });
      } else {
        assert.ok(prompt.includes(repairPatch));
        assert.ok(!prompt.includes(fullPatch));
        assert.match(prompt, /Original acceptance: keep dispatch and coverage guards/);
        assert.ok(prompt.includes(HEAD_SHA_1) && prompt.includes(HEAD_SHA_2) && prompt.includes(BASE_SHA));
        assert.match(prompt, /Do not re-audit unchanged, unrelated areas/);
        assert.ok(prompt.includes(cadenceSymptoms));
        if (label.includes(':architecture:')) {
          assert.equal(resolvePrior(prompt).length, 1);
          return cleanReview({ dispositions: resolvePrior(prompt) });
        }
      }
      return cleanReview();
    });
    assert.equal(result.status, 'verified-draft', result.blocker);
    assert.deepEqual(diffs, [[BASE_SHA, HEAD_SHA_1], [HEAD_SHA_1, HEAD_SHA_2], [BASE_SHA, HEAD_SHA_2]]);
    assert.equal(writes.length, 1);
    assert.deepEqual(result.repairs, { maximum: 1, consumed: 1, remaining: 0 });
    assert.deepEqual(result.reviewPanels, { full: 1, delta: 1, latest: 'delta', reason: null });
    assert.match(fx.state.reviews[1].body, /Independently verified fixes/);
    const status = await fx.action({ action: 'status', repository: 'octo/demo', issue: 164 });
    assert.match(status.report, /1 consumed, 0 remaining/);
    assert.match(status.report, /1 full, 1 delta/);
  });

  test('#183 omitted findings remain open and affected regressions still block delivery', async () => {
    const fx = beginRepairScenario({ readDiff: () => ({ files: ['watch.mjs'], patch: repairPatch, truncated: false }) });
    const result = await fx.run(await fx.start(), async (prompt, { label }) => {
      if (label.startsWith('v2:build:')) return buildHead(fx.state);
      if (label.startsWith('v2:address:')) return buildHead(fx.state, HEAD_SHA_2);
      if (!label.includes(':architecture:')) return cleanReview();
      return label.includes('panel-1:') ? cleanReview({
        verdict: 'changes_requested', findings: [cadenceSymptoms, 'Cadence loses its saved checkpoint.'],
      }) : cleanReview({
        verdict: 'changes_requested', findings: ['Affected caller dispatches twice on startup.'],
        dispositions: resolvePrior(prompt).filter(({ id }) => prompt.includes(`[${id}] architecture: ${cadenceSymptoms}`)),
      });
    });
    assert.equal(result.status, 'blocked');
    assert.match(result.blocker, /Repair budget exhausted/);
    assert.equal(result.reviewPanels.delta, 1);
    const latest = fx.state.reviews.at(-1).body;
    assert.ok(!latest.includes(`[${architectureFindingId(cadenceSymptoms)}] Open`));
    assert.ok(latest.includes(`[${architectureFindingId('Cadence loses its saved checkpoint.')}] Open`));
    assert.ok(latest.includes(`[${architectureFindingId('Affected caller dispatches twice on startup.')}] Open`));
    assert.doesNotMatch(latest, /shared scheduler cursor|loses its saved checkpoint|dispatches twice on startup/);
    assert.equal(fx.state.comments.length, 0);
  });

  test('#183 widens only to a complete full patch when delta eligibility is lost', async (t) => {
    for (const [why, reason] of [
      ['base', 'target base changed'], ['policy', 'policy changed'], ['ancestry', 'not a verified ancestor'],
      ['missing', 'publication is incomplete'], ['failed', 'delta unavailable'], ['truncated', 'delta truncated'],
      ['invalid', 'delta invalid'], ['empty', 'delta empty'], ['contract', 'broader contracts'],
      ['lens', 'reviewer identified broader impact'], ['full-truncated', 'Full authored patch truncated'],
    ]) await t.test(why, async () => {
      const fx = beginRepairScenario({
        isAncestor: () => why !== 'ancestry',
        readDiff(_state, params) {
          const { baseSha, headSha } = params;
          if (baseSha === HEAD_SHA_1) {
            if (why === 'failed' || why === 'full-truncated') throw new Error('git diff failed');
            if (why === 'truncated') return limitedRead(params);
            if (why === 'invalid') return { files: ['watch.mjs'], patch: repairPatch };
            if (why === 'empty') return { files: [], patch: '', truncated: false };
            return { files: [why === 'contract' ? 'APPROVALS.yml' : 'watch.mjs'], patch: repairPatch, truncated: false };
          }
          if (headSha === HEAD_SHA_2 && why === 'full-truncated') return limitedRead(params);
          return { files: ['watch.mjs'], patch: fullPatch, truncated: false };
        },
      });
      let sawWidened = false;
      const broaderFinding = 'The affected public caller receives a duplicate tick.';
      const result = await fx.run(await fx.start(), async (prompt, { label }) => {
        if (label.startsWith('v2:build:')) return buildHead(fx.state);
        if (label.startsWith('v2:address:')) {
          if (why === 'base') fx.state.baseSha = BASE_SHA_2;
          if (why === 'policy') fx.state.policy = 'different-policy';
          if (why === 'missing') fx.state.reviews[0].body = 'Changed external publication';
          return buildHead(fx.state, HEAD_SHA_2);
        }
        if (label.includes('panel-1:') && label.includes(':architecture:')) {
          return cleanReview({ verdict: 'changes_requested', findings: [cadenceSymptoms] });
        }
        if (why === 'lens' && prompt.includes('## Repair delta')) {
          return label.includes(':architecture:') ? cleanReview({ verdict: 'changes_requested', findings: [broaderFinding],
            broaderImpact: 'A public caller contract is affected.', dispositions: resolvePrior(prompt) }) : cleanReview();
        }
        if (!label.includes('panel-1:')) {
          assert.ok(prompt.includes(fullPatch) && !prompt.includes(repairPatch));
          if (why === 'lens') assert.ok(prompt.includes(cadenceSymptoms) && prompt.includes(broaderFinding));
          sawWidened = true;
        }
        return cleanReview(label.includes(':architecture:') ? { dispositions: resolvePrior(prompt) } : {});
      });
      if (why === 'full-truncated') {
        assert.equal(result.status, 'blocked');
        assert.match(result.blocker, new RegExp(reason));
        assert.equal(sawWidened, false);
        assert.equal(fx.state.comments.length, 0);
      } else {
        assert.equal(result.status, 'verified-draft', result.blocker);
        assert.equal(sawWidened, true);
        assert.match(result.reviewPanels.reason, new RegExp(reason));
        assert.equal(result.reviewPanels.full, 2);
        assert.equal(result.reviewPanels.delta, why === 'lens' ? 1 : 0);
      }
      assert.equal(result.repairs.consumed, 1);
    });
  });

  test('#198 diagnostic quotes in a complete patch reach independent full and delta panels unchanged', async () => {
    const limited = await limitedRead();
    assert.equal(limited.truncated, true);
    const diagnostic = limited.patch.split('\n').at(-1);
    const files = ['v2/evidence.mjs', 'tests/review.mjs'];
    const patchFor = (before, after) => files.map((file) => [
      `diff --git a/${file} b/${file}`,
      `--- a/${file}`,
      `+++ b/${file}`,
      '@@ -1,2 +1,2 @@',
      ` // ${diagnostic}`,
      `-export const status = ${JSON.stringify(`${before}: ${diagnostic}`)};`,
      `+export const status = ${JSON.stringify(`${after}: ${diagnostic}`)};`,
      '',
    ].join('\n')).join('');
    const authored = patchFor('base', 'initial');
    const repaired = patchFor('initial', 'repaired');
    const reads = [];
    const readDiff = measuredReality((baseSha) => baseSha === BASE_SHA ? authored : repaired, { files }).readDiff;
    const fx = beginRepairScenario({
      readDiff(_state, params) {
        reads.push([params.baseSha, params.headSha]);
        return readDiff(params);
      },
    });
    const result = await fx.run(await fx.start(), async (prompt, { label }) => {
      if (label.startsWith('v2:build:')) return buildHead(fx.state);
      if (label.startsWith('v2:address:')) return buildHead(fx.state, HEAD_SHA_2);
      if (label.includes('panel-1:')) {
        assert.equal(prompt.split('\n## Authored diff\n').at(-1), authored);
        if (label.includes(':architecture:')) return cleanReview({ verdict: 'changes_requested', findings: [cadenceSymptoms] });
      } else {
        assert.equal(prompt.split('\n## Repair delta\n').at(-1), repaired);
        if (label.includes(':architecture:')) return cleanReview({ dispositions: resolvePrior(prompt) });
      }
      return cleanReview();
    });
    assert.equal(result.status, 'verified-draft', result.blocker);
    assert.deepEqual(reads, [[BASE_SHA, HEAD_SHA_1], [HEAD_SHA_1, HEAD_SHA_2], [BASE_SHA, HEAD_SHA_2]]);
    assert.deepEqual(result.reviewPanels, { full: 1, delta: 1, latest: 'delta', reason: null });
  });

  test('#198 an unavailable or invalid full read holds before candidate review', async (t) => {
    const complete = { files: ['watch.mjs'], patch: fullPatch, truncated: false };
    for (const [name, evidence, problem] of [
      ['read failed', new Error('git diff failed'), 'unavailable'],
      ['absent result', undefined, 'unavailable'],
      ['missing flag', { files: complete.files, patch: fullPatch }, 'invalid'],
      ['mistyped flag', { ...complete, truncated: 'false' }, 'invalid'],
      ['mistyped patch', { ...complete, patch: 42 }, 'invalid'],
      ['mistyped file list', { ...complete, files: 'watch.mjs' }, 'invalid'],
      ['mistyped file entry', { ...complete, files: [null] }, 'invalid'],
      ['changed files without patch', { ...complete, patch: ' \n' }, 'invalid'],
      ['patch without changed files', { ...complete, files: [] }, 'invalid'],
    ]) await t.test(name, async () => {
      let candidateCalls = 0;
      const fx = beginRepairScenario({ readDiff() {
        if (evidence instanceof Error) throw evidence;
        return evidence;
      } });
      const result = await fx.run(await fx.start(), async (_prompt, { label }) => {
        if (label.startsWith('v2:build:')) return buildHead(fx.state);
        candidateCalls++;
        return cleanReview();
      });
      assert.equal(result.status, 'blocked');
      assert.match(result.blocker, new RegExp(`Full authored patch ${problem}`));
      assert.equal(candidateCalls, 0);
      assert.equal(fx.state.comments.length, 0);
    });
  });

  test('#198 a verified empty full patch can still be reviewed', async () => {
    const fx = beginRepairScenario({ readDiff: () => ({ files: [], patch: '', truncated: false }) });
    const result = await fx.run(await fx.start(), async (prompt, { label }) => {
      if (label.startsWith('v2:build:')) return buildHead(fx.state);
      assert.match(prompt, /## Authored diff\n\(empty\)/);
      return cleanReview();
    });
    assert.equal(result.status, 'verified-draft', result.blocker);
    assert.equal(result.reviewPanels.full, 1);
  });

  test('#183 a partial panel keeps blockers open for a complete same-head follow-up', async () => {
    const fx = beginRepairScenario();
    const first = await fx.run(await fx.start(), async (_prompt, { label }) => {
      if (label.startsWith('v2:build:')) return buildHead(fx.state);
      if (label.includes(':architecture:')) return cleanReview({ verdict: 'changes_requested', findings: [cadenceSymptoms] });
      return label.includes(':security:') ? null : cleanReview();
    });
    assert.equal(first.status, 'blocked');
    assert.match(first.blocker, /security.*usable verdict/);
    assert.equal(fx.state.reviews.length, 0);
    assert.equal(fx.state.comments.length, 0);
    assert.equal(first.repairs.consumed, 0);
    const followUpPrompts = [];
    let addressPrompt;
    const next = await fx.run(await fx.start({ maxIterations: 9 }), async (prompt, { label }) => {
      if (label.startsWith('v2:address:')) {
        addressPrompt = prompt;
        return buildHead(fx.state, HEAD_SHA_2);
      }
      if (label.includes('panel-2:')) followUpPrompts.push(prompt);
      return cleanReview();
    });
    assert.equal(followUpPrompts.length, 3);
    for (const prompt of followUpPrompts) {
      assert.match(prompt, /prior panel evidence missing or incomplete/);
      assert.ok(prompt.includes(cadenceSymptoms));
    }
    assert.ok(addressPrompt?.includes(cadenceSymptoms));
    assert.equal(next.status, 'blocked');
    assert.match(next.blocker, /Repair budget exhausted/);
    assert.deepEqual(next.repairs, { maximum: 1, consumed: 1, remaining: 0 });
    assert.equal(fx.state.comments.length, 0);
  });

    test('#183 interrupted review carries a completed lens blocker into the next admission', async () => {
      const fx = beginRepairScenario();
      const admission = await fx.start();
      let notify;
      const retained = new Promise((resolve) => { notify = resolve; });
      const claim = fx.journal.claim;
      fx.journal.claim = (key, value) => {
        const saved = claim(key, value);
        if (saved && key.includes('lens-findings:1:architecture')) notify();
        return saved;
      };
      await assert.rejects(fx.run(admission, async (_prompt, { label }) => {
        if (label.startsWith('v2:build:')) return buildHead(fx.state);
        if (label.includes(':architecture:')) return cleanReview({ verdict: 'changes_requested', findings: [cadenceSymptoms] });
        if (label.includes(':security:')) {
          await Promise.race([retained, new Promise((_, reject) => {
            const deadline = setTimeout(() => reject(new Error('Lens finding not retained')), 1000);
            retained.then(() => clearTimeout(deadline));
          })]);
          throw Object.assign(new Error('Interrupted review'), { name: 'AbortError' });
        }
        return cleanReview();
      }), { name: 'AbortError' });
      fx.runs.get(admission.runId).status = 'cancelled';
      const next = await fx.run(await fx.start(), async (prompt, { label }) => {
        assert.ok(prompt.includes(cadenceSymptoms));
        if (label.startsWith('v2:address:')) return buildHead(fx.state, HEAD_SHA_2);
        return cleanReview();
      });
      assert.equal(next.status, 'blocked');
      assert.match(next.blocker, /Repair budget exhausted/);
      assert.equal(fx.state.comments.length, 0);
    });

    test('#183 changed checkout after a blocked worker requires attribution before any follow-up write', async () => {
      const fx = beginRepairScenario();
      const first = await fx.run(await fx.start(), async (_prompt, { label }) => {
        assert.match(label, /^v2:build:/);
        buildHead(fx.state);
        return { ...doneWriting, done: false, blocked: true, reason: 'Missing prerequisite' };
      });
      assert.equal(first.status, 'blocked');
      assert.match(first.blocker, /Checkout changed without an attributable source outcome/);
      const next = await fx.run(await fx.start(), (_prompt, { label }) => assert.fail(`Unexpected dispatch: ${label}`));
      assert.equal(next.status, 'blocked');
      assert.match(next.blocker, /No attributable settled source checkpoint.*do not replay/);
      assert.equal(fx.state.pr, null);
    });

  test('#183 base drift keeps complete and partial panel findings open for widened review', async (t) => {
    for (const completeness of ['complete', 'partial']) await t.test(completeness, async () => {
      const fx = beginRepairScenario();
      const widenedPrompts = [];
      const result = await fx.run(await fx.start(), async (prompt, { label }) => {
        if (label.startsWith('v2:build:')) return buildHead(fx.state);
        if (label.startsWith('v2:address:')) {
          assert.ok(prompt.includes(cadenceSymptoms));
          assert.equal(fx.state.comments.length, 0);
          return buildHead(fx.state, HEAD_SHA_2);
        }
        if (label.includes('panel-1:')) {
          if (label.includes(':architecture:')) {
            fx.state.baseSha = BASE_SHA_2;
            return cleanReview({ verdict: 'changes_requested', findings: [cadenceSymptoms] });
          }
          if (completeness === 'partial' && label.includes(':security:')) return null;
        }
        if (label.includes('panel-2:')) widenedPrompts.push(prompt);
        // A fresh clean verdict alone does not resolve the stale panel's finding.
        if (label.includes('panel-3:') && label.includes(':architecture:')) {
          return cleanReview({ dispositions: resolvePrior(prompt) });
        }
        return cleanReview();
      });
      assert.equal(result.status, 'verified-draft', result.blocker);
      assert.equal(result.baseSha, BASE_SHA_2);
      assert.equal(widenedPrompts.length, 3);
      for (const prompt of widenedPrompts) {
        assert.match(prompt, /## Authored diff/);
        assert.match(prompt, /target base changed/);
        assert.ok(prompt.includes(cadenceSymptoms));
      }
      assert.equal(result.repairs.consumed, 1);
      assert.equal(fx.state.reviews.length, 2);
      assert.ok(fx.state.reviews[0].body.includes(`[${architectureFindingId(cadenceSymptoms)}] Open`));
      assert.match(fx.state.reviews[1].body, /Independently verified fixes/);
    });
  });

  test('#183 an unverified complete panel adds blockers but cannot resolve them on follow-up', async () => {
    const fx = beginRepairScenario();
    const regression = 'An affected caller no longer records the scheduler checkpoint.';
    const first = await fx.run(await fx.start(), async (prompt, { label }) => {
      if (label.startsWith('v2:build:')) return buildHead(fx.state);
      if (label.startsWith('v2:address:')) return buildHead(fx.state, HEAD_SHA_2);
      if (!label.includes(':architecture:')) return cleanReview();
      if (label.includes('panel-1:')) {
        return cleanReview({ verdict: 'changes_requested', findings: [cadenceSymptoms] });
      }
      fx.state.policy = '';
      return cleanReview({ verdict: 'changes_requested', findings: [regression], dispositions: resolvePrior(prompt) });
    });
    assert.equal(first.status, 'blocked');
    assert.match(first.blocker, /Applicable review policy could not be read/);
    assert.equal(fx.state.reviews.length, 1);
    assert.equal(fx.state.comments.length, 0);

    fx.state.policy = 'verified-policy';
    const next = await fx.run(await fx.start(), async (prompt, { label }) => {
      assert.match(label, /^v2:review:panel-3:/);
      assert.match(prompt, /## Authored diff/);
      assert.ok(prompt.includes(cadenceSymptoms));
      assert.ok(prompt.includes(regression));
      return cleanReview(label.includes(':architecture:') ? { dispositions: resolvePrior(prompt) } : {});
    });
    assert.equal(next.status, 'verified-draft', next.blocker);
    assert.deepEqual(next.repairs, { maximum: 1, consumed: 1, remaining: 0 });
    assert.equal(fx.state.reviews.length, 2);
    assert.equal(fx.state.comments.length, 1);
    const reused = await fx.run(await fx.start(), async (_prompt, { label }) => assert.fail(`Unexpected dispatch: ${label}`));
    assert.equal(reused.status, 'verified-draft', reused.blocker);
    assert.equal(fx.state.reviews.length, 2);
    assert.equal(fx.state.comments.length, 1);
  });

  test('#183 a panel that cannot retain its blockers stays held on follow-up', async () => {
    const fx = beginRepairScenario();
    const first = await fx.run(await fx.start(), async (_prompt, { label }) => {
      if (label.startsWith('v2:build:')) return buildHead(fx.state);
      return cleanReview(label.includes(':architecture:') ? {
        verdict: 'changes_requested', findings: [cadenceSymptoms.repeat(50)],
      } : {});
    });
    assert.equal(first.status, 'blocked');
    assert.match(first.blocker, /Independent reviewer \(architecture\) did not return a usable verdict after retries/);
    const next = await fx.run(await fx.start(), async (_prompt, { label }) => assert.fail(`Unexpected dispatch: ${label}`));
    assert.equal(next.status, 'blocked');
    assert.equal(next.blocker, first.blocker);
    assert.equal(next.repairs.consumed, 0);
    assert.equal(fx.state.reviews.length, 0);
    assert.equal(fx.state.comments.length, 0);
  });

  test('#183 blocked and conflicted verdicts are reassessed on the same head', async (t) => {
    for (const verdict of ['blocked', 'conflict']) await t.test(verdict, async () => {
      const fx = beginRepairScenario();
      const first = await fx.run(await fx.start(), async (_prompt, { label }) => {
        if (label.startsWith('v2:build:')) return buildHead(fx.state);
        return cleanReview(label.includes(':engineering:') ? {
          verdict, summary: 'Local checks conflict with an external prerequisite.', conflictDetail: 'The lenses require incompatible prerequisites.',
        } : {});
      });
      assert.equal(first.status, 'blocked');
      assert.equal(first.headSha, HEAD_SHA_1);
      assert.equal(fx.state.reviews.length, 1);
      assert.equal(fx.state.comments.length, 0);

      const reviewed = [];
      const next = await fx.run(await fx.start(), async (prompt, { label }) => {
        reviewed.push({ label, prompt });
        return cleanReview();
      });
      assert.equal(next.status, 'verified-draft', next.blocker);
      assert.equal(next.headSha, first.headSha);
      assert.equal(reviewed.length, 3);
      for (const { label, prompt } of reviewed) {
        assert.match(label, /^v2:review:/);
        assert.match(prompt, /prior panel was blocked or conflicted/);
        assert.match(prompt, /## Authored diff/);
      }
      assert.deepEqual(next.repairs, { maximum: 1, consumed: 0, remaining: 1 });
      assert.equal(fx.state.reviews.length, 2);
      assert.equal(fx.state.comments.length, 1);
    });
  });

  test('#183 acceptance drift cannot reuse a stale panel, proof or delivery transition', async (t) => {
    for (const point of ['build', 'panel', 'proof', 'ready', 'merge', 'reconnect']) await t.test(point, async () => {
      const endpoint = point === 'merge' ? 'merge' : ['ready', 'reconnect'].includes(point) ? 'ready' : 'draft';
      const scope = makeScope({ endpoint, ...(endpoint === 'merge' ? { mergeConsent: '--runner --merge' } : {}) });
      const changeAcceptance = (state) => { state.issue.body += '\nNew requirement on the same head.'; };
      let ciReady = false;
      const fx = beginRepairScenario({
        scope,
        afterReview: (s) => { if (point === 'proof') changeAcceptance(s); },
        inspectCi: () => ({ status: ['ready', 'reconnect'].includes(point) && !ciReady ? 'pending' : 'passed', checks: [], failedChecks: [] }),
        evaluateMergeGate: (s) => { changeAcceptance(s); return { eligible: true }; },
      });
      const work = async (_prompt, { label }) => {
        if (label.startsWith('v2:build:')) {
          if (point === 'build') changeAcceptance(fx.state);
          return buildHead(fx.state);
        }
        if (point === 'panel' && label.includes(':security:')) changeAcceptance(fx.state);
        return cleanReview();
      };
      const admission = await fx.start();
      let result;
      if (point === 'reconnect') {
        await assert.rejects(fx.run(admission, work, { ciMaxPolls: 1, pause: async () => {
          fx.runs.get(admission.runId).status = 'paused';
          throw Object.assign(new Error('Reconnect'), { name: 'AbortError' });
        } }), { name: 'AbortError' });
        changeAcceptance(fx.state);
        ciReady = true;
        await fx.action({ action: 'resume', repository: scope.repository, issue: scope.issue });
        result = await fx.run(admission, work);
      } else {
        result = await fx.run(admission, work, { ciMaxPolls: 1, pause: async () => { changeAcceptance(fx.state); ciReady = true; } });
      }
      assert.equal(result.status, 'blocked');
      assert.match(result.blocker, /acceptance changed/);
      assert.equal(fx.state.readyCalls, 0);
      assert.equal(fx.state.mergeCalls, 0);
      assert.equal(fx.state.comments.length, ['ready', 'merge', 'reconnect'].includes(point) ? 1 : 0);
      assert.equal(result.repairs.consumed, 0);
    });
  });

  test('#183 unsuccessful repair spends once before a PR; uncertain effects cannot be replayed', async (t) => {
    for (const behavior of ['empty', 'disconnected', 'failed without changes', 'settled with unrelated commit']) await t.test(behavior, async () => {
      let calls = 0;
      const fx = beginRepairScenario();
      const work = async (_prompt, { label }) => {
        if (label.startsWith('v2:build:')) return doneWriting;
        if (label.startsWith('v2:address:')) {
          calls++;
          if (behavior === 'empty') return null;
          if (['failed without changes', 'settled with unrelated commit'].includes(behavior)) {
            const native = fx.runs.get('candidate-1');
            const settledAt = Date.now();
            native.agents.push({ runId: native.runId, label, status: 'completed', agentId: 'a1', toolCallId: 't1',
              startedAt: settledAt, completedAt: settledAt, consumedNanoAiu: 42_500_000_000,
              model: { resolved: 'gpt-6.2-astra' }, reasoningEffort: { resolved: 'high' } });
          }
          if (behavior === 'failed without changes') throw new Error('Settled worker failed without changes');
          throw Object.assign(new Error('Worker disconnected after dispatch'), { name: 'AbortError' });
        }
        return cleanReview();
      };
      const first = await fx.start();
      const observed = ['empty', 'failed without changes'].includes(behavior);
      if (observed) {
        const result = await fx.run(first, work);
        assert.equal(result.repairs.consumed, 1);
        assert.equal(fx.state.pr, null);
        if (behavior === 'failed without changes') {
          assert.ok(liveEvents(fx.runs.get(first.runId).logs, result.report, result.issue)
            .some((row) => row.join(' | ') === 'none | Address | No usable worker result | GPT 6.2 Astra | High | 0:00 | 42.5 AIC |'));
        }
      } else {
        await assert.rejects(fx.run(first, work), { name: 'AbortError' });
        fx.runs.get(first.runId).status = 'cancelled';
        if (behavior === 'settled with unrelated commit') buildHead(fx.state);
      }
      const following = await fx.start({ maxIterations: 8 });
      const result = await fx.run(following, work);
      assert.equal(calls, 1);
      assert.deepEqual(result.repairs, { maximum: 1, consumed: 1, remaining: 0 });
      assert.match(result.blocker, observed ? /Repair budget exhausted/ : /No attributable settled source checkpoint.*do not replay/);
      assert.equal(fx.state.pr, null);
    });
  });

  test('#183 a conflict resolution spends one batch, while clean sync and CI reconnect are free', async () => {
    let conflict = true;
    let hadSync = false;
    let ciReady = false;
    const fx = beginRepairScenario({
      scope: makeScope({ endpoint: 'ready' }),
      syncBase(s) {
        if (conflict) return { status: 'conflicts', baseSha: BASE_SHA, headSha: s.headSha, conflictFiles: ['watch.mjs'] };
        if (!hadSync && s.commitsAhead) {
          hadSync = true;
          s.baseSha = BASE_SHA_2;
          s.headSha = HEAD_SHA_2;
          return { status: 'merged', baseSha: BASE_SHA_2, headSha: HEAD_SHA_2, conflictFiles: [] };
        }
        return { status: 'up-to-date', baseSha: s.baseSha, headSha: s.headSha, conflictFiles: [] };
      },
      inspectCi: () => ({ status: ciReady ? 'passed' : 'pending', checks: [], failedChecks: [] }),
    });
    const source = [];
    let panels = 0;
    const work = async (_prompt, { label }) => {
      if (label.startsWith('v2:address:')) {
        source.push(label);
        conflict = false;
        return buildHead(fx.state);
      }
      if (label.includes(':engineering:')) panels++;
      return cleanReview();
    };
    const admission = await fx.start();
    await assert.rejects(fx.run(admission, work, { ciMaxPolls: 1, pause: async () => {
      fx.runs.get(admission.runId).status = 'paused';
      throw Object.assign(new Error('Reconnect'), { name: 'AbortError' });
    } }), { name: 'AbortError' });
    ciReady = true;
    await fx.action({ action: 'resume', repository: 'octo/demo', issue: 164 });
    const result = await fx.run(admission, work);
    assert.equal(result.status, 'verified-ready', result.blocker);
    assert.equal(hadSync, true);
    assert.equal(panels, 2, 'The independently changed base requires a widened review after CI reconnects');
    assert.deepEqual(source, ['v2:address:batch-1:resolve-conflicts']);
    assert.equal(result.repairs.consumed, 1);
    assert.equal(fx.state.readyCalls, 1);
    assert.equal(fx.state.comments.length, 2, 'The changed base publishes a distinct revision-bound proof');
    assert.notEqual(fx.state.comments[0].marker, fx.state.comments[1].marker);
    const following = await fx.start({ maxIterations: 9 });
    const reused = await fx.run(following, async (_prompt, { label }) => {
      assert.fail(`Unexpected repeat work after PR delivery: ${label}`);
    });
    assert.equal(reused.status, 'verified-ready', reused.blocker);
    assert.deepEqual(reused.repairs, { maximum: 1, consumed: 1, remaining: 0 });
    assert.equal(fx.state.comments.length, 2);
  });

  const handoffReady = () => makeScope({ issue: 212, endpoint: 'ready' });
  const pendingCi = () => ({ status: 'pending', checks: [], failedChecks: [] });
  const passedCi = () => ({ status: 'passed', checks: [], failedChecks: [] });
  const handoffTestKeys = (fx, admission) =>
    fx.journal.keysWithPrefix(`${fx.runs.get(admission.runId).args.repairItem.key}:test:v1:`);

  async function ownedIntegrationFixture(t, { maximum = 1, fault = 'unstable', clean = false, crlf = false, beforeWrite, dependencyPaths } = {}) {
    const checkout = realpathSync(fileURLToPath(new URL('../', import.meta.url)));
    const directory = mkdtempSync(join(dirname(checkout), '.factory-owned-sync-'));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const source = join(directory, 'source');
    const worktree = join(directory, 'candidate');
    for (const path of [source, worktree]) {
      assert.ok(relative(checkout, path).startsWith(`..${sep}`), `Git fixture must be outside the checkout: ${path}`);
    }
    mkdirSync(source);
    const run = async (cwd, ...args) => (await defaultExec('git', args, { cwd, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } })).stdout.trim();
    const git = (...args) => run(worktree, ...args);
    const upstream = (...args) => run(source, ...args);
    await upstream('init', '-b', 'main');
    await upstream('config', 'user.name', 'Factory fixture');
    await upstream('config', 'user.email', 'factory@example.invalid');
    await upstream('config', 'core.autocrlf', String(crlf));
    for (const name of ['left.txt', 'right.txt', 'auto.txt', 'deleted.txt']) writeFileSync(join(source, name), 'starting line\n');
    if (dependencyPaths) {
      writeFileSync(join(source, '.gitignore'), '/node_modules/installed.txt\n/private-cache.txt\n');
      writeFileSync(join(source, 'policy-runtime.cjs'), `const fixture = "${'x'.repeat(512)}\x02";\n`);
    }
    await upstream('add', '.');
    await upstream('commit', '-m', 'Initial commit');
    const baseSha = await upstream('rev-parse', 'HEAD');
    const scope = makeScope({ issue: 206, worktree, baseSha, endpoint: 'ready' });
    await upstream('remote', 'add', 'origin', 'https://github.com/octo/demo.git');
    await upstream('worktree', 'add', '-b', scope.branch, worktree);
    for (const name of ['left.txt', 'right.txt']) writeFileSync(join(worktree, name), 'candidate line\n');
    await git('commit', '-am', 'Published candidate');
    const published = await git('rev-parse', 'HEAD');
    await upstream('update-ref', 'refs/remotes/origin/main', baseSha);
    let merges = 0, fetches = 0, ciReady = false, failRead = false, failValidation = fault === 'exhausted';
    let firstEffect, journal, projection, interrupted = false, liveTarget = baseSha;
    const runtime = createReality({ ...scope, repoDir: source, exec: async (file, args, options) => {
      if (args.includes('fetch')) {
        fetches++;
        return defaultExec(file, args.map((arg) => arg === 'origin' ? source : arg), options);
      }
      if (args.includes('merge')) {
        merges++;
        if (dependencyPaths) {
          try { return await defaultExec(file, args, options); }
          catch (error) {
            mkdirSync(join(worktree, 'node_modules'), { recursive: true });
            for (const path of dependencyPaths) writeFileSync(join(worktree, path), 'fixture only\n');
            throw error;
          }
        }
        if (fault === 'abnormal') {
          try { await defaultExec(file, args, options); }
          catch { throw Object.assign(new Error('Native result lost'), { code: 1 }); }
        }
      }
      return defaultExec(file, args, options);
    } });
    let preparing = true;
    const preparedState = await runtime.worktreeState({ worktree, baseSha, includeDirtyContent: true });
    const fx = beginRepairScenario({ maximum, scope, workspace: directory, inspectCi: () => ciReady ? passedCi() : pendingCi(),
      initial: { pr: { number: 306, nodeId: 'PR_306', url: `${PUBLIC_ROOT}/pull/306`, state: 'open', isDraft: true,
        headSha: published, headRepoFullName: 'octo/demo' }, baseSha, headSha: published, commitsAhead: 1,
        headTree: preparedState.headTree, baseTree: preparedState.baseTree },
      gitRuntime: (io, state) => ({
        ...io,
        verifyWorktree: (options) => preparing ? io.verifyWorktree(options) : runtime.verifyWorktree(options),
        verifyIntegrationStart: runtime.verifyIntegrationStart,
        fetchIntegrationTarget: runtime.fetchIntegrationTarget,
        conflictWitness: runtime.conflictWitness,
        verifyIntegrationCommit: runtime.verifyIntegrationCommit,
        isAncestor: (options) => preparing ? io.isAncestor(options) : runtime.isAncestor(options),
        readRemoteRef: async () => liveTarget,
        async syncBase(options) {
          if (preparing) return io.syncBase(options);
          if ((['intent alone', 'competing intent', 'unlaunched restart'].includes(fault) || beforeWrite) &&
              options.integration && liveTarget !== baseSha) {
            return runtime.syncBase({ ...options, integration: { ...options.integration,
              ...(fault === 'intent alone' && { beforeMerge: ({ launchProtocol, ...legacy }) => options.integration.beforeMerge(legacy) }),
              recordNotStarted(intent) {
                if (fault !== 'unlaunched restart' || !interrupted || journal.read(`${firstEffect}:result`)) {
                  options.integration.recordNotStarted(intent);
                }
              },
              async beforeWrite(intent) {
                if (fault === 'intent alone') throw new Error('Stopped before launch');
                if (fault === 'unlaunched restart' && !interrupted) {
                  interrupted = true;
                  throw new Error('Provider stopped after the reservation but before the launch fence');
                }
                if (fault === 'competing intent') journal.claim(`${item.key}:base-integration:2:intent`, intent);
                if (beforeWrite) await beforeWrite({
                  intent, setProjection(sha, count) { projection = { sha, count }; }, advance, baseSha,
                });
                return options.integration.beforeWrite(intent);
              },
            } });
          }
          return runtime.syncBase(options);
        },
        async readPr(number) {
          const result = await io.readPr(number);
          if (projection?.count > 0) {
            projection.count--;
            return { ...result, baseSha: projection.sha };
          }
          return result;
        },
        async worktreeState(options) {
          if (preparing) return structuredClone(preparedState);
          if (failRead && journal.read(`${firstEffect}:result`)?.status === 'conflicts') {
            failRead = false;
            throw new Error('Dirty checkout changed while reading its contents.');
          }
          return runtime.worktreeState(options);
        },
        async pushBranch(options) {
          state.headSha = preparing ? published : await git('rev-parse', 'HEAD');
          return io.pushBranch(options);
        },
        async runValidation(options) {
          if (!preparing) {
            assert.equal(await git('rev-parse', 'HEAD'), options.headSha);
            await git('diff', '--check', options.baseSha, options.headSha);
          }
          if (failValidation) {
            failValidation = false;
            return { ok: false, kind: 'test-failed', executionSettled: true,
              failedCommand: 'npm test', outputTail: 'Fixture failure consumes the repair allowance.' };
          }
          return io.runValidation(options);
        },
      }),
    });
    journal = fx.journal;
    const first = await fx.start();
    const item = fx.runs.get(first.runId).args.repairItem;
    const initial = await fx.run(first, (_prompt, { label }) => label.endsWith(':fix-tests') ? { done: true } : cleanReview(),
      { ciMaxPolls: 1 });
    assert.equal(initial.status, 'pending-ci', initial.blocker);
    assert.equal(initial.repairs.consumed, Number(fault === 'exhausted'));
    preparing = false;
    const initialPush = fx.state.pushCalls;
    firstEffect = `${item.key}:base-integration:1`;
    if (!clean) for (const name of ['left.txt', 'right.txt']) writeFileSync(join(source, name), 'target line\n');
    writeFileSync(join(source, 'auto.txt'), 'auto-merged target change\n');
    rmSync(join(source, 'deleted.txt'));
    await upstream('commit', '-am', 'Target advances independently');
    liveTarget = fx.state.baseSha = await upstream('rev-parse', 'HEAD');
    const continuation = await fx.start();
    failRead = fault === 'unstable';
    ciReady = true;
    async function advance() {
      await upstream('commit', '--allow-empty', '-m', 'Advance target during recovery');
      liveTarget = fx.state.baseSha = await upstream('rev-parse', 'HEAD');
      return liveTarget;
    }
    const fingerprint = async () => {
      const state = await runtime.worktreeState({ worktree, includeDirtyContent: true });
      return [state, await git('show-ref'), Buffer.from(readFileSync(await git('rev-parse', '--path-format=absolute', '--git-path', 'index')))];
    };
    const resolve = async (prompt, { label }) => {
      if (label.includes(':resolve-conflicts')) {
        assert.match(prompt, /left\.txt/);
        assert.match(prompt, /right\.txt/);
        for (const name of ['left.txt', 'right.txt']) writeFileSync(join(worktree, name), 'resolved line\n');
        await git('add', '--', 'left.txt', 'right.txt');
        await git('commit', '-m', 'Resolve owned base integration');
        return { done: true, summary: 'Resolved' };
      }
      return cleanReview();
    };
    return { fx, continuation, item, worktree, published, target: liveTarget, firstEffect, git, fingerprint, initialPush,
      resolve, advance, counts: () => ({ merges, fetches }), changeTarget() { liveTarget = BASE_SHA_2; } };
  }

  async function ownedEvidenceFixture(_t, { fault = 'unstable' } = {}) {
    let liveTarget = BASE_SHA, ciReady = false, failRead = false;
    let firstEffect, item, fx, observe;
    const counts = { merges: 0, fetches: 0 };
    const witness = digest('synthetic native conflict witness');
    const scope = makeScope({ issue: 206, endpoint: 'ready' });
    fx = beginRepairScenario({ scope, inspectCi: () => ciReady ? passedCi() : pendingCi(),
      initial: { headSha: HEAD_SHA_1, commitsAhead: 1,
        pr: { number: 306, nodeId: 'PR_306', url: `${PUBLIC_ROOT}/pull/306`, state: 'open',
          isDraft: true, headSha: HEAD_SHA_1, headRepoFullName: 'octo/demo' } },
      gitRuntime(io, state) {
        observe = () => io.worktreeState();
        return { ...io, readRemoteRef: async () => liveTarget,
          isAncestor: (params) => params.toSha === INPUT_SHA ||
            fault === 'persistent stale base' && params.fromSha === BASE_SHA && liveTarget !== BASE_SHA
            ? false : io.isAncestor(params),
          async readPr(number) {
            const pr = await io.readPr(number);
            return fault === 'persistent stale base' && liveTarget !== BASE_SHA ? { ...pr, baseSha: BASE_SHA } : pr;
          },
          async syncBase(options) {
            if (liveTarget === BASE_SHA) return io.syncBase(options);
            counts.fetches++;
            const intent = await options.integration.beforeMerge({
              headSha: HEAD_SHA_1, baseSha: liveTarget, identity: digest('synthetic worktree identity'),
              ...(fault === 'persistent stale base' && { launchProtocol: 1 }),
            });
            if (fault === 'competing intent') fx.journal.claim(`${item.key}:base-integration:2:intent`, intent);
            try { await options.integration.beforeWrite(intent); }
            catch (error) {
              if (fault === 'persistent stale base') options.integration.recordNotStarted(intent);
              throw error;
            }
            counts.merges++;
            state.mergeHead = liveTarget;
            state.conflictFiles = ['left.txt', 'right.txt'];
            state.dirtyFiles = ['UU left.txt', 'UU right.txt'];
            state.dirtyContent = 'synthetic exact conflict contents';
            options.integration.recordConflict(witness);
            return { status: 'conflicts', baseSha: liveTarget, headSha: HEAD_SHA_1, conflictFiles: state.conflictFiles };
          },
          async worktreeState(options) {
            if (failRead && fx.journal.read(`${firstEffect}:result`)?.status === 'conflicts') {
              failRead = false;
              throw new Error('Dirty checkout changed while reading its contents.');
            }
            return io.worktreeState(options);
          },
          async conflictWitness() { assert.fail('Evidence-only holds must precede Git witness inspection.'); },
        };
      },
    });
    const first = await fx.start();
    item = fx.runs.get(first.runId).args.repairItem;
    const initial = await fx.run(first, () => cleanReview(), { ciMaxPolls: 1 });
    assert.equal(initial.status, 'pending-ci', initial.blocker);
    const initialPush = fx.state.pushCalls;
    firstEffect = `${item.key}:base-integration:1`;
    liveTarget = fx.state.baseSha = BASE_SHA_2;
    const continuation = await fx.start();
    failRead = fault === 'unstable';
    ciReady = true;
    return { fx, continuation, item, firstEffect, initialPush,
      fingerprint: async () => structuredClone(await observe()),
      counts: () => ({ ...counts }), changeTarget() { liveTarget = INPUT_SHA; } };
  }

describe('Isolated owned base integration', { concurrency: 2 }, () => {
  test('#286 bounded unproved metadata stops without a merge or a pending write', async (t) => {
    const x = await ownedEvidenceFixture(t, { fault: 'persistent stale base' });
    const result = await x.fx.run(x.continuation, () => assert.fail('Stale metadata must not dispatch a worker'));
    assert.equal(result.status, 'blocked');
    assert.match(result.blocker, /did not settle within the integration refresh limit/);
    assert.deepEqual(x.counts(), { merges: 0, fetches: 3 });
    assert.equal(x.fx.state.pushCalls, x.initialPush);
    assert.equal(result.repairs.consumed, 0);
    for (let i = 1; i <= 3; i++) {
      assert.equal(x.fx.journal.read(`${x.item.key}:base-integration:${i}:result`).status, 'not-started');
      assert.equal(x.fx.journal.read(`${x.item.key}:base-integration:${i}:launched`), undefined);
    }
  });

  test('#316 a persistently stale PR projection permits only a verified forward Git integration', async (t) => {
    for (const divergent of [false, true]) await t.test(divergent ? 'divergent' : 'ancestor', async (t) => {
      const x = await ownedIntegrationFixture(t, { clean: true, fault: null, beforeWrite({ setProjection, intent, baseSha }) {
        setProjection(divergent ? intent.headSha : baseSha, Infinity);
      } });
      const result = await x.fx.run(x.continuation, (_prompt, { label }) => {
        assert.equal(divergent, false, 'An unproved projection cannot dispatch a worker');
        assert.match(label, /^v2:review:/, 'No source worker is due for a clean integration');
        return cleanReview();
      });
      if (divergent) {
        assert.match(result.blocker, /did not settle within the integration refresh limit/);
        assert.equal(x.counts().merges, 0);
        assert.equal(x.fx.state.pushCalls, x.initialPush);
      } else {
        assert.equal(result.status, 'verified-ready', result.blocker);
        assert.equal(result.baseSha, x.target);
        assert.equal(result.pr, 306);
        assert.equal(result.repairs.consumed, 0);
        assert.equal(x.counts().merges, 1);
        assert.equal(x.fx.state.pushCalls, x.initialPush + 1);
        assert.equal(await x.git('show', '-s', '--format=%P'), `${x.published} ${x.target}`);
      }
    });
  });

  test('#206 a settled continuation adopts the exact owned merge without another fetch or merge before Address', async (t) => {
    const x = await ownedIntegrationFixture(t, { crlf: true });
    const { fx } = x;
    const held = await fx.run(x.continuation, () => assert.fail('No worker may start after an unstable observation'));
    assert.match(held.blocker, /Unstable base integration observation/);
    assert.equal(held.pr, 306);
    assert.deepEqual(held.repairs, { maximum: 1, consumed: 0, remaining: 1 });
    assert.equal(fx.state.pushCalls, x.initialPush);
    assert.equal(x.counts().merges, 1);
    assert.ok(fx.journal.read(`${x.firstEffect}:unstable`));
    assert.match(readFileSync(join(x.worktree, 'left.txt'), 'utf8'), /\r\n/);
    const checkout = await x.fingerprint();
    const successor = await fx.start({ maxIterations: 8 });
    const latest = fx.runs.get(successor.runId).args;
    assert.deepEqual(latest.scope, fx.runs.get(x.continuation.runId).args.scope);
    assert.equal(latest.repairItem.key, x.item.key);
    const counts = x.counts();
    const addresses = [];
    const result = await fx.run(successor, async (prompt, opts) => {
      if (opts.label.startsWith('v2:address:')) {
        addresses.push(opts.label);
        assert.deepEqual(x.counts(), counts);
        assert.deepEqual(await x.fingerprint(), checkout);
      }
      return x.resolve(prompt, opts);
    });
    assert.equal(result.status, 'verified-ready', result.blocker);
    assert.equal(result.pr, 306);
    assert.equal(result.endpoint, 'ready');
    assert.equal(result.baseSha, x.target);
    assert.deepEqual(result.repairs, { maximum: 1, consumed: 1, remaining: 0 });
    assert.deepEqual(addresses, ['v2:address:batch-1:resolve-conflicts']);
    assert.equal(x.counts().merges, 1);
    assert.equal(fx.state.pushCalls, x.initialPush + 1);
    assert.equal(await x.git('show', '-s', '--format=%P'), `${x.published} ${x.target}`);
    assert.deepEqual(fx.runs.get(successor.runId).phases.map(({ name }) => name),
      ['Discover', 'Address', 'Discover', 'Plan', 'Test', 'Review', 'Prove', 'Deliver']);
    assert.equal(fx.journal.read(`${x.firstEffect}:resolved`).headSha, result.headSha);
  });

  test('#206 immediate conflicts and clean sync keep their existing delivery and budget behavior', async (t) => {
    for (const clean of [false, true]) await t.test(clean ? 'clean merge' : 'immediate resolution', async (fixture) => {
      const x = await ownedIntegrationFixture(fixture, { clean, fault: null });
      const result = await x.fx.run(x.continuation, x.resolve);
      assert.equal(result.status, 'verified-ready', result.blocker);
      assert.equal(x.counts().merges, 1);
      assert.equal(result.repairs.consumed, Number(!clean));
      assert.equal(x.fx.journal.read(`${x.firstEffect}:result`).status, clean ? 'merged' : 'conflicts');
      assert.equal(await x.git('show', '-s', '--format=%P'), `${x.published} ${x.target}`);
    });
    });

    test('#286 fences a moving target and refreshes a stale PR projection before one owned merge', async (t) => {
      let current, fences = 0;
      const x = await ownedIntegrationFixture(t, { clean: true, fault: null, async beforeWrite({ advance, setProjection, intent, baseSha }) {
        if (++fences === 1) current = await advance();
        else {
          assert.equal(intent.baseSha, current);
          setProjection(baseSha, 1);
        }
      } });
      const result = await x.fx.run(x.continuation, (_prompt, { label }) => {
        assert.match(label, /^v2:review:/, 'No source worker is due for a clean integration');
        return cleanReview();
      });
      assert.equal(result.status, 'verified-ready', result.blocker);
      assert.equal(result.pr, 306);
      assert.equal(result.baseSha, current);
      assert.equal(result.repairs.consumed, 0);
      assert.equal(x.counts().merges, 1);
      assert.equal(x.fx.journal.read(`${x.firstEffect}:result`).status, 'not-started');
      assert.equal(x.fx.journal.read(`${x.firstEffect}:launched`), undefined);
      assert.equal(x.fx.journal.read(`${x.item.key}:base-integration:2:result`).status, 'merged');
      assert.deepEqual(x.fx.runs.get(x.continuation.runId).phases.map(({ name }) => name),
        ['Discover', 'Discover', 'Plan', 'Test', 'Review', 'Prove', 'Deliver']);
    });

    test('#286 finishes a witnessed older conflict before integrating a newer target', async (t) => {
      const x = await ownedIntegrationFixture(t);
      const held = await x.fx.run(x.continuation, () => assert.fail('Unstable conflict observation must not dispatch Address'));
      assert.match(held.blocker, /Unstable base integration observation/);
      const latest = await x.advance();
      const resumed = await x.fx.start();
      const result = await x.fx.run(resumed, x.resolve);
      assert.equal(result.status, 'verified-ready', result.blocker);
      assert.equal(result.baseSha, latest);
      assert.equal(result.pr, 306);
      assert.equal(result.repairs.consumed, 1);
      assert.equal(x.counts().merges, 2);
      const phases = x.fx.runs.get(resumed.runId).phases.map(({ name }) => name);
      assert.ok(phases.includes('Address') && phases.includes('Plan') && phases.includes('Test') &&
        phases.indexOf('Address') < phases.indexOf('Plan') && phases.indexOf('Plan') < phases.indexOf('Test'), phases.join(', '));
    });

    test('#286 a settled unlaunched reservation survives restart and a second target advance', async (t) => {
      const x = await ownedIntegrationFixture(t, { clean: true, fault: 'unlaunched restart' });
      const held = await x.fx.run(x.continuation, () => assert.fail('No worker before the launch fence'));
      assert.equal(held.status, 'blocked', held.blocker);
      assert.equal(x.fx.journal.read(`${x.firstEffect}:intent`).launchProtocol, 1);
      assert.equal(x.fx.journal.read(`${x.firstEffect}:launched`), undefined);
      assert.equal(x.fx.journal.read(`${x.firstEffect}:result`), undefined);
      assert.equal(x.counts().merges, 0);
      const latest = await x.advance();
      const resumed = await x.fx.start();
      const result = await x.fx.run(resumed, (_prompt, { label }) => {
        assert.match(label, /^v2:review:/);
        return cleanReview();
      });
      assert.equal(result.status, 'verified-ready', result.blocker);
      assert.equal(result.baseSha, latest);
      assert.equal(result.pr, 306);
      assert.equal(result.repairs.consumed, 0);
      assert.equal(x.counts().merges, 1);
      assert.equal(x.fx.journal.read(`${x.firstEffect}:result`).status, 'not-started');
    });

  test('#318 real Git conflict verifies ignored npm dependencies and exact CRLF checkout bytes', async (t) => {
    for (const [name, paths] of [
      ['ignored root dependencies', ['node_modules/installed.txt']],
      ['visible dependency path', ['node_modules/unignored.txt']],
      ['other ignored path', ['node_modules/installed.txt', 'private-cache.txt']],
    ]) await t.test(name, async (t) => {
      const x = await ownedIntegrationFixture(t, { crlf: true, fault: null, dependencyPaths: paths });
      const result = await x.fx.run(x.continuation, x.resolve);
      assert.equal(x.counts().merges, 1);
      if (name === 'ignored root dependencies') {
        assert.equal(result.status, 'verified-ready', result.blocker);
        assert.equal(result.repairs.consumed, 1);
        assert.equal(x.fx.journal.read(`${x.firstEffect}:result`).status, 'conflicts');
        assert.match(readFileSync(join(x.worktree, 'policy-runtime.cjs'), 'utf8'), /\x02";\r\n/);
        assert.equal(readFileSync(join(x.worktree, paths[0]), 'utf8'), 'fixture only\n');
      } else {
        assert.equal(result.blocker, conflictObservationHold);
        assert.equal(result.repairs.consumed, 0);
        assert.equal(x.fx.journal.read(`${x.firstEffect}:result`), undefined);
        assert.equal(x.fx.state.pushCalls, x.initialPush);
      }
    });
  });

  test('#206 changing only conflict line endings invalidates the retained witness', async (t) => {
    const x = await ownedIntegrationFixture(t, { crlf: true });
    const held = await x.fx.run(x.continuation, () => assert.fail('Unexpected writer'));
    assert.match(held.blocker, /Unstable base integration observation/);
    const path = join(x.worktree, 'left.txt');
    const raw = readFileSync(path, 'utf8');
    assert.match(raw, /\r\n/);
    writeFileSync(path, raw.replaceAll('\r\n', '\n'));
    const before = await x.fingerprint();
    const counts = x.counts();
    const successor = await x.fx.start();
    const result = await x.fx.run(successor, () => assert.fail('Changed conflict bytes must not dispatch a writer'));
    assert.equal(result.status, 'blocked');
    assert.match(result.blocker, /differs from the original conflict witness/);
    assert.equal(x.fx.state.pushCalls, x.initialPush);
    assert.deepEqual(await x.fingerprint(), before);
    assert.deepEqual(x.counts(), counts);
  });

  test('#206 unproved or replaced integration effects cannot dispatch a writer', { concurrency: 3 }, async (t) => {
    const cases = [
      ['intent alone', null, /intent has no verified terminal Git outcome/],
      ['abnormal', null, /intent has no verified terminal Git outcome/],
      ['competing intent', null, /incomplete or competing integration records/],
      ['same status, different bytes', (x) => writeFileSync(join(x.worktree, 'left.txt'), 'external edit\n'), /Unattributable checkout/],
      ['auto-merged path changed', (x) => writeFileSync(join(x.worktree, 'auto.txt'), 'external edit\n'), /Unattributable checkout/],
      ['deleted path returns', (x) => writeFileSync(join(x.worktree, 'deleted.txt'), 'unexpected file\n'), /unexpected worktree files/],
      ['index only', async (x) => {
        const blob = await x.git('rev-parse', `${x.published}:auto.txt`);
        await x.git('update-index', '--cacheinfo', `100644,${blob},auto.txt`);
      }, /Unattributable checkout/],
      ['replaced merge', async (x) => {
        await x.git('merge', '--abort');
        await assert.rejects(x.git('merge', '-s', 'ort', '--no-ff', '--no-edit', x.target), { code: 1 });
      }, /differs from the original conflict witness/],
      ['clean abort', (x) => x.git('merge', '--abort'), /Unattributable checkout/],
      ['competing Git operation', (x) => x.git('update-ref', 'CHERRY_PICK_HEAD', x.published), /competing operation/],
      ['foreign origin', (x) => x.git('remote', 'set-url', '--push', 'origin', 'https://github.com/other/demo.git'), /worktree, branch, origin/],
      ['wrong branch', async (x) => {
        await x.git('update-ref', 'refs/heads/foreign', x.published);
        await x.git('symbolic-ref', 'HEAD', 'refs/heads/foreign');
      }, /worktree, branch, origin/],
      ['stale target', (x) => x.changeTarget(), /live target/],
      ['stale PR head', (x) => { x.fx.state.pr.headSha = HEAD_SHA_2; }, /published PR or its exact head/],
      ['live predecessor', (x) => { x.fx.runs.get(x.continuation.runId).liveAgentCount = 1; }, /not verifiably settled/],
      ['partial resolution claim', (x) => x.fx.journal.claim(`${x.firstEffect}:resolved`, { ordinal: 1 }),
        /incomplete or competing integration records/],
    ];
    await Promise.all(cases.map(([name, alter, message]) => t.test(name, async (fixture) => {
      const evidenceOnly = ['competing intent', 'stale target', 'stale PR head', 'live predecessor', 'partial resolution claim'].includes(name);
      const x = await (evidenceOnly ? ownedEvidenceFixture : ownedIntegrationFixture)(fixture, { fault: alter ? 'unstable' : name });
      const { fx } = x;
      const held = await fx.run(x.continuation, () => assert.fail('Unexpected writer'));
      assert.equal(held.status, 'blocked', held.blocker);
      assert.match(held.blocker, alter ? /Unstable base integration observation/ : /write is uncertain/);
      await alter?.(x);
      const before = await x.fingerprint();
      const counts = x.counts();
      const successor = await fx.start({ maxIterations: 8 });
      const result = await fx.run(successor, () => assert.fail('Unexpected writer after recovery hold'));
      assert.equal(result.status, 'blocked');
      assert.match(result.blocker, message);
      assert.deepEqual(result.repairs, { maximum: 1, consumed: 0, remaining: 1 });
      assert.equal(fx.state.pr.number, 306);
      assert.equal(fx.state.pushCalls, x.initialPush);
      assert.deepEqual(await x.fingerprint(), before);
      assert.deepEqual(x.counts(), counts);
    })));
  });

  test('#206 an owned conflict with an exhausted budget remains untouched', async (t) => {
    const x = await ownedIntegrationFixture(t, { fault: 'exhausted' });
    const result = await x.fx.run(x.continuation, () => assert.fail('Exhausted conflict must not dispatch another writer'));
    assert.match(result.blocker, /Repair budget exhausted.*Owned base integration awaiting Address/);
    assert.equal(result.pr, 306);
    assert.deepEqual(result.repairs, { maximum: 1, consumed: 1, remaining: 0 });
    assert.equal(x.fx.state.pushCalls, x.initialPush);
    assert.equal(x.fx.journal.read(`${x.firstEffect}:result`).status, 'conflicts');
    assert.deepEqual((await x.fingerprint())[0].conflictFiles, ['left.txt', 'right.txt']);
  });

  test('#206 aborting instead of resolving does not retire or refund the claimed repair', async (t) => {
    const x = await ownedIntegrationFixture(t, { fault: null });
    const result = await x.fx.run(x.continuation, async (_prompt, { label }) => {
      assert.match(label, /resolve-conflicts/);
      await x.git('merge', '--abort');
      return { done: true };
    });
    assert.match(result.blocker, /did not produce an attributable clean resolution/);
    assert.deepEqual(result.repairs, { maximum: 1, consumed: 1, remaining: 0 });
    assert.equal(x.fx.journal.read(`${x.firstEffect}:resolved`), undefined);
    const following = await x.fx.start();
    const hold = await x.fx.run(following, () => assert.fail('No replay of uncertain Address'));
    assert.match(hold.blocker, /original clean source or competing corrective effects do not match the integration intent/);
    assert.equal(x.fx.state.pushCalls, x.initialPush);
    assert.equal(x.counts().merges, 1);
  });
});

  test('#212 unchanged handoffs reuse the current Test, Review and Prove on a settled continuation', async () => {
    let ciReady = false;
    const fx = beginRepairScenario({ scope: handoffReady(), inspectCi: () => ciReady ? passedCi() : pendingCi() });
    const first = await fx.start();
    const pending = await fx.run(first, (_prompt, { label }) => label.startsWith('v2:build:') ? buildHead(fx.state) : cleanReview(),
      { ciMaxPolls: 1 });
    assert.equal(pending.status, 'pending-ci');
    assert.deepEqual(fx.runs.get(first.runId).phases.map(({ name }) => name),
      ['Discover', 'Plan', 'Review', 'Build', 'Test', 'Review', 'Prove', 'Deliver']);
    assert.equal(fx.state.discoveryCalls, 1);
    const [testKey] = handoffTestKeys(fx, first);
    const receipt = fx.journal.read(testKey);
    assert.equal(receipt.runId, first.runId);
    assert.equal(receipt.binding.headSha, HEAD_SHA_1);
    assert.equal(receipt.binding.baseSha, BASE_SHA);
    assert.deepEqual(receipt.passed, ['git diff --check', 'npm test']);
    const { ciCalls, proofReads } = fx.state;
    ciReady = true;
    const next = await fx.start();
    const noAgent = (_prompt, { label }) => assert.fail(`Unexpected repeat owner work: ${label}`);
    const ready = await fx.run(next, noAgent, { planHandler: noAgent });
    assert.equal(ready.status, 'verified-ready', ready.blocker);
    assert.equal(ready.proofUrl, pending.proofUrl);
    assert.equal(ready.reviewScope.reused, true);
    assert.deepEqual(fx.runs.get(next.runId).phases.map(({ name }) => name), ['Discover', 'Deliver']);
    assert.deepEqual(handoffTestKeys(fx, next), [testKey]);
    assert.ok(fx.state.ciCalls > ciCalls && fx.state.proofReads > proofReads);
    assert.deepEqual([fx.state.validateCalls, fx.state.pushCalls, fx.state.reviews.length,
      fx.state.commentCalls, fx.state.readyCalls, fx.state.mergeCalls], [1, 1, 1, 1, 1, 0]);

    const other = beginRepairScenario({ fixtureJournal: fx.journal, scope: makeScope({ issue: 213 }) });
    const newItem = await other.start();
    const result = await other.run(newItem,
      (_prompt, { label }) => label.startsWith('v2:build:') ? buildHead(other.state) : cleanReview());
    assert.equal(result.status, 'verified-draft', result.blocker);
    assert.equal(other.state.validateCalls, 1);
    const [otherKey] = handoffTestKeys(other, newItem);
    assert.notEqual(otherKey, testKey);
    assert.notEqual(other.journal.read(otherKey).binding.item, receipt.binding.item);
  });

  test('#212 Plan handoff treats an unrelated executor proposal as advice, not a prerequisite', async (t) => {
    for (const kind of ['advice', 'defect', 'required']) await t.test(kind, async () => {
      const fx = beginRepairScenario({ scope: handoffReady() });
      const start = await fx.start({ maxPlanRounds: 1 });
      const finding = kind === 'required' ? planFinding({ kind: 'external', section: '*', owner: 'Platform owner',
        source: 'Trusted build policy §2', requirement: 'Verify the required validation command',
        impact: 'No verified result for a required check.', action: 'Restore access to the existing check.' })
        : planFinding({ section: '*', source: 'Policy loader at path-policy.mjs:42', requirement: 'Load the required policy',
          impact: 'The proposed filename causes missing required policy.', action: 'Correct the filename lookup and test both paths.' });
      const result = await fx.run(start, (prompt, { label }) => {
        assert.doesNotMatch(label, /^v2:address:/);
        if (!label.startsWith('v2:build:')) return cleanReview();
        assert.match(prompt, /optional new executor is not a prerequisite/);
        return buildHead(fx.state);
      }, { planHandler(prompt, { label }) {
        if (label.startsWith('v2:plan:')) {
          assert.match(prompt, /unrelated improvements are advisory/);
          return { plan: 'Correct the approval-template filename lookup.', blocked: false };
        }
        assert.match(prompt, /cite the specific applicable existing requirement/);
        if (!label.includes(':architecture:')) return { verdict: 'clean' };
        return kind === 'advice' ? { verdict: 'clean', advisoryNotes: 'A separate executor could improve unrelated runs.' }
          : { verdict: kind === 'required' ? 'blocked' : 'changes_requested', findings: [finding] };
      } });
      if (kind === 'advice') {
        assert.equal(result.status, 'verified-ready', result.blocker);
        assert.deepEqual([fx.state.validateCalls, fx.state.pushCalls], [1, 1]);
      } else {
        assert.equal(result.status, 'blocked');
        assert.match(result.blocker, kind === 'required' ? /named external prerequisite/ : /Reconcile the open IDs/);
        assert.deepEqual([fx.state.validateCalls, fx.state.pushCalls, fx.state.comments.length], [0, 0, 0]);
        const key = fx.runs.get(start.runId).args.repairItem.key;
        const [retained] = fx.journal.read(`${key}:plan-v3:assessment:1`).outstanding;
        assert.equal(result.planHold.finding, retained.id);
        for (const field of ['source', 'impact', 'action']) assert.equal(retained[field], finding[field]);
        assert.doesNotMatch(result.report, /PRIVATE_FINDING_PROSE/);
      }
    });
  });

  test('#212 Test resolves exact trusted obligations before executing or reusing a suite', async (t) => {
    const policy = readFileSync(new URL('../APPROVALS.md', import.meta.url), 'utf8');
    const manifest = (names) => `${JSON.stringify({ scripts: Object.fromEntries(names.map((name) => [name, 'node --version'])) })}\n`;
    for (const kind of ['deleted manifest', 'malformed manifest', 'missing test', 'missing validate', 'override', 'no npm policy']) {
      await t.test(kind, async (t) => {
        const required = kind !== 'no npm policy';
        const repo = await planGitFixture(t, { sources: required
          ? { 'APPROVALS.md': policy, 'package.json': manifest(['test', 'validate']) } : {} });
        const executions = [];
        const reality = createReality({ host: 'github.com', repository: 'octo/demo', actor: 'alice',
          async exec(file, args, options) {
            const check = [60_000, 300_000, 1_800_000].includes(options.timeout);
            if (check) executions.push({ file, args });
            assert.ok(file === 'git' || check && (file === 'npm' || args.includes('npm')), 'No hosting tools in Test.');
            if (file === 'git' && (args.includes('ls-tree') || args.includes('cat-file'))) {
              assert.ok(args.includes('--no-replace-objects'), 'Test input reads must use the exact Git objects.');
            }
            return defaultExec(file, args, options);
          },
        });
        const fx = beginRepairScenario({
          scope: { ...repo.scope, endpoint: 'ready' },
          fixtureJournal: repo.journal,
          initial: { baseSha: repo.baseSha, headSha: repo.baseSha },
          inspectCi: pendingCi,
          resolveValidation: (_state, params) => reality.resolveValidation(params),
          runValidation: (_state, params) => reality.runValidation(params),
        });
        const repairPrompts = [];
        const worker = (prompt, { label }) => {
          if (label.startsWith('v2:address:')) { repairPrompts.push(prompt); return doneWriting; }
          if (!label.startsWith('v2:build:')) return cleanReview();
          const path = join(repo.worktree, 'package.json');
          if (kind === 'deleted manifest') rmSync(path);
          if (kind === 'malformed manifest') writeFileSync(path, '{ invalid }\n');
          if (kind === 'missing test') writeFileSync(path, manifest(['validate']));
          if (kind === 'missing validate') writeFileSync(path, manifest(['test']));
          writeFileSync(join(repo.worktree, 'src', 'index.mjs'), 'export const candidate = true;\n');
          repo.git(repo.worktree, 'add', '-A');
          repo.git(repo.worktree, 'commit', '--quiet', '-m', 'Authored candidate');
          return buildHead(fx.state, repo.git(repo.worktree, 'rev-parse', 'HEAD'));
        };
        const first = await fx.start();
        const initial = await fx.run(first, worker, { ciMaxPolls: 1 });
        if (kind === 'override') {
          assert.equal(initial.status, 'pending-ci', initial.blocker);
          assert.equal(executions.length, 3);
          const pass = handoffTestKeys(fx, first);
          assert.equal(pass.length, 1);
          const settled = await fx.start();
          const reused = await fx.run(settled, (_prompt, { label }) => assert.fail(`Unexpected repeat work: ${label}`),
            { ciMaxPolls: 1 });
          assert.equal(reused.status, 'pending-ci', reused.blocker);
          assert.equal(reused.proofUrl, initial.proofUrl);
          assert.equal(executions.length, 3);
          const diff = { file: 'git', args: ['--no-pager', 'diff', '--check', repo.baseSha] };
          const next = await fx.start();
          const failure = await fx.run(next, worker, { validationCommands: [
            { label: 'git diff --check', ...diff }, { label: 'npm test', ...diff },
          ] });
          assert.equal(failure.status, 'blocked');
          assert.match(failure.blocker, /npm test.*APPROVALS\.md:\d+.*exact required executable/);
          assert.deepEqual(handoffTestKeys(fx, next), pass);
          assert.deepEqual([executions.length, fx.state.pushCalls, fx.state.comments.length, fx.state.readyCalls], [3, 1, 1, 0]);
        } else if (required) {
          const check = kind === 'missing validate' ? 'npm run validate' : 'npm test';
          assert.equal(initial.status, 'blocked');
          assert.match(initial.blocker, new RegExp(`${check}.*APPROVALS\\.md:\\d+.*Restore a valid tracked package\\.json`));
          assert.match(repairPrompts[0], /APPROVALS\.md.*Restore a valid tracked package\.json/);
          assert.deepEqual(handoffTestKeys(fx, first), []);
          assert.deepEqual([executions.length, fx.state.pushCalls, fx.state.comments.length], [0, 0, 0]);
        } else {
          assert.equal(initial.status, 'pending-ci', initial.blocker);
          assert.equal(executions.length, 1);
          assert.match(fx.state.comments[0].body, /Validation passed:\*\* `git diff --check`$/m);
        }
      });
    }
  });

  test('#212 superseded evidence returns to its owner; missing or uncertain proof cannot be replayed', async (t) => {
    for (const kind of ['suite', 'review inputs', 'uncertain review readback', 'deleted proof', 'edited proof',
      'unknown before write', 'lost acknowledgement', 'native gate']) {
      await t.test(kind, async () => {
        let ciReady = false;
        let commentFailure = true;
        const scope = kind === 'native gate' ? { ...handoffReady(), endpoint: 'merge', mergeConsent: '--runner --merge' } : handoffReady();
        const fx = beginRepairScenario({
          scope, inspectCi: () => ciReady ? passedCi() : pendingCi(),
          ...(kind === 'native gate' && {
            evaluateMergeGate: () => ({ eligible: false, reason: 'Current-head packaging check could not be verified from the required workflow.' }),
          }),
          beforePublicationRead(_state, publication) {
            if (kind === 'uncertain review readback' && publication === 'review' && ciReady) throw new Error('Readback unavailable');
          },
          beforeComment() {
            if (kind === 'unknown before write' && commentFailure) throw new Error('Lost transport');
          },
          afterComment() {
            if (kind === 'lost acknowledgement' && commentFailure) throw new Error('Lost acknowledgement');
          },
        });
        const validationCommands = [{ label: 'repository check', file: 'node', args: ['check-a.mjs'] }];
        const first = await fx.start();
        const prior = await fx.run(first,
          (_prompt, { label }) => label.startsWith('v2:build:') ? buildHead(fx.state) : cleanReview(),
          { validationCommands, ciMaxPolls: 1 });
        assert.equal(prior.status, ['unknown before write', 'lost acknowledgement'].includes(kind) ? 'blocked' : 'pending-ci', prior.blocker);
        commentFailure = false;
        ciReady = true;
        if (kind === 'suite') validationCommands[0].args = ['check-b.mjs'];
        if (kind === 'review inputs') fx.state.policy = 'changed verified native policy';
        if (kind === 'deleted proof') fx.state.comments.length = 0;
        if (kind === 'edited proof') fx.state.comments[0].body += '\nEdited';
        const next = await fx.start();
        const result = await fx.run(next, (_prompt, { label }) => {
          assert.equal(kind, 'review inputs', `Unexpected ${label}`);
          assert.match(label, /^v2:review:/);
          return cleanReview();
        }, { validationCommands });
        const blocked = ['deleted proof', 'edited proof', 'uncertain review readback', 'unknown before write', 'native gate'].includes(kind);
        assert.equal(result.status, blocked ? 'blocked' : 'verified-ready', result.blocker);
        assert.deepEqual([fx.state.validateCalls, fx.state.reviews.length, fx.state.commentCalls,
          fx.state.pushCalls, fx.state.readyCalls, fx.state.mergeCalls],
        [kind === 'suite' ? 2 : 1, kind === 'review inputs' ? 2 : 1,
          ['suite', 'review inputs'].includes(kind) ? 2 : 1, 1, blocked ? 0 : 1, 0]);
        if (['edited proof', 'deleted proof'].includes(kind)) assert.match(result.blocker, /Retained proof publication no longer matches/);
        if (kind === 'uncertain review readback') assert.match(result.blocker, /reconcile it before another review write/);
        if (kind === 'unknown before write') assert.match(result.blocker, /No proof was replayed/);
        if (kind === 'native gate') assert.match(result.blocker, /packaging check.*required workflow/);
        if (kind === 'suite') assert.equal(handoffTestKeys(fx, next).length, 2);
      });
    }
  });

  test('#212 pre-push sync requires a new complete Test on the moved base and candidate', async (t) => {
    for (const fail of [false, true]) await t.test(fail ? 'post-sync failure' : 'post-sync pass', async () => {
      const tested = [];
      const phases = [];
      const fx = beginRepairScenario({
        syncBase(state) {
          if (state.syncCalls === 3) {
            state.headSha = HEAD_SHA_2;
            state.baseSha = BASE_SHA_2;
            return { status: 'merged', baseSha: BASE_SHA_2, headSha: HEAD_SHA_2, conflictFiles: [] };
          }
          return { status: 'up-to-date', baseSha: state.baseSha, headSha: state.headSha, conflictFiles: [] };
        },
        runValidation(_state, { headSha, baseSha, suite }) {
          tested.push([headSha, baseSha]);
          return fail && headSha === HEAD_SHA_2
            ? { ok: false, failedCommand: 'npm test', outputTail: 'The moved candidate failed the check.' }
            : { ok: true, passed: suite.commands.map(({ label }) => label) };
        },
      });
      const admission = await fx.start();
      const result = await fx.run(admission, (_prompt, { label }) => {
        if (label.startsWith('v2:build:')) return buildHead(fx.state);
        if (label.startsWith('v2:address:')) return { blocked: true, done: false, reason: 'Repair the failing check.' };
        return cleanReview();
      }, { afterContext(ctx) { ctx.phase = (name) => phases.push(name); } });
      assert.deepEqual(tested, [[HEAD_SHA_1, BASE_SHA], [HEAD_SHA_2, BASE_SHA_2]]);
      assert.equal(phases.filter((name) => name === 'Test').length, 2);
      assert.equal(handoffTestKeys(fx, admission).length, fail ? 1 : 2);
      assert.equal(result.status, fail ? 'blocked' : 'verified-draft', result.blocker);
      assert.deepEqual([fx.state.pushCalls, fx.state.reviews.length, fx.state.comments.length], fail ? [0, 0, 0] : [1, 1, 1]);
      if (fail) {
        assert.ok(liveEvents(fx.runs.get(admission.runId).logs, result.report, result.issue)
          .some(([, phase, status]) => phase === 'Test' && status === 'Post-sync Test failed'));
        assert.match(result.report, /Post-sync validation failed \(npm test\)/);
      }
      else assert.match(fx.state.comments[0].body, new RegExp(`${HEAD_SHA_2}.*${BASE_SHA_2}`));
    });
  });

  test('#212 a complete Test does not substitute for a missing independent review', async () => {
    const fx = beginRepairScenario({ scope: handoffReady() });
    const first = await fx.start();
    const held = await fx.run(first, (_prompt, { label }) =>
      label.startsWith('v2:build:') ? buildHead(fx.state) : label.includes(':security:') ? null : cleanReview());
    assert.equal(held.status, 'blocked');
    assert.match(held.blocker, /Independent reviewer \(security\).*usable verdict/);
    assert.equal(handoffTestKeys(fx, first).length, 1);
    assert.deepEqual([fx.state.pushCalls, fx.state.reviews.length, fx.state.comments.length, fx.state.readyCalls], [1, 0, 0, 0]);
    const next = await fx.start();
    const ready = await fx.run(next, (_prompt, { label }) => {
      assert.match(label, /^v2:review:/);
      return cleanReview();
    });
    assert.equal(ready.status, 'verified-ready', ready.blocker);
    assert.deepEqual(fx.runs.get(next.runId).phases.map(({ name }) => name), ['Discover', 'Review', 'Prove', 'Deliver']);
    assert.deepEqual([fx.state.validateCalls, fx.state.reviews.length, fx.state.comments.length, fx.state.readyCalls], [1, 1, 1, 1]);
  });

  test('#183 review patch reads use exact revisions, and marker-only publications are not reused', async () => {
    const marker = '<!-- workloom:v2-review:exact-candidate -->';
    const body = 'Reviewed the exact candidate.';
    const stored = { id: 17, html_url: 'https://github.com/octo/demo/pull/101#pullrequestreview-17',
      user: { login: 'alice' }, commit_id: HEAD_SHA_2, state: 'COMMENTED', body: `${marker}\n${body}` };
    let posts = 0;
    let remoteReviews = [{ ...stored, id: 16, body: `${marker}\nDifferent verdict` }, { ...stored, id: 18, user: { login: 'other' } }];
    const reality = createReality({
      host: 'github.com', repository: 'octo/demo', actor: 'alice',
      exec: async (file, args, options) => {
        if (file === 'git') {
          assert.deepEqual(args.slice(-3), [HEAD_SHA_1, HEAD_SHA_2, '--']);
          assert.ok(args.includes('--no-ext-diff') && args.includes('--no-textconv'));
          if (args.includes('--name-only')) return measured('watch.mjs\0path\nwith-newline.mjs\0', options.measureStdout);
          return args.includes('--stat') ? { stdout: '2 files changed\n' } : measured(repairPatch, options.measureStdout);
        }
        const reply = (value) => ({ stdout: JSON.stringify(value) });
        if (args.includes('repos/octo/demo/pulls/101/reviews?per_page=100')) {
          return reply([remoteReviews]);
        }
        if (args.includes('repos/octo/demo/pulls/101/reviews')) {
          posts++;
          assert.deepEqual(JSON.parse(options.input), { commit_id: HEAD_SHA_2, event: 'COMMENT', body: stored.body });
          return reply(stored);
        }
        if (args.includes('repos/octo/demo/pulls/101/reviews/17')) return reply(stored);
        throw new Error(`Unexpected exec ${file} ${args.join(' ')}`);
      },
    });
    const request = { worktree: 'E:\\octo\\42', baseSha: HEAD_SHA_1, headSha: HEAD_SHA_2 };
    const diff = await reality.readDiff(request);
    assert.equal(diff.patch, repairPatch);
    assert.deepEqual(diff.files, ['watch.mjs', 'path\nwith-newline.mjs']);
    assert.equal((await reality.readDiff({ ...request, maxBytes: 10 })).sections[0].text, repairPatch);
    const posted = await reality.postReviewIdempotent({ pr: 101, headSha: HEAD_SHA_2, marker, body, verify: true });
    assert.equal(posts, 1);
    assert.equal(posted.id, stored.id);
    const ref = { id: posted.id, url: posted.url, hash: digest(stored.body) };
    assert.equal(await reality.verifyPublication({ kind: 'review', number: 101, headSha: HEAD_SHA_2, ref }), true);
    const strictRequest = { pr: 101, headSha: HEAD_SHA_2, marker, bodyHash: digest(body), strict: true };
    await assert.rejects(reality.findPublishedReview(strictRequest), /duplicate or contradictory/);
    const guarded = { pr: 101, headSha: HEAD_SHA_2, marker, body, verify: true, beforeWrite: () => assert.fail('No ambiguous write') };
    await assert.rejects(reality.postReviewIdempotent(guarded), /duplicate or contradictory/);
    remoteReviews = [];
    await assert.rejects(reality.postReviewIdempotent({ ...guarded, beforeWrite() { throw new Error('Launch not admitted'); } }),
      /Launch not admitted/);
    assert.equal(posts, 1);
    assert.equal((await reality.postReviewIdempotent({ ...guarded, beforeWrite: () => assert.equal(posts, 1) })).id, stored.id);
    assert.equal(posts, 2);
    stored.body += '\nEdited.';
    assert.equal(await reality.verifyPublication({ kind: 'review', number: 101, headSha: HEAD_SHA_2, ref }), false);
  });

test('#174 per-phase overrides, reusable plan review, live PR comments via Address, and #173 log resilience', async () => {
  const { state, realityFactory } = makeFakeReality({
    initial: {
      headSha: HEAD_SHA_1,
      commitsAhead: 1,
      pr: { number: 101, nodeId: 'PR_101', url: 'https://github.com/octo/demo/pull/101', state: 'open', isDraft: true, headSha: HEAD_SHA_1, baseSha: BASE_SHA },
      prFeedback: [{ id: 9, author: 'reviewer1', path: 'src/index.mjs', line: 4,
        body: `${'Context. '.repeat(190)}\nPlease handle null input safely.` }],
    },
  });
  const wf = defineAutonomousWorkflow({ realityFactory, sleep: async () => {} });
  const observedOptions = [];

  const { ctx, phases } = makeFakeContext(
    {
      scope: makeScope({ endpoint: 'draft' }),
      phases: {
        address: { model: 'custom-address-model', reasoningEffort: 'xhigh', guidance: 'Always add a regression test for reviewer comments.' },
        review: { model: 'custom-review-model', reasoningEffort: 'medium', guidance: 'Focus on null safety.' },
      },
    },
    async (prompt, options) => {
      observedOptions.push({ ...options, prompt });
      if (options.label.startsWith('v2:feedback:')) return assessHostedFeedback(prompt, () =>
        state.headSha === HEAD_SHA_2 ? feedbackResolved : feedbackOpen);
      if (options.label.startsWith('v2:address:iter-1:fix-comments')) {
        assert.match(prompt, /Please handle null input safely\./);
        state.headSha = HEAD_SHA_2;
        state.commitsAhead = 2;
        state.prFeedback = [];
        return { done: true, summary: 'Handled null input safely. Token: ghp_1234567890abcdefghijklmnopqrstuvwx', blocked: false, conflict: false, reason: '' };
      }
      if (options.label.startsWith('v2:review:')) {
        return { verdict: 'clean', summary: 'Verified.', blockingFindings: '', advisoryNotes: '', conflictDetail: '' };
      }
      throw new Error(`Unexpected: ${options.label}`);
    },
  );
  // Simulate throwing ctx.log to verify logging errors never break workflow execution (#173)
  ctx.log = () => { throw new Error('Host log channel disconnected'); };

  const out = await wf.run(ctx);
  assert.equal(out.status, 'verified-draft');
  assert.ok(phases.some((p) => p.name === 'Address'));
  assert.ok(phases.some((p) => p.name === 'Prove'));
  const addrCall = observedOptions.find((o) => o.label.startsWith('v2:address:'));
  assert.equal(addrCall.model, 'custom-address-model');
  assert.equal(addrCall.reasoningEffort, 'xhigh');
  assert.match(addrCall.prompt, /Always add a regression test for reviewer comments/);
  assert.match(addrCall.prompt, /Please handle null input safely/);
  const revCall = observedOptions.find((o) => o.label.startsWith('v2:review:'));
  assert.equal(revCall.model, 'custom-review-model');
  assert.equal(revCall.reasoningEffort, 'medium');
  assert.match(revCall.prompt, /Focus on null safety/);
  assert.match(out.report, /\| Phase \| Status \| Summary \| Elapsed \| AIC \| Model \| Thinking \|/);
  assert.match(out.report, /Handled null input safely\. Token: \[REDACTED/);
  assert.doesNotMatch(out.report, /ghp_123456/);
  assert.ok(out.report.includes(commitLink(PUBLIC_ROOT, HEAD_SHA_2)));
});

test('#357 native candidate review receives exact controller validation and exposes safe private-Plan blockers', async () => {
  const scope = makeScope({ issue: 357 });
  const { state, realityFactory } = makeFakeReality({ initial: {
    issue: { number: 357, title: 'Review evidence', body: 'Validate the exact candidate.', state: 'open', url: `${PUBLIC_ROOT}/issues/357` },
  } });
  const privatePlan = 'Implement the candidate.\nPRIVATE_PLAN_SENTINEL';
  const blocker = 'Exact-head validation results and packaged-install evidence were not supplied.';
  const prompts = [];
  const { ctx } = makeFakeContext({ scope, reviewLenses: ['architecture'] }, async (prompt, { label }) => {
    if (label.startsWith('v2:plan:')) return { plan: privatePlan, blocked: false, reason: '' };
    if (label.startsWith('v2:plan-review:')) return { verdict: 'clean' };
    if (label.startsWith('v2:build:')) return buildHead(state);
    if (label.startsWith('v2:review:')) {
      prompts.push(prompt);
      return cleanReview({ verdict: 'blocked', summary: blocker, advisoryNotes: 'PRIVATE_PLAN_SENTINEL' });
    }
    throw new Error(`Unexpected phase: ${label}`);
  });
  const out = await defineAutonomousWorkflow({ realityFactory, sleep: async () => {} }).run(ctx);
  assert.equal(out.status, 'blocked');
  assert.match(out.blocker, /Exact-head validation results and packaged-install evidence were not supplied/);
  assert.equal(out.pr, 101);
  assert.ok(out.reviewUrl);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /Controller-owned validation evidence/);
  assert.ok(prompts[0].includes(`head ${HEAD_SHA_1}, base ${BASE_SHA}`));
  assert.match(prompts[0], /Passed commands: `git diff --check`, `npm test`/);
  assert.match(prompts[0], /Exhaustive suite evidence: not supplied/);
  assert.match(prompts[0], /Packaged-entry-point evidence: not supplied/);
  assert.match(state.reviews[0].body, /Exact-head validation results and packaged-install evidence were not supplied/);
  assert.doesNotMatch(state.reviews[0].body, /PRIVATE_PLAN_SENTINEL/);
});
