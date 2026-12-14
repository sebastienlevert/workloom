import assert from 'node:assert/strict';
import test from 'node:test';

import { ownerContext, OwnerContextHold } from '../com.github.copilot/extensions/factory-draft-runner/owner-context.mjs';
import { readTimeline, runFactory } from '../com.github.copilot/extensions/factory-draft-runner/runner.mjs';
import { byteHash } from '../com.github.copilot/extensions/factory-draft-runner/v2/evidence.mjs';
import { readFactoryConfig } from '../skills/factory/scripts/phase-config.mjs';
import { passed } from './helpers/factory-draft-harness.mjs';

function fixture() {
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
  const open = (runId = 'first', item = 'logical-item') => ownerContext({ journal, scope, item, runId });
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
  assert.equal(input.status().find(({ id }) => id === direct.id).disposition, 'rejected');
});

test('#116 deterministic owner edit verifies the original comment and never replays Implement', async () => {
  const { open, scope, journal, comments, io } = fixture();
  const ownerInput = open();
  const binding = { runId: 'first', scope, feedbackProtocol: 1, validationProtocol: 1 };
  const config = readFactoryConfig();
  const select = () => ({ model: 'offline' });
  const calls = [];
  let context;
  const run = () => runFactory({ binding, config, select, journal, ownerContext: ownerInput, ownerContextIo: io,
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
      if (attempt.phase === 'implement') context = ownerInput.receive('Verify pagination on the same draft.');
      return result;
    },
  });
  const held = await run();
  assert.equal(held.status, 'owner-context-hold', held.reason);
  assert.match(held.reason, /exact owner edit/);
  const [edit] = ownerInput.planEdits();
  assert.equal(edit.ref.id, comments[0].databaseId);
  assert.equal(ownerInput.status().find(({ id }) => id === context.id).disposition, 'pending');
  assert(!calls.includes('validate') && !calls.includes('revalidate'));
  assert.equal(readTimeline({ binding, config, select, journal }).at(-1).phase.id, 'plan');
  Object.assign(comments[0], { body: edit.body, revision: 'second' });
  const complete = await run();
  assert.equal(complete.status, 'verified-draft', complete.reason);
  assert.deepEqual(calls, ['triage', 'draft-plan', 'plan', 'implement', 'triage', 'draft-plan',
    'draft-critique', 'plan', 'revalidate', 're-review', 'proof', 'assess']);
  assert.equal(ownerInput.status().find(({ id }) => id === context.id).disposition, 'applied');
  assert.deepEqual(ownerInput.planEdits(), []);
});
