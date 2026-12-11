import assert from 'node:assert/strict';
import { digest } from '../journal.mjs';
import { sanitizeText } from './sanitize.mjs';

export const issueAcceptance = (issue, number) => {
  assert(issue?.number === number && typeof issue.title === 'string' && typeof issue.body === 'string',
    'Original issue acceptance could not be read completely.');
  return digest([issue.number, issue.title, issue.body]);
};

export const boundedText = (value, limit = 1_500) => sanitizeText(value).slice(0, limit);

export const planDefaults = ['architecture', 'engineering', 'security'];
export const validPlanLenses = (lenses) => Array.isArray(lenses) && lenses.length > 0 && lenses.length <= 8 &&
  lenses.every((lens) => typeof lens === 'string' && /^[\w-]{1,40}$/.test(lens)) && new Set(lenses).size === lenses.length;
const bytes = (value) => Buffer.byteLength(JSON.stringify(value));
const text = (value, max = 4_000) => typeof value === 'string' && value.trim() && Buffer.byteLength(value) <= max;
const idPattern = /^[a-f0-9]{16}$/;
export class PlanEvidenceOverflow extends Error {}

export function canonicalPlan(plan) {
  const clean = sanitizeText(plan).replace(/\r\n?/g, '\n').trim();
  return clean && bytes(clean) <= 36_000 ? clean : null;
}

export const planContext = (scope, acceptance, baseSha) => ({
  target: digest([scope.host ?? 'github.com', scope.repository, scope.issue, scope.base, scope.endpoint ?? 'draft']),
  acceptance, baseSha,
});
export const planRevision = (context, plan) => digest([context, digest(plan)]);
export const planJournalKey = (itemKey, runId) => `${itemKey ?? 'v2'}:plan:${runId}`;

export function validAcceptedPlan(receipt, context, lenses, assessment) {
  if (!receipt?.context || receipt.version !== 2 || receipt.accepted !== true ||
      digest(receipt.context) !== digest(context) || !receipt.plan || canonicalPlan(receipt.plan) !== receipt.plan ||
      receipt.revision !== planRevision(context, receipt.plan) ||
      !Number.isSafeInteger(receipt.round) || receipt.round < 1 || receipt.round > 5 ||
      !Array.isArray(receipt.panel) || receipt.panel.length !== lenses.length ||
      !lenses.every((lens, index) => {
        const entry = receipt.panel[index];
        return entry?.lens === lens && entry.verdict === 'clean' && entry.revision === receipt.revision;
      })) return false;
  return !assessment || assessment.complete && !assessment.outstanding.length &&
    assessment.revision === receipt.revision && digest(assessment.panel) === digest(receipt.panel);
}

export function planDraftResponses(raw, outstanding, plan, priorPlan) {
  assert(raw?.blocked === false && Array.isArray(raw.responses) && raw.responses.length === outstanding.length &&
    bytes(raw.responses) <= 24_000, 'Draft must address each open Plan finding within the evidence bound.');
  const responses = new Map(raw.responses.map((response) => [response?.id, response]));
  const bound = outstanding.map(({ id }) => {
    const response = responses.get(id);
    const evidence = sanitizeText(response?.evidence).trim();
    const source = sanitizeText(response?.source).trim();
    assert(text(evidence) && (response.kind === 'revision' && plan.includes(evidence) && !priorPlan.includes(evidence) ||
      response.kind === 'fact' && text(source, 1_000) || response.kind === 'impediment'),
    'Draft response needs an exact changed passage, a verified fact with its source, or a specific impediment.');
    return { id, kind: response.kind, evidence, ...(response.kind === 'fact' && { source }) };
  });
  assert(bytes(bound) <= 24_000, 'Draft responses exceed the private evidence bound.');
  return bound;
}

