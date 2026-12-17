import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { modelPanelGrants } from '../skills/factory/scripts/panel-scheduling.mjs';
import { consolidatePanel, lensFormatHold, modelPanelDispatch, panelBodyHold, panelFindingFeedback, panelIntakeVersion, reviewPanelAttempts, reviewPanelPolicy,
  verifyLens, verifyPanelPublication } from '../skills/factory/scripts/review-panel.mjs';

const script = fileURLToPath(new URL('../skills/factory/scripts/review-panel.mjs', import.meta.url));

test('exact finding evidence survives the concise target and remains bounded and attributable', () => {
  const candidate = { host: 'github.com', repository: 'example/project', pr: 7, head: 'b'.repeat(40), baseSha: 'a'.repeat(40) };
  const input = { candidate, panel: reviewPanelPolicy(candidate.baseSha, null), attempt: 'run:review' };
  const attempts = reviewPanelAttempts({ ...input, intakeVersion: 2 });
  const receipts = attempts.map(({ binding, lens }) => ({ version: 1, binding, lens: lens.id, candidate, summary: 'Checked.' }));
  const finding = { invariant: 'Scope is fixed', trigger: 'A stale result arrives', impact: 'Wrong result', correction: 'Check scope' };
  const source = ' https://github.com/example/project/blob/main/src/review.mjs#L25';
  const withFinding = (evidence) => ({ ...receipts[1], finding: { ...finding, evidence } });
  const consolidate = (evidence) => consolidatePanel(attempts, [receipts[0], withFinding(evidence), receipts[2]]);

  assert.equal(consolidate('src/review.mjs:25').body, [
    `Workloom review panel v1 on head ${candidate.head}, base ${candidate.baseSha}.`,
    '- **architecture** (required): Checked.', '- **engineering** (required): Checked.', '- **security** (required): Checked.', '',
    '- **Actionable** (engineering): Scope is fixed',
    '  - engineering: A stale result arrives; Wrong result. Correction: Check scope. Evidence: src/review.mjs:25.',
  ].join('\n'));
  for (const length of [160, 161, 185, 256]) {
    const evidence = 'Observed one stale result. '.padEnd(length - source.length) + source;
    const panel = consolidate(evidence);
    assert.equal(panel.findings[0].reports[0].finding.evidence, evidence);
    assert(panel.body.includes(`Evidence: ${evidence}.`));
  }
  for (const evidence of ['app/[id]/page.tsx:3', 'app/[...parts]/page.tsx:3', 'app/[[...parts]]/page.tsx:3',
    'src/npmConfig.ts:25', 'src/npm-config.ts:25', 'The npmVersion is stale.',
    'src/review.mjs:25:7', 'src/review.mjs:25: observed state', 'See (app/(shop)/[id]/page.tsx:3:7).',
    'See app/(shop)/[id]/page.tsx:3.', 'See (app/(shop)/[id]/page.tsx#L3).',
    'https://github.com/example/project/blob/main/app/%28shop%29/%5Bid%5D/page.tsx#L3',
    '[source](https://github.com/example/project/blob/main/app/%5Bid%5D/page.tsx#L3)']) {
    assert.equal(consolidate(evidence).findings[0].reports[0].finding.evidence, evidence);
  }
  const legacy = reviewPanelAttempts(input);
  const legacyReceipt = { ...receipts[1], binding: legacy[1].binding,
    summary: '[source](https://github.com/example/project/blob/main/src/review.mjs#L25)',
    finding: { ...finding, evidence: 'app/[id]/page.tsx:3' } };
  assert.equal(verifyLens(legacy[1], legacyReceipt), legacyReceipt);
  assert.throws(() => verifyLens(legacy[1], { ...legacyReceipt,
    finding: { ...finding, evidence: 'a'.repeat(161) } }), /A finding requires/);
  assert.throws(() => verifyLens(attempts[1], legacyReceipt), /Stale, foreign/);
  for (const [evidence, problem] of [[undefined, 'missing'], [' ', 'missing'], ['界'.repeat(257), 'over hard limit'],
    ['Observed at C:\\Users\\example\\private.txt', 'unsafe'], ['Observed at /home/example/private.txt', 'unsafe'],
    ['[source](https://example.com/private)', 'unsafe'], ['https://example@github.com/example/project/issues/7', 'unsafe'],
    ['![source](https://github.com/example/project/blob/main/src/review.mjs#L25)', 'unsafe'],
    ['https://github.com/example/project/blob/main/app/%2e%2e/page.tsx', 'unsafe'],
    ['https://github.com/example/project/issues/7?token=not-a-real-secret', 'unsafe'],
    ['Observed separated\u2028lines', 'unsafe'], ['credential: fixture-sentinel', 'unsafe'],
    ['A fixture includes npm_' + 'syntheticOnly'.repeat(3), 'unsafe'],
    ['A fixture includes "password": "not-a-secret"', 'unsafe'], ['An empty API key assignment: API key=', 'unsafe'],
    ...['GH_TOKEN', 'GITHUB_TOKEN', 'AZURE_CLIENT_SECRET', 'API_KEY_VALUE', 'accessToken', 'refreshToken',
      'clientSecret', 'apiKey', 'clientPassword', 'X-API-Key', 'client-secret', 'access-token']
      .map((key) => [`An empty assignment: ${key}=`, 'unsafe'])]) {
    assert.throws(() => consolidate(evidence), (error) =>
      lensFormatHold(error)?.startsWith(`Review lens engineering: evidence is ${problem}.`));
  }
  assert.throws(() => verifyLens(attempts[1], { ...withFinding('src/review.mjs:25'), finding: { ...finding, unknown: 'extra' } }),
    (error) => lensFormatHold(error)?.startsWith('Review lens engineering: finding is unsafe.'));
  for (const override of [{ binding: receipts[0].binding }, { lens: 'foreign' }, ...Object.entries({ host: 'example.net',
    head: 'c'.repeat(40), baseSha: 'd'.repeat(40) }).map(([key, value]) => ({ candidate: { ...candidate, [key]: value } }))]) {
    assert.throws(() => verifyLens(attempts[1], { ...withFinding(undefined), ...override }), (error) =>
      !lensFormatHold(error) && /Stale, foreign/.test(error.message));
  }
  const id = 'a'.repeat(64);
  const [reReview] = reviewPanelAttempts({ ...input, attempt: 'run:re-review',
    intakeVersion: 2, priorFindings: [{ id }] });
  const reply = { ...receipts[0], binding: reReview.binding, dispositions: [{ id, state: 'open' }] };
  assert.throws(() => verifyLens(reReview, reply), (error) =>
    lensFormatHold(error)?.startsWith('Review lens architecture: disposition evidence is missing.'));
  assert.throws(() => verifyLens(reReview, { ...reply, dispositions: [{ ...reply.dispositions[0], foreign: true }] }),
    /Invalid prior finding dispositions/);
});

