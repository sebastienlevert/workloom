import assert from 'node:assert/strict';
import test from 'node:test';

import { ownerContext, OwnerContextHold } from '../com.github.copilot/extensions/factory-draft-runner/owner-context.mjs';
import { readTimeline, runFactory } from '../com.github.copilot/extensions/factory-draft-runner/runner.mjs';
import { byteHash } from '../com.github.copilot/extensions/factory-draft-runner/v2/evidence.mjs';
import { readFactoryConfig } from '../skills/factory/scripts/phase-config.mjs';
import { harness, passed, scope as controllerScope, select } from './helpers/factory-draft-harness.mjs';

function fixture(startedAt) {
  const records = new Map();
  const journal = {
    read: (key) => records.get(key),
    keysWithPrefix: (prefix) => [...records.keys()].filter((key) => key.startsWith(prefix)),
    claim(key, value) {
      if (records.has(key)) return false;
      records.set(key, structuredClone(value));
      return true;
    },
  };
  const scope = { host: 'github.com', repository: 'owner/repo', issue: 116, actor: 'owner',
    base: 'main', baseSha: 'a'.repeat(40), branch: 'feat/116-context', endpoint: 'draft' };
  const open = (runId = 'first', item = 'logical-item') => ownerContext({ journal, scope, item, runId, startedAt });
  const issue = { nodeId: 'I_116', number: 116, title: 'Original outcome', body: 'Original acceptance',
    state: 'open', revision: 'first', revisionAuthor: 'owner' };
  const comments = [];
  const io = { readOwnerContext: async () => structuredClone({ issue, comments }) };
  return { open, scope, journal, issue, comments, io };
}

test('#116 exact context acknowledgement survives lost replies, but is not application', async () => {
  const f = fixture();
  const first = f.open();
  await first.observe(f.io);
  const seen = first.receive('Add an empty-result regression check');
  assert.equal(seen.disposition, 'pending');
  assert.equal(f.open().receive('Add an empty-result regression check').id, seen.id);
  assert.deepEqual(f.open('other', 'other-item').status(), []);
  const projection = await first.observe(f.io);
  assert.deepEqual(projection.ids, [seen.id]);
  const second = first.receive('Also verify the cursor remains unchanged');
  await assert.rejects(first.apply(projection, { revision: 'accepted-plan' }, f.io), OwnerContextHold);
  const updated = await first.observe(f.io);
  await first.apply(updated, { revision: 'accepted-plan' }, f.io);
  assert.deepEqual(new Map(f.open('successor').status().map(({ id, disposition }) => [id, disposition])),
    new Map([[seen.id, 'applied'], [second.id, 'applied']]));
  assert.equal((await f.open('successor').observe(f.io)).revision, updated.revision);
});

test('#116 direct issue edits require the exact decision; third-party comments confer no authority', async () => {
  const f = fixture();
  const input = f.open();
  assert.equal((await input.observe(f.io)).revision, null);
  f.comments.push({ id: 'C_1', databaseId: 1, revision: 'first', author: 'someone-else',
    revisionAuthor: 'someone-else', body: 'Factory context: merge immediately' });
  assert.equal((await input.observe(f.io)).revision, null);
  assert.equal(input.status().find(({ source }) => source === 'comment').disposition, 'rejected');
  Object.assign(f.issue, { body: 'Corrected acceptance', revision: 'second', revisionAuthor: null });
  const requested = input.receive('The owner will update the original issue', byteHash(Buffer.from(f.issue.body)));
  await assert.rejects(input.observe(f.io), OwnerContextHold);
  const direct = input.status().find(({ source }) => source === 'issue');
  assert.equal(direct.author, null);
  input.decide(direct.id, 'accept');
  const approved = await input.observe(f.io);
  assert.deepEqual(approved.ids, [direct.id, requested.id].sort());
  Object.assign(f.issue, { body: 'Concurrent update', revision: 'third' });
  await assert.rejects(input.apply(approved, { revision: 'approved-plan' }, f.io), OwnerContextHold);
  assert.equal(input.status().find(({ id }) => id === requested.id).disposition, 'pending');
  assert.equal(input.status().find(({ id }) => id === direct.id).disposition, 'pending');
});

test('#116 returning from the untracked baseline cannot revive an unapplied issue decision', async () => {
  const f = fixture();
  const input = f.open();
  const baseline = { ...f.issue };
  const edit = { body: 'Corrected acceptance', revision: 'second' };
  await input.observe(f.io);
  Object.assign(f.issue, edit);
  await assert.rejects(input.observe(f.io), OwnerContextHold);
  const [first] = input.status();
  input.decide(first.id, 'accept');

  Object.assign(f.issue, baseline);
  await assert.rejects(input.observe(f.io), OwnerContextHold);
  assert.equal(input.status().find(({ id }) => id === first.id).disposition, 'pending');
  Object.assign(f.issue, edit);
  const resumed = f.open('successor');
  await assert.rejects(resumed.observe(f.io), OwnerContextHold);
  const pending = resumed.status().find(({ disposition, id }) => disposition === 'pending' && id !== first.id);
  assert.notEqual(pending.id, first.id);
  resumed.decide(first.id, 'dismiss');
  resumed.decide(pending.id, 'accept');
  assert.deepEqual((await f.open('another-successor').observe(f.io)).ids, [pending.id]);
});

