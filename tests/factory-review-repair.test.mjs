import assert from 'node:assert/strict';
import test from 'node:test';
import { correctionAdmission, trackDeferredIssues } from '../skills/factory/scripts/correction-evidence.mjs';
import { evaluateFactoryProcess } from '../skills/factory/scripts/process-gates.mjs';
import { readFactoryConfig } from '../skills/factory/scripts/phase-config.mjs';
import { bindDeferredIssueOwner } from '../skills/issue/scripts/deferred-review-issue.mjs';
import { createReality } from '../com.github.copilot/extensions/factory-draft-runner/v2/reality.mjs';
import { assessment, outside, improvement } from './helpers/review-repair-fixture.mjs';

const first = '1'.repeat(64), second = '2'.repeat(64);
const finding = (row, candidate = first, required = row.severity !== 'P2') => ({ text: row.findingKey, candidate, required, assessment: row });
const facts = (findings, attempts = [], candidate = first, consumed = attempts.length) => ({
  stage: 'correction', planFingerprint: first, plannerId: 'planner', riskSignals: [],
  budget: { maximum: 4, consumed },
  invariants: [...new Set(findings.map(({ assessment }) => assessment.invariant))].map((id) =>
    ({ id, corrections: attempts.filter(({ invariant }) => invariant === id).length, unresolved: true })),
  findingEvidence: { version: 1, findings, attempts, candidate },
});

test('#140 model-coordinated gate groups mixed findings before Address and preserves original replan limits', () => {
  const config = readFactoryConfig();
  const rows = [
    finding(improvement),
    finding(assessment({ findingKey: 'same-invariant-side-effect' })),
    finding(assessment({ severity: 'P0' })),
    finding({ ...outside, invariant: 'live-capability' }),
  ];
  const cold = evaluateFactoryProcess(config, facts(rows));
  assert.equal(cold.action, 'proceed');
  assert.equal(cold.independentlyVerified, false);
  const [group] = cold.correction.repairs;
  assert.equal(cold.correction.repairs.length, 1);
  assert.deepEqual(group.findings.map(({ assessment: row }) => row.severity), ['P0', 'P1']);
  assert.equal(cold.correction.deferred.length, 1);
  assert.equal(cold.correction.holds[0].finding.assessment.invariant, 'live-capability');

  const attempts = [{ invariant: group.invariant, evidence: group.evidence, candidate: first, state: 'settled' }];
  const old = finding(assessment({ evidence: { ...assessment().evidence, source: 'Same evidence rephrased' } }), second);
  const replan = { ...facts([old], attempts, second), planFingerprint: second };
  const repeat = evaluateFactoryProcess(config, replan);
  assert.equal(repeat.action, 'blocked');
  assert.match(repeat.reason, /no materially new causal evidence/);
  const fresh = finding(assessment({ evidence: { ...assessment().evidence, version: 'b'.repeat(64) } }), second);
  const reopened = evaluateFactoryProcess(config, facts([fresh], attempts, second));
  assert.equal(reopened.action, 'proceed');
  attempts.push({ invariant: group.invariant, evidence: ['c'.repeat(64)], candidate: first, state: 'settled' });
  assert.equal(evaluateFactoryProcess(config, facts([fresh], attempts, second)).action, 'replan');
  const exhausted = evaluateFactoryProcess(config, facts([fresh, finding(improvement, second)], attempts, second, 4));
  assert.equal(exhausted.action, 'stop');
  assert.equal(exhausted.correction.deferred.length, 1);
  assert.equal(evaluateFactoryProcess(config, facts([fresh], [{ ...attempts[0], state: 'unknown' }], second)).action, 'blocked');
  assert.equal(evaluateFactoryProcess(config, facts([old], [], first)).correction.holds[0].disposition, 'receipt');
});

test('#140 missing native attestation, a fixture and advisory cannot admit a correction', () => {
  const weak = assessment({ evidence: { ...assessment().evidence, kind: 'fixture' } });
  const result = correctionAdmission([finding(outside), finding(weak), finding(improvement)]);
  assert.deepEqual(result.repairs, []);
  assert.match(result.holds[0].reason, /Owner\/provider: unknown.*read-only/);
  assert.equal(result.holds[1].disposition, 'inspection');
  assert.equal(result.deferred.length, 1);
});

test('#140 native prerequisite reads require a named provider and a settled result on the exact head', async () => {
  const binding = { name: 'Attestation', appId: 77, headSha: first };
  const verified = { name: binding.name, app: { id: binding.appId }, head_sha: first, status: 'completed', conclusion: 'success' };
  let runs;
  const reality = createReality({ repository: 'octo/demo', exec: async (command, args) => {
    assert.equal(command, 'gh');
    assert.ok(args.includes('--paginate'));
    assert.ok(args.includes('GET'));
    assert.ok(args.includes(`repos/octo/demo/commits/${first}/check-runs?check_name=Attestation&filter=latest&per_page=100`));
    return { stdout: JSON.stringify([{ check_runs: runs }]) };
  } });
  for (runs of [[{ ...verified, app: { id: 66 } }], [{ ...verified, head_sha: second }],
    [{ ...verified, status: 'in_progress' }], [verified, verified]]) {
    assert.equal(await reality.readReviewPrerequisite(binding), null);
  }
  runs = [verified];
  assert.deepEqual(await reality.readReviewPrerequisite(binding), { ...binding, conclusion: 'success' });
});

test('#140 Issue owner reconciles an uncertain P2 write and reuses each distinct issue', async () => {
  const scope = { repository: 'octo/demo', actor: 'alice' };
  const reviewUrl = 'https://github.com/octo/demo/pull/1#pullrequestreview-19';
  const issues = [], writes = [], journal = new Map();
  const owner = bindDeferredIssueOwner(async (path, { method, body }) => {
    if (path === 'user') return { login: 'alice' };
    if (path === 'repos/octo/demo') return { full_name: 'octo/demo', has_issues: true, permissions: { push: true } };
    if (path.endsWith('pulls/1/reviews/19')) return { html_url: reviewUrl, commit_id: first, user: { login: 'alice' } };
    if (path.includes('?state=all')) return issues;
    if (method === 'POST') {
      writes.push(body);
      const number = issues.length + 1;
      const row = { ...body, number, html_url: `https://github.com/octo/demo/issues/${number}` };
      issues.push(row);
      if (number === 1) throw new Error('Issue response interrupted.');
      return row;
    }
    return issues.find(({ number }) => path.endsWith(`/issues/${number}`));
  });
  const track = (rows) => trackDeferredIssues({
    findings: rows, scope, reviewUrl, headSha: first, owner,
    read: (id) => journal.get(id),
    claim(id, receipt) { if (journal.has(id)) return false; journal.set(id, receipt); return true; },
  });
  const rows = [finding(improvement), finding({ ...improvement, findingKey: 'another-reporting-gap' })];
  const result = await track(rows);
  assert.match(result[0].gap, /interrupted/);
  assert.equal(result[1].url, 'https://github.com/octo/demo/issues/2');
  assert.deepEqual((await track(rows.map((row) => ({ ...row, candidate: second })))).map(({ url }) => url),
    ['https://github.com/octo/demo/issues/1', 'https://github.com/octo/demo/issues/2']);
  assert.equal(writes.length, 2);
  assert.match(writes[0].body, /Rationale|Severity rationale/);
  assert.ok(writes[0].body.includes(reviewUrl));
});
