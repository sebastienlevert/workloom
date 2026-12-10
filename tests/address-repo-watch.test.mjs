import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { advance, parseRepoInvocation } from '../skills/address/scripts/repo-watch.mjs';
import { bindGitHub, discoverPulls, fingerprint, inspectPull } from '../skills/address/scripts/repo-watch-github.mjs';

const target = { host: 'git.example.test', repository: 'owner_emu/project' };
const scope = { ...target, session: 'session-one' };
const actor = { id: 'USER_1', login: 'contributor' };
const binding = { ...scope, repoId: 'REPO_1', actor, draft: false };
const root = `https://${target.host}/${target.repository}`;
const repo = { id: binding.repoId, nameWithOwner: target.repository, url: root, viewerPermission: 'WRITE' };
const path = fileURLToPath(new URL('../skills/address/references/repo-watch-contract.md', import.meta.url));
const hr = 3_600_000;

const pr = (number, patch = {}) => ({
  id: `PR_${number}`, number, url: `${root}/pull/${number}`, state: 'OPEN', isDraft: false, author: actor,
  headRepository: repo, baseRepository: repo, headRefOid: 'a'.repeat(40), baseRefOid: 'b'.repeat(40),
  headRefName: `feat/${number}`, baseRefName: 'main', mergeable: 'MERGEABLE',
  mergeQueueEntry: null, autoMergeRequest: null, ...patch,
});
const page = (nodes, next = null) => ({ nodes, pageInfo: { hasNextPage: next !== null, endCursor: next } });
const ghFixture = (read) => async (args, body) => {
  assert.deepEqual(args.slice(0, 3), ['api', '--hostname', target.host]);
  if (args[3] === 'user') return { login: actor.login };
  assert.deepEqual(args.slice(3), ['graphql', '--input', '-']);
  const data = await read(body.query, body.variables);
  return { data: { viewer: actor, ...data } };
};

test('repository syntax selects a canonical host and rejects mixed or mutating plan combinations', () => {
  assert.deepEqual(parseRepoInvocation(['--repo', 'Owner_EMU/Project', '--draft'], `git@${target.host}:${target.repository}.git`),
    { target, operation: 'pass', draft: true, plan: false, watch: false });
  assert.deepEqual(parseRepoInvocation(['status', '--repo', `${target.host}/${target.repository}`]).target, target);
  assert.equal(parseRepoInvocation(['--dry-run', '--repo', root]).plan, true);
  for (const args of [
    ['--repo', root, 'owner/project#42'], ['--repo', root, '--ci'], ['stop', '--repo', root, '--draft'],
    ['--repo', root, '--plan', '--watch'], ['--repo', root, '--repo', root], ['--repo', `${root}/pull/42`],
  ]) assert.throws(() => parseRepoInvocation(args));
});

test('Enterprise binding and complete discovery include later PRs, ready transitions and only the bound author', async () => {
  const cursors = [];
  let ready = false, newlyOpened = false;
  const gh = ghFixture((query, vars) => {
    assert.deepEqual([vars.owner, vars.name], ['owner_emu', 'project']);
    if (!query.includes('pullRequests')) return { repository: repo };
    cursors.push(vars.after);
    return { repository: { ...repo, pullRequests: vars.after === null
      ? page([pr(2, { author: { login: 'someone-else', id: 'OTHER' } }), pr(4, { isDraft: !ready })], 'next')
      : page([pr(6, { state: 'CLOSED' }), pr(7, { state: 'MERGED' }), pr(8), ...(newlyOpened ? [pr(9)] : [])]) } };
  });
  const verified = await bindGitHub(gh, target);
  assert.deepEqual(verified, { ...target, actor, repoId: repo.id });
  assert.deepEqual(await discoverPulls(gh, verified, false), [8]);
  assert.deepEqual(await discoverPulls(gh, verified, true), [4, 8]);
  ready = newlyOpened = true;
  assert.deepEqual(await discoverPulls(gh, verified, false), [4, 8, 9]);
  assert.deepEqual(cursors, [null, 'next', null, 'next', null, 'next']);
  await assert.rejects(bindGitHub(ghFixture(() => ({ repository: { ...repo, url: 'https://github.com/owner_emu/project' } })),
    target), /binding changed/);
  await assert.rejects(bindGitHub(ghFixture(() => ({ repository: repo, viewer: { id: 'OTHER', login: actor.login } })),
    target, verified), /actor changed/);
});

