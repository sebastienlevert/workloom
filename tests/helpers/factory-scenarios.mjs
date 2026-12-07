import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { consolidatePanel, reviewPanelAttempts, verifyPanelPublication } from '../../skills/factory/scripts/review-panel.mjs';
import { harness, hashBody } from './factory-draft-harness.mjs';

const directory = new URL('../fixtures/factory-scenarios/', import.meta.url);
const namePattern = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const isName = (value) => typeof value === 'string' && namePattern.test(value);
const lenses = ['architecture', 'engineering', 'security'];
const writers = ['plan', 'implement', 'correct', 'publish-review', 'publish-re-review', 'proof'];
const effects = ['plan-comment', 'draft-create', 'draft-update', 'review-comment', 'proof-comment'];
const attemptPattern = /^(?:triage|draft-plan|draft-critique|plan|implement|validate|revalidate|review|re-review|publish-review|publish-re-review|proof|correct|assess)(?:-[2-9]\d*|-[1-9]\d+)?(?::lens:(?:architecture|engineering|security))?(?:@reconcile)?$/;
const sha = (value, length) => typeof value === 'string' && value.length === length && /^[a-f0-9]+$/.test(value);
const bounded = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max;
const exact = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
const oneLine = (value) => typeof value === 'string' && value.length > 0 && value.length <= 160 && !/[\x00-\x1f<>]/.test(value);
const shortAttempt = (id) => {
  assert(id.startsWith('native-run:'), `Foreign attempt ${id}`);
  return id.slice('native-run:'.length);
};
const selector = (id, mode) => `${shortAttempt(id)}${mode === 'reconcile' ? '@reconcile' : ''}`;
const subjectOf = (receipt) => ({ pr: receipt.pr, head: receipt.head, baseSha: receipt.baseSha });
const byCandidate = (subject, repository) => ({ repository, ...subjectOf(subject) });
const separateGate = { validationMode: 'separate', validationInvocation: 'fixture-validation <pr>',
  validationPolicySha256: 'd'.repeat(64) };

export function loadScenarios() {
  const entries = readdirSync(directory, { withFileTypes: true }).filter(({ name }) => name.endsWith('.json'));
  const catalog = new Map();
  for (const entry of entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
    const name = entry.name.slice(0, -'.json'.length);
    assert(entry.isFile() && isName(name), `Invalid scenario fixture ${entry.name}`);
    const fixture = JSON.parse(readFileSync(new URL(entry.name, directory), 'utf8'));
    assert(fixture.name === name, `Scenario ${entry.name} must declare name ${name}`);
    catalog.set(name, fixture);
  }
  assert(catalog.size > 0, 'No offline Factory scenarios');
  return catalog;
}