test('fresh evidence-rich panel publishes one finding and preserves inspected scope and gaps', () => {
  const candidate = { repository: 'example/project', pr: 7, head: 'b'.repeat(40), baseSha: 'a'.repeat(40) };
  const policy = Buffer.from('```workloom-review-panel\n[{"id":"security","required":false}]\n```\n');
  const attempts = reviewPanelAttempts({ candidate, panel: reviewPanelPolicy(candidate.baseSha, policy),
    attempt: 'run:rich', intakeVersion: panelIntakeVersion });
  const example = { summary: 'Followed the timeout path.', verdict: 'clean',
    coverage: 'Traced src/review.mjs to its caller.', assessment: 'The caller still limits timeout retries.',
    checks: 'The timeout fixture passed. Load remains untested.' };
  const receipts = attempts.slice(0, 2).map(({ binding, lens }) => ({
    version: 1, binding, lens: lens.id, candidate, ...example,
  }));
  const clean = consolidatePanel(attempts, receipts);
  assert.match(clean.body, /Recommendation: no actionable findings[\s\S]*Traced src\/review.mjs to its caller[\s\S]*Load remains untested[\s\S]*security.*unavailable/);
  assert.throws(() => consolidatePanel(attempts, receipts.slice(0, 1)), /Missing required review lens evidence/);
  assert.throws(() => verifyLens(attempts[0], { ...receipts[0], verdict: 'insufficient_evidence' }), /verdict is insufficient/);
  for (const [field, value, problem] of [['coverage', 'x'.repeat(241), 'over hard limit'],
    ['checks', 'Observed at C:\\private\\secret.txt', 'unsafe'], ['assessment', '', 'missing']]) {
    assert.throws(() => verifyLens(attempts[0], { ...receipts[0], [field]: value }),
      (error) => lensFormatHold(error)?.includes(`${field} is ${problem}`) && !error.message.includes(value || '\0'));
  }
  const finding = { invariant: 'The caller caps retries', severity: 'P1', location: 'src/review.mjs:25',
    trigger: 'The fallback times out', impact: 'Retry never terminates', correction: 'Apply the existing retry limit' };
  const reports = receipts.map((receipt, i) => ({ ...receipt, verdict: 'changes_requested',
    finding: { ...finding, evidence: i ? 'The timeout fixture fails.' : 'The fallback skips the counter.' } }));
  const panel = consolidatePanel(attempts, reports);
  assert.match(panel.body, /Recommendation: changes recommended[\s\S]*P1 Actionable.*architecture, engineering[\s\S]*src\/review.mjs:25[\s\S]*fallback skips the counter.*timeout fixture fails/);
  assert.equal(panel.body.split('Trigger: The fallback times out').length, 2);
  assert.equal(consolidatePanel(attempts, reports.toReversed()).bodySha256, panel.bodySha256);
  const publication = { version: 1, candidate, actor: 'maintainer', state: 'COMMENTED', id: 9,
    bodySha256: panel.bodySha256, url: 'https://github.com/example/project/pull/7#pullrequestreview-9' };
  assert.equal(verifyPanelPublication(panel, publication, 'maintainer'), publication.url);
  assert.throws(() => verifyPanelPublication(panel, { ...publication, bodySha256: clean.bodySha256 }, 'maintainer'), /foreign/);
});