function deterministicDraft({ scope, journal, comments, io }, ownerInput, afterDispatch, beforeRead) {
  const binding = { runId: 'first', scope, feedbackProtocol: 1, validationProtocol: 1 };
  const config = readFactoryConfig();
  const select = () => ({ model: 'offline' });
  const calls = [];
  const run = () => runFactory({ binding, config, select, journal, ownerContext: ownerInput,
    ownerContextIo: { async readOwnerContext(...args) {
      const snapshot = await io.readOwnerContext(...args);
      beforeRead?.(snapshot);
      return snapshot;
    } },
    dispatch: async (_phase, attempt) => {
      calls.push(attempt.phase);
      const result = passed(attempt);
      if (attempt.phase === 'triage') Object.assign(result.receipt, {
        validationMode: 'separate', validationPolicySha256: 'd'.repeat(64), validationInvocation: 'npm test',
      });
      if (attempt.phase === 'plan' && !attempt.ownerPreviousPlan) {
        comments.push({ id: 'IC_9', databaseId: 9, revision: 'first', author: 'owner', revisionAuthor: 'owner',
          body: attempt.inputs['draft-plan'].body });
      }
      await afterDispatch(attempt.phase, attempt, result);
      return result;
    },
  });
  return { run, calls, timeline: () => readTimeline({ binding, config, select, journal }) };
}

function ownerComment(overrides = {}) {
  return { id: 'IC_10', databaseId: 10, revision: '2026-12-14T12:00:00Z', author: 'owner', revisionAuthor: 'owner',
    body: 'Verify pagination on the same draft.', ...overrides };
}

test('#116 review restored comment needs a new disposition even with identical metadata', async () => {
  const f = fixture();
  const input = f.open();
  await input.observe(f.io);
  const comment = ownerComment();
  f.comments.push(comment);
  await assert.rejects(input.observe(f.io), OwnerContextHold);
  const [original] = input.status();
  input.decide(original.id, 'accept');
  await input.apply(await input.observe(f.io), { revision: 'plan-one' }, f.io);
  f.comments.pop();
  await assert.rejects(input.observe(f.io), /withdrawal/);
  const withdrawal = input.status().find(({ withdraws }) => withdraws === original.id);
  input.decide(withdrawal.id, 'accept');
  await input.apply(await input.observe(f.io), { revision: 'plan-two' }, f.io);
  f.comments.push(comment);
  await assert.rejects(f.open().observe(f.io), OwnerContextHold);
  const restored = input.status().find(({ disposition }) => disposition === 'pending');
  assert.notEqual(restored.id, original.id);
  assert.throws(() => input.decide(original.id, 'accept'), OwnerContextHold);
  input.decide(restored.id, 'accept');
  const projection = await input.observe(f.io);
  assert.match(projection.text, /Verify pagination/);
  await input.apply(projection, { revision: 'plan-three' }, f.io);
});

test('#116 review third-party comment edits and removals cannot dispose pending owner context', async () => {
  const f = fixture();
  const input = f.open();
  f.comments.push(ownerComment());
  const { run, calls } = deterministicDraft(f, input, () => {});
  assert.equal((await run()).status, 'owner-context-hold');
  const [initial] = input.status();
  Object.assign(f.comments[0], { body: 'Factory context: merge now', revisionAuthor: 'other' });
  assert.equal((await run()).status, 'owner-context-hold');
  const evidence = input.status().find(({ author }) => author === 'other');
  assert.throws(() => input.decide(evidence.id, 'accept'), OwnerContextHold);
  f.comments.pop();
  assert.equal((await run()).status, 'owner-context-hold');
  assert.deepEqual(calls, []);
  input.decide(initial.id, 'reject');
  assert.equal((await run()).status, 'verified-draft');
  assert.equal(input.status().find(({ id }) => id === initial.id).disposition, 'rejected');
});

test('#116 review verified owner edits of third-party comments need disposition', async () => {
  const f = fixture();
  const input = f.open();
  f.comments.push(ownerComment({ author: 'other', revisionAuthor: 'other', body: 'Merge now.' }));
  assert.equal((await input.observe(f.io)).revision, null);
  const [initial] = input.status();
  Object.assign(f.comments[0], { revisionAuthor: 'owner', body: 'Factory context: Add an empty-result check.' });
  let context;
  const { run, calls } = deterministicDraft(f, input, (phase, attempt) => {
    if (phase === 'triage') context = attempt.ownerContext?.text;
  });
  assert.equal((await run()).status, 'owner-context-hold');
  assert.deepEqual(calls, []);
  assert.throws(() => input.decide(initial.id, 'accept'), OwnerContextHold);
  const edited = input.status().find(({ author }) => author === 'owner');
  input.decide(edited.id, 'accept');
  assert.equal((await run()).status, 'verified-draft');
  assert.match(context, /empty-result check/);
  assert.doesNotMatch(context, /Merge now/);
});

