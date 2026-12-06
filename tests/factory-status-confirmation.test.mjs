import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { acknowledgeFactoryStatus, confirmFactoryStatus, prepareFactoryStatus }
  from '../skills/factory/scripts/status-confirmation.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const binding = { batchId: 'batch', parentSessionId: 'parent', parentGeneration: 'epoch',
  itemOrdinal: 3, slotId: 'slot', executorGeneration: 1, tabId: 'child-tab',
  sessionId: 'child-session', processInstanceId: 'child-process', ownerGeneration: 22 };
const status = () => ({ version: 1, id: 'status-1', sequence: 1, binding,
  phase: 'implementation', kind: 'blocked', maximum: 15, consumed: 6,
  prNumber: 790, head: 'a'.repeat(40), summary: 'Awaiting original parent reconciliation.' });
const parent = () => ({ revision: 0, binding, maximum: 15, consumed: 6,
  prNumber: 790, head: 'a'.repeat(40) });
const capture = (value) => ({ items: [{
  metadata: { tabId: binding.tabId, sessionId: binding.sessionId },
  nativeProcess: { processInstanceId: binding.processInstanceId, ownerGeneration: binding.ownerGeneration },
  reportStale: false, reportConversationMismatch: false, reportProcessMismatch: false,
  report: { tabId: binding.tabId, sessionId: binding.sessionId,
    processInstanceId: binding.processInstanceId, operationId: value.id,
    summary: prepareFactoryStatus(value).reportSummary,
    taskState: value.kind === 'terminal' ? 'completed'
      : ['blocked', 'context-needed'].includes(value.kind) ? 'blocked' : 'working',
    artifacts: [], artifactsComplete: true },
}] });

test('status normalization preserves event identity and canonical fingerprints without authority fields', () => {
  const value = status(), prepared = prepareFactoryStatus(value);
  const reordered = { ...value, binding: Object.fromEntries(Object.entries(binding).reverse()) };
  assert.equal(prepareFactoryStatus(reordered).fingerprint, prepared.fingerprint);
  assert(prepared.reportSummary.length < 2048);
  assert.throws(() => prepareFactoryStatus({ ...value, approval: true }), /unknown fields/);
  assert.throws(() => prepareFactoryStatus({ ...value, consumed: undefined }), /paired status budget/);
});

test('readiness capture is a working report rather than a false terminal completion', () => {
  const value = { ...status(), kind: 'ready', phase: 'coordinator', maximum: 10, consumed: 0,
    prNumber: null, head: null };
  const record = { ...parent(), maximum: 10, consumed: 0, prNumber: null, head: null };
  assert.equal(acknowledgeFactoryStatus(value, record, capture(value)).action, 'acknowledge');
  const wrong = capture(value);
  wrong.items[0].report.taskState = 'completed';
  assert.equal(acknowledgeFactoryStatus(value, record, wrong).action, 'pending-capture');
});

test('missing, stale, unavailable or mismatched native capture cannot become confirmation', () => {
  const value = status();
  assert.equal(acknowledgeFactoryStatus(value, parent(), null).action, 'pending-capture');
  for (const edit of [
    (item) => { item.metadata.tabId = 'foreign'; },
    (item) => { item.nativeProcess.ownerGeneration += 1; },
    (item) => { item.report.operationId = 'another-event'; },
    (item) => { item.report.tabId = 'foreign'; },
    (item) => { item.report.summary = 'uncorrelated report'; },
    (item) => { item.reportStale = true; },
    (item) => { delete item.reportProcessMismatch; },
  ]) {
    const observation = capture(value);
    edit(observation.items[0]);
    assert.equal(acknowledgeFactoryStatus(value, parent(), observation).action, 'pending-capture');
  }
});

test('the observed parent5/0/null versus child15/6/PR mismatch is received but never self-applied', () => {
  const value = status(), original = { ...parent(), maximum: 5, consumed: 0, prNumber: null, head: null };
  const result = acknowledgeFactoryStatus(value, original, capture(value));
  assert.equal(result.action, 'reconcile');
  assert.equal(result.acknowledgement.stage, 'received');
  assert.deepEqual(result.missing, ['maximum', 'consumed', 'candidate']);
  assert.equal(result.parentUpdate.maximum, 5);
  assert.equal(result.parentUpdate.consumed, 0);
  assert.equal(result.parentUpdate.prNumber, null);
  assert.equal(confirmFactoryStatus(value, result.parentUpdate).action, 'waiting');
  assert.equal(original.revision, 0);
});

