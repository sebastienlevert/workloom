import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { correctionAdmission, evidenceIdentity } from '../skills/factory/scripts/correction-admission.mjs';
import { focusedRepairReceipt } from '../com.github.copilot/extensions/factory-draft-runner/v2/corrections.mjs';

const script = fileURLToPath(new URL('../skills/factory/scripts/correction-admission.mjs', import.meta.url));
const packet = (findings, attempts = [], options = { remaining: 2 }) => {
  const { status, stdout, stderr } = spawnSync(process.execPath, [script], {
    input: JSON.stringify({ findings, attempts, options }), encoding: 'utf8',
  });
  assert.equal(status, 0, stderr);
  return JSON.parse(stdout);
};

const source = { kind: 'source', severity: 'P1', location: 'candidate.mjs:10', impact: 'Required check can be bypassed',
  untested: 'Other providers', evidenceKind: 'observed', source: 'guard-trace-1', observation: 'Published stale inputs',
  correction: 'Check live input', check: 'Run candidate guard with current and stale inputs' };
const finding = { id: 'guard', invariant: 'live-input', classification: source };
const candidate = { headSha: 'aaa', baseSha: 'bbb', inputs: 'policy-a' };

test('#140 Ship preflight holds on unchanged causes across drift, not on genuinely new evidence', () => {
  const options = { candidate, remaining: 2 };
  const start = packet([finding], [], options);
  assert.equal(start.action, 'repair');
  const attempts = [{ ...start.receipt, status: 'done' }];
  const candidate2 = { headSha: 'ccc', baseSha: 'ddd', inputs: 'policy-b' };
  const replay = { ...finding, id: 'new-name', text: 'New reviewer wording' };
  assert.equal(packet([replay], attempts, { candidate: candidate2, remaining: 1 }).action, 'stalled');
  const next = { ...replay, classification: { ...source, previous: evidenceIdentity(source),
    source: 'guard-trace-2', observation: 'Base swap produces a new mismatched policy input' } };
  assert.equal(packet([next], attempts, { candidate: candidate2, remaining: 1 }).action, 'repair');
  assert.equal(packet([next], attempts, { candidate: candidate2, remaining: 0 }).action, 'exhausted');
  assert.equal(packet([next], attempts.map((row) => ({ ...row, status: 'unknown' })), options).action, 'reconcile');
  assert.equal(correctionAdmission([{ ...finding, classificationRequired: true, candidate }], [],
    { candidate: candidate2 }).action, 'inspect');
});

test('#140 Ship preflight separates receipt, external hold, advice and grouped blockers', () => {
  const external = { ...finding, classification: { ...source, kind: 'external', evidenceKind: 'supported',
    missing: 'Provider attestation', reopen: 'Current live restrictions are attested' } };
  const hold = packet([external]);
  assert.equal(hold.action, 'hold');
  assert.equal(hold.missing[0].classification.owner, 'unknown');
  assert.equal(packet([{ ...external, classification: { ...external.classification, kind: 'receipt' } }]).action, 'refresh');
  const improvement = { ...finding, classification: { ...source, kind: 'improvement', severity: 'P2', findingKey: 'units' } };
  assert.equal(packet([improvement], [], { remaining: 0 }).action, 'none');
  assert.equal(packet([improvement], [{ status: 'unknown' }], { remaining: 0 }).action, 'reconcile');
  const critical = { ...finding, id: 'critical', classification: { ...source, severity: 'P0' } };
  const group = packet([finding, improvement, critical]).groups[0];
  assert.deepEqual(group.findings.map(({ id }) => id), ['critical', 'guard']);
});

test('#140 Ship can reassess once on candidate-bound live evidence from the named provider', () => {
  const classification = { ...source, kind: 'external', evidenceKind: 'supported', owner: 'Phase host',
    missing: 'Provider attestation', reopen: 'Current live restrictions are attested' };
  const external = { ...finding, classification };
  const newer = { ...classification, source: 'live-host-receipt-1', observation: 'Provider attests current effective restrictions',
    evidenceKind: 'live', previous: evidenceIdentity(classification) };
  const result = (receipt, options = {}) => packet([external], [], { candidate,
    refresh: { candidate, receipts: [{ id: external.id, classification: receipt }] }, ...options }).action;
  assert.equal(result(newer), 'reassess');
  assert.equal(result({ ...newer, evidenceKind: 'fixture' }), 'hold');
  assert.equal(result({ ...newer, owner: 'A different host' }), 'hold');
  assert.equal(result(newer, { used: [evidenceIdentity(newer)] }), 'hold');
  assert.equal(result(newer, { candidate: { ...candidate, inputs: 'policy-b' } }), 'hold');
});

test('#140 focused verification is bound to both exact candidate heads and distinct behavior outcomes', () => {
  const repair = { candidate, checks: ['guard'] };
  const focusedChecks = [{ finding: 'guard', entryPoint: 'candidate guard', command: 'test candidate guard',
    before: 'aaa', after: 'ccc', failure: 'Stale input passed', rejection: 'Stale input rejected', success: 'Current input passed' }];
  assert.ok(focusedRepairReceipt(repair, { done: true, focusedChecks }, 'ccc'));
  assert.equal(focusedRepairReceipt(repair, { done: true, focusedChecks }, 'moved'), null);
  assert.equal(focusedRepairReceipt(repair, { done: true, focusedChecks: [{ ...focusedChecks[0], rejection: '' }] }, 'ccc'), null);
  assert.equal(focusedRepairReceipt(repair, { done: true, summary: 'All tests passed' }, 'ccc'), null);
});