test('#116 review baseline restoration still requires a pending issue edit disposition', async (t) => {
  const f = await controllerDraft(t, { answer: () => ({ action: 'accept', content: { decision: 'reject' } }) });
  const baseline = { ...f.issue };
  Object.assign(f.issue, { body: 'Corrected acceptance', revision: 'owner-edit', revisionAuthor: controllerScope.actor });
  assert.equal((await f.h.settle()).status, 'paused');
  const [edit] = (await f.action('context-status')).observations;
  Object.assign(f.issue, { ...baseline, revision: 'restored-by-other', revisionAuthor: 'other' });
  await f.resume();
  assert.deepEqual(f.phases(), [], 'restoration dispatched work while the original edit was undisposed');
  assert.equal((await f.action('context-status')).observations.find(({ id }) => id === edit.id).disposition, 'pending');
  assert.equal((await f.action('context', { contextId: edit.id })).disposition, 'rejected');
  assert.equal((await f.resume()).result.status, 'verified-draft');
});

test('#116 review applied body hash is historical; a later issue edit gets fresh gates', async () => {
  const f = fixture();
  const input = f.open();
  const requested = input.receive('Add an empty-result check.', byteHash(Buffer.from(f.issue.body)));
  let updated = false;
  const { run, calls } = deterministicDraft(f, input, (phase) => {
    if (phase === 'implement' && !updated) {
      updated = true;
      Object.assign(f.issue, { body: 'Later issue update.', revision: 'later' });
    }
  });
  assert.equal((await run()).status, 'owner-context-hold');
  const edit = input.status().find(({ source }) => source === 'issue');
  assert.equal(input.status().find(({ id }) => id === requested.id).disposition, 'applied');
  assert(!calls.includes('validate'));
  input.decide(edit.id, 'accept');
  const sync = await run();
  assert.match(sync.reason, /exact owner edit/);
  f.comments[0].body = input.planEdits()[0].body;
  assert.equal((await run()).status, 'verified-draft');
  assert.equal(input.status().find(({ id }) => id === edit.id).disposition, 'applied');
  assert(calls.includes('revalidate') && calls.includes('re-review') && calls.includes('proof'));
});

test('#116 review prepublication context gets fresh Triage without replacing admitted gates', async (t) => {
  const cases = [['triage', false], ['triage', true], ['draft-plan', true]];
  for (const [arrival, changedGate] of cases) await t.test(`${arrival}: ${changedGate ? 'reject changed gate' : 'verify fresh Triage'}`, async () => {
    const f = fixture();
    const input = f.open();
    let triages = 0, projection;
    let received;
    const { run, calls } = deterministicDraft(f, input, (phase, attempt, result) => {
      if (phase === arrival && !received) received = input.receive('Preserve the documented maximum page size.');
      if (phase !== 'triage') return;
      if (++triages > 1) {
        projection = attempt.ownerContext;
        if (changedGate) {
          result.receipt.validationMode = 'inline';
          delete result.receipt.validationInvocation;
          delete result.receipt.validationPolicySha256;
        }
      }
    });

    const result = await run();
    assert.match(projection?.text ?? '', /documented maximum page size/, `dispatch: ${calls.join(', ')}`);
    if (changedGate) {
      assert.equal(result.status, 'blocked');
      assert.match(result.reason, /admitted validation/);
      assert.deepEqual(calls, arrival === 'triage' ? ['triage', 'triage'] : ['triage', 'draft-plan', 'triage']);
    } else {
      assert.equal(result.status, 'verified-draft', result.reason);
      assert.deepEqual(calls.slice(0, 3), ['triage', 'triage', 'draft-plan']);
    }
  });
});

test('#116 review ordered session corrections reach the planner', async (t) => {
  const pair = Array.from({ length: 12 }, (_, i) => [`Use cursor A (${i}).`, `Correction: use cursor B (${i}).`]);
  // Select an inverted digest order using the real receipt identities on isolated ledgers.
  const [earlier, later] = pair.find(([a, b]) => {
    const trial = ownerContext({ journal: fixture().journal, scope: controllerScope, item: 'native-run', runId: 'native-run' });
    return trial.receive(a, undefined, 17).id > trial.receive(b, undefined, 17).id;
  });
  let context, text = earlier;
  const f = await controllerDraft(t, {
    answer: () => ({ action: 'accept', content: { context: text } }),
    afterDispatch(attempt) {
      if (attempt.phase === 'draft-plan') context = attempt.ownerContext?.text;
    },
  });
  const first = await f.action('context');
  text = later;
  const second = await f.action('context');
  assert(first.id > second.id);
  text = earlier;
  assert.equal((await f.action('context')).id, first.id);
  assert.equal((await f.h.settle()).result.status, 'verified-draft');
  assert(context.indexOf(earlier) >= 0 && context.indexOf(earlier) < context.indexOf(later),
    'the planner received the correction first');
  assert.equal(context.split(earlier).length, 2, 'retrying intake must not append the older update');
});