function feedbackFixture({ fail = false, changed = false, unsafe = false, autoMergeRequest = null,
  stackAutoMergeRequest = null, latestStackAutoMergeRequest = stackAutoMergeRequest } = {}) {
  const current = pr(8, { autoMergeRequest, ...(unsafe ? { mergeable: 'UNKNOWN' } : {}) });
  let stackReads = 0;
  const source = (id, body, extra) => ({ id, body, url: `${root}/pull/8#${id}`, author: { login: 'reviewer' }, ...extra });
  return ghFixture((query, vars) => {
    if (vars.id === 'THREAD') {
      if (vars.after && fail) throw new Error('nested cursor unavailable');
      return { node: { id: 'THREAD', isResolved: false, pullRequest: vars.after && changed ?
        { ...current, headRefOid: 'c'.repeat(40) } : current,
      comments: vars.after ? page([source('reply', 'This contradicts the contract', { replyTo: { id: 'inline' } })])
        : page([source('inline', 'Question')], 'replies') } };
    }
    let fields = {};
    if (query.includes('reviews(first')) fields = { reviews: vars.after ? page([
      source('review', 'Also fix docs', { state: 'COMMENTED' }),
      source('dismissed', 'Preserve the existing contract', { state: 'DISMISSED' }),
    ])
      : page([source('hidden', 'Unsubmitted', { state: 'PENDING' })], 'reviews') };
    if (query.includes('comments(first')) fields = { comments: vars.after ? page([source('comment2', 'More background')])
      : page([source('comment', 'A question')], 'conversation') };
    if (query.includes('reviewThreads(first')) fields = { reviewThreads: vars.after ? page([{ id: 'THREAD', isResolved: false }])
      : page([{ id: 'DONE', isResolved: true }], 'threads') };
    if (query.includes('stackAutoMergeRequest: autoMergeRequest(includeStack: true)')) {
      fields.stackAutoMergeRequest = stackReads++ === 0 ? stackAutoMergeRequest : latestStackAutoMergeRequest;
    }
    return { repository: { ...repo, pullRequest: { ...current, ...fields } } };
  });
}

test('inspection covers all peer connections and nested replies and fails closed on lost pages or revision movement', async () => {
  const found = await inspectPull(feedbackFixture(), binding, false, 8);
  assert.deepEqual(found.sources.map(({ id, thread }) => [id, thread]), [
    ['review', null], ['dismissed', null], ['comment', null], ['comment2', null], ['inline', 'THREAD'], ['reply', 'THREAD'],
  ]);
  assert.equal(found.sources.find(({ id }) => id === 'dismissed').body, 'Preserve the existing contract');
  assert.equal(found.conflict, false);
  assert.equal(found.queued, false);
  await assert.rejects(inspectPull(feedbackFixture({ fail: true }), binding, false, 8), /nested cursor/);
  await assert.rejects(inspectPull(feedbackFixture({ changed: true }), binding, false, 8), /changed during feedback/);
  await assert.rejects(inspectPull(feedbackFixture({ unsafe: true }), binding, false, 8), /unknown/);
});

test('inspection holds for direct or stack auto-merge and rejects unverifiable or changed stack coverage', async () => {
  const request = { enabledAt: '2026-12-10T17:00:00Z' };
  for (const field of ['autoMergeRequest', 'stackAutoMergeRequest']) {
    assert.equal((await inspectPull(feedbackFixture({ [field]: request }), binding, false, 8)).queued, true);
  }
  const gh = feedbackFixture();
  await assert.rejects(inspectPull(async (args, body) => {
    const result = await gh(args, body);
    return body.query.includes('includeStack') ? { ...result, errors: [{ message: 'Unsupported argument' }] } : result;
  }, binding, false, 8), /Incomplete GitHub GraphQL response/);
  await assert.rejects(inspectPull(feedbackFixture({ latestStackAutoMergeRequest: request }), binding, false, 8),
    /Mutation guards changed/);
});

const stable = fingerprint('existing correction');
const finding = (ids, disposition = 'actionable', evidence = stable) => ({ key: stable, evidence, disposition, ids });
const worktree = { kind: 'new', fingerprint: fingerprint('actual verified worktree identity') };
const snapshot = (number, fields = {}) => {
  const { sources = [], draft = false, head = 'a'.repeat(40), base = 'b'.repeat(40), ...guards } = fields;
  return {
    eligible: true, conflict: false, queued: false, writable: true, ...guards, sources,
    sourceKey: fingerprint(sources), revision: {
      number, id: `PR_${number}`, draft,
      head: { repository: 'fork/project', id: 'FORK', sha: head, ref: `feat/${number}` },
      base: { repository: target.repository, id: repo.id, sha: base, ref: 'main' },
    },
  };
};

