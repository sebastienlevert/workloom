import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const script = fileURLToPath(new URL('../skills/factory/scripts/review-panel.mjs', import.meta.url));

test('model coordinator gates its dispatch, advisories and exact publication through the shared CLI', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'workloom-panel-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'input.json');
  const config = join(dir, 'FACTORY.md');
  const baseSha = 'a'.repeat(40);
  const candidate = { repository: 'example/project', pr: 7, head: 'b'.repeat(40), baseSha };
  const call = (args, passes = true) => {
    const result = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
    assert.equal(result.status, passes ? 0 : 1, result.stderr);
    if (passes) return JSON.parse(result.stdout);
  };
  writeFileSync(config, '```workloom-review-panel\n[{"id":"security","required":false},{"id":"operations","scope":"Check cleanup"}]\n```');
  const panel = call(['policy', baseSha, config]);
  const input = { panel, candidate, attempt: 'executor:review-1', actor: 'maintainer' };
  const run = (action, extra, passes = true) => {
    writeFileSync(path, JSON.stringify({ ...input, ...extra }));
    return call([action, path], passes);
  };
  const tasks = run('dispatch');
  assert.deepEqual(tasks.map(({ lens }) => [lens.id, lens.required]), [
    ['architecture', true], ['engineering', true], ['security', false], ['operations', true],
  ]);
  const receipts = tasks.map((task) => ({
    version: 1, binding: task.binding, candidate: task.candidate, lens: task.lens.id, summary: 'Checked this candidate.',
    ...(task.lens.id === 'security' ? { finding: {
      invariant: 'Verify the trust boundary', trigger: 'A context value is forwarded',
      impact: 'Missing visibility', correction: 'Add a defensive boundary check', evidence: 'Bound fixture',
    } } : {}),
  }));
  const combined = run('consolidate', { receipts });
  assert.equal(combined.findings[0].actionable, false);
  assert.match(combined.body, /No actionable findings[\s\S]*Advisory/);
  const missingAdvisory = run('consolidate', { receipts: receipts.filter(({ lens }) => lens !== 'security') });
  assert.match(missingAdvisory.body, /security.*unavailable/);
  for (const invalid of [receipts.slice(1), [...receipts, receipts[0]], [
    { ...receipts[0], candidate: { ...candidate, head: 'c'.repeat(40) } }, ...receipts.slice(1),
  ], [{ ...receipts[0], lens: 'foreign' }, ...receipts.slice(1)]]) {
    run('consolidate', { receipts: invalid }, false);
  }
  const publication = { version: 1, candidate, actor: 'maintainer', state: 'COMMENTED', id: 9,
    bodySha256: combined.bodySha256, url: 'https://github.com/example/project/pull/7#pullrequestreview-9' };
  run('published', { receipts }, false);
  run('published', { receipts, publication: { ...publication, bodySha256: 'f'.repeat(64) } }, false);
  assert.equal(run('published', { receipts, publication }).source, publication.url);
  writeFileSync(config, '```workloom-review-panel\n[{"id":"security"},{"id":"security"}]\n```');
  call(['policy', baseSha, config], false);
});

test('model coordinators consume disjoint grants and cannot join an unsettled or foreign lens', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'workloom-scheduled-panel-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'input.json');
  const candidate = { host: 'github.com', repository: 'example/project', pr: 7, head: 'b'.repeat(40), baseSha: 'a'.repeat(40) };
  const panel = { version: 1, baseSha: candidate.baseSha, policySha256: null };
  const call = (command, input, expected = 0) => {
    writeFileSync(path, JSON.stringify(input));
    const { status, stdout, stderr } = spawnSync(process.execPath, [script, command, path], { encoding: 'utf8' });
    assert.equal(status, expected, stderr);
    return status === 0 ? JSON.parse(stdout) : undefined;
  };
  panel.lenses = JSON.parse(spawnSync(process.execPath, [script, 'policy', panel.baseSha, '--absent'],
    { encoding: 'utf8' }).stdout).lenses;
  const pin = { version: 1, requested: 3, aggregateLimit: 5, backend: 'subagent' };
  const allocation = { pin, items: ['one.g1', 'two.g1'], coordinatorSlots: 2 };
  const grants = call('grants', allocation);
  assert.deepEqual(grants, { 'one.g1': ['worker-1', 'worker-3'], 'two.g1': ['worker-2'] });
  call('grants', { ...allocation, pin: { ...pin, aggregateLimit: 3 } }, 1);
  call('grants', { ...allocation, pin: { ...pin, requested: undefined } }, 1);
  const attempt = { id: 'coordinator:review-1', ...allocation, item: 'one.g1' };
  const input = { panel, candidate, attempt, actor: 'maintainer' };
  const run = (command, states, receipts, expected) =>
    call(command, { ...input, ledger: states, receipts }, expected);
  const start = ({ subject, slot }, suffix) => ({ binding: subject.binding, slot, status: 'started',
    agentId: `agent-${suffix}`, readyId: `ready-${suffix}`, startId: `start-${suffix}` });
  const settle = (state) => ({ ...state, status: 'settled', source: `native-terminal:${state.agentId}` });
  const receipt = ({ subject }) => ({ version: 1, binding: subject.binding, lens: subject.lens.id, candidate,
    summary: 'Verified the exact candidate.' });

  const first = run('schedule', []);
  const [architecture, engineering] = first.reserve;
  call('dispatch', input, 1);
  assert.equal(call('schedule', { ...input, attempt: { ...attempt, item: 'two.g1' }, ledger: [] }).reserve.length, 1);
  assert.equal(first.eligible, false);
  const a = start(architecture, 'a'), e = start(engineering, 'e');
  const inFlight = run('schedule', [a, e]);
  assert.equal(inFlight.outstanding.length, 2);
  assert.deepEqual(inFlight.reserve, []);
  run('consolidate', [a, e], [], 1);
  run('schedule', [a, { ...e, agentId: a.agentId }], [], 1);
  run('schedule', [a, { ...e, slot: grants['two.g1'][0] }], [], 1);
  const [security] = run('schedule', [a, settle(e)], [receipt(engineering)]).reserve;
  const s = settle(start(security, 's'));
  const reversed = [s, settle(e), settle(a)];
  const reversedReceipts = [security, engineering, architecture].map(receipt);
  const joined = run('consolidate', reversed, reversedReceipts);
  assert.equal(run('consolidate', reversed, reversedReceipts.toReversed()).bodySha256, joined.bodySha256);
  const publication = { version: 1, candidate, actor: input.actor, state: 'COMMENTED', id: 9,
    bodySha256: joined.bodySha256, url: 'https://github.com/example/project/pull/7#pullrequestreview-9' };
  assert.equal(call('published', {
    ...input, ledger: reversed, receipts: reversedReceipts, publication,
  }).source, publication.url);
  call('published', { ...input, ledger: [s, settle(e), a], receipts: reversedReceipts, publication }, 1);
  run('consolidate', reversed, reversedReceipts.slice(1), 1);
  call('schedule', { ...input, attempt: { ...attempt, id: 'coordinator:review-2' }, ledger: reversed }, 1);
  call('consolidate', { ...input, attempt: { ...attempt, pin: { ...pin, requested: 2 } },
    ledger: reversed, receipts: reversedReceipts }, 1);
  for (const command of ['consolidate', 'published']) {
    await t.test(`${command} rejects exact receipts with the settlement ledger omitted`, () => {
      call(command, { ...input, receipts: reversedReceipts, publication }, 1);
      call(command, { ...input, attempt: attempt.id, receipts: reversedReceipts, publication }, 1);
    });
  }
});
