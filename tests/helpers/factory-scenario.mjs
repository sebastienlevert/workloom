import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { harness } from './factory-draft-harness.mjs';

const catalog = new URL('../fixtures/factory-scenarios/', import.meta.url);
const namePattern = /^[a-z][a-z0-9-]{0,47}$/;
const sha = /^[a-f0-9]{40}$/;
const reconcileSuffix = '@reconcile';
const phase = '(triage|draft-plan|draft-critique|plan|implement|validate|review|publish-review|correct|revalidate|re-review|publish-re-review|proof|assess)';
const selector = new RegExp(`^${phase}(?:-(?:[2-9]|[1-9][0-9]))?(?::lens:(?:architecture|engineering|security))?(?:@reconcile)?$`);
const writers = new Map([
  ['plan', 'plan-comment'], ['implement', 'draft-pr'], ['correct', 'head-update'],
  ['publish-review', 'review-comment'], ['publish-re-review', 'review-comment'], ['proof', 'proof-comment'],
]);
const ordinary = new Set(['pass', 'write', 'finding', 'read']);
const bounded = (n, min, max) => Number.isSafeInteger(n) && n >= min && n <= max;
const line = (value) => typeof value === 'string' && value.length <= 512 && /^[ -~]+$/.test(value);
const shape = (value, keys) => value && Object.getPrototypeOf(value) === Object.prototype &&
  Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));

export function scenarioNames() {
  return readdirSync(catalog, { withFileTypes: true }).filter((entry) => entry.isFile())
    .map(({ name }) => name).filter((name) => name.endsWith('.json') && namePattern.test(name.slice(0, -5)))
    .map((name) => name.slice(0, -5)).sort();
}

export function loadScenario(name, names = scenarioNames()) {
  assert(typeof name === 'string' && namePattern.test(name) && names.includes(name),
    `Unknown scenario: ${JSON.stringify(name)}`);
  try { return JSON.parse(readFileSync(new URL(`${name}.json`, catalog), 'utf8')); }
  catch { throw new Error(`${name}: unreadable or invalid fixture JSON\nReplay: node scripts/factory-scenarios.mjs ${name}`); }
}

function validateFixture(fixture) {
  assert(shape(fixture, ['scope', 'protocol', 'limits', 'outcomes', 'events', 'expected']), 'Invalid fixture fields');
  const { scope, protocol, limits, outcomes, events, expected } = fixture;
  assert(shape(scope, ['repository', 'issue', 'baseSha']) && typeof scope.repository === 'string' &&
    /^test-[a-z0-9-]{1,30}\/[a-z0-9-]{1,40}$/.test(scope.repository) && bounded(scope.issue, 1, 999999) &&
    typeof scope.baseSha === 'string' && sha.test(scope.baseSha), 'Invalid synthetic scope');
  const protocolFields = ['riskyPlan', 'reviewPanel', 'validation'];
  assert((shape(protocol, protocolFields) ||
    shape(protocol, [...protocolFields, 'recovery']) && ['legacy', 'current'].includes(protocol.recovery)) &&
    typeof protocol.riskyPlan === 'boolean' &&
    typeof protocol.reviewPanel === 'boolean' && ['inline', 'separate'].includes(protocol.validation), 'Invalid protocol');
  assert(shape(limits, ['corrections', 'dispatches', 'resumes']) && bounded(limits.corrections, 1, 12) &&
    bounded(limits.dispatches, 1, 96) && bounded(limits.resumes, 0, 4), 'Invalid fixture limits (corrections, dispatches or resumes)');
  assert(Array.isArray(outcomes) && bounded(outcomes.length, 1, limits.dispatches), 'Outcomes exceed the dispatch limit or are missing');
  const seen = new Set();
  for (const row of outcomes) {
    const [id, action, cause] = Array.isArray(row) ? row : [];
    assert(typeof id === 'string' && selector.test(id) && !seen.has(id), `Invalid or duplicate outcome selector: ${JSON.stringify(id)}`);
    seen.add(id);
    const kind = selector.exec(id)[1];
    const lens = id.includes(':lens:');
    const reconcile = id.endsWith(reconcileSuffix);
    assert((!lens || ['review', 're-review'].includes(kind)) && ordinary.has(action) &&
      (action === 'finding'
        ? row.length === 3 && typeof cause === 'string' && namePattern.test(cause) &&
          ['draft-critique', 'review', 're-review'].includes(kind) && !reconcile
        : row.length === 2 && (reconcile ? action === 'read' && writers.has(kind)
          : writers.has(kind) ? action === 'write' : action === 'pass')),
    `Invalid outcome for ${id}`);
  }
  assert(Array.isArray(events) && events.length <= (protocol.recovery === 'current' ? limits.dispatches : limits.resumes) &&
    events.every((id, index) => typeof id === 'string' && events.indexOf(id) === index &&
      outcomes.some(([slot, action]) => slot === id && action === 'write') && seen.has(id + reconcileSuffix)) &&
    outcomes.every(([id, action]) => action !== 'read' || events.includes(id.slice(0, -reconcileSuffix.length))),
  'Invalid or unpaired interruption/resume events');
  assert(shape(expected, ['trace', 'terminal']) && Array.isArray(expected.trace) &&
    bounded(expected.trace.length, 1, limits.dispatches * 4) && expected.trace.every(line),
  'Invalid expected trace');
  const end = expected.terminal;
  assert(end?.status === 'verified-draft'
    ? shape(end, ['status', 'candidate']) && line(end.candidate)
    : shape(end, ['status', 'phase', 'reason']) && end.status === 'blocked' && line(end.phase) && line(end.reason),
  'Invalid expected terminal evidence');
}

