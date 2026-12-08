import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { githubHost, githubRoot } from '../../setup-repo/scripts/github-target.mjs';
import { modelPanelGrant, modelPanelGrants } from './panel-scheduling.mjs';

export const panelVersion = 1;
const hash = (value) => createHash('sha256').update(value).digest('hex');
const binding = (value) => hash(JSON.stringify(value, (_key, current) => current && typeof current === 'object' && !Array.isArray(current)
  ? Object.fromEntries(Object.keys(current).sort().map((key) => [key, current[key]])) : current));
const text = (value, maximum) => typeof value === 'string' && value.trim().length > 0 &&
  value.length <= maximum && !/[\x00-\x1f<>]/.test(value);
const sha = (value) => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const invariantId = (value) => typeof value === 'string' && /^[a-z0-9][a-z0-9-]{0,47}$/.test(value);
export const maxLensFindings = 6;
export const panelBodyLimit = 12000;
export const panelBoundHold = 'Complete review panel evidence exceeds the size limit; no partial COMMENT was published.';
export const scopedInvariant = (lens, id) => `panel-${lens}.${id}`;
const lensFindings = (receipt) => receipt?.findings ?? (receipt?.finding === undefined ? [] : [receipt.finding]);
const defaults = [
  { id: 'architecture', required: true, scope: 'Argue the simplest viable alternative. Challenge owners and competing sources of truth with concrete failure, retry, concurrency, version skew and rollback sequences where relevant. A blocking finding must name the invariant, trigger, impact and smallest correction. If clean, explain the strongest objections tested and why they did not hold.' },
  { id: 'engineering', required: true, scope: 'Check issue acceptance, implementation correctness, failure behavior, regressions and relevant validation.' },
  { id: 'security', required: true, scope: 'Review permissions, trust boundaries, sensitive data and untrusted input defensively; do not construct or reproduce exploits.' },
];

export function normalizeLenses(overrides = []) {
  assert(Array.isArray(overrides) && overrides.length <= 6, 'Review panel policy exceeds its bounded lens count');
  const lenses = new Map(defaults.map((lens) => [lens.id, lens]));
  const seen = new Set();
  for (const lens of overrides) {
    assert(lens && typeof lens.id === 'string' && /^[a-z][a-z0-9-]{0,31}$/.test(lens.id) && !seen.has(lens.id) &&
      Object.keys(lens).every((key) => ['id', 'scope', 'required'].includes(key)) &&
      (lens.scope === undefined || text(lens.scope, 600)) &&
      (lens.required === undefined || typeof lens.required === 'boolean'), 'Malformed or duplicate review lens');
    seen.add(lens.id);
    const prior = lenses.get(lens.id);
    assert(prior || lens.scope, 'An added lens requires scope');
    lenses.set(lens.id, { id: lens.id, required: lens.required ?? prior?.required ?? true,
      scope: lens.scope ?? prior?.scope });
  }
  assert(lenses.size <= 6, 'At most six review lenses are supported');
  return [...lenses.values()];
}

export function reviewPanelPolicy(baseSha, source) {
  assert(sha(baseSha) && (source === null || Buffer.isBuffer(source) && source.length <= 65536), 'Bound policy bytes required');
  const lines = source === null ? [] : new TextDecoder('utf-8', { fatal: true }).decode(source).split(/\r?\n/);
  const start = lines.flatMap((line, i) => /^\s*```workloom-review-panel\b/.test(line) ? [i] : []);
  assert(start.length <= 1, 'Multiple review panel blocks');
  let overrides = [];
  if (start.length) {
    const from = start[0];
    const end = lines.findIndex((line, i) => i > from && line === '```');
    assert(lines[from] === '```workloom-review-panel' && end > from, 'Malformed review panel block');
    overrides = JSON.parse(lines.slice(from + 1, end).join('\n'));
    assert(Array.isArray(overrides), 'Review panel block must be a JSON array of lens overrides');
  }
  return { version: panelVersion, baseSha, policySha256: source === null ? null : hash(source), lenses: normalizeLenses(overrides) };
}

