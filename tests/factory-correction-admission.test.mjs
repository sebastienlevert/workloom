import assert from 'node:assert/strict';
import test from 'node:test';
import { correctionAdmission, trackDeferredFinding } from '../skills/factory/scripts/correction-admission.mjs';

const first = { head: 'h1', base: 'base', policy: 'policy' };
const next = { ...first, head: 'h2' };
const finding = (id, severity, disposition = 'source', candidate = first) => ({
  id, invariant: id.split(':')[0], distinct: id, candidate,
  classification: { severity, disposition, location: 'entry.mjs:42', impact: 'Required transition fails',
    rationale: 'Verified against acceptance', untested: 'Other providers', correction: 'Gate the route',
    check: 'Run the valid and invalid entry points', needed: 'Live provider attestation' },
});

test('prioritizes a coherent critical group without losing distinct findings or turning P2 into a gate', () => {
  const findings = [finding('other:a', 'P1'), finding('critical:a', 'P1'), finding('critical:b', 'P0'),
    finding('improvement:a', 'P2'), finding('improvement:b', 'P2')];
  const result = correctionAdmission({ candidate: first, findings, remaining: 1 });
  assert.equal(result.action, 'repair');
  assert.deepEqual(result.groups.map(({ attempt }) => attempt.findingIds), [['critical:b', 'critical:a'], ['other:a']]);
  assert.deepEqual(result.deferred.map(({ id }) => id), ['improvement:a', 'improvement:b']);
  assert.equal(correctionAdmission({ candidate: first, findings: result.deferred, remaining: 0 }).action, 'pass');
});

test('unchanged cause, fixture evidence, missing provider, stale inputs and unknown effects cannot reopen a write', () => {
  const includeProgress = (candidate, input, proof = 'behavior') => ({
    ...finding('gate:behavior', 'P1', 'source', candidate),
    progress: { candidate, kind: 'causal', proof, input, observation: 'Observed route', check: 'Exercise route' },
  });
  const original = correctionAdmission({ candidate: first, findings: [includeProgress(first, 'route-state-a')], remaining: 2 });
  const attempt = original.groups[0].attempt;
  const decide = (item, remaining = 1, state = 'settled') => correctionAdmission({
    candidate: next, findings: [item], remaining, attempts: [{ ...attempt, state }],
  });
  assert.equal(decide(includeProgress(next, 'route-state-a')).action, 'hold');
  assert.equal(decide(includeProgress(next, 'route-state-b', 'fixture')).action, 'hold');
  assert.equal(decide(includeProgress(next, 'route-state-b', 'declaration')).action, 'hold');
  assert.equal(decide(includeProgress({ ...next, policy: 'changed' }, 'route-state-b')).action, 'refresh');
  assert.equal(decide(includeProgress(next, 'route-state-b'), 1, 'unknown').action, 'reconcile');
  assert.equal(decide(includeProgress(next, 'route-state-b'), 0).action, 'exhausted');
  assert.equal(decide(includeProgress(next, 'route-state-b')).action, 'repair');
  const external = decide(finding('gate:behavior', 'P1', 'external', next));
  assert.equal(external.action, 'hold');
  assert.match(external.reason, /Live provider attestation; owner: unknown/);
});

test('deferred P2 create is reconciled read-only after a lost response and deduplicated across candidates', async () => {
  const data = new Map();
  const journal = { read: (key) => data.get(key), claim: (key, value) => !data.has(key) && Boolean(data.set(key, value)) };
  const root = 'https://github.com/example/project';
  const urls = new Map();
  let creates = 0;
  const input = { root, journal, source: `${root}/pull/1#pullrequestreview-2`, finding: finding('quality:a', 'P2'),
    lookup: async ({ marker }) => urls.get(marker),
    create: async ({ marker }) => {
      urls.set(marker, `${root}/issues/${++creates}`);
      if (creates === 1) throw new Error('lost response');
    },
  };
  await assert.rejects(trackDeferredFinding(input), /lost response/);
  const recovered = await trackDeferredFinding({ ...input, finding: finding('quality:a', 'P2', 'source', next) });
  assert.equal(recovered.url, `${root}/issues/1`);
  assert.equal((await trackDeferredFinding({ ...input, finding: finding('quality:b', 'P2') })).url, `${root}/issues/2`);
  assert.equal(creates, 2);
});