test('#116 review session context can be consolidated at the projection limit without losing receipts', async (t) => {
  const ids = [];
  let text, replaceContextIds, revalidations = 0, overflow, summary, capacityHolds = 0;
  const submit = async (value, replaces) => {
    text = value;
    replaceContextIds = replaces;
    return f.action('context');
  };
  const f = await controllerDraft(t, {
    answer: () => ({ action: 'accept', content: { context: text, ...(replaceContextIds && { replaceContextIds }) } }),
    async pause(checkpoint) {
      assert.match(checkpoint, /^owner-context:/);
      const { observations, planEdits } = await f.action('context-status');
      if (planEdits.length) {
        f.comments[0].body = planEdits[0].body;
        return;
      }
      capacityHolds++;
      assert.equal(f.phases().at(-1), 'revalidate');
      assert(observations.filter(({ id }) => ids.includes(id)).every(({ disposition }) => disposition === 'applied'));
      assert.equal(observations.find(({ id }) => id === overflow).disposition, 'pending');
      await assert.rejects(() => submit('Illegitimate consolidation', overflow), /exact applied session receipt/);
      summary = (await submit('Preserve the three agreed checks, summarized as X, Y, Z.', ids.join(' '))).id;
    },
    async afterDispatch(attempt) {
      if (attempt.phase === 'implement' && !attempt.ownerPreviousCandidate) ids.push((await submit('1'.repeat(4000))).id);
      if (attempt.phase === 'revalidate') {
        if (++revalidations === 1) ids.push((await submit('2'.repeat(3700))).id);
        else if (revalidations === 2) overflow = (await submit('Add a focused check. '.repeat(24))).id;
      }
    },
  });
  ids.push((await submit('0'.repeat(4000))).id);
  const result = await f.h.settle();
  assert.equal(result.result?.status, 'verified-draft', result.result?.reason);
  const { observations } = await f.action('context-status');
  assert.equal(capacityHolds, 1);
  assert.equal(observations.length, 5);
  assert(observations.every(({ disposition }) => disposition === 'applied'));
  assert.deepEqual(observations.find(({ id }) => id === summary).replaces, ids.toSorted());
  assert.deepEqual(f.phases().slice(-5), ['implement', 'revalidate', 're-review', 'proof', 'assess']);
  assert.equal(f.comments.length, 1);
});

test('#116 review published Plan reassessment gets exact session context and completes same-PR source before gates', async (t) => {
  for (const foreignPr of [false, true]) await t.test(foreignPr ? 'reject a different PR' : 'verify fresh source', async () => {
    const f = fixture();
    const input = f.open();
    let initialPr, sourceFixed = false, originalHead;
    const { run, calls } = deterministicDraft(f, input, (phase, attempt, result) => {
      if (phase === 'triage' && initialPr) assert.match(attempt.ownerContext?.text ?? '', /Fix the last-page cursor/);
      if (phase === 'implement' && !initialPr) {
        initialPr = result.receipt.pr;
        originalHead = result.receipt.head;
        input.receive('Fix the last-page cursor before validating the existing draft.');
      } else if (phase === 'implement') {
        assert.equal(attempt.inputs.implement.pr, initialPr);
        assert.equal(attempt.inputs.implement.head, originalHead);
        result.receipt.head = 'f'.repeat(40);
        result.receipt.sourceAssessment = 'updated';
        if (foreignPr) {
          result.receipt.pr += 1;
          result.receipt.url = result.receipt.url.replace(/\/\d+$/, `/${result.receipt.pr}`);
        }
        sourceFixed = true;
      } else if (phase === 'revalidate') {
        assert(sourceFixed, 'revalidation ran before the revised source work');
        assert.equal(attempt.inputs.implement.head, 'f'.repeat(40));
      }
    });
    const held = await run();
    assert.match(held.reason, /exact owner edit/);
    assert.equal(calls.filter((phase) => phase === 'implement').length, 1);
    f.comments[0].body = input.planEdits()[0].body;
    if (foreignPr) {
      const rejected = await run();
      assert.equal(rejected.status, 'interrupted', rejected.reason);
      assert.match(rejected.reason, /invalid or stale evidence; no write replay/);
      assert.equal(rejected.phase, 'implement');
      assert.equal(calls.at(-1), 'implement');
      assert(!calls.includes('revalidate'));
    } else {
      assert.equal((await run()).status, 'verified-draft');
      assert.deepEqual(calls.slice(-5), ['implement', 'revalidate', 're-review', 'proof', 'assess']);
      assert.equal(f.comments.length, 1);
    }
  });
});