export function reviewPanelAttempts({ panel, candidate, attempt, invariantsByLens, anchors }) {
  assert(panel?.version === panelVersion && sha(candidate?.head) && sha(candidate?.baseSha) &&
    candidate.baseSha === panel.baseSha && Number.isSafeInteger(candidate.pr) && candidate.pr > 0 &&
    text(candidate.repository, 160) && (candidate.host === undefined || githubHost(candidate.host) === candidate.host) &&
    (text(attempt, 240) || text(attempt?.id, 240)) &&
    (panel.policySha256 === null || /^[a-f0-9]{64}$/.test(panel.policySha256)) &&
    binding(normalizeLenses(panel.lenses)) === binding(panel.lenses), 'Invalid panel binding or incompatible protocol');
  if (panel.policySha256 === null) assert(binding(panel.lenses) === binding(defaults), 'No policy may not override default lenses');
  return panel.lenses.map((lens) => {
    const prior = invariantsByLens && Object.hasOwn(invariantsByLens, lens.id) ? invariantsByLens[lens.id] : [];
    assert(Array.isArray(prior) && new Set(prior.map(({ id }) => id)).size === prior.length &&
      prior.every(({ id, invariant, unresolved }) =>
        invariantId(id) && text(invariant, 160) && typeof unresolved === 'boolean'), 'Invalid prior invariant bindings');
    const scope = { version: panelVersion, candidate, attempt, lens, policySha256: panel.policySha256,
      ...(invariantsByLens !== undefined && { prior }),
      ...(anchors && { anchors: anchors.filter(({ producers }) => producers.includes(lens.id))
        .map(({ id, evidence, obligation }) => ({ id, evidence, obligation })) }) };
    return { ...scope, binding: binding(scope) };
  });
}

export function verifyLens(attempt, receipt) {
  assert(receipt?.version === panelVersion && receipt.binding === attempt.binding && receipt.lens === attempt.lens.id &&
    binding(receipt.candidate) === binding(attempt.candidate) &&
    Object.keys(receipt).every((key) => ['version', 'binding', 'lens', 'candidate', 'summary', 'finding',
      ...(attempt.prior ? ['findings', 'resolved'] : [])].includes(key)) &&
    text(receipt.summary, 450), 'Stale, foreign or invalid lens receipt');
  assert(receipt.findings === undefined || receipt.finding === undefined &&
    Array.isArray(receipt.findings) && receipt.findings.length <= maxLensFindings,
  'Use one bounded findings array or the legacy singular finding');
  const findings = lensFindings(receipt);
  const ids = new Set();
  for (const f of findings) {
    assert(f && typeof f === 'object' && !Array.isArray(f) &&
      Object.keys(f).length === (attempt.prior ? 6 : 5) + Number(f.anchor !== undefined) &&
      (f.anchor === undefined || attempt.anchors?.some(({ id, evidence }) => id === f.anchor && evidence === f.evidence)) &&
      (!attempt.prior || invariantId(f.invariantId)) &&
      ['invariant', 'trigger', 'impact', 'correction', 'evidence'].every((key) => text(f[key], 160)),
    'A finding requires a concrete invariant, trigger, impact, correction and evidence');
    assert(!ids.has(f.invariantId), 'A lens reported the same invariant twice');
    ids.add(f.invariantId);
  }
  if (receipt.resolved !== undefined) {
    const prior = new Set(attempt.prior.filter(({ unresolved }) => unresolved).map(({ id }) => id));
    assert(attempt.lens.required && Array.isArray(receipt.resolved) && receipt.resolved.length <= prior.size &&
      new Set(receipt.resolved.map((entry) => entry?.id)).size === receipt.resolved.length &&
      receipt.resolved.every((entry) => entry && Object.keys(entry).length === 2 && prior.has(entry.id) &&
        !ids.has(entry.id) && text(entry.evidence, 160)), 'Invalid prior invariant disposition');
  }
  return receipt;
}

