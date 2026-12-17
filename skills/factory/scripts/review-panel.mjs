import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { githubHost, githubRoot } from '../../setup-repo/scripts/github-target.mjs';
import { modelPanelGrant, modelPanelGrants } from './panel-scheduling.mjs';

export const panelVersion = 1;
export const panelIntakeVersion = 3;
export const panelBodyLimit = 12000;
const findingLimits = { invariant: 160, trigger: 160, impact: 160, correction: 160, evidence: 256 };
const reviewLimits = { coverage: 240, assessment: 240, checks: 180 };
const locationLimit = 160;
const summaryLimit = 450;
const dispositionLimit = 160;
const evidenceTarget = 160;
const formatFields = new Set(['summary', 'finding', ...Object.keys(findingLimits), ...Object.keys(reviewLimits),
  'location', 'verdict', 'severity', 'disposition evidence']);
const formatProblems = new Set(['missing', 'unsafe', 'over hard limit', 'insufficient']);
export const panelBodyHold = 'The review panel exceeds its publication budget. Use the authorized review path to supply concise findings without removing their evidence.';
export const panelFindingLinkHold = 'The review panel has conflicting finding identities. Verify the prior finding and its current independent evidence.';
export const panelHistoryHold = 'Required reviewer ownership or native history could not be verified. Check the original read-only review evidence; no retry was authorized.';
export const panelRecoveryHold = 'Required reviewer evidence did not qualify for bounded recovery. Check the original review evidence; no retry was authorized.';
export const panelDispatchHold = 'A lens dispatch has unresolved native ownership or capacity. Verify the original settlement; no retry was authorized.';
export const panelFindingGuidance = `Use one line per field; limits are UTF-16 code units. Summary: ${summaryLimit}; invariant, trigger, impact, correction and prior disposition evidence: ${dispositionLimit} each. Finding evidence: aim for ${evidenceTarget}, hard limit ${findingLimits.evidence}. Preserve the precise observation and source (repository-relative path/line or a same-repository HTTPS permalink without query); never include private paths, credentials, logs or unsafe markup.`;
export const panelReviewGuidance = 'Use public exact-candidate evidence only; never quote or paraphrase private plan material. Return verdict (clean, changes_requested, or insufficient_evidence), coverage (240 units: concrete inspected files, contracts, callers or failure modes), assessment (240: why the decision follows, including the strongest objection tested or the boundaries of coverage), and checks (180: observed checks and their limits). Do not invent objections or imply that inspection ran tests. A finding requires severity (P0, P1 or P2) and may include location (160: repository-relative file and line range) when supported.';

class LensFormatError extends Error {
  constructor(lens, field, problem) {
    super(`Review lens ${lens}: ${field} is ${problem}. Supply concise, safe evidence through the authorized review path.`);
  }
}

export const lensFormatHold = (error) => error instanceof LensFormatError ? error.message : undefined;

export function isPanelHoldReason(reason) {
  if ([panelBodyHold, panelFindingLinkHold, panelHistoryHold, panelRecoveryHold, panelDispatchHold].includes(reason)) return true;
  if (typeof reason !== 'string' || reason.length > 176) return false;
  const match = /^Review lens ([a-z][a-z0-9-]{0,31}): ([a-z ]+) is ([a-z ]+)\. Supply concise, safe evidence through the authorized review path\.$/.exec(reason);
  return !!match && formatFields.has(match[2]) && formatProblems.has(match[3]);
}

const hash = (value) => createHash('sha256').update(value).digest('hex');
const binding = (value) => hash(JSON.stringify(value, (_key, current) => current && typeof current === 'object' && !Array.isArray(current)
  ? Object.fromEntries(Object.keys(current).sort().map((key) => [key, current[key]])) : current));
const text = (value, maximum) => typeof value === 'string' && value.trim().length > 0 &&
  value.length <= maximum && !/[\x00-\x1f<>]/.test(value);