function validate(f) {
  assert(exact(f, ['name', 'scope', 'protocols', 'limits', 'responses', 'events', 'expect']) && isName(f.name),
    'Invalid scenario fields');
  const { scope, protocols, limits, responses, events, expect } = f;
  assert(exact(scope, ['repository', 'issue', 'actor', 'authorityRef', 'base', 'baseSha', 'branch', 'worktree', 'endpoint', 'backend']) &&
    /^test-owner\/[a-z][a-z0-9-]*$/.test(scope.repository) && bounded(scope.issue, 1, 9999) &&
    [scope.actor, scope.authorityRef, scope.base, scope.branch, scope.worktree].every(oneLine) &&
    sha(scope.baseSha, 40) && scope.endpoint === 'draft' && scope.backend === 'subagent', 'Expected synthetic draft-only scope');
  assert.deepEqual(protocols, { panelProtocol: 1, feedbackProtocol: 1, validationProtocol: 1 }, 'Pin all three current protocols');
  assert(exact(limits, ['correctionCycles', 'dispatches', 'resumes']) && bounded(limits.correctionCycles, 1, 5) &&
    bounded(limits.dispatches, 1, 96) && bounded(limits.resumes, 0, 4), 'Invalid or unbounded scenario limits');
  assert(Array.isArray(responses) && bounded(responses.length, 1, 96), 'Expected an ordered finite response list');
  for (const row of responses) {
    assert(Array.isArray(row) && bounded(row.length, 1, 3) && typeof row[0] === 'string' &&
      attemptPattern.test(row[0]), 'Invalid worker response selector');
    const [id, outcome = 'pass', cause] = row;
    const phase = id.replace(/(?:-\d+)?(?:@reconcile)?$/, '');
    const valid = outcome === 'pass' ||
      outcome === 'recover' && id.endsWith('@reconcile') ||
      outcome === 'separate-validation' && phase === 'triage' ||
      ['risky-plan', 'revised-plan'].includes(outcome) && phase === 'draft-plan' ||
      outcome === 'revise' && phase === 'draft-critique' ||
      outcome === 'proof-finding' && phase === 'proof' ||
      outcome === 'lens-finding' && id.includes(':lens:');
    assert(valid && (!id.endsWith('@reconcile') || outcome === 'recover') &&
      (['revise', 'proof-finding', 'lens-finding'].includes(outcome) ? isName(cause) : row.length < 3),
    `Invalid response outcome for ${id}`);
  }
  assert(new Set(responses.map(([id]) => id)).size === responses.length, 'Ambiguous response selector');
  assert(Array.isArray(events) && events.length <= 4 && new Set(events.map((event) => event?.after)).size === events.length &&
    events.every((event) => exact(event, ['after', 'action']) && typeof event.after === 'string' && attemptPattern.test(event.after) &&
      writers.includes(event.after.replace(/-\d+$/, '')) && event.action === 'lose-reply-and-restart'),
  'Invalid or ambiguous interruption event');
  assert(exact(expect, ['terminal', 'pr', 'heads', 'plans', 'trace', 'effects']) && bounded(expect.pr, 1, 10004) &&
    exact(expect.effects, effects) && effects.every((effect) => bounded(expect.effects[effect], 0, 96)) &&
    Array.isArray(expect.trace) && bounded(expect.trace.length, 1, 96), 'Invalid expected trace or effect counts');
  for (const [refs, prefix, length] of [[expect.heads, 'H', 40], [expect.plans, 'P', 64]]) {
    assert(refs && typeof refs === 'object' && !Array.isArray(refs) && Object.keys(refs).length <= 6 &&
      new Set(Object.values(refs)).size === Object.keys(refs).length &&
      Object.entries(refs).every(([key, value]) => new RegExp(`^${prefix}[1-6]$`).test(key) && sha(value, length)),
    `Invalid or ambiguous ${prefix} aliases`);
  }
  const { terminal } = expect;
  assert((exact(terminal, ['status', 'head']) && terminal.status === 'verified-draft' ||
    exact(terminal, ['status', 'head', 'phase', 'reason']) && terminal.status === 'blocked' &&
      attemptPattern.test(terminal.phase) && oneLine(terminal.reason)) &&
    (terminal.head === '-' || Object.hasOwn(expect.heads, terminal.head)), 'Invalid expected terminal result');
  const used = new Set([terminal.head]);
  for (const row of expect.trace) {
    assert(typeof row === 'string' && row.length <= 130, 'Invalid expected trace row');
    const [id, ref, effect, ...rest] = row.split(' ');
    assert(attemptPattern.test(id) && rest.length === 0 &&
      (effect === '-' || effects.includes(effect)) && (ref === '-' ||
      Object.hasOwn(expect.plans, ref) || ref.split('>').length <= 2 && ref.split('>').every((part) => Object.hasOwn(expect.heads, part))),
    `Invalid expected trace row: ${row}`);
    for (const alias of ref.split('>')) used.add(alias);
  }
  assert([...Object.keys(expect.heads), ...Object.keys(expect.plans)].every((alias) => used.has(alias)), 'Unused trace identity alias');
}

const finding = (cause) => ({ cause, observation: `Fixture observed ${cause}.`, expected: 'Current evidence must match.',
  correction: 'Bind the evidence to the current input.', source: 'Offline fixture comparison.' });