export function consolidatePanel(attempts, receipts, ledger, partition) {
  if (typeof attempts[0]?.attempt === 'string') {
    assert(ledger === undefined, 'A legacy panel attempt cannot use a scheduling ledger');
  } else {
    const scheduled = modelPanelDispatch(attempts, ledger, receipts);
    assert(scheduled.eligible, 'Model panel has unsettled lenses or missing required evidence');
    receipts = scheduled.receipts;
  }
  const matching = new Map(attempts.map((attempt) => [attempt.binding, attempt]));
  const byBinding = new Map();
  for (const receipt of receipts) {
    const attempt = matching.get(receipt?.binding);
    assert(attempt && !byBinding.has(receipt.binding), 'Foreign or duplicate lens receipt');
    byBinding.set(receipt.binding, verifyLens(attempt, receipt));
  }
  const missing = attempts.filter((attempt) => !byBinding.has(attempt.binding));
  assert(!missing.some(({ lens }) => lens.required), 'Missing required review lens evidence');
  const groups = new Map(), resolved = [], omitted = [];
  const priorGroups = new Map(attempts.filter(({ lens }) => lens.required).flatMap(({ lens, prior }) =>
    (prior ?? []).map(({ id, unresolved }) => [scopedInvariant(lens.id, id), unresolved])));
  for (const attempt of attempts) {
    const receipt = byBinding.get(attempt.binding);
    const findings = lensFindings(receipt);
    const lens = attempt.lens.id;
    if (attempt.prior && attempt.lens.required) {
      const closures = receipt?.resolved ?? [];
      const missing = attempt.prior.filter(({ id, unresolved }) =>
        unresolved && !findings.some(({ invariantId }) => invariantId === id) && !closures.some((entry) => entry.id === id));
      resolved.push(...closures.map((entry) => ({ lens, ...entry })));
      omitted.push(...missing.map(({ id }) => ({ lens, id })));
    }
    for (const finding of findings) {
      const key = attempt.prior ? partition?.root(lens, finding) ?? scopedInvariant(lens, finding.invariantId)
        : binding([finding.invariant, finding.trigger, finding.evidence].map((item) => item.trim().toLowerCase()));
      const group = groups.get(key) ?? { reports: [], actionable: false };
      group.reports.push({ lens, finding });
      group.actionable ||= attempt.lens.required;
      groups.set(key, group);
    }
  }
  const summaries = attempts.map(({ binding: key, lens }) => `- **${lens.id}** (${lens.required ? 'required' : 'advisory'}): ${byBinding.get(key)?.summary ?? 'unavailable'}`);
  const findings = [...groups.values()];
  // A closure and a new/reopened ID in the same round cannot prove they are unrelated.
  const resolvedHistory = [...priorGroups].some(([id, open]) => !open && !groups.has(id));
  const uncorrelated = partition ? partition.ambiguous : [...groups].some(([id, { actionable }]) => actionable &&
    ((omitted.length > 0 || resolved.length > 0) && !priorGroups.get(id) ||
      resolvedHistory && !priorGroups.has(id)));
  const confirmed = uncorrelated ? [] : resolved;
  const sections = findings.map(({ reports, actionable }) => [
    `- **${actionable ? 'Actionable' : 'Advisory'}** (${reports.map(({ lens, finding }) =>
      finding.invariantId === undefined ? lens : `${lens}, ${finding.invariantId}`).join(', ')}): ${reports[0].finding.invariant}`,
    ...reports.map(({ lens, finding: f }) => `  - ${lens}: ${f.trigger}; ${f.impact}. Correction: ${f.correction}. Evidence: ${f.evidence}.`),
  ].join('\n'));
  const { candidate } = attempts[0];
  const clean = !findings.some(({ actionable }) => actionable) && omitted.length === 0;
  const body = [`Workloom review panel v${panelVersion} on head ${candidate.head}, base ${candidate.baseSha}.`,
    ...summaries, '', ...(clean ? ['No actionable findings.'] : []), ...sections,
    ...confirmed.map(({ lens, id, evidence }) => `- **Resolved** (${lens}, ${id}): ${evidence}`),
    ...omitted.map(({ lens, id }) => `- **Still open** (${lens}, ${id}): no current disposition.`),
    ...(uncorrelated ? resolved.map(({ lens, id, evidence }) =>
      `- **Still open** (${lens}, ${id}): closure not established alongside new finding IDs. Reported evidence: ${evidence}`) : []),
    ...(uncorrelated ? ['Repair is held: new findings cannot be correlated with prior invariant history.'] : [])].join('\n');
  assert(!attempts[0].prior || Buffer.byteLength(body) <= panelBodyLimit, panelBoundHold);
  return { candidate, body, bodySha256: hash(body), findings,
    ...(attempts[0].prior && { clean, resolved: confirmed, omitted, uncorrelated }) };
}

export function verifyPanelPublication(panel, receipt, actor) {
  const { candidate, bodySha256 } = panel;
  assert(receipt?.version === panelVersion && receipt.state === 'COMMENTED' &&
    receipt.bodySha256 === bodySha256 && receipt.actor === actor &&
    binding(receipt.candidate) === binding(candidate) && Number.isSafeInteger(receipt.id) && receipt.id > 0 &&
    receipt.url === `${githubRoot(candidate)}/pull/${candidate.pr}#pullrequestreview-${receipt.id}`,
  'Missing or foreign exact-candidate COMMENT publication');
  return receipt.url;
}