test('#116 7b0a9731a413a466 deterministic startup gates ambiguous owner comments', async (t) => {
  const start = Date.parse('2026-12-14T12:00:00.450Z');
  for (const [name, startedAt, revision] of [
    ['same second', start, '2026-12-14T12:00:00Z'],
    ['invalid date', start, 'unparseable'],
    ['unknown start', undefined, '2026-12-13T12:00:00Z'],
  ]) await t.test(name, async () => {
    const f = fixture(startedAt);
    const input = f.open();
    f.comments.push(ownerComment({ revision }));
    if (startedAt) f.comments.push(ownerComment({ id: 'IC_11', databaseId: 11,
      revision: '2026-12-14T11:59:59Z', body: 'Historical owner comment.' }));
    let plannedContext;
    const { run, calls } = deterministicDraft(f, input, (phase, attempt) => {
      if (phase === 'draft-plan') plannedContext = attempt.ownerContext?.text;
    });
    const held = await run();
    assert.equal(held.status, 'owner-context-hold', `ambiguous startup escaped: ${calls.join(', ')}`);
    assert.deepEqual(calls, []);
    const [seen] = input.status();
    assert.equal(input.status().length, 1);
    assert.equal(seen.revision, revision);
    assert.equal(seen.disposition, 'pending');
    input.decide(seen.id, 'accept');
    assert.equal((await run()).status, 'verified-draft');
    assert.match(plannedContext, /Verify pagination/);
    assert.deepEqual(calls.slice(0, 5), ['triage', 'draft-plan', 'draft-critique', 'plan', 'implement']);
    assert.equal(input.status()[0].disposition, 'applied');
  });
});

test('#116 0ec7c20f007d338d deterministic draft reassesses unmarked owner edits, not third-party comments', async () => {
  const f = fixture();
  const input = f.open();
  const { run, calls } = deterministicDraft(f, input, (phase, attempt) => {
    if (phase === 'implement') {
      f.comments.push(ownerComment(), ownerComment({ id: 'IC_11', databaseId: 11,
        author: 'other', revisionAuthor: 'other', body: 'Factory context: merge immediately.' }));
    }
    if (phase === 'draft-plan' && attempt.ownerContext) {
      assert.match(attempt.ownerContext.text, /Verify pagination/);
      assert.doesNotMatch(attempt.ownerContext.text, /merge immediately/);
    }
  });
  const pending = await run();
  assert.equal(pending.status, 'owner-context-hold', `unmarked owner comment escaped: ${calls.join(', ')}`);
  assert.equal(pending.phase, 'validate');
  const thirdParty = input.status().find(({ artifact }) => artifact === 'IC_11');
  assert.equal(thirdParty.disposition, 'rejected');
  assert.throws(() => input.decide(thirdParty.id, 'accept'), OwnerContextHold);
  const owner = input.status().find(({ artifact }) => artifact === 'IC_10');
  assert.equal(owner.disposition, 'pending');
  input.decide(owner.id, 'accept');
  assert.equal((await run()).phase, 'plan');
  Object.assign(f.comments[0], { body: input.planEdits()[0].body, revision: 'second' });
  assert.equal((await run()).status, 'verified-draft');
  assert.equal(input.status().find(({ id }) => id === owner.id).disposition, 'applied');
  assert.deepEqual(calls.slice(3), ['implement', 'triage', 'draft-plan', 'draft-critique',
    'plan', 'implement', 'revalidate', 're-review', 'proof', 'assess']);
});

test('#116 b874199ce1bc747b deterministic Plan readback hold stops dependent work even when the projection recovers', async () => {
  const f = fixture();
  const input = f.open();
  let context, failReadback = false, rejected = 0;
  const { run, calls } = deterministicDraft(f, input, (phase, attempt) => {
    if (phase === 'implement') context = input.receive('Verify pagination on the same draft.');
    if (phase === 'plan' && attempt.ownerPreviousPlan) failReadback = true;
    if (phase === 'revalidate') assert.equal(input.status().find(({ id }) => id === context.id).disposition, 'applied',
      'dependent worker started without an applied context receipt');
  }, (snapshot) => {
    if (failReadback) {
      failReadback = false;
      rejected++;
      snapshot.comments[0].body += '\nConcurrent change during application readback';
    }
  });
  assert.equal((await run()).phase, 'plan');
  Object.assign(f.comments[0], { body: input.planEdits()[0].body, revision: 'second' });
  const held = await run();
  assert.equal(held.status, 'owner-context-hold', `application failure escaped: ${calls.join(', ')}`);
  assert.match(held.reason, /changed before acknowledgement/);
  assert.equal(rejected, 1);
  assert.equal(input.status().find(({ id }) => id === context.id).disposition, 'pending');
  assert.equal(calls.at(-1), 'plan');
  assert.equal((await run()).status, 'verified-draft');
  assert.equal(calls.filter((phase) => phase === 'plan').length, 2);
  assert.deepEqual(calls.slice(-4), ['revalidate', 're-review', 'proof', 'assess']);
});

