import { createHash } from 'node:crypto';

const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const text = (value) => typeof value === 'string' && value.trim() && value.length <= 400;
const key = (value) => text(value) && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value);
const sha = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const priorities = ['P0', 'P1', 'P2'];
const kinds = ['source', 'receipt', 'external', 'inspection'];
const evidenceKinds = ['behavior', 'contract', 'live', 'fixture', 'verification-path', 'missing'];

export function correctionFinding(value) {
  if (!value || !key(value.invariant) || !key(value.findingKey) ||
      !priorities.includes(value.severity) || !kinds.includes(value.disposition) ||
      !['location', 'trigger', 'expected', 'observed', 'impact', 'rationale', 'limits', 'nextCheck']
        .every((name) => text(value[name])) ||
      value.expected === value.observed || !text(value.evidence?.source) ||
      !evidenceKinds.includes(value.evidence.kind) ||
      (value.evidence.version !== undefined && !sha(value.evidence.version)) ||
      (value.owner !== undefined && !text(value.owner))) return null;
  const { invariant, findingKey, severity, disposition, location, trigger, expected, observed,
    impact, rationale, limits, nextCheck, owner, evidence, recheck } = value;
  const check = recheck?.kind === 'github-check' && text(recheck.name) &&
    Number.isSafeInteger(recheck.appId) && recheck.appId > 0 ? { kind: recheck.kind, name: recheck.name, appId: recheck.appId } : null;
  const range = evidence.range && ['head', 'base'].includes(evidence.range.revision) && text(evidence.range.path) &&
    Number.isSafeInteger(evidence.range.start) && Number.isSafeInteger(evidence.range.end) &&
    evidence.range.start > 0 && evidence.range.end >= evidence.range.start
    ? { revision: evidence.range.revision, path: evidence.range.path, start: evidence.range.start, end: evidence.range.end } : null;
  return { invariant, findingKey, severity, disposition, location, trigger, expected, observed,
    impact, rationale, limits, nextCheck, owner: owner ?? 'unknown',
    evidence: { source: evidence.source, kind: evidence.kind, ...(evidence.version && { version: evidence.version }),
      ...(range && { range }) },
    ...(check && { recheck: check }) };
}

const sourceEvidence = (finding) => finding.evidence.version &&
  ['behavior', 'contract', 'live'].includes(finding.evidence.kind);
const identity = (finding) => finding.evidence.version;

// Attempts are retained before dispatch. An unknown write remains spent and cannot
// be retried through this classifier; the owning effect ledger must reconcile it.
export function correctionAdmission(findings, attempts = [], { remaining = Infinity, relatedLimit = Infinity, candidate } = {}) {
  const ordered = findings.map((finding) => ({ ...finding, assessment: correctionFinding(finding.assessment) }))
    .sort((a, b) => priorities.indexOf(a.assessment?.severity ?? 'P1') - priorities.indexOf(b.assessment?.severity ?? 'P1'));
  const groups = new Map(), deferred = [], holds = [];
  for (const finding of ordered) {
    const row = finding.assessment;
    if (row?.severity === 'P2' && !finding.required && sourceEvidence(row)) {
      deferred.push(finding);
      continue;
    }
    if (!row || row.severity === 'P2' || row.disposition === 'inspection' ||
        row.disposition === 'source' && !sourceEvidence(row)) {
      if (finding.required) {
        holds.push({ disposition: 'inspection', finding, reason: 'A blocking finding lacks verified causal evidence; inspect the affected entry point read-only.' });
      }
      continue;
    }
    if (!finding.required) continue;
    if (row.disposition !== 'source') {
      holds.push({ disposition: row.disposition, finding,
        reason: `${row.invariant}: ${row.observed}. Need ${row.expected}. Owner/provider: ${row.owner}. Next read-only check: ${row.nextCheck}` });
      continue;
    }
    if (candidate !== undefined && finding.candidate !== candidate) {
      holds.push({ disposition: 'receipt', finding, reason: `${row.invariant}: current candidate evidence is missing. Owner/provider: Council. Next read-only check: ${row.nextCheck}` });
      continue;
    }
    const group = groups.get(row.invariant) ?? { invariant: row.invariant, previous: attempts.filter(({ invariant }) => invariant === row.invariant),
      findings: [], evidence: [] };
    group.findings.push(finding);
    group.evidence.push(identity(row));
    groups.set(row.invariant, group);
  }
  const repairs = [];
  for (const group of groups.values()) {
    group.evidence = [...new Set(group.evidence)].sort();
    if (attempts.some(({ state }) => state === 'unknown')) {
      holds.push({ disposition: 'inspection', reason: 'Prior source write is unknown; reconcile read-only before any correction.' });
    } else if (group.previous.length && !group.evidence.some((receipt) =>
      !group.previous.some(({ evidence }) => evidence.includes(receipt)))) {
      holds.push({ disposition: 'inspection', reason: `${group.invariant}: no materially new causal evidence. Next read-only check: ${group.findings[0].assessment.nextCheck}` });
    } else if (group.previous.length >= relatedLimit) {
      holds.push({ disposition: 'inspection', reason: `${group.invariant}: the related-correction threshold requires replan before another source write.` });
    } else if (remaining > 0) {
      repairs.push(group);
    } else {
      holds.push({ disposition: 'inspection', reason: `${group.invariant}: correction budget exhausted.` });
    }
  }
  const dispatches = { repair: repairs.length, receipt: 0, external: 0, inspection: 0, deferred: deferred.length };
  for (const { disposition } of holds) dispatches[disposition]++;
  return { repairs, deferred, holds, dispatches };
}