export function modelPanelDispatch(attempts, states, receipts = []) {
  const { allocation, grant } = attempts[0].attempt;
  const slots = modelPanelGrant(allocation, grant);
  const { pin } = allocation;
  assert(Array.isArray(states) && Array.isArray(receipts) && states.length <= attempts.length, 'Malformed panel ledger');
  const subjects = new Map(attempts.map((subject) => [subject.binding, subject]));
  const byBinding = new Map(), byReceipt = new Map();
  const occupied = new Set(), agents = new Set(), readiness = new Set(), starts = new Set();
  const nativeId = (value) => text(value, 160);
  for (const state of states) {
    assert(subjects.has(state?.binding) && !byBinding.has(state.binding) &&
      ['reserved', 'started', 'settled', 'not-started'].includes(state.status), 'Foreign or duplicate lens state');
    if (state.status === 'not-started') {
      assert(nativeId(state.source) && !state.slot && !state.agentId && !state.readyId && !state.startId, 'Missing no-start observation');
    } else {
      assert(slots.includes(state.slot), 'Lens used a slot outside its parent grant');
      if (state.status !== 'settled') {
        assert(!occupied.has(state.slot), 'Concurrent lenses cannot share a slot');
        occupied.add(state.slot);
      }
      if (state.status !== 'reserved') {
        assert(nativeId(state.agentId) && nativeId(state.readyId) && nativeId(state.startId) &&
          !agents.has(state.agentId) && !readiness.has(state.readyId) && !starts.has(state.startId),
          'Missing or shared native worker/start identity');
        agents.add(state.agentId);
        readiness.add(state.readyId);
        starts.add(state.startId);
      }
      if (state.status === 'settled') assert(nativeId(state.source), 'Missing native settlement observation');
    }
    byBinding.set(state.binding, state);
  }
  for (const receipt of receipts) {
    const subject = subjects.get(receipt?.binding);
    assert(subject && !byReceipt.has(subject.binding) && byBinding.get(subject.binding)?.status === 'settled',
      'A receipt must belong to its uniquely settled native lens');
    byReceipt.set(subject.binding, verifyLens(subject, receipt));
  }
  const outstanding = states.filter(({ status }) => ['reserved', 'started'].includes(status));
  const missing = attempts.filter(({ binding, lens }) => lens.required && byBinding.has(binding) &&
    !outstanding.some((state) => state.binding === binding) && !byReceipt.has(binding)).map(({ lens }) => lens.id);
  const pending = attempts.filter(({ binding }) => !byBinding.has(binding));
  const free = slots.filter((slot) => !occupied.has(slot));
  const reserve = missing.length ? [] : pending.slice(0, free.length).map((subject, index) => ({ subject, slot: free[index] }));
  return { requested: pin.requested, effective: Math.min(slots.length, attempts.length), aggregateLimit: pin.aggregateLimit,
    reserve, outstanding, missing, receipts: attempts.flatMap(({ binding }) => byReceipt.has(binding) ? [byReceipt.get(binding)] : []),
    eligible: outstanding.length === 0 && missing.length === 0 && pending.length === 0 };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [command, first, second] = process.argv.slice(2);
    if (command === 'policy') {
      assert(second, 'Usage: review-panel.mjs policy <base-sha> <file|--absent>');
      console.log(JSON.stringify(reviewPanelPolicy(first, second === '--absent' ? null : readFileSync(second))));
    } else {
      const input = JSON.parse(readFileSync(first, 'utf8'));
      if (command === 'grants') {
        console.log(JSON.stringify(modelPanelGrants(input)));
      } else {
        assert(['dispatch', 'schedule', 'consolidate', 'published'].includes(command), 'Unknown review-panel operation');
        assert(input.scheduling === undefined, 'Bind scheduling to the original attempt and supply its settlement ledger separately');
        const attempts = reviewPanelAttempts(input);
        if (command === 'dispatch') {
          assert(typeof input.attempt === 'string' && input.ledger === undefined,
            'Use scheduled reservations for a pinned panel');
          console.log(JSON.stringify(attempts));
        } else if (command === 'schedule') {
          console.log(JSON.stringify(modelPanelDispatch(attempts, input.ledger, input.receipts)));
        } else {
          const panel = consolidatePanel(attempts, input.receipts, input.ledger);
          console.log(JSON.stringify(command === 'published'
            ? { source: verifyPanelPublication(panel, input.publication, input.actor), findings: panel.findings } : panel));
        }
      }
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