function harness(watch = true) {
  let state = null, now = 1, sequence = 0, jobs = [], scheduleId = 0;
  const owners = [], mutations = [];
  const step = (type, fields = {}) => {
    const result = advance(state, {
      scope, type, now, run: state?.run ?? 'run-one', pass: state?.pass?.id,
      generation: `gen-${++sequence}`, id: `attempt-${sequence}`, jobs, ...fields,
    });
    state = result.state;
    if (result.action === 'owner') owners.push(result.request);
    return result;
  };
  const start = (extra = {}) => step('start', { binding, watch, contract: path, ...extra });
  const inspect = (number, fields = {}, classification = [], extra = {}) => {
    const read = snapshot(number, fields);
    return step('observe', { number, snapshot: read, preflight: read, classification, worktree, ...extra });
  };
  const settle = (outcome = 'no-effect', extra = {}) =>
    step('settle', { number: state.attempt.number, attempt: state.attempt.id, outcome, ...extra });
  const activate = () => {
    let pending = step('schedule');
    if (pending.action === 'stop-job') {
      mutations.push(`stop ${pending.id}`);
      jobs = jobs.filter(({ id }) => id !== pending.id);
      pending = step('schedule');
    }
    assert.equal(pending.action, 'create-job');
    mutations.push(`create ${pending.interval}`);
    jobs.push({ id: ++scheduleId, interval: pending.interval, prompt: pending.prompt });
    step('receipt', { generation: state.transition.generation, id: scheduleId });
    assert.equal(step('schedule').action, 'active');
    return pending.interval;
  };
  const tick = (fields = {}) => step('tick', { generation: state.job?.generation, id: state.job?.id, ...fields });
  const due = () => { now = state.job.due; assert.equal(tick().action, 'scan'); };
  const quiet = () => {
    step('discover', { numbers: [] });
    step('finish');
    return activate();
  };
  return { step, start, inspect, settle, activate, tick, due, quiet, owners, mutations,
    get state() { return state; }, get jobs() { return jobs; }, set jobs(value) { jobs = value; } };
}

test('one shot stays sequential across dirty, foreign, queued, pending and changed targets and routes exact owned work', () => {
  const h = harness(false);
  h.start();
  h.step('discover', { numbers: [1, 2, 3, 4, 5, 6, 7, 8] });
  assert.equal(h.inspect(1, { conflict: true }, [], { worktree: { kind: 'dirty' } }).hold, 'dirty');
  assert.equal(h.inspect(2, { conflict: true }, [], { worktree: { kind: 'foreign' } }).hold, 'foreign');
  assert.equal(h.inspect(3, { conflict: true, queued: true }).hold, 'queue-or-auto-merge');
  assert.equal(h.inspect(4, { conflict: true, writable: false }).hold, 'head-access');
  assert.equal(h.inspect(5, { base: 'c'.repeat(40) }).action, 'next-pr');
  assert.equal(h.inspect(6, { conflict: true }, [], { preflight: snapshot(6, { conflict: true, draft: true }) }).hold,
    'candidate-changed');
  h.inspect(7, { conflict: true });
  assert.throws(() => h.inspect(8), /in flight|out-of-order/);
  h.settle();
  const sources = [{ id: 'nested-reply', author: 'reviewer', body: 'transient only' }];
  h.inspect(8, { conflict: true, sources }, [finding(['nested-reply'])]);
  h.settle();
  assert.deepEqual(h.owners.map(({ owner, pr, publication, watch, conflict }) => [owner, pr, publication, watch, conflict]), [
    ['resolve', `${root}/pull/7`, 'off', false, true], ['address', `${root}/pull/8`, 'addressed-feedback-only', false, true],
  ]);
  assert.deepEqual(h.owners[1].feedback[0].ids, ['nested-reply']);
  assert.equal(h.owners[1].revision.head.repository, 'fork/project');
  assert.equal(h.step('finish').complete, false);
  assert.deepEqual(h.mutations, []);
  assert.doesNotMatch(JSON.stringify(h.state), /transient only/);
});

test('complete quiet cadence, pending and incomplete scans, genuine unblocking, duplicates and own effects', () => {
  const h = harness();
  h.start();
  const intervals = [h.quiet()];
  for (let i = 0; i < 5; i++) { h.due(); intervals.push(h.quiet()); }
  assert.deepEqual(intervals, ['1h', '2h', '4h', '8h', '24h', '24h']);
  h.due();
  h.step('discover', { numbers: [8, 9] });
  const sources = [{ id: 'comment1', author: 'reviewer', body: 'waiting' }];
  h.inspect(8, { sources }, [finding(['comment1'], 'pending')]);
  assert.equal(h.step('observe', { number: 9 }).hold, 'incomplete-read');
  const last = h.state.lastComplete;
  assert.equal(h.step('finish').complete, false);
  assert.equal(h.state.lastComplete, last);
  assert.equal(h.state.prs[9].lastComplete, null);
  assert.equal(h.activate(), '24h');

  h.due();
  h.step('discover', { numbers: [8, 9] });
  h.inspect(8, { sources }, [finding(['comment1'])]); // newly actionable, same concern
  const pushed = 'e'.repeat(40);
  h.settle('verified', { handled: [stable], effects: { head: pushed, replies: ['OWN_REPLY'] } });
  h.inspect(9);
  assert.equal(h.step('finish').actionable, true);
  assert.equal(h.activate(), '1h');

  h.due();
  h.step('discover', { numbers: [8] });
  h.inspect(8, { head: pushed, sources: [...sources, { id: 'duplicate', author: 'reviewer' },
    { id: 'OWN_REPLY', author: actor.login }] }, [finding(['comment1', 'duplicate'])]);
  assert.equal(h.step('finish').actionable, false);
  assert.equal(h.activate(), '2h');
  assert.equal(h.owners.length, 1);
});