test('only the independently reconciled, persisted parent record confirms application', () => {
  const value = status();
  const held = acknowledgeFactoryStatus(value,
    { ...parent(), maximum: 5, consumed: 0, prNumber: null, head: null }, capture(value)).parentUpdate;
  const reconciled = { ...held, revision: held.revision + 1,
    maximum: 15, consumed: 6, prNumber: 790, head: 'a'.repeat(40) };
  const applied = acknowledgeFactoryStatus(value, reconciled, capture(value));
  assert.equal(applied.action, 'acknowledge');
  assert.equal(applied.acknowledgement.stage, 'applied');
  assert.equal(confirmFactoryStatus(value, reconciled).action, 'waiting');
  assert.equal(confirmFactoryStatus(value, applied.parentUpdate).action, 'confirmed');
  const reordered = structuredClone(applied.parentUpdate);
  reordered.statusAck.binding = Object.fromEntries(Object.entries(reordered.statusAck.binding).reverse());
  assert.equal(confirmFactoryStatus(value, reordered).action, 'confirmed');
  assert.equal(confirmFactoryStatus(value, { ...parent(), queuedAck: applied.acknowledgement }).action, 'waiting');
});

test('duplicate, stale and conflicting events reuse receipts without another record/turn', () => {
  const value = status(), acknowledged = acknowledgeFactoryStatus(value, parent(), capture(value)).parentUpdate;
  const repeated = acknowledgeFactoryStatus(value, acknowledged, capture(value));
  assert.equal(repeated.action, 'reuse');
  assert.equal(repeated.parentUpdate, undefined);
  assert.equal(acknowledgeFactoryStatus({ ...value, summary: 'changed same event' },
    acknowledged, capture(value)).action, 'ignore');
  assert.equal(acknowledgeFactoryStatus({ ...value, sequence: 2 },
    acknowledged, capture(value)).action, 'ignore');
  const newer = { ...value, id: 'status-2', sequence: 2 };
  const later = acknowledgeFactoryStatus(newer, acknowledged, capture(newer)).parentUpdate;
  assert.equal(acknowledgeFactoryStatus(value, later, capture(value)).action, 'ignore');
});

test('tampered, unpersisted, foreign or authority-changing acknowledgements are rejected', () => {
  const value = status(), applied = acknowledgeFactoryStatus(value, parent(), capture(value)).parentUpdate;
  for (const edit of [
    (record) => { record.revision = 0; },
    (record) => { record.statusAck.recordRevision = 0; },
    (record) => { record.statusAck.fingerprint = 'b'.repeat(64); },
    (record) => { record.statusAck.binding.parentSessionId = 'foreign'; },
    (record) => { record.head = 'b'.repeat(40); },
  ]) {
    const changed = structuredClone(applied);
    edit(changed);
    assert.equal(confirmFactoryStatus(value, changed).action, 'ignore');
  }
  const larger = { ...value, id: 'status-2', sequence: 2, maximum: 17 };
  assert.equal(acknowledgeFactoryStatus(larger, applied, capture(larger)).action, 'reconcile');
  const terminal = { ...value, kind: 'terminal' };
  const incomplete = capture(terminal);
  incomplete.items[0].report.artifactsComplete = false;
  assert.equal(acknowledgeFactoryStatus(terminal, parent(), incomplete).action, 'pending-capture');
});

test('real CLI prepare/acknowledge/confirm lifecycle is bounded and executes no delivery writes', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'workloom-status-confirmation-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'input.json');
  const script = join(root, 'skills', 'factory', 'scripts', 'status-confirmation.mjs');
  const run = (operation, input) => {
    writeFileSync(path, JSON.stringify(input));
    return spawnSync(process.execPath, [script, operation, path], { encoding: 'utf8' });
  };
  const value = status();
  assert.equal(run('prepare', value).status, 0);
  const ack = run('acknowledge', { status: value, parent: parent(), observation: capture(value) });
  assert.equal(ack.status, 0, ack.stderr);
  const confirmed = run('confirm', { status: value, parent: JSON.parse(ack.stdout).parentUpdate });
  assert.equal(confirmed.status, 0, confirmed.stderr);
  assert.equal(JSON.parse(confirmed.stdout).action, 'confirmed');
  const malformed = run('acknowledge', { status: value, parent: {} });
  assert.equal(malformed.status, 1);
  assert.equal(JSON.parse(malformed.stderr).action, 'blocked');
});

test('contracts keep confirmation distinct from permission and avoid acknowledgement worker loops', () => {
  const read = (path) => readFileSync(join(root, path), 'utf8');
  const contract = read('skills/factory/references/status-contract.md');
  assert.match(contract, /Captured:[\s\S]*Received:[\s\S]*Applied:/);
  assert.match(contract, /unavailable telemetry alone does not interrupt/);
  assert.match(contract, /Never accept a larger[\s\S]*maximum just because the child reported one/);
  assert.match(contract, /Read back its revision\/acknowledgement before saying the\s+status is confirmed/);
  assert.match(contract, /Do not send an ACK prompt for every[\s\S]*heartbeat/);
  assert.match(read('skills/factory/SKILL.md'), /captured[\s\S]*received[\s\S]*applied/);
  assert.match(read('skills/factory/references/phase-contract.md'), /no acknowledgement agent or scheduler is added/);
});