export function planLensResult(raw, lens, revision, outstanding) {
  if (raw && bytes(raw) > 24_000) throw new PlanEvidenceOverflow('Plan lens response exceeds its bound.');
  assert(raw && raw.revision === revision && ['clean', 'changes_requested', 'conflict', 'blocked'].includes(raw.verdict) &&
    Array.isArray(raw.findings) && Array.isArray(raw.dispositions) && typeof raw.advisoryNotes === 'string', 'Invalid Plan lens response.');
  const findings = raw.findings.map((finding) => {
    const { kind } = finding ?? {};
    assert(['revision', 'fact', 'decision', 'external'].includes(kind), 'Unclassified consequential Plan finding.');
    const fields = ['requirement', 'source', 'correction', 'action',
      ...(kind === 'decision' ? ['opposingRequirement', 'opposingSource'] : []),
      ...(kind === 'external' ? ['owner'] : [])];
    const clean = Object.fromEntries(fields.map((key) => [key, sanitizeText(finding[key]).trim()]));
    if (fields.some((key) => Buffer.byteLength(clean[key]) > (key === 'correction' || key === 'owner' ? 200 : 4_000))) {
      throw new PlanEvidenceOverflow('Plan finding exceeds its bound.');
    }
    assert(fields.every((key) => text(clean[key])),
      'Consequential Plan finding must include complete sourced constraints and a specific next action.');
    return { id: digest([lens, clean.source, clean.requirement]).slice(0, 16), lens, origin: revision, kind, ...clean };
  });
  assert(raw.verdict === (findings.some(({ kind }) => kind === 'decision') ? 'conflict' :
    findings.some(({ kind }) => kind === 'external') ? 'blocked' : findings.length ? 'changes_requested' : 'clean'),
  'Plan verdict does not match its consequential findings.');
  const owned = new Set(outstanding.filter((finding) => finding.lens === lens).map(({ id }) => id));
  const seen = new Set();
  const dispositions = raw.dispositions.map((entry) => {
    const evidence = sanitizeText(entry?.evidence).trim();
    assert(owned.has(entry?.id) && idPattern.test(entry.id) && !seen.has(entry.id) &&
      ['verified-resolved', 'open'].includes(entry.status) && text(evidence), 'Invalid Plan finding disposition.');
    seen.add(entry.id);
    return { id: entry.id, status: entry.status, evidence };
  });
  return { lens, revision, verdict: raw.verdict, findings, dispositions };
}

export function assessPlan({ results, outstanding, revision, complete, responses = [] }) {
  const open = new Map(outstanding.map((finding) => [finding.id, finding]));
  const initial = new Set(open.keys());
  const added = new Set();
  const closed = new Map();
  const answered = new Map(responses.map((response) => [response.id, response]));
  for (const result of results) {
    for (const finding of result.findings) {
      if (!initial.has(finding.id)) added.add(finding.id);
      const prior = open.get(finding.id);
      open.set(finding.id, { ...finding, origin: prior?.origin ?? finding.origin });
    }
    if (!complete) continue;
    for (const entry of result.dispositions) {
      const finding = open.get(entry.id);
      if (finding?.lens === result.lens && entry.status === 'verified-resolved' &&
          finding.origin !== revision && answered.get(entry.id)?.kind !== 'impediment' && answered.has(entry.id) &&
          !result.findings.some(({ id }) => id === entry.id)) {
        closed.set(entry.id, { ...entry, lens: result.lens, response: answered.get(entry.id) });
        open.delete(entry.id);
      }
    }
  }
  const assessment = { complete, revision, outstanding: [...open.values()], added: [...added],
    closed: [...closed.values()], panel: results.map(({ lens, revision, verdict }) => ({ lens, revision, verdict })) };
  assert(bytes(assessment) <= 24_000, 'Plan finding ledger exceeds its bound; reconcile the private evidence before a fresh review.');
  return assessment;
}

// Outstanding IDs are independent of narrative history. Interrupted panels contribute blockers only.
export function readPlanEvidence(journal, key) {
  if (!journal || !key) return {};
  const settled = journal.read(`${key}:settled`);
  if (settled) return settled;
  let latest;
  for (let round = 1; round <= 5; round++) {
    const panel = journal.read(`${key}:panel:${round}`);
    if (!panel) break;
    const results = panel.lenses.map((lens) => journal.read(`${key}:lens:${round}:${lens}`)).filter(Boolean);
    const assessment = journal.read(`${key}:assessment:${round}`);
    try {
      latest = { context: panel.context, round, ...(assessment ??
        assessPlan({ results: results.filter((result) => !result.overflow), outstanding: panel.outstanding,
          revision: panel.revision, complete: false })), ...(results.some(({ overflow }) => overflow) && { kind: 'overflow' }) };
      if (!latest.complete) latest.finding = planImpediment(latest.outstanding);
    } catch {
      latest = { context: panel.context, round, kind: 'overflow' };
    }
  }
  return latest ?? {};
}

export const planImpediment = (findings) => findings.find(({ kind }) => kind === 'decision') ??
  findings.find(({ kind }) => kind === 'external');