test('new feedback resets daily cadence without dispatching on dirty or queued PRs', () => {
  for (const [guards, options, hold] of [
    [{}, { worktree: { kind: 'dirty' } }, 'dirty'],
    [{ queued: true }, {}, 'queue-or-auto-merge'],
  ]) {
    const h = harness();
    h.start();
    h.quiet();
    let interval;
    for (let i = 0; i < 4; i++) { h.due(); interval = h.quiet(); }
    assert.equal(interval, '24h');

    const sources = [{ id: 'comment1', author: 'reviewer' }];
    for (const [actionable, interval] of [[true, '1h'], [false, '2h']]) {
      h.due();
      h.step('discover', { numbers: [8] });
      assert.equal(h.inspect(8, { ...guards, sources }, [finding(['comment1'])], options).action, 'next-pr');
      assert.equal(h.state.prs[8].hold, hold);
      assert.equal(h.step('finish').actionable, actionable);
      assert.equal(h.activate(), interval);
    }
    assert.equal(h.owners.length, 0);
  }
});

test('verified feedback resets daily cadence once when worktree ownership is unknown', () => {
  const h = harness();
  h.start();
  h.step('discover', { numbers: [8] });
  h.inspect(8);
  h.step('finish');
  h.activate();
  for (let i = 0; i < 4; i++) { h.due(); h.quiet(); }
  const last = h.state.lastComplete;
  const lastPR = h.state.prs[8].lastComplete;
  const source = { id: 'comment1', author: 'reviewer' };

  h.due();
  h.step('discover', { numbers: [8] });
  assert.equal(h.inspect(8, { sources: [source] }, [finding([source.id])], {
    preflight: snapshot(8), worktree: undefined,
  }).hold, 'candidate-changed');
  assert.equal(h.step('finish').actionable, false);
  assert.equal(h.activate(), '24h');

  for (const [sources, actionable] of [[[source], true], [[source, { ...source, id: 'duplicate' }], false]]) {
    h.due();
    h.step('discover', { numbers: [8] });
    assert.equal(h.inspect(8, { sources }, [finding(sources.map(({ id }) => id))], {
      worktree: undefined,
    }).action, 'next-pr');
    assert.equal(h.state.prs[8].hold, 'worktree-unverified');
    const result = h.step('finish');
    assert.equal(result.actionable, actionable);
    assert.equal(result.complete, false);
    assert.equal(h.state.lastComplete, last);
    assert.equal(h.state.prs[8].lastComplete, lastPR);
    assert.equal(h.activate(), '1h');
  }
  assert.equal(h.owners.length, 0);

  h.due();
  h.step('discover', { numbers: [8] });
  assert.equal(h.inspect(8, { sources: [source] }, [finding([source.id])]).request.owner, 'address');
  h.settle();
  assert.equal(h.step('finish').actionable, false);
  assert.equal(h.activate(), '2h');
});

test('feedback outside an owned checkpoint resets cadence without expanding recovery or bypassing a hold', () => {
  for (const queued of [false, true]) {
    const h = harness();
    h.start();
    h.step('discover', { numbers: [8] });
    const { request } = h.inspect(8, { conflict: true });
    const checkpoint = {
      id: 'checkpoint-1', worktree: fingerprint('worktree'), state: fingerprint('merge state'),
      run: h.state.run, revision: fingerprint(request.revision),
    };
    h.settle('pending', { checkpoint });
    h.step('finish');
    h.activate();
    for (let i = 0; i < 4; i++) { h.due(); h.quiet(); }
    assert.equal(h.state.job.stage, 4);

    const sources = [{ id: 'new-feedback', author: 'reviewer' }];
    for (const [actionable, interval] of [[true, '1h'], [false, '2h']]) {
      h.due();
      h.step('discover', { numbers: [8] });
      const result = h.inspect(8, { conflict: true, queued, sources }, [finding(['new-feedback'])],
        { worktree: { kind: 'owned-checkpoint', checkpoint } });
      if (queued) {
        assert.equal(result.action, 'next-pr');
        assert.equal(h.state.prs[8].hold, 'queue-or-auto-merge');
      } else {
        assert.equal(result.request.owner, 'resolve');
        assert.deepEqual(result.request.keys, request.keys);
        assert.deepEqual(result.request.feedback, []);
        assert.deepEqual(result.request.worktree, { checkpoint });
        h.settle('no-effect', actionable ? {} : { retiredCheckpoint: checkpoint });
      }
      assert.equal(h.step('finish').actionable, actionable);
      assert.equal(h.activate(), interval);
    }
    assert.equal(h.owners.length, queued ? 1 : 3);
    if (!queued) {
      h.due();
      h.step('discover', { numbers: [8] });
      const { request: feedback } = h.inspect(8, { sources }, [finding(['new-feedback'])]);
      assert.equal(feedback.owner, 'address');
      assert.deepEqual(feedback.feedback, [{ key: stable, ids: ['new-feedback'] }]);
      h.settle();
      assert.equal(h.step('finish').actionable, false);
      assert.equal(h.activate(), '4h');
    }
  }
});

