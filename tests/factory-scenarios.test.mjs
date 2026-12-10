import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadScenario, runScenario, scenarioNames } from './helpers/factory-scenario.mjs';

test('all catalog scenarios match the real runner, including an isolated replay', async () => {
  for (const name of scenarioNames()) await runScenario(name, loadScenario(name));
  const name = 'interrupted-write';
  const fixture = loadScenario(name);
  const first = await runScenario(name, fixture);
  assert.deepEqual(await runScenario(name, fixture), first);
});

test('reports the first unexpected attempt or write even when the terminal expectation is unchanged', async () => {
  const name = 'clean-draft';
  const wrongAttempt = loadScenario(name);
  wrongAttempt.outcomes[4][0] = 'review-2';
  await assert.rejects(runScenario(name, wrongAttempt),
    /clean-draft: response #5: expected review-2; actual native-run:review:execute\nReplay:/);

  const wrongOrder = loadScenario(name);
  [wrongOrder.expected.trace[3], wrongOrder.expected.trace[5]] =
    [wrongOrder.expected.trace[5], wrongOrder.expected.trace[3]];
  await assert.rejects(runScenario(name, wrongOrder),
    /clean-draft: trace #4: expected write native-run:implement draft-pr .*; actual write native-run:plan plan-comment .*\nReplay:/);

  const lostReply = loadScenario('lost-implement-reply');
  lostReply.expected.trace[6] = 'resume native-run:implement';
  await assert.rejects(runScenario('lost-implement-reply', lostReply),
    /lost-implement-reply: trace #7: expected resume native-run:implement; actual lost-reply native-run:implement\nReplay:/);
});

test('rejects unused outcomes, ambiguous slots and unbounded limits', async () => {
  const name = 'clean-draft';
  const extra = loadScenario(name);
  extra.outcomes.push(['assess-2', 'pass']);
  await assert.rejects(runScenario(name, extra), /unused response after native-run:assess:execute: expected assess-2; actual <end>/);

  const duplicate = loadScenario(name);
  duplicate.outcomes.push(['assess', 'pass']);
  await assert.rejects(runScenario(name, duplicate), /Invalid or duplicate outcome selector: "assess"/);

  const unlimited = loadScenario(name);
  unlimited.limits.dispatches = Infinity;
  await assert.rejects(runScenario(name, unlimited), /Invalid fixture limits/);
  const interrupted = loadScenario('interrupted-write');
  interrupted.limits.resumes = 0;
  await assert.rejects(runScenario('interrupted-write', interrupted), /Invalid or unpaired interruption\/resume events/);
  assert.throws(() => loadScenario('../clean-draft'), /Unknown scenario/);
});