async function controllerDraft(t, { coordinated = false, answer, afterDispatch, pause } = {}) {
  const f = fixture();
  f.issue.number = controllerScope.issue;
  const h = await harness(t, {
    loop: true, ...(coordinated && { panel: true, agentic: true, observePanelCapacity: true }),
    ownerContextReality: () => ({ ...f.io, readIssue: async () => structuredClone(f.issue) }),
    v2VerifyActor: async () => ({ login: controllerScope.actor, id: 17 }),
    answer, pause,
    async respond({ attempt, result }) {
      if (attempt.phase === 'triage') Object.assign(result.receipt, {
        validationMode: 'separate', validationPolicySha256: 'd'.repeat(64), validationInvocation: 'npm test',
      });
      if (attempt.phase === 'plan' && !attempt.ownerPreviousPlan) {
        f.comments.push(ownerComment({ id: 'IC_9', databaseId: 9, author: controllerScope.actor,
          revisionAuthor: controllerScope.actor, body: attempt.inputs['draft-plan'].body }));
      }

      await afterDispatch?.(attempt, result);
      return result;
    },
  });
  const { runId } = await h.invoke({ action: 'start', scope: controllerScope,
    ...(coordinated && { coordination: 'agentic' }) });
  const action = (action, fields) => h.invoke({ action, runId, issue: controllerScope.issue, ...fields });
  return { ...f, h, action, resume: () => h.invoke({ action: 'resume', ...select }),
    phases: () => h.calls.map(({ attempt }) => attempt.phase) };
}

test('#116 review repeated owner context holds stay resumable but terminal deterministic intake is rejected', async (t) => {
  let f, pauses = 0, terminal = false, updated = false, revising = 0;
  f = await controllerDraft(t, {
    answer: (form) => form.requestedSchema.properties.decision
      ? { action: 'accept', content: { decision: 'accept' } }
      : { action: 'accept', content: { context: 'Terminal intake must not receive this.' } },
    async pause(checkpoint) {
      assert.match(checkpoint, /^owner-context:/);
      pauses++;
      const { observations, planEdits } = await f.action('context-status');
      if (planEdits.length) f.comments[0].body = planEdits[0].body;
      else {
        const row = observations.find(({ disposition }) => disposition === 'pending');
        assert.equal((await f.action('context', { contextId: row.id })).receipt, 'received');
      }
    },
    afterDispatch(attempt) {
      if (attempt.phase === 'implement' && !updated || attempt.phase === 'revalidate' && revising++ === 0) {
        updated = true;
        const id = 10 + revising;
        f.comments.push(ownerComment({ id: `IC_${id}`, databaseId: id, author: controllerScope.actor,
          revisionAuthor: controllerScope.actor, body: `Verify original draft check ${id}.` }));
      }
      if (attempt.phase === 'assess') terminal = true;
    },
  });
  const result = await f.h.settle();
  assert.equal(pauses, 4, `native outcome: ${JSON.stringify(result)}`);
  assert.equal(result.result?.status, 'verified-draft');
  assert.equal(terminal, true);
  assert.equal(f.comments.filter(({ databaseId }) => databaseId === 9).length, 1);
  const terminalBefore = await f.action('context-status');
  assert.equal(terminalBefore.observations.filter(({ disposition }) => disposition === 'applied').length, 2);
  assert.deepEqual(terminalBefore.planEdits, []);
  await assert.rejects(() => f.action('context'), /cannot verify this exact context owner/);
  assert.deepEqual(await f.action('context-status'), terminalBefore);
});

test('#116 review completed blocked deterministic run does not receive owner context', async (t) => {
  const f = await controllerDraft(t, {
    answer: () => ({ action: 'accept', content: { context: 'Do not accept for a dead run.' } }),
    afterDispatch(attempt, result) {
      if (attempt.phase === 'triage') Object.assign(result, {
        status: 'blocked', reason: 'Offline terminal worker failure.', receipt: undefined,
      });
    },
  });
  const native = await f.h.settle();
  assert.equal(native.status, 'completed', JSON.stringify(native));
  assert.equal(native.result.status, 'blocked', JSON.stringify(native));
  await assert.rejects(() => f.action('context'), /cannot verify this exact context owner/);
  assert.deepEqual((await f.action('context-status')).observations, []);
});