test('a new confirmed conflict resets cadence even when worktree ownership is unknown', () => {
  const h = harness();
  h.start();
  h.quiet();
  for (let i = 0; i < 4; i++) { h.due(); h.quiet(); }
  const last = h.state.lastComplete;
  for (const actionable of [true, false]) {
    h.due();
    h.step('discover', { numbers: [8] });
    h.inspect(8, { conflict: true }, [], { worktree: undefined });
    const result = h.step('finish');
    assert.equal(result.actionable, actionable);
    assert.equal(result.complete, false);
    assert.equal(h.state.lastComplete, last);
    assert.equal(h.state.prs[8].lastComplete, null);
    assert.equal(h.activate(), '1h');
  }
  assert.equal(h.owners.length, 0);
});

test('a held checkpoint records changed feedback and new conflicts without changing its recovery evidence', () => {
  for (const owned of [true, false]) {
    const h = harness();
    const sources = [{ id: 'comment1', author: 'reviewer' }];
    h.start();
    h.step('discover', { numbers: [8] });
    const { request } = h.inspect(8, { sources }, [finding(['comment1'])]);
    const checkpoint = {
      id: 'checkpoint-1', worktree: fingerprint('worktree'), state: fingerprint('pending correction'),
      run: h.state.run, revision: fingerprint(request.revision),
    };
    h.settle('pending', { checkpoint });
    h.step('finish');
    h.activate();
    for (let i = 0; i < 4; i++) { h.due(); h.quiet(); }
    const last = h.state.lastComplete;
    const lastPR = h.state.prs[8].lastComplete;
    const changed = fingerprint('new evidence on the same feedback');
    for (const actionable of [true, false]) {
      h.due();
      h.step('discover', { numbers: [8] });
      const result = h.inspect(8, { sources, conflict: true }, [finding(['comment1'], 'actionable', changed)],
        { worktree: owned ? { kind: 'owned-checkpoint', checkpoint } : undefined });
      assert.equal(result.action, 'next-pr');
      assert.equal(h.state.prs[8].hold, owned ? 'owner-checkpoint' : 'worktree-unverified');
      assert.deepEqual(h.state.prs[8].checkpoint, checkpoint);
      assert.deepEqual(h.state.prs[8].checkpointAttempt.keys, [stable]);
      assert.equal(h.state.prs[8].findings[stable].evidence, stable);
      assert.equal(h.state.prs[8].lastComplete, lastPR);
      const finish = h.step('finish');
      assert.equal(finish.actionable, actionable);
      assert.equal(finish.complete, false);
      assert.equal(h.state.lastComplete, last);
      assert.equal(h.activate(), '1h');
    }
    assert.equal(h.owners.length, 1);
    h.step('settle', { number: 8, attempt: request.id, outcome: 'no-effect', retiredCheckpoint: checkpoint });
    h.due();
    h.step('discover', { numbers: [8] });
    assert.equal(h.inspect(8, { sources, conflict: true }, [finding(['comment1'], 'actionable', changed)]).request.owner,
      'address');
    h.settle();
    assert.equal(h.step('finish').actionable, false);
    assert.equal(h.activate(), '2h');
  }
});

test('retiring a held checkpoint preserves conflict clearance and admits a new conflict', () => {
  for (const returnsWhileHeld of [false, true]) {
    const h = harness();
    h.start();
    h.step('discover', { numbers: [8] });
    const { request } = h.inspect(8, { conflict: true });
    const checkpoint = {
      id: 'checkpoint-1', worktree: fingerprint('worktree'), state: fingerprint('merge state'),
      run: h.state.run, revision: fingerprint(request.revision),
    };
    h.settle('pending', { checkpoint });
    h.step('finish');
    h.activate();
    h.due();
    h.step('discover', { numbers: [8] });
    h.inspect(8, { conflict: false }, [], { worktree: undefined });
    assert.equal(h.step('finish').actionable, false);
    h.activate();
    if (returnsWhileHeld) {
      h.due();
      h.step('discover', { numbers: [8] });
      assert.equal(h.inspect(8, { conflict: true }, [], { worktree: { kind: 'owned-checkpoint', checkpoint } }).action,
        'next-pr');
      assert.equal(h.step('finish').actionable, true);
      h.activate();
    }
    h.step('settle', { number: 8, attempt: request.id, outcome: 'no-effect', retiredCheckpoint: checkpoint });
    h.due();
    h.step('discover', { numbers: [8] });
    assert.equal(h.inspect(8, { conflict: true, base: 'c'.repeat(40) }).request.owner, 'resolve');
    h.settle();
    assert.equal(h.step('finish').actionable, !returnsWhileHeld);
    assert.equal(h.activate(), returnsWhileHeld ? '2h' : '1h');
  }
});

