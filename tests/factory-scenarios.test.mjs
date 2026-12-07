import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadScenarios, runScenario } from './helpers/factory-scenarios.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const cli = new URL('../scripts/factory-scenarios.mjs', import.meta.url);
const driver = new URL('./helpers/factory-scenarios.mjs', import.meta.url);
const node = (args) => spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8', timeout: 30000 });
const example = (name = 'clean-draft') => loadScenarios().get(name);

test('the named CLI prints a deterministic replay of the same reserved write', () => {
  const args = [fileURLToPath(cli), 'interrupted-write'];
  const first = node(args);
  const replay = node(args);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(replay.status, 0, replay.stderr);
  assert.equal(first.stdout, replay.stdout);
  assert.match(first.stdout, /implement H1 draft-create \[native-run:implement execute\]/);
  assert.match(first.stdout, /implement@reconcile H1 - \[native-run:implement reconcile\]/);
  assert.match(first.stdout, /simulated effects: .*draft-create=1.*review-comment=1/);
  assert.equal(node([fileURLToPath(cli), '../clean-draft']).status, 1);
});

test('the CLI rejects a missing corrected-head lens expectation and shows the first difference', () => {
  const result = node(['--input-type=module', '-e', `
    import { runScenarioCli } from ${JSON.stringify(cli.href)};
    import { loadScenarios } from ${JSON.stringify(driver.href)};
    const catalog = loadScenarios();
    const trace = catalog.get('multiple-repairs').expect.trace;
    trace.splice(trace.findIndex((row) => row.startsWith('re-review-2:lens:security ')), 1);
    process.exitCode = await runScenarioCli(['multiple-repairs'], () => catalog);
  `]);
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /multiple-repairs: Trace differs at dispatch \d+/);
  assert.match(result.stderr, /expected publish-re-review-2 H2 review-comment; actual re-review-2:lens:security H2 -/);
  assert.match(result.stderr, /unused expected tail/);
});

test('unused responses and interruption events cannot masquerade as a passing scenario', async () => {
  const unusedResponse = example();
  unusedResponse.responses.push(['proof-2']);
  await assert.rejects(runScenario(unusedResponse), /Unused responses after assess H1 -: proof-2/);
  const unusedEvent = example();
  unusedEvent.events.push({ after: 'correct', action: 'lose-reply-and-restart' });
  await assert.rejects(runScenario(unusedEvent), /Unused interruption after assess H1 -: correct/);
});

test('dispatch and resume caps stop even when fixture responses and journal entries remain', async () => {
  const dispatch = example();
  dispatch.limits.dispatches = 6;
  await assert.rejects(runScenario(dispatch), /Dispatch limit 6 exceeded at native-run:review:lens:security/);
  const resume = example('interrupted-write');
  resume.limits.resumes = 0;
  await assert.rejects(runScenario(resume), /Resume limit 0 exceeded after native-run:implement/);
});