export function deferredIssueKey(repository, { invariant, findingKey }) {
  return hash([repository.toLowerCase(), invariant, findingKey]);
}

export function correctionDetail({ assessment: row, text: finding }, candidate) {
  if (!row) return finding;
  return `${row.severity} — ${finding}\nCandidate: ${candidate}; location: ${row.location}; invariant: ${row.invariant}; disposition: ${row.disposition}.\n` +
    `Trigger: ${row.trigger}; expected: ${row.expected}; observed: ${row.observed}. Evidence (${row.evidence.kind}): ${row.evidence.source}.\n` +
    `Impact: ${row.impact}. Severity rationale: ${row.rationale}. Not verified: ${row.limits}. Next check: ${row.nextCheck}.`;
}

export function focusedCorrectionChecks(groups, checks, beforeHead, afterHead) {
  if (!beforeHead || !afterHead || beforeHead === afterHead || !Array.isArray(checks) ||
      checks.length !== groups.length) return null;
  const receipts = groups.map(({ invariant }) => {
    const matching = checks.filter((row) => row?.invariant === invariant);
    const row = matching[0];
    if (matching.length !== 1 || row.beforeHead !== beforeHead || row.afterHead !== afterHead ||
        !['failure', 'rejection', 'success'].every((field) => text(row[field])) ||
        new Set([row.failure, row.rejection, row.success]).size !== 3) return null;
    return { invariant, beforeHead, afterHead, observation: hash([row.failure, row.rejection, row.success]) };
  });
  return receipts.every(Boolean) ? receipts : null;
}

export async function trackDeferredIssues({ findings, scope, reviewUrl, headSha, owner, signal, read, claim }) {
  const result = [];
  const seen = new Set();
  for (const finding of findings) {
    const id = deferredIssueKey(scope.repository, finding.assessment);
    if (seen.has(id)) continue;
    seen.add(id);
    const entry = { invariant: finding.assessment.invariant, finding: finding.assessment.findingKey };
    try {
      signal?.throwIfAborted();
      if (!owner) throw new Error('Same-repository Issue owner is unavailable.');
      const request = { scope, id, reviewUrl, headSha, finding, signal };
      const receipt = read(`${id}:verified`);
      const existing = await owner.find(request, receipt);
      if (existing) {
        if (receipt && receipt.url !== existing.url) throw new Error('Issue owner readback differs from the retained link.');
        if (!receipt && !claim(`${id}:verified`, { url: existing.url }) &&
            read(`${id}:verified`)?.url !== existing.url) throw new Error('Issue owner readback has a competing claim.');
        result.push({ ...entry, url: existing.url });
        continue;
      }
      if (read(`${id}:intent`) || receipt) throw new Error('Prior issue creation is unverified; no retry was performed.');
      if (!claim(`${id}:intent`, { reviewUrl, headSha })) throw new Error('Issue creation has a competing intent; reconcile read-only.');
      const created = await owner.create(request);
      const verified = await owner.find(request, created);
      if (!created?.url || verified?.url !== created.url || !claim(`${id}:verified`, { url: verified.url })) {
        throw new Error('Issue creation could not be verified; reconcile read-only.');
      }
      result.push({ ...entry, url: verified.url });
    } catch (error) {
      signal?.throwIfAborted();
      result.push({ ...entry, gap: text(error?.message) ? error.message : 'Issue owner could not verify tracking.' });
    }
  }
  return result;
}