test('retiring a checkpoint does not reuse exhausted attempts after conflict evidence returns to its original digest', () => {
  const h = harness();
  const initial = fingerprint('initial conflict');
  h.start();
  h.step('discover', { numbers: [8] });
  const { request } = h.inspect(8, { conflict: true, conflictEvidence: initial });
  const checkpoint = { id: 'held', worktree: fingerprint('worktree'), state: fingerprint('conflict state'),
    run: h.state.run, revision: fingerprint(request.revision) };
  h.settle('pending', { checkpoint });
  h.step('finish');
  h.activate();
  for (const evidence of [fingerprint('different conflict'), initial]) {
    h.due();
    h.step('discover', { numbers: [8] });
    assert.equal(h.inspect(8, { conflict: true, conflictEvidence: evidence }, [],
      { worktree: { kind: 'owned-checkpoint', checkpoint } }).action, 'next-pr');
    assert.equal(h.step('finish').actionable, true);
    assert.equal(h.activate(), '1h');
  }
  h.step('settle', { number: 8, attempt: request.id, outcome: 'no-effect', retiredCheckpoint: checkpoint });
  h.due();
  h.step('discover', { numbers: [8] });
  assert.equal(h.inspect(8, { conflict: true, conflictEvidence: initial }).request.owner, 'resolve');
  h.settle();
  assert.equal(h.step('finish').actionable, false);
  assert.equal(h.activate(), '2h');
});

test('unchanged conflicts and blockers do not reset; an exact owned checkpoint can resume but a lookalike cannot', () => {
  const h = harness();
  h.start();
  h.step('discover', { numbers: [8] });
  const { request } = h.inspect(8, { conflict: true });
  const checkpoint = {
    id: 'checkpoint-1', worktree: fingerprint('worktree'), state: fingerprint('merge state'),
    run: h.state.run, revision: fingerprint(h.state.attempt.revision),
  };
  h.settle('pending', { checkpoint });
  h.step('finish');
  h.activate();
  h.due();
  h.step('discover', { numbers: [8] });
  assert.equal(h.inspect(8, { conflict: true }, [], { worktree: {
    kind: 'owned-checkpoint', checkpoint: { ...checkpoint, state: fingerprint('different merge state') },
  } }).hold, 'worktree-unverified');
  assert.equal(h.step('finish').actionable, false);
  assert.equal(h.activate(), '1h');
  h.due();
  h.step('discover', { numbers: [8] });
  h.inspect(8, { conflict: true }, [], { worktree: { kind: 'owned-checkpoint', checkpoint } });
  h.settle();
  assert.deepEqual(h.state.prs[8].checkpoint, checkpoint);
  assert.equal(h.state.prs[8].checkpointAttempt.id, request.id);
  assert.equal(h.step('finish').actionable, false);
  assert.equal(h.activate(), '2h');
  assert.deepEqual(h.owners[1].worktree, { checkpoint });
});

test('conflict attempts follow confirmed evidence, not head/base movement; dispatch still requires exact pins', () => {
  const h = harness();
  const original = { conflict: true, conflictEvidence: fingerprint('same overlapping changes') };
  h.start();
  h.step('discover', { numbers: [8] });
  h.inspect(8, original);
  h.settle();
  h.step('finish');
  assert.equal(h.activate(), '1h');

  for (const [hex, interval] of [['c', '2h'], ['d', '4h'], ['e', '8h'], ['f', '24h']]) {
    h.due();
    h.step('discover', { numbers: [8] });
    h.inspect(8, { ...original, conflictEvidence: hex === 'e' ? undefined : original.conflictEvidence,
      head: hex.repeat(40), base: hex.repeat(39) + '1' });
    assert.equal(h.step('finish').actionable, false);
    assert.equal(h.activate(), interval);
  }
  assert.equal(h.owners.length, 1);

  const changed = { ...original, head: 'f'.repeat(40), base: 'f'.repeat(39) + '1',
    conflictEvidence: fingerprint('a different overlap') };
  h.due();
  h.step('discover', { numbers: [8] });
  assert.equal(h.inspect(8, changed, [], { preflight: snapshot(8, { ...changed, base: '9'.repeat(40) }) }).hold,
    'candidate-changed');
  assert.equal(h.step('finish').actionable, false);
  assert.equal(h.activate(), '24h');

  h.due();
  h.step('discover', { numbers: [8] });
  const { request } = h.inspect(8, changed);
  assert.deepEqual([request.revision.head.sha, request.revision.base.sha], [changed.head, changed.base]);
  h.settle();
  assert.equal(h.step('finish').actionable, true);
  assert.equal(h.activate(), '1h');
});