export async function runScenario(fixture) {
  const cleanup = [];
  try {
    validate(fixture);
    const { scope, limits, protocols, responses, events, expect } = fixture;
    const trace = [], writes = [], lensReads = new Map(), recovered = new Map();
    const observedLenses = new Map();
    let calls = 0, resumes = 0, event = 0, pending, failure, draft, plan, proof;
    const guard = (callback) => (...args) => {
      try {
        if (failure) throw failure;
        return callback(...args);
      } catch (error) {
        if (error !== pending?.error) failure ??= error;
        throw error;
      }
    };
    const alias = (refs, value) => Object.keys(refs).find((key) => refs[key] === value) ?? value;
    const recordedSubject = (row) => row.planFingerprint ? alias(expect.plans, row.planFingerprint)
      : row.candidate ? [row.previousHead, row.candidate.head].filter(Boolean).map((head) => alias(expect.heads, head)).join('>') : '-';
    const render = (row) => `${row.selector} ${recordedSubject(row)} ${row.effect ?? '-'}`;
    const next = (id, mode, binding, candidate) => {
      const key = selector(id, mode);
      const index = calls++;
      const row = { id, selector: key, mode, binding, candidate };
      trace.push(row);
      assert(calls <= limits.dispatches, `Dispatch limit ${limits.dispatches} exceeded at ${id} (${mode})`);
      assert.equal(responses[index]?.[0], key,
        `Worker response differs at dispatch ${calls}; expected ${responses[index]?.[0] ?? '<end>'}; actual ${key}; ` +
        `unused responses: ${responses.slice(index).map(([name]) => name).join(', ') || 'none'}`);
      return { row, outcome: responses[index][1] ?? 'pass', cause: responses[index][2] };
    };
    const assertCandidate = (value) => {
      assert.deepEqual(subjectOf(value), subjectOf(draft), 'Receipt used a different draft, head or base');
    };
    const recordWrite = (row, effect, result, body) => {
      assert.equal(row.mode, 'execute', 'Reconciliation cannot simulate a write');
      assert(!writes.some((write) => write.id === row.id), `Duplicate simulated write for ${row.id}`);
      const observation = structuredClone({ id: row.id, effect, result, body });
      writes.push(observation);
      row.effect = effect;
      return observation;
    };
    const h = await harness({ after: (callback) => cleanup.push(callback) }, {
      panel: true, loop: true, correctionLimit: limits.correctionCycles,
      lensResponse: guard((subject, receipt, mode) => {
        const id = `${subject.attempt}:lens:${subject.lens.id}`;
        const { row, outcome, cause } = next(id, mode, subject.binding, subject.candidate);
        assertCandidate(subject.candidate);
        assert.equal(subject.candidate.repository, scope.repository);
        assert.deepEqual(receipt.candidate, subject.candidate);
        assert.equal(receipt.binding, subject.binding);
        assert.equal(h.read(`${id}:intent`), subject.binding);
        const subjects = reviewPanelAttempts({ panel: h.read('native-run:triage:result').receipt.panelPolicy,
          candidate: byCandidate(draft, scope.repository), attempt: subject.attempt });
        assert.deepEqual(subject, subjects.find(({ lens }) => lens.id === subject.lens.id));
        row.lens = subject.lens.id;
        row.parent = subject.attempt;
        if (mode === 'reconcile') {
          assert.equal(h.read(`${id}:reconcile`), subject.binding);
          assert.equal(lensReads.get(id)?.binding, subject.binding);
          return structuredClone(lensReads.get(id));
        }
        assert(!lensReads.has(id), `Duplicate lens read ${id}`);
        if (outcome === 'lens-finding') receipt.finding = { invariant: cause, trigger: `Observed ${cause}`,
          impact: 'The fixture detects wrong evidence', correction: 'Bind the current result', evidence: 'Fixture comparison' };
        lensReads.set(id, structuredClone(receipt));
        observedLenses.set(subject.attempt, [...(observedLenses.get(subject.attempt) ?? []), structuredClone(receipt)]);
        return receipt;
      }),
      respond: guard(({ attempt, result, mode }) => {
        const { phase, attemptId, binding, inputs } = attempt;
        const { row, outcome, cause } = next(attemptId, mode, binding, draft && byCandidate(draft, scope.repository));
        assert.deepEqual(Object.fromEntries(Object.keys(protocols).map((key) => [key, attempt[key]])), protocols);
        assert(!['review', 're-review'].includes(phase), 'Panel route fell back to an ordinary owner review');
        if (mode === 'reconcile') {
          assert.equal(outcome, 'recover');
          const original = recovered.get(attemptId);
          assert(original && original.result.binding === binding, `No stored matching observation for ${attemptId}`);
          const { candidate, planFingerprint, previousHead } = original.row;
          Object.assign(row, { candidate, planFingerprint, previousHead });
          return structuredClone(original.result);
        }
        let { receipt } = result;
        if (phase === 'triage') {
          const policy = receipt.panelPolicy;
          assert.equal(policy.baseSha, scope.baseSha);
          assert.equal(policy.policySha256, null);
          assert.deepEqual(policy.lenses.map(({ id, required }) => [id, required]), lenses.map((id) => [id, true]));
          if (outcome === 'separate-validation') Object.assign(receipt, separateGate);
        }
        if (phase === 'draft-plan') {
          assert.equal(receipt.fingerprint, hashBody(receipt.body));
          row.planFingerprint = receipt.fingerprint;
          if (outcome === 'risky-plan') receipt.riskSignals = ['lifecycle'];
          if (outcome === 'revised-plan') {
            assert.notEqual(inputs['draft-plan']?.fingerprint, receipt.fingerprint);
            assert.equal(inputs['draft-critique']?.accepted, false);
            assert.deepEqual(receipt.riskSignals, []);
          }
        }
        if (phase === 'draft-critique') {
          assert.equal(receipt.planFingerprint, hashBody(inputs['draft-plan'].body));
          row.planFingerprint = receipt.planFingerprint;
          if (outcome === 'revise') Object.assign(receipt, { accepted: false, feedback: finding(cause) });
        }
        let publication;
        if (phase === 'plan') {
          assert(!plan, 'Plan already published');
          const body = inputs['draft-plan'].body;
          assert.equal(receipt.fingerprint, hashBody(body));
          if (inputs['draft-critique']) {
            assert.equal(inputs['draft-critique'].accepted, true);
            assert.equal(inputs['draft-critique'].planFingerprint, receipt.fingerprint);
          }
          row.planFingerprint = receipt.fingerprint;
          plan = publication = recordWrite(row, 'plan-comment', result, body);
        }
        if (phase === 'implement') {
          assert(!draft, 'Draft already created');
          assert.equal(inputs.plan.fingerprint, hashBody(plan.body));
          assert.equal(inputs.plan.commentId, plan.result.receipt.commentId);
          row.candidate = byCandidate(receipt, scope.repository);
          publication = recordWrite(row, 'draft-create', result);
          draft = publication.result.receipt;
        }
        if (phase === 'correct') {
          assert.equal(receipt.previousHead, draft.head);
          assert.equal(inputs.correction.candidate, draft.head);
          assert.equal(receipt.pr, draft.pr);
          assert.equal(receipt.url, draft.url);
          assert.notEqual(receipt.head, draft.head);
          row.previousHead = draft.head;
          row.candidate = byCandidate(receipt, scope.repository);
          publication = recordWrite(row, 'draft-update', result);
          draft = publication.result.receipt;
          proof = undefined;
        }
        if (['validate', 'revalidate'].includes(phase)) {
          assertCandidate(receipt);
          assert.equal(inputs[phase === 'validate' ? 'implement' : 'correct'].validationState, 'pending');
        }
        if (phase.startsWith('publish-')) {
          assertCandidate(receipt);
          const parent = attemptId.replace(':publish-', ':');
          const review = h.read(`${parent}:result`).receipt;
          const panel = inputs[phase.slice('publish-'.length)].panel;
          assert.deepEqual(panel, review.panel);
          const subjects = reviewPanelAttempts({ panel: inputs.triage.panelPolicy, candidate: row.candidate, attempt: parent });
          const consolidated = consolidatePanel(subjects, observedLenses.get(parent) ?? []);
          assert.equal(panel.body, consolidated.body);
          assert.equal(panel.bodySha256, hashBody(panel.body));
          assert.deepEqual(panel.candidate, row.candidate);
          if (inputs.triage.validationMode === 'separate') {
            const validation = inputs.revalidate ?? inputs.validate;
            assertCandidate(validation);
            assert.equal(validation.exitCode, 0);
          }
          const id = 41 + writes.filter(({ effect }) => effect === 'review-comment').length;
          Object.assign(receipt.publication, { id, url: `${draft.url}#pullrequestreview-${id}` });
          assert.equal(receipt.publication.state, 'COMMENTED');
          assert.equal(receipt.publication.actor, scope.actor);
          publication = recordWrite(row, 'review-comment', result, panel.body);
          const saved = publication.result.receipt.publication;
          assert.equal(hashBody(publication.body), saved.bodySha256);
          assert.equal(verifyPanelPublication(consolidated, saved, scope.actor), saved.url);
        }
        if (phase === 'proof' || phase === 'assess') {
          assertCandidate(receipt);
          const reviewed = (inputs['publish-re-review'] ?? inputs['publish-review']).publication;
          const observed = writes.find(({ effect, result }) => effect === 'review-comment' && result.receipt.publication.id === reviewed.id);
          assertCandidate(reviewed.candidate);
          assert.deepEqual(reviewed, observed?.result.receipt.publication);
          if (phase === 'assess') {
            assert.deepEqual(inputs.proof, proof?.result.receipt);
            assert.equal(receipt.planFingerprint, plan.result.receipt.fingerprint);
          } else if (outcome === 'proof-finding') {
            result.receipt = { ...subjectOf(receipt), feedback: finding(cause) };
          } else {
            proof = publication = recordWrite(row, 'proof-comment', result);
          }
        }
        if (events[event]?.after === row.selector) {
          assert(publication, `Interruption must follow a simulated write at ${attemptId}`);
          recovered.set(attemptId, { ...publication, row: structuredClone(row) });
          pending = { id: attemptId, error: new Error(`Simulated lost reply after ${attemptId}`) };
          event++;
          throw pending.error;
        }
        return result;
      }),
    });

    const select = { repository: scope.repository, issue: scope.issue };
    const started = await h.invoke({ action: 'start', scope });
    assert.equal(started.nativeStatus, 'running');
    let settled = await h.settle();
    while (pending && !failure) {
      assert(++resumes <= limits.resumes, `Resume limit ${limits.resumes} exceeded after ${pending.id}`);
      assert.equal(settled.nativeStatus ?? settled.status, 'halted', `Expected interruption after ${pending.id}`);
      h.connect();
      assert.equal((await h.invoke({ action: 'status', ...select })).nativeStatus, 'halted');
      assert.equal(h.read(`${pending.id}:result`), undefined, 'Lost reply unexpectedly recorded a worker result');
      const id = pending.id;
      pending = undefined;
      settled = await h.invoke({ action: 'resume', ...select });
      assert.equal(trace.filter((row) => row.id === id && row.mode === 'reconcile').length, 1,
        `Resume did not reconcile ${id} exactly once`);
    }
    const rendered = trace.map(render);
    if (failure) throw failure;
    const diff = Array.from({ length: Math.max(rendered.length, expect.trace.length) }, (_, index) => index)
      .find((index) => rendered[index] !== expect.trace[index]);
    assert(diff === undefined, `Trace differs at dispatch ${(diff ?? 0) + 1}; ` +
      `expected ${expect.trace[diff] ?? '<end>'}; actual ${rendered[diff] ?? '<end>'}; ` +
      `unused expected tail: ${expect.trace.slice(diff).join(', ') || 'none'}`);
    assert.equal(calls, responses.length, `Unused responses after ${rendered.at(-1)}: ${responses.slice(calls).map(([id]) => id).join(', ')}`);
    assert.equal(event, events.length, `Unused interruption after ${rendered.at(-1)}: ${events.slice(event).map(({ after }) => after).join(', ')}`);
    assert.equal(h.starts, 1, 'A resume must not start a new workflow');
    assert.equal(settled.nativeStatus ?? settled.status, 'completed', 'Native fixture did not settle');
    const { result } = settled;
    const head = draft ? alias(expect.heads, draft.head) : '-';
    const terminal = result?.status === 'verified-draft' ? { status: result.status, head }
      : { status: result?.status, head, phase: result?.phase, reason: result?.reason };
    assert.deepEqual(terminal, expect.terminal, `Terminal result differs after ${rendered.at(-1)}`);
    if (draft) assert.equal(draft.pr, expect.pr);
    if (result.status === 'verified-draft') {
      assert.deepEqual([result.url, result.head, result.base, result.plan, result.proof],
        [draft.url, draft.head, scope.baseSha, plan.result.receipt.url, proof.result.receipt.url]);
    }
    const counts = Object.fromEntries(effects.map((effect) => [effect, writes.filter((write) => write.effect === effect).length]));
    assert.deepEqual(counts, expect.effects, `Simulated effect counts differ after ${rendered.at(-1)}`);
    return { terminal, counts, trace: trace.map((row, index) => ({ ...row, text: rendered[index] })) };
  } catch (error) {
    throw new Error(`${fixture?.name ?? 'Unnamed scenario'}: ${error.message}`, { cause: error });
  } finally {
    for (const close of cleanup.reverse()) close();
  }
}