test('rich panel consolidates replacement evidence and rejects conflicting public IDs', () => {
  const candidate = { repository: 'example/project', pr: 7, head: 'b'.repeat(40), baseSha: 'a'.repeat(40) };
  const input = { candidate, panel: reviewPanelPolicy(candidate.baseSha, null), intakeVersion: panelIntakeVersion };
  const first = reviewPanelAttempts({ ...input, attempt: 'run:initial' });
  const finding = { invariant: 'The caller caps retries', severity: 'P1', trigger: 'The fallback times out',
    impact: 'Retry never terminates', correction: 'Apply the existing retry limit', evidence: 'The fallback skips the counter.' };
  const second = { ...finding, trigger: 'The fallback returns an error' };
  const receipt = ({ binding, lens }, report) => ({
    version: 1, binding, lens: lens.id, candidate, summary: 'Followed the timeout path.',
    verdict: report ? 'changes_requested' : 'clean', coverage: 'Traced the caller and fallback.',
    assessment: 'Checked the retry counter.', checks: 'Examined the fixture.', ...(report && { finding: report }),
  });
  const ids = [...consolidatePanel(first, first.map((attempt, i) => receipt(attempt, [finding, second][i]))).body
    .matchAll(/\*\*([a-f0-9]{64}) —/g)].map(([, id]) => id);
  const attempts = reviewPanelAttempts({ ...input, attempt: 'run:replacement', priorFindings: ids.map((id) => ({ id })) });
  const refined = { ...finding, trigger: 'The repeated fallback times out' };
  const reports = attempts.map((attempt, i) => receipt(attempt, i === 2 ? undefined
    : { ...refined, evidence: i ? 'The fixture never returns.' : refined.evidence }));
  const replacement = (index, id, finding = reports[index].finding) => ({
    ...reports[index], finding, replacesFindingId: id, dispositions: [{ id, state: 'open', evidence: 'Counter is still skipped.' }],
  });
  const panel = consolidatePanel(attempts, [reports[0], replacement(1, ids[0]), reports[2]]);
  assert.deepEqual(panel.findings.map(({ id }) => id), [ids[0]]);
  assert.deepEqual([...panel.body.matchAll(/\*\*([a-f0-9]{64}) —/g)].map(([, id]) => id), [ids[0]]);
  assert.match(panel.body, /architecture, engineering.*fallback skips the counter.*fixture never returns/);
  const followup = reviewPanelAttempts({ ...input, attempt: 'run:followup',
    priorFindings: [{ id: ids[0], ...panelFindingFeedback(reports[0].finding) }] });
  assert.deepEqual(consolidatePanel(followup, followup.map((attempt, i) => receipt(attempt, i ? undefined : reports[1].finding)))
    .findings.map(({ id }) => id), [ids[0]]);
  for (const pair of [
    [replacement(0, ids[0]), replacement(1, ids[1])],
    [replacement(0, ids[0]), replacement(1, ids[0], second)],
    [receipt(attempts[0], finding), replacement(1, ids[0])],
  ]) assert.throws(() => consolidatePanel(attempts, [...pair, reports[2]]), /conflicting finding identities/i);
  const advisoryPolicy = reviewPanelPolicy(candidate.baseSha, Buffer.from('```workloom-review-panel\n[{"id":"security","required":false}]\n```'));
  const advisoryAttempts = reviewPanelAttempts({ ...input, panel: advisoryPolicy, attempt: 'run:advisory',
    priorFindings: [{ id: ids[0] }] });
  const advisoryReports = [reports[0], replacement(1, ids[0]), receipt(advisoryAttempts[2], finding)]
    .map((report, i) => ({ ...report, binding: advisoryAttempts[i].binding }));
  const [actionable, advisory] = consolidatePanel(advisoryAttempts, advisoryReports).findings;
  assert.equal(actionable.id, ids[0]);
  assert.equal(advisory.actionable, false);
  assert.notEqual(advisory.id, actionable.id);
});