test('a finished one-shot can recover its exact checkpoint and still scan unrelated PRs when held', () => {
  const h = harness(false);
  h.start();
  h.step('discover', { numbers: [8] });
  h.inspect(8, { conflict: true });
  const checkpoint = {
    id: 'one-shot-checkpoint', worktree: fingerprint('worktree'), state: fingerprint('merge state'),
    run: h.state.run, revision: fingerprint(h.state.attempt.revision),
  };
  h.settle('pending', { checkpoint });
  h.step('finish');
  const resume = { resumeAfter: h.state.lastPass, run: 'new-pass' };
  assert.equal(h.step('status').status.blockers[0].hold, 'owner-checkpoint');
  assert.equal(h.start().action, 'status');
  assert.equal(h.start({ ...resume, watch: true }).action, 'status');
  assert.throws(() => h.start({ ...resume, binding: { ...binding, draft: true } }), /different authority/);
  assert.equal(h.start(resume).action, 'scan');
  assert.equal(h.state.run, checkpoint.run);
  assert.equal(h.start(resume).action, 'status');
  h.step('discover', { numbers: [8, 9] });
  assert.equal(h.inspect(8, { conflict: true, base: 'c'.repeat(40) }, [],
    { worktree: { kind: 'owned-checkpoint', checkpoint } }).hold, 'worktree-unverified');
  assert.equal(h.inspect(9, { conflict: true }).request.owner, 'resolve');
  h.settle();
  h.step('finish');
  assert.equal(h.start(resume).action, 'status');

  assert.equal(h.start({ resumeAfter: h.state.lastPass, run: 'next-pass' }).action, 'scan');
  h.step('discover', { numbers: [8] });
  const sources = [{ id: 'new-feedback', author: 'reviewer' }];
  const recovered = h.inspect(8, { conflict: true, sources }, [finding(['new-feedback'])],
    { worktree: { kind: 'owned-checkpoint', checkpoint } });
  assert.equal(recovered.request.owner, 'resolve');
  assert.deepEqual(recovered.request.feedback, []);
  assert.deepEqual(recovered.request.worktree, { checkpoint });
  assert.equal(h.step('settle', { pass: 'new-pass', number: 8, attempt: recovered.request.id, outcome: 'no-effect' }).action,
    'ignore');
  h.settle('verified', { handled: recovered.request.keys, retiredCheckpoint: checkpoint });
  assert.equal(h.step('finish').action, 'finished');
  assert.equal(h.state.prs[8].checkpoint, undefined);
  assert.deepEqual(h.mutations, []);
});

test('a one-shot checkpoint can only be retired with the matching attempt and read-back receipt', () => {
  const h = harness(false);
  h.start();
  h.step('discover', { numbers: [8] });
  const { request } = h.inspect(8, { conflict: true });
  const checkpoint = {
    id: 'checkpoint', worktree: fingerprint('worktree'), state: fingerprint('merge state'),
    run: h.state.run, revision: fingerprint(request.revision),
  };
  h.settle('pending', { checkpoint });
  h.step('finish');
  const receipt = { number: 8, attempt: request.id, outcome: 'no-effect' };
  assert.equal(h.step('settle', receipt).action, 'ignore');
  assert.equal(h.step('settle', { ...receipt, retiredCheckpoint: { ...checkpoint, id: 'foreign' } }).action, 'ignore');
  assert.equal(h.step('stop').action, 'inactive');
  assert.equal(h.start({ resumeAfter: h.state.lastPass, run: 'new-pass' }).action, 'status');
  assert.equal(h.step('settle', { ...receipt, retiredCheckpoint: checkpoint }).action, 'owner-reconciled');
  assert.equal(h.step('status').status.blockers.length, 0);
  assert.deepEqual(h.mutations, []);
});

