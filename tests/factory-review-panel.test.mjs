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