const pathComponent = /^(?:[a-z0-9_.-]+|\([a-z0-9_-]+\)|\[(?:\.\.\.)?[a-z0-9_-]+\]|\[\[\.\.\.[a-z0-9_-]+\]\])$/i;
const credential = /\b(?:bearer|basic)\s+\S+|\b(?:gh[pousr]_|github_pat_|npm_|sk-|xox[baprs]-|AKIA|ASIA|eyJ)[\w-]+|-----BEGIN [A-Z ]*PRIVATE KEY-----/i;
const credentialKey = /^(?:[a-z\d]+_)*(?:token|secret|password|passphrase|api[-_ ]?key|credential|authorization)s?(?:_[a-z\d]+)*$/i;
const citationCharacters = { '%28': '(', '%29': ')', '%5b': '[', '%5d': ']' };

function sourcePath(value) {
  return value.split('/').every((part) => part !== '.' && part !== '..' && pathComponent.test(part));
}

function hasCredentialAssignment(value) {
  for (const [, key] of value.matchAll(/\b(api keys?|[a-z\d_-]+)["']?\s*[:=]/gi)) {
    const normalized = key.replace(/([A-Z])([A-Z][a-z])/g, '$1_$2').replace(/([a-z\d])([A-Z])/g, '$1_$2')
      .replace(/[-_]+/g, '_');
    if (credentialKey.test(key) || credentialKey.test(normalized)) return true;
  }
  return false;
}

function safePanelProse(value, candidate) {
  if (/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}<>\\]/u.test(value) ||
    /^\s*\[[^\]]+\]:|&(?:#\d+|#x[\da-f]+|[a-z]+);|(?:^|\s)~\/|\b[\w.+-]+@[\w.-]+\b|\bwww\./i.test(value) ||
    credential.test(value) || hasCredentialAssignment(value) ||
    /^\s*(?:\{\s*"|\[\s*["{\[]|(?:trace|debug|info|warn|error|fatal)\s*[:\[]|\$\s|\d{4}-\d{2}-\d{2}[T ])/i.test(value)) return false;
  const root = `${githubRoot(candidate)}/`;
  const citation = (url) => {
    if (!url.startsWith(root)) return false;
    const [pathname, fragment, extra] = url.slice(root.length).split('#');
    const decoded = pathname.replace(/%28|%29|%5b|%5d/gi, (character) => citationCharacters[character.toLowerCase()]);
    return extra === undefined && (fragment === undefined || /^[a-z0-9_-]+$/i.test(fragment)) &&
      /^(?:blob|tree|issues|pull|commit|actions\/runs)\//.test(decoded) && sourcePath(decoded);
  };
  const rest = value.replace(/(?<!!)\[([a-z0-9 _.-]+)\]\((https:\/\/[^\s()]+)\)/gi,
    (link, label, url) => citation(url) ? label : link)
    .replace(/https:\/\/[^\s`"',;)]+/gi, (url) => citation(url.replace(/\.$/, '')) ? '' : url);
  if (/\]\s*[\[(]|(?:^|[\s`"'(=])\/|\b[a-z][a-z0-9+.-]*:\/|\b(?:file|data|javascript|mailto):/i.test(rest)) return false;
  return !rest.split(/[\s`"',;]+/).some((part) => {
    if (!part.includes('/')) return false;
    const path = part.replace(/[.!?:]$/, '').replace(/^\((.*)\)$/, '$1').replace(/:$/, '')
      .replace(/(?::\d+(?::\d+|-\d+)?|#L\d+(?:-L\d+)?)$/, '');
    return !sourcePath(path);
  });
}

function verifyProse(attempt, field, value, limit) {
  const reject = (problem) => { throw new LensFormatError(attempt.lens.id, field, problem); };
  if (value === undefined || value === null) reject('missing');
  if (typeof value !== 'string') reject('unsafe');
  if (value.length > limit) reject('over hard limit');
  if (!safePanelProse(value, attempt.candidate)) reject('unsafe');
  if (!value.trim()) reject('missing');
}
const sha = (value) => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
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

export function reviewPanelAttempts({ panel, candidate, attempt, priorFindings, intakeVersion }) {
  assert(intakeVersion === undefined || intakeVersion === 2 || intakeVersion === panelIntakeVersion, 'Unknown panel intake version');
  assert(panel?.version === panelVersion && sha(candidate?.head) && sha(candidate?.baseSha) &&
    candidate.baseSha === panel.baseSha && Number.isSafeInteger(candidate.pr) && candidate.pr > 0 &&
    text(candidate.repository, 160) && (candidate.host === undefined || githubHost(candidate.host) === candidate.host) &&
    (text(attempt, 240) || text(attempt?.id, 240)) &&
    (panel.policySha256 === null || /^[a-f0-9]{64}$/.test(panel.policySha256)) &&
    binding(normalizeLenses(panel.lenses)) === binding(panel.lenses), 'Invalid panel binding or incompatible protocol');
  if (panel.policySha256 === null) assert(binding(panel.lenses) === binding(defaults), 'No policy may not override default lenses');
  if (priorFindings !== undefined) assert(Array.isArray(priorFindings) && priorFindings.length > 0 && priorFindings.length <= 6 &&
    priorFindings.every(({ id }) => /^[a-f0-9]{64}$/.test(id)) && new Set(priorFindings.map(({ id }) => id)).size === priorFindings.length,
  'Invalid prior review findings');
  return panel.lenses.map((lens) => {
    const scope = { version: panelVersion, candidate, attempt, lens, policySha256: panel.policySha256,
      ...(intakeVersion !== undefined ? { intakeVersion } : {}),
      ...(priorFindings && { priorFindings }) };
    return { ...scope, binding: binding(scope) };
  });
}

export function verifyLens(attempt, receipt) {
  const rich = attempt.intakeVersion === panelIntakeVersion;
  const modern = rich || attempt.intakeVersion === 2;
  assert(modern || attempt.intakeVersion === undefined, 'Unknown panel intake version');
  assert(receipt?.version === panelVersion && receipt.binding === attempt.binding && receipt.lens === attempt.lens.id &&
    (modern ? receipt.candidate && typeof receipt.candidate === 'object' && !Array.isArray(receipt.candidate) &&
    Object.keys(receipt.candidate).length === Object.keys(attempt.candidate).length &&
    Object.keys(attempt.candidate).every((key) => Object.hasOwn(receipt.candidate, key) && receipt.candidate[key] === attempt.candidate[key])
      : binding(receipt.candidate) === binding(attempt.candidate)) &&
    Object.keys(receipt).every((key) => ['version', 'binding', 'lens', 'candidate', 'summary', 'finding'].includes(key) ||
      rich && (key === 'verdict' || Object.hasOwn(reviewLimits, key)) ||
      ['dispositions', 'replacesFindingId'].includes(key) && attempt.priorFindings), 'Stale, foreign or invalid lens receipt');
  if (modern) verifyProse(attempt, 'summary', receipt.summary, summaryLimit);
  else assert(text(receipt.summary, summaryLimit), 'Stale, foreign or invalid lens receipt');
  if (rich) {
    for (const [field, limit] of Object.entries(reviewLimits)) verifyProse(attempt, field, receipt[field], limit);
    if (!['clean', 'changes_requested', 'insufficient_evidence'].includes(receipt.verdict) ||
        (receipt.verdict === 'changes_requested') !== (receipt.finding !== undefined)) {
      throw new LensFormatError(attempt.lens.id, 'verdict', 'unsafe');
    }
    if (attempt.lens.required && receipt.verdict === 'insufficient_evidence') {
      throw new LensFormatError(attempt.lens.id, 'verdict', 'insufficient');
    }
  }
  if (receipt.finding !== undefined) {
    const f = receipt.finding;
    if (modern) {
      if (!f || typeof f !== 'object' || Array.isArray(f) || Object.keys(f).some((key) =>
        !Object.hasOwn(findingLimits, key) && !(rich && ['severity', 'location'].includes(key)))) {
        throw new LensFormatError(attempt.lens.id, 'finding', 'unsafe');
      }
      for (const [field, limit] of Object.entries(findingLimits)) verifyProse(attempt, field, f[field], limit);
      if (rich) {
        if (!['P0', 'P1', 'P2'].includes(f.severity)) throw new LensFormatError(attempt.lens.id, 'severity', 'unsafe');
        if (f.location !== undefined) verifyProse(attempt, 'location', f.location, locationLimit);
      }
    } else {
      assert(f && typeof f === 'object' && Object.keys(f).length === 5 &&
        Object.keys(findingLimits).every((key) => text(f[key], 160)),
      'A finding requires a concrete invariant, trigger, impact, correction and evidence');
    }
  }
  if (receipt.dispositions !== undefined) {
    const dispositions = receipt.dispositions;
    assert(Array.isArray(dispositions) && dispositions.length <= attempt.priorFindings.length &&
      dispositions.every((item) => item && (modern
        ? Object.keys(item).every((key) => ['id', 'state', 'evidence'].includes(key))
        : Object.keys(item).length === 3) &&
        attempt.priorFindings.some(({ id }) => id === item.id) &&
        ['resolved', 'open'].includes(item.state) && (modern || text(item.evidence, 160))) &&
      new Set(dispositions.map(({ id }) => id)).size === dispositions.length, 'Invalid prior finding dispositions');
    if (modern) for (const { evidence } of dispositions) verifyProse(attempt, 'disposition evidence', evidence, dispositionLimit);
  }
  if (receipt.replacesFindingId !== undefined) assert(receipt.finding &&
    receipt.dispositions?.some(({ id, state }) => id === receipt.replacesFindingId && state === 'open'),
  'A replacement must explicitly disposition its prior finding as open');
  return receipt;
}

export const panelFindingFeedback = (finding) => ({
  cause: `panel-${hash(JSON.stringify(finding.invariant.trim().toLowerCase())).slice(0, 24)}`,
  observation: `${finding.trigger}; ${finding.impact}`, expected: finding.invariant,
  correction: finding.correction, source: finding.evidence,
});
const feedbackId = ({ cause, observation, expected, correction }) =>
  hash(JSON.stringify([cause, observation, expected, correction]));
const findingId = (finding) => feedbackId(panelFindingFeedback(finding));

function richFindingLinks(attempts, receipts) {
  const prior = attempts[0].priorFindings ?? [];
  const priorIds = new Set(prior.map(({ id }) => id));
  const priorByRepair = new Map();
  for (const { id, ...feedback } of prior) {
    if (![feedback.cause, feedback.observation, feedback.expected, feedback.correction]
      .every((value) => typeof value === 'string')) continue;
    const repair = feedbackId(feedback);
    assert(!priorByRepair.has(repair), panelFindingLinkHold);
    priorByRepair.set(repair, id);
  }
  const repairs = new Set();
  const links = new Map();
  for (const { binding: key, lens } of attempts) {
    const receipt = receipts.get(key);
    if (!lens.required || !receipt?.finding) continue;
    const repair = findingId(receipt.finding);
    repairs.add(repair);
    const inherited = priorByRepair.get(repair);
    const explicit = receipt.replacesFindingId;
    assert(!inherited || !explicit || inherited === explicit, panelFindingLinkHold);
    const id = explicit ?? inherited;
    if (!id) continue;
    assert((!links.has(repair) || links.get(repair) === id) &&
      (!priorIds.has(repair) || repair === id), panelFindingLinkHold);
    links.set(repair, id);
  }
  const ids = [...repairs].map((repair) => links.get(repair) ?? repair);
  assert(new Set(ids).size === ids.length, panelFindingLinkHold);
  return new Map([...links].filter(([repair, id]) => repair !== id));
}

function renderRichPanel(candidate, attempts, receipts, findings) {
  const changes = findings.some(({ actionable }) => actionable);
  const lines = [
    `Workloom review panel v${panelVersion} on PR #${candidate.pr}, head ${candidate.head}, base ${candidate.baseSha}.`,
    changes ? 'Recommendation: changes recommended. Required lenses identified the actionable findings below.'
      : 'Recommendation: no actionable findings. Required lenses completed the inspection below without finding a defect that requires a change.',
    '', 'Scope and lens evidence:',
  ];
  for (const { binding: key, lens } of attempts) {
    const row = receipts.get(key);
    const name = `**${lens.id}** (${lens.required ? 'required' : 'advisory'})`;
    lines.push(row ? `- ${name}: ${row.verdict.replaceAll('_', ' ')}. Coverage: ${row.coverage} Assessment: ${row.assessment} Checks: ${row.checks}`
      : `- ${name}: unavailable; not assessed.`);
  }
  if (findings.length) lines.push('', 'Findings:');
  for (const { id, actionable, reports } of findings) {
    const [{ finding }] = reports;
    const severity = reports.map(({ finding }) => finding.severity).sort()[0];
    const evidence = new Set(reports.map(({ finding }) => finding.evidence));
    lines.push(`- **${id} — ${severity} ${actionable ? 'Actionable' : 'Advisory'}** (${reports.map(({ lens }) => lens).join(', ')}): ${finding.invariant}` +
      `${finding.location ? ` (${finding.location})` : ''}. Trigger: ${finding.trigger}. Impact: ${finding.impact}. ` +
      `Correction: ${finding.correction}. Evidence: ${[...evidence].join('; ')}.`);
  }
  return lines;
}

export function consolidatePanel(attempts, receipts, ledger) {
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
  const intake = attempts[0].intakeVersion;
  const rich = intake === panelIntakeVersion;
  const links = rich ? richFindingLinks(attempts, byBinding) : new Map();
  const replacedIds = new Set(links.values());
  const groups = new Map();
  for (const attempt of attempts) {
    const finding = byBinding.get(attempt.binding)?.finding;
    if (!finding) continue;
    const key = rich ? findingId(finding) : binding([finding.invariant, finding.trigger, finding.evidence].map((item) => item.trim().toLowerCase()));
    const group = groups.get(key) ?? { reports: [], actionable: false };
    // Keep a distinct advisory report separate when its repair hash is reserved by a required replacement.
    if (rich) group.id = links.get(key) ?? (replacedIds.has(key) ? hash(`advisory:${key}`) : key);
    group.reports.push({ lens: attempt.lens.id, finding });
    group.actionable ||= attempt.lens.required;
    groups.set(key, group);
  }
  const summaries = attempts.map(({ binding: key, lens }) => `- **${lens.id}** (${lens.required ? 'required' : 'advisory'}): ${byBinding.get(key)?.summary ?? 'unavailable'}`);
  const findings = [...groups.values()];
  const sections = findings.map(({ reports, actionable }) => [
    `- **${actionable ? 'Actionable' : 'Advisory'}** (${reports.map(({ lens }) => lens).join(', ')}): ${reports[0].finding.invariant}`,
    ...reports.map(({ lens, finding: f }) => `  - ${lens}: ${f.trigger}; ${f.impact}. Correction: ${f.correction}. Evidence: ${f.evidence}.`),
  ].join('\n'));
  const { candidate } = attempts[0];
  const dispositions = attempts.flatMap((attempt) => (byBinding.get(attempt.binding)?.dispositions ?? [])
    .map(({ id, state, evidence }) => `- ${attempt.lens.id}: ${id.slice(0, 12)} ${state} - ${evidence}`));
  const body = [...(rich ? renderRichPanel(candidate, attempts, byBinding, findings)
    : [`Workloom review panel v${panelVersion} on head ${candidate.head}, base ${candidate.baseSha}.`,
      ...summaries, '', ...(!findings.some(({ actionable }) => actionable) ? ['No actionable findings.'] : []), ...sections]),
    ...(dispositions.length ? ['', 'Prior finding dispositions:', ...dispositions] : [])].join('\n');
  if (intake !== undefined) assert(Buffer.byteLength(body) <= panelBodyLimit, panelBodyHold);
  return { candidate, body, bodySha256: hash(body), findings,
    ...(links.size && { findingLinks: Object.fromEntries(links) }) };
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