test('consolidation holds when individually safe findings exceed the aggregate UTF-8 budget', () => {
  const candidate = { repository: 'example/project', pr: 7, head: 'b'.repeat(40), baseSha: 'a'.repeat(40) };
  const overrides = ['operations', 'support', 'compatibility'].map((id) => ({ id, scope: 'Check behavior.' }));
  const source = Buffer.from(`\x60\x60\x60workloom-review-panel\n${JSON.stringify(overrides)}\n\x60\x60\x60\n`);
  const panel = reviewPanelPolicy(candidate.baseSha, source);
  const allocation = { id: 'legacy-batch', pin: { version: 1, requested: 1, aggregateLimit: 2, backend: 'subagent' },
    slots: ['feature-1'], coordinatorSlots: 1 };
  const grant = { allocationFingerprint: modelPanelGrants(allocation).fingerprint, slot: 'feature-1', generation: 1 };
  const input = { candidate, panel, attempt: { id: 'run:review', allocation, grant } };
  const attempts = reviewPanelAttempts({ ...input, intakeVersion: panelIntakeVersion });
  const legacy = reviewPanelAttempts(input);
  const receipts = (subjects, char) => subjects.map(({ binding, lens, intakeVersion }) => ({
    version: 1, binding, lens: lens.id, candidate,
    ...(intakeVersion === panelIntakeVersion && { verdict: 'changes_requested', coverage: char.repeat(240),
      assessment: char.repeat(240), checks: char.repeat(180) }),
    summary: char.repeat(450), finding: { invariant: lens.id, trigger: char.repeat(160), impact: char.repeat(160),
      correction: char.repeat(160), evidence: 'src/review.mjs:25', ...(intakeVersion === panelIntakeVersion && { severity: 'P1' }) } }));
  const ledger = (subjects) => subjects.map(({ binding, lens: { id } }) => ({ binding, slot: 'worker-1', status: 'settled',
    agentId: `agent-${id}`, readyId: `ready-${id}`, startId: `start-${id}`, source: `settled-${id}` }));
  assert.equal(consolidatePanel(attempts, receipts(attempts, 'a'), ledger(attempts)).findings.length, 6);
  assert.throws(() => consolidatePanel(attempts, receipts(attempts, '界'), ledger(attempts)), { message: panelBodyHold });
  const historical = consolidatePanel(legacy, receipts(legacy, '界'), ledger(legacy));
  assert(Buffer.byteLength(historical.body) > 12000);
  const publication = { version: 1, candidate, actor: 'maintainer', state: 'COMMENTED', id: 9,
    bodySha256: historical.bodySha256, url: 'https://github.com/example/project/pull/7#pullrequestreview-9' };
  assert.equal(verifyPanelPublication(historical, publication, 'maintainer'), publication.url);
});