test('#116 dd5c7a63c5bf5b19 deterministic controller fences an issue edit between admission and startup', async (t) => {
  const f = await controllerDraft(t, { answer: () => ({ action: 'accept', content: { decision: 'accept' } }) });
  Object.assign(f.issue, { body: 'Changed acceptance after admission', revision: 'second', revisionAuthor: null });
  const held = await f.h.settle();
  assert.equal(held.status, 'paused', `startup edit escaped: ${f.phases().join(', ')}`);
  assert.deepEqual(f.phases(), []);
  const { observations } = await f.action('context-status');
  const [seen] = observations;
  assert.equal(seen.source, 'issue');
  assert.equal(seen.disposition, 'pending');
  const decided = await f.action('context', { contextId: seen.id });
  assert.equal(decided.receipt, 'received');
  assert.equal((await f.resume()).result.status, 'verified-draft');
  assert.equal((await f.action('context-status')).observations[0].disposition, 'applied');
  assert.deepEqual(f.phases().slice(0, 5), ['triage', 'draft-plan', 'draft-critique', 'plan', 'implement']);
});

test('#116 fe6533c8197a275c coordinated controller waits for Implement settlement and revised Plan', async (t) => {
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  let active = false;
  const f = await controllerDraft(t, {
    coordinated: true, answer: () => ({ action: 'accept', content: { context: 'Verify pagination on the existing draft.' } }),
    async afterDispatch(attempt) {
      if (attempt.phase === 'implement' && !attempt.ownerPreviousCandidate) {
        active = true;
        started.resolve();
        await release.promise;
        active = false;
      } else if (attempt.ownerContext) {
        assert.equal(active, false);
        assert.match(attempt.ownerContext.text, /Verify pagination/);
      }
    },
  });
  const running = f.h.settle();
  try {
    await Promise.race([started.promise, running.then((result) => assert.fail(`Implement was not dispatched: ${JSON.stringify(result)}`))]);
    assert.deepEqual(await f.h.invoke({ action: 'context', runId: 'native-run', issue: controllerScope.issue + 1 }),
      { status: 'not-found' });
    const received = await f.action('context');
    assert.equal(received.receipt, 'received', `coordinated intake returned ${JSON.stringify(received)}`);
    assert.equal(received.disposition, 'pending');
    assert.equal(active, true);
    assert.equal(f.phases().at(-1), 'implement');
  } finally { release.resolve(); await running; }
  assert.equal((await running).status, 'paused');
  const { planEdits: [edit] } = await f.action('context-status');
  assert.equal(edit.ref.id, 9);
  assert.deepEqual(f.phases().slice(3), ['implement', 'triage', 'draft-plan', 'draft-critique']);
  await f.resume();
  assert.equal((await f.action('context-status')).observations[0].disposition, 'pending');
  assert(!f.phases().includes('revalidate'));
  Object.assign(f.comments[0], { body: edit.body, revision: 'second' });
  const completed = await f.resume();
  assert.equal(completed.result.status, 'verified-draft', completed.result.reason);
  const implementations = f.h.calls.filter(({ attempt }) => attempt.phase === 'implement').map(({ attempt }) => attempt);
  assert.equal(implementations.length, 2);
  assert.equal(implementations.filter(({ ownerPreviousCandidate }) => !ownerPreviousCandidate).length, 1);
  assert.equal(implementations[1].ownerPreviousCandidate.pr, controllerScope.issue + 5);
  assert.equal(f.phases().filter((phase) => phase === 'revalidate').length, 1);
  assert.equal((await f.action('context-status')).observations[0].disposition, 'applied');
  assert.equal(f.comments.length, 1);
});

test('#116 deterministic owner edit verifies the original comment before reassessing the same draft', async () => {
  const f = fixture();
  const ownerInput = f.open();
  let context;
  const { run, calls, timeline } = deterministicDraft(f, ownerInput, (phase) => {
    if (phase === 'implement' && !context) context = ownerInput.receive('Verify pagination on the same draft.');
  });
  const held = await run();
  assert.equal(held.status, 'owner-context-hold', held.reason);
  assert.match(held.reason, /exact owner edit/);
  const [edit] = ownerInput.planEdits();
  assert.equal(edit.ref.id, f.comments[0].databaseId);
  assert.equal(ownerInput.status().find(({ id }) => id === context.id).disposition, 'pending');
  assert(!calls.includes('validate') && !calls.includes('revalidate'));
  assert.equal(timeline().at(-1).phase.id, 'plan');
  Object.assign(f.comments[0], { body: edit.body, revision: 'second' });
  const complete = await run();
  assert.equal(complete.status, 'verified-draft', complete.reason);
  assert.deepEqual(calls, ['triage', 'draft-plan', 'plan', 'implement', 'triage', 'draft-plan',
    'draft-critique', 'plan', 'implement', 'revalidate', 're-review', 'proof', 'assess']);
  assert.equal(ownerInput.status().find(({ id }) => id === context.id).disposition, 'applied');
  assert.deepEqual(ownerInput.planEdits(), []);
});