test('reconciling an uncertain resume cannot retire a checkpoint with a mismatched receipt', () => {
  const h = harness(false);
  h.start();
  h.step('discover', { numbers: [8] });
  const { request } = h.inspect(8, { conflict: true });
  const checkpoint = {
    id: 'checkpoint', worktree: fingerprint('worktree'), state: fingerprint('merge state'),
    run: h.state.run, revision: fingerprint(request.revision),
  };
  h.settle('pending', { checkpoint });
  h.step('finish');

  h.start({ resumeAfter: h.state.lastPass, run: 'next-pass' });
  h.step('discover', { numbers: [8] });
  const resumed = h.inspect(8, { conflict: true }, [], { worktree: { kind: 'owned-checkpoint', checkpoint } });
  h.settle('uncertain');
  h.step('finish');
  const receipt = { number: 8, outcome: 'no-effect' };
  assert.equal(h.step('settle', { ...receipt, attempt: resumed.request.id,
    retiredCheckpoint: { ...checkpoint, state: fingerprint('unmatched state') } }).action, 'owner-reconciled');
  assert.equal(h.step('status').status.blockers[0].hold, 'owner-checkpoint');
  assert.equal(h.step('settle', { ...receipt, attempt: request.id, retiredCheckpoint: checkpoint }).action,
    'owner-reconciled');
  assert.equal(h.step('status').status.blockers.length, 0);
});

test('scheduler reconciles uncertain stop/create, enforces stage/ID/generation and rejects early, stale or duplicate ticks', () => {
  const h = harness();
  h.start();
  assert.equal(h.start().action, 'status');
  h.quiet();
  const first = { ...h.state.job };
  assert.equal(h.tick().action, 'ignore');
  assert.equal(h.step('status', { jobs: [{ ...h.jobs[0], interval: '2h' }] }).status.phase, 'unverified');
  h.due();
  assert.equal(h.tick().action, 'ignore');
  h.step('discover', { numbers: [] });
  h.step('finish');
  assert.equal(h.step('schedule').action, 'stop-job');
  assert.equal(h.step('schedule').action, 'stop-job'); // still exists; never create
  h.jobs = [];
  const creation = h.step('schedule');
  assert.equal(creation.interval, '2h');
  assert.equal(h.step('schedule').action, 'creation-unverified'); // no blind retry
  const created = { id: first.id + 1, prompt: creation.prompt, interval: creation.interval };
  assert.throws(() => h.step('schedule', { jobs: [{ ...created, interval: '24h' }] }), /receipt/);
  h.jobs = [created];
  assert.equal(h.step('schedule').action, 'active'); // response lost, exact native readback
  assert.equal(h.step('status').status.scheduleId, created.id);
  assert.equal(h.tick({ id: first.id, generation: first.generation }).action, 'ignore');

  assert.equal(h.step('stop', { scope: { ...scope, session: 'someone-else' } }).action, 'foreign');
  assert.equal(h.step('stop').action, 'inactive');
  assert.equal(h.tick().action, 'ignore');
  assert.equal(h.step('schedule').action, 'stop-job');
  h.jobs = [];
  assert.equal(h.step('schedule').action, 'stopped');
  assert.equal(h.step('stop').action, 'status');
  assert.equal(h.step('schedule').action, 'ignore');
  assert.equal(h.step('status').status.retired, true);
});

test('actor loss or stop invalidates an in-flight pass, and an uncertain owner outcome is not redispatched', () => {
  const h = harness();
  h.start();
  h.step('discover', { numbers: [8] });
  h.inspect(8, { conflict: true });
  h.settle('uncertain');
  h.step('finish');
  h.activate();
  h.due();
  h.step('discover', { numbers: [8, 9] });
  assert.equal(h.inspect(8, { conflict: true }).hold, 'owner-reconciliation');
  assert.equal(h.step('authority-changed').action, 'inactive');
  assert.equal(h.inspect(9, { conflict: true }).action, 'ignore');
  assert.equal(h.step('finish').action, 'ignore');
  assert.equal(h.tick().action, 'ignore');
  assert.equal(h.owners.length, 1);

  const stopped = harness();
  stopped.start();
  stopped.step('discover', { numbers: [] });
  stopped.step('finish');
  const create = stopped.step('schedule');
  stopped.step('stop');
  assert.equal(stopped.step('schedule').action, 'creation-unverified');
  stopped.jobs = [{ id: 1, prompt: create.prompt, interval: create.interval }];
  assert.equal(stopped.step('schedule').action, 'stop-job');
  stopped.jobs = [];
  assert.equal(stopped.step('schedule').action, 'stopped');
});

test('Address discovers separate repository scope without changing exact-PR authority or 12h cadence', () => {
  const skill = readFileSync(new URL('../skills/address/SKILL.md', import.meta.url), 'utf8');
  const exact = readFileSync(new URL('../skills/address/references/watch-contract.md', import.meta.url), 'utf8');
  assert.match(skill, /\/address --repo owner\/repo \[--draft\] \[--watch\].*repo-watch-contract\.md/);
  assert.match(skill, /a selected comment,\s*conflict-only or CI-only request does not become general PR repair/i);
  assert.match(exact, /\[1h, 2h, 4h, 12h, 24h\]/);
  assert.match(exact, /Recurrence grants only repeated execution of the selected operation on one exact\s*PR/);
});