test('model coordinator reuses only a settled feature slot without changing its capacity pin', () => {
  const candidate = { repository: 'example/project', pr: 7, head: 'b'.repeat(40), baseSha: 'a'.repeat(40) };
  const panel = reviewPanelPolicy(candidate.baseSha, null);
  for (const slots of [['feature-1'], ['feature-1', 'feature-2']]) {
    const allocation = { id: 'batch-a', pin: { version: 1, requested: 3,
      aggregateLimit: slots.length === 1 ? 2 : 5, backend: 'subagent' }, slots, coordinatorSlots: slots.length };
    const { fingerprint } = modelPanelGrants(allocation);
    const first = { allocationFingerprint: fingerprint, slot: slots[0], generation: 1 };
    const subjects = (grant, owner = allocation) =>
      reviewPanelAttempts({ candidate, panel, attempt: { id: 'coordinator:review-1', allocation: owner, grant } });
    const schedule = (grant, ledger = [], owner) => modelPanelDispatch(subjects(grant, owner), ledger);
    const workerSlots = (result) => result.reserve.map(({ slot }) => slot);
    const old = schedule(first);
    const peerSlots = slots.length === 2 ? workerSlots(schedule({ ...first, slot: slots[1] })) : [];
    assert.equal(old.reserve.length + peerSlots.length + slots.length, allocation.pin.aggregateLimit);
    assert.equal(new Set([...workerSlots(old), ...peerSlots]).size, old.reserve.length + peerSlots.length);

    const next = { ...first, generation: 2 };
    assert.throws(() => schedule(next), /prior grant/i);
    for (const status of ['live', 'unknown']) {
      assert.throws(() => schedule({ ...next, prior: { ...first, status, source: 'native-observation' } }), /prior grant/i);
    }
    const prior = { ...first, status: 'settled', source: 'native-terminal:g1' };
    assert.throws(() => schedule({ ...next, prior: { ...prior, source: '' } }), /prior grant/i);
    assert.throws(() => schedule({ ...next, prior: { ...prior, slot: 'foreign' } }), /prior grant/i);
    assert.throws(() => schedule({ ...next, prior: { ...prior, generation: 2 } }), /prior grant/i);
    const foreign = modelPanelGrants({ ...allocation, id: 'batch-b' }).fingerprint;
    assert.throws(() => schedule({ ...next, prior: { ...prior, allocationFingerprint: foreign } }), /prior grant/i);
    const refilled = { ...next, prior };
    const fresh = schedule(refilled);
    assert.deepEqual(workerSlots(fresh), workerSlots(old));
    assert.equal(fresh.aggregateLimit, old.aggregateLimit);
    assert.throws(() => schedule(refilled, [], { ...allocation,
      pin: { ...allocation.pin, aggregateLimit: allocation.pin.aggregateLimit + 1 } }), /allocation/i);
    const stale = { binding: old.reserve[0].subject.binding, slot: old.reserve[0].slot, status: 'reserved' };
    assert.throws(() => schedule(refilled, [stale]), /foreign/i);
  }
});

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
  const allocation = { id: 'batch-a', pin, slots: ['feature-1', 'feature-2'], coordinatorSlots: 2 };
  const { fingerprint, slots: grants } = call('grants', allocation);
  assert.deepEqual(grants, { 'feature-1': ['worker-1', 'worker-3'], 'feature-2': ['worker-2'] });
  call('grants', { ...allocation, pin: { ...pin, aggregateLimit: 3 } }, 1);
  call('grants', { ...allocation, pin: { ...pin, requested: undefined } }, 1);
  const grant = { allocationFingerprint: fingerprint, slot: 'feature-1', generation: 1 };
  const attempt = { id: 'coordinator:review-1', allocation, grant };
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
  assert.equal(call('schedule', { ...input, attempt: { ...attempt, grant: { ...grant, slot: 'feature-2' } },
    ledger: [] }).reserve.length, 1);
  assert.equal(first.eligible, false);
  const a = start(architecture, 'a'), e = start(engineering, 'e');
  const inFlight = run('schedule', [a, e]);
  assert.equal(inFlight.outstanding.length, 2);
  assert.deepEqual(inFlight.reserve, []);
  run('consolidate', [a, e], [], 1);
  run('schedule', [a, { ...e, agentId: a.agentId }], [], 1);
  run('schedule', [a, { ...e, slot: grants['feature-2'][0] }], [], 1);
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
  call('consolidate', { ...input, attempt: { ...attempt, allocation: { ...allocation, pin: { ...pin, requested: 2 } } },
    ledger: reversed, receipts: reversedReceipts }, 1);
  for (const command of ['consolidate', 'published']) {
    await t.test(`${command} rejects exact receipts with the settlement ledger omitted`, () => {
      call(command, { ...input, receipts: reversedReceipts, publication }, 1);
      call(command, { ...input, attempt: attempt.id, receipts: reversedReceipts, publication }, 1);
    });
  }
});