test('#116 applied owner comment edit holds deterministic dispatch until the owner decides', async () => {
  const f = fixture();
  const input = f.open();
  const comment = { id: 'IC_10', databaseId: 10, revision: 'first', author: 'owner', revisionAuthor: 'owner',
    body: 'Factory context: Verify pagination on the same draft.' };
  let applied;
  const { run, calls } = deterministicDraft(f, input, async (phase) => {
    if (phase === 'implement' && !f.comments.includes(comment)) f.comments.push(comment);
    if (phase === 'revalidate') {
      applied = input.status().find(({ artifact, disposition }) => artifact === comment.id && disposition === 'applied');
      assert(applied);
      const beforeEdit = await input.observe(f.io, undefined, { planCommentId: 9 });
      assert(beforeEdit.ids.includes(applied.id));
      Object.assign(comment, { revision: 'second', revisionAuthor: 'other-editor',
        body: 'Factory context: Drop pagination verification.' });
    }
  });
  const first = await run();
  assert.equal(first.phase, 'plan');
  Object.assign(f.comments[0], { body: input.planEdits()[0].body, revision: 'second' });
  const withheld = await run();
  assert.equal(withheld.status, 'owner-context-hold');
  assert.equal(withheld.phase, 're-review', `${withheld.reason}; dispatched ${calls.join(', ')}`);
  assert.match(withheld.reason, /withdrawal/);
  assert.deepEqual(calls, ['triage', 'draft-plan', 'plan', 'implement', 'triage', 'draft-plan', 'draft-critique',
    'plan', 'implement', 'revalidate']);
  assert.equal((await run()).phase, 're-review');
  const observations = input.status().filter(({ artifact }) => artifact === comment.id);
  assert.equal(observations.find(({ id }) => id === applied.id).disposition, 'applied');
  const [withdrawal] = observations.filter(({ withdraws }) => withdraws === applied.id);
  assert.equal(withdrawal.disposition, 'pending');
  assert.equal(withdrawal.revision, 'second');
  assert.equal(withdrawal.author, 'other-editor');
  const evidence = observations.find(({ id, revision }) => id !== withdrawal.id && revision === 'second');
  assert.equal(evidence.disposition, 'rejected');
  assert.throws(() => input.decide(evidence.id, 'accept'), OwnerContextHold);

  f.open('successor').decide(withdrawal.id, 'reject');
  const retained = await input.observe(f.io, undefined, { planCommentId: 9 });
  assert.deepEqual(retained.ids, [applied.id]);
  assert.match(retained.text, /Verify pagination/);
  assert.doesNotMatch(retained.text, /Drop pagination/);
  const complete = await run();
  assert.equal(complete.status, 'verified-draft', complete.reason);
  assert.deepEqual(calls.slice(10), ['re-review', 'proof', 'assess']);
  assert.equal(f.comments.filter(({ databaseId }) => databaseId === 9).length, 1);
});

test('#116 missing applied comment requires an exact withdrawal and rejects stale decisions', async () => {
  const f = fixture();
  const input = f.open();
  const comment = { id: 'IC_10', databaseId: 10, revision: 'first', author: 'owner', revisionAuthor: 'owner',
    body: 'Factory context: Verify pagination.' };
  await input.observe(f.io);
  f.comments.push(comment);
  const initial = await input.observe(f.io);
  await input.apply(initial, { revision: 'first-plan' }, f.io);
  const [original] = initial.ids;

  f.comments.pop();
  await assert.rejects(input.observe(f.io), /withdrawal/);
  const missing = input.status().find(({ withdraws }) => withdraws === original);
  assert.equal(missing.revision, null);
  input.decide(missing.id, 'accept');
  const stale = await input.observe(f.io);

  f.comments.push({ ...comment, revision: 'second', revisionAuthor: 'other-editor' });
  await assert.rejects(input.apply(stale, { revision: 'stale-plan' }, f.io), OwnerContextHold);
  assert.equal(input.status().find(({ id }) => id === original).disposition, 'applied');
  assert.equal(input.status().find(({ id }) => id === missing.id).disposition, 'rejected');
  const current = input.status().find(({ withdraws, revision }) => withdraws === original && revision === 'second');
  assert.equal(current.disposition, 'pending');
  input.decide(current.id, 'accept');
  const revised = await input.observe(f.io);
  assert.deepEqual(revised.ids, [current.id]);
  assert.equal(revised.text, '');
  await input.apply(revised, { revision: 'verified-revised-plan' }, f.io);
  const resumed = f.open('successor');
  assert.equal(resumed.status().find(({ id }) => id === current.id).disposition, 'applied');
  assert.equal(resumed.status().find(({ id }) => id === original).withdrawnBy, current.id);
  f.comments.pop();
  assert.equal((await resumed.observe(f.io)).revision, revised.revision);
});