export function readItemEvidence(journal, itemKey) {
  const prefix = `${itemKey}:`;
  const entries = journal.keysWithPrefix(prefix).map((key) => [key.slice(prefix.length), journal.read(key)]);
  const writes = entries.filter(([key]) => /^write:\d+$/.test(key)).map(([, value]) => value)
    .sort((a, b) => a.ordinal - b.ordinal);
  const panels = entries.filter(([key]) => /^panel:\d+$/.test(key)).map(([, value]) => value)
    .sort((a, b) => a.sequence - b.sequence);
  const byKey = new Map(entries);
  const assessments = [];
  for (const { sequence, lenses } of panels) {
    const settled = byKey.get(`assessment:${sequence}`) ?? byKey.get(`observed-findings:${sequence}`);
    if (settled) {
      assessments.push(settled);
      continue;
    }
    const partial = (lenses ?? []).map((lens) => byKey.get(`lens-findings:${sequence}:${lens}`)).filter(Boolean);
    if (!partial.length) continue;
    const previous = assessments.at(-1);
    const open = new Map((previous?.outstanding ?? []).map((finding) => [finding.id, finding]));
    for (const receipt of partial) {
      for (const finding of receipt.outstanding ?? []) open.set(finding.id, finding);
    }
    const outstanding = [...open.values()];
    const blocker = previous?.blocker ?? partial.find((receipt) => receipt.blocker)?.blocker ??
      (Buffer.byteLength(JSON.stringify(outstanding)) > 24_000 ? 'Interrupted review exceeds the bounded finding ledger.' : undefined);
    assessments.push({ sequence, outstanding, ...(blocker && { blocker }) });
  }
  return {
    writes,
    panels,
    assessments,
    outcomes: new Map(entries.filter(([key]) => key.startsWith('outcome:')).map(([, value]) => [value.ordinal, value])),
    reviews: entries.filter(([key]) => /^review:\d+$/.test(key)).map(([, value]) => value)
      .sort((a, b) => a.sequence - b.sequence),
  };
}

export function itemProgress(item, maximum) {
  const consumed = item.writes.filter((write) => write.ordinal > 0).length;
  const fullPanels = item.panels.filter((panel) => panel.mode === 'full').length;
  const deltaPanels = item.panels.filter((panel) => panel.mode === 'delta').length;
  return {
    repairs: { maximum, consumed, remaining: Math.max(0, maximum - consumed) },
    reviewPanels: { full: fullPanels, delta: deltaPanels, latest: item.panels.at(-1)?.mode ?? null,
      reason: item.panels.at(-1)?.reason ?? null },
  };
}

function addFindings(open, lens, text) {
  const clean = sanitizeText(text);
  assert(clean && clean.length <= 4_000, 'Independent blocking findings are absent or exceed the evidence bound.');
  const id = digest([lens, clean]).slice(0, 16);
  open.set(id, { id, lens, text: clean });
}

export function assessFindings(results, previous) {
  const open = new Map(previous.map((finding) => [finding.id, finding]));
  const resolved = [];
  for (const result of results) {
    for (const disposition of Array.isArray(result.dispositions) ? result.dispositions : []) {
      const finding = open.get(disposition?.id);
      if (finding?.lens === result.lens && disposition.status === 'verified-resolved' &&
          ['clean', 'changes_requested'].includes(result.verdict) &&
          typeof disposition.evidence === 'string' && disposition.evidence.trim()) {
        open.delete(finding.id);
        resolved.push({ id: finding.id, lens: finding.lens, evidence: boundedText(disposition.evidence, 400) });
      }
    }
    if (result.verdict === 'changes_requested') {
      const individual = Array.isArray(result.findings) ? result.findings : [];
      const findings = individual.length ? individual : [result.blockingFindings || result.summary];
      for (const text of findings) addFindings(open, result.lens, text);
    }
  }
  const outstanding = [...open.values()];
  assert(Buffer.byteLength(JSON.stringify({ outstanding, resolved })) <= 24_000,
    'Independent findings exceed the bounded review evidence; manual reconciliation is required.');
  return { outstanding, resolved: resolved.filter(({ id }) => !open.has(id)) };
}

export function completeDiff(diff) {
  return Boolean(diff && diff.truncated !== true && Array.isArray(diff.files) &&
    typeof diff.patch === 'string' && (diff.patch.trim() || diff.files.length === 0) &&
    !diff.patch.includes('...[diff truncated at '));
}

const broadContractPath = /(?:^|\/)(?:AGENTS\.md|APPROVALS\.(?:md|ya?ml)|CODEOWNERS|package(?:-lock)?\.json|[^/]+\.schema\.json|extension\.json)$|^\.github\/|^skills\/[^/]+\/(?:SKILL\.md$|references\/.*contract\.md$)/i;
export const touchesBroadContract = (files) => files.some((file) => broadContractPath.test(file));