const candidate = ({ pr, baseSha, head }) => `pr=${pr} base=${baseSha} head=${head}`;
const plan = (fingerprint) => fingerprint ? `plan=${fingerprint}` : '';
const join = (...values) => values.filter(Boolean).join(' ');

export async function runScenario(name, fixture) {
  assert(typeof name === 'string' && namePattern.test(name), 'Invalid scenario name');
  const replay = `node scripts/factory-scenarios.mjs ${name}`;
  const fail = (message) => new Error(`${name}: ${message}\nReplay: ${replay}`);
  try { validateFixture(fixture); }
  catch (error) { throw fail(error.message); }
  const { protocol, limits, outcomes, events, expected } = fixture;
  const currentRecovery = protocol.recovery === 'current';
  const scope = { ...fixture.scope, actor: 'fixture-actor', base: 'main', backend: 'subagent', endpoint: 'draft',
    authorityRef: 'offline-scenario', branch: `feat/${fixture.scope.issue}-scenario`, worktree: 'E:\\scenario\\checkout' };
  const select = { repository: scope.repository, issue: scope.issue };
  const trace = [];
  const cleanup = [];
  let outcomeIndex = 0, eventIndex = 0, dispatches = 0, problem, interruption;
  let current, publishedPlan, lastAttempt;
  const stop = (message) => { throw problem ??= fail(message); };
  const observe = (row) => {
    const wanted = expected.trace[trace.length];
    if (row !== wanted) stop(`trace #${trace.length + 1}: expected ${wanted ?? '<end>'}; actual ${row}`);
    trace.push(row);
  };
  const take = (label, context) => {
    lastAttempt = label;
    if (++dispatches > limits.dispatches) stop(`dispatch limit ${limits.dispatches} exceeded at ${label}`);
    const id = label.replace(/^native-run:/, '').replace(/:execute$/, '').replace(/:reconcile$/, reconcileSuffix);
    const slot = outcomes[outcomeIndex];
    if (slot?.[0] !== id) stop(`response #${outcomeIndex + 1}: expected ${slot?.[0] ?? '<end>'}; actual ${label}`);
    outcomeIndex++;
    observe(join('dispatch', label, context));
    return slot;
  };
  const finding = (cause) => ({
    cause, observation: `Observed fixture defect: ${cause}`, expected: 'Retain current bound evidence',
    correction: 'Correct only this invariant', source: 'Synthetic exact-candidate observation',
  });
  const gate = { validationMode: 'separate', validationInvocation: 'simulated-check <pr>', validationPolicySha256: 'd'.repeat(64) };
  try {
    const h = await harness({ after: (fn) => cleanup.push(fn) }, {
      loop: true, risky: protocol.riskyPlan, correctionLimit: limits.corrections, panel: protocol.reviewPanel,
      privateCritique: true, supportsInput: false,
      phaseStart: currentRecovery, workerRecovery: currentRecovery,
      lensResponse(subject, result, { label }) {
        const [, action, cause] = take(label, candidate(subject.candidate));
        if (action === 'finding') result.finding = {
          invariant: cause, trigger: 'The scenario returned inconsistent evidence',
          impact: 'A stale result may be used', correction: 'Match the current candidate', evidence: 'Synthetic lens observation',
        };
        return result;
      },
      respond({ attempt, mode, result, publications }) {
        const { phase, inputs, attemptId, binding } = attempt;
        const previous = inputs.correct ?? inputs.implement;
        const fingerprint = (phase === 'draft-critique' || phase === 'plan')
          ? inputs['draft-plan']?.fingerprint : inputs.plan?.fingerprint;
        const charge = inputs.correction;
        const [id, action, cause] = take(`${attemptId}:${mode}`, join(previous && candidate(previous),
          plan(fingerprint), charge && `charge=${charge.cycle}/${charge.maximum}`));
        if (action === 'read') {
          const saved = publications.get(attemptId);
          if (!saved || saved.binding !== binding || h.read(`${attemptId}:intent`) !== binding ||
            h.read(`${attemptId}:reconcile`) !== binding) stop(`no exact published effect for ${attemptId}`);
          if (phase === 'plan' ? publishedPlan?.fingerprint !== saved.result.receipt.fingerprint
            : !current || candidate(current) !== candidate(saved.result.receipt)) {
            stop(`simulated provider identity changed for ${attemptId}`);
          }
          observe(join('read', attemptId, saved.identity));
          return structuredClone(saved.result);
        }
        if (phase === 'triage' && protocol.validation === 'separate') Object.assign(result.receipt, gate);
        if (action === 'finding') Object.assign(result.receipt, phase === 'draft-critique'
          ? { accepted: false, feedback: finding(cause) } : { clean: false, feedback: finding(cause) });
        if (action !== 'write') return result;
        if (publications.has(attemptId)) stop(`duplicate simulated write for ${attemptId}`);
        const r = result.receipt;
        let identity;
        // Mutate the fake provider before producing a reply; reconciliation only reads it.
        if (phase === 'plan') {
          if (publishedPlan) stop(`a plan is already published at ${attemptId}`);
          publishedPlan = { fingerprint: r.fingerprint, commentId: r.commentId };
          identity = join(`comment=${r.commentId}`, plan(r.fingerprint));
        } else if (phase === 'implement') {
          if (current || publishedPlan?.fingerprint !== r.planFingerprint) stop(`unexpected draft creation at ${attemptId}`);
          current = { ...r };
          identity = join(candidate(r), `branch=${r.branch}`, plan(r.planFingerprint));
        } else if (phase === 'correct') {
          if (current?.head !== r.previousHead || current.pr !== r.pr || current.branch !== r.branch ||
            current.baseSha !== r.baseSha || r.head === r.previousHead) stop(`wrong draft update at ${attemptId}`);
          current = { ...r };
          identity = join(candidate(r), `branch=${r.branch}`, `previous=${r.previousHead}`);
        } else {
          if (!current || candidate(current) !== candidate(r)) stop(`wrong publication candidate at ${attemptId}`);
          if (r.publication) {
            const index = [...publications.values()].filter(({ kind }) => kind === 'review-comment').length;
            r.publication.id = 41 + index;
            r.publication.url = `https://github.com/${scope.repository}/pull/${r.pr}#pullrequestreview-${r.publication.id}`;
          }
          identity = join(`comment=${r.publication?.id ?? r.commentId}`, candidate(r));
        }
        const kind = writers.get(phase);
        publications.set(attemptId, { binding, result: structuredClone(result), kind, identity });
        observe(join('write', attemptId, kind, identity));
        if (events[eventIndex] === id) {
          if (currentRecovery) {
            eventIndex++;
            observe(join('lost-reply', attemptId));
            return undefined;
          }
          interruption = attemptId;
          throw new Error('Simulated lost reply after committed write');
        }
        return result;
      },
    });
    const start = await h.invoke({ action: 'start', scope });
    let native = await h.settle();
    while (interruption && !problem) {
      const at = interruption;
      interruption = undefined;
      if (native.status !== 'halted' || native.runId !== start.runId || eventIndex >= limits.resumes) {
        stop(`cannot resume bound interrupted attempt ${at}`);
      }
      eventIndex++;
      h.connect();
      observe(join('resume', at));
      const resumed = await h.invoke({ action: 'resume', ...select });
      if (resumed.runId !== start.runId) stop(`resume returned a different run for ${at}`);
      native = { ...resumed, status: resumed.nativeStatus };
    }
    if (problem) throw problem;
    if (outcomeIndex !== outcomes.length) stop(`unused response after ${lastAttempt}: expected ${outcomes[outcomeIndex][0]}; actual <end>`);
    if (eventIndex !== events.length) stop(`unused interruption after ${lastAttempt}: expected ${events[eventIndex]}; actual <end>`);
    if (trace.length !== expected.trace.length) stop(`trace #${trace.length + 1} after ${lastAttempt}: expected ${expected.trace[trace.length]}; actual <end>`);
    if (currentRecovery) for (const id of events) {
      const at = `${start.runId}:${id}`;
      const execute = h.read(`${at}:phase-start:execute`);
      const reconcile = h.read(`${at}:phase-start:reconcile`);
      const result = h.read(`${at}:result`);
      if (!execute || !reconcile || reconcile.binding !== execute.binding ||
        result?.phaseStartFingerprint !== reconcile.fingerprint) {
        stop(`no checked reconciliation result for ${at}`);
      }
    }
    const done = native.result;
    const terminal = done?.status === 'verified-draft' && current && done.url === `https://github.com/${scope.repository}/pull/${current.pr}` &&
      done.head === current.head && done.base === current.baseSha
      ? { status: done.status, candidate: candidate({ pr: current.pr, baseSha: done.base, head: done.head }) }
      : { status: done?.status ?? native.status, phase: done?.phase, reason: done?.reason };
    if (!isDeepStrictEqual(terminal, expected.terminal)) {
      stop(`terminal after ${lastAttempt}: expected ${JSON.stringify(expected.terminal)}; actual ${JSON.stringify(terminal)}`);
    }
    return { trace, terminal };
  } catch (error) {
    throw problem ?? fail(`unexpected simulated host failure${lastAttempt ? ` at ${lastAttempt}` : ''} (${error.name})`);
  } finally {
    for (const dispose of cleanup.reverse()) dispose();
  }
}
