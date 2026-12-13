import { createHash } from 'node:crypto';

const text = (value, limit = 400) => typeof value === 'string' && value.trim() && value.length <= limit;
const key = (value) => typeof value === 'string' && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value) && value.length <= 80;
const sha = (value) => /^[a-f0-9]{40}$/.test(value ?? '');
const hash = (value) => /^[a-f0-9]{64}$/.test(value ?? '');
export const correctionDigest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const correctionDispositions = Object.freeze(['source', 'receipt', 'external', 'advisory']);
const priority = { P0: 0, P1: 1, P2: 2 };

export function correctionFinding(row) {
  if (!row || !key(row.key) || !Object.hasOwn(priority, row.severity) ||
      !correctionDispositions.includes(row.disposition) ||
      !['location', 'rationale', 'untested'].every((field) => text(row[field])) ||
      row.severity === 'P2' && !['source', 'advisory'].includes(row.disposition)) return null;
  const out = Object.fromEntries(['key', 'severity', 'disposition', 'location', 'rationale', 'untested']
    .map((field) => [field, row[field].trim()]));
  if (row.disposition === 'source') {
    if (!text(row.fix)) return null;
    out.fix = row.fix.trim();
    if (row.severity === 'P2') {
      if (!text(row.verification)) return null;
      out.verification = row.verification.trim();
    } else {
      if (!row.check ||
        !['negative', 'positive', 'failure'].every((field) => text(row.check[field], 160)) ||
        row.check.negative.trim() === row.check.positive.trim() || /\r|\n/.test(row.check.failure)) return null;
      out.check = Object.fromEntries(['negative', 'positive', 'failure'].map((field) => [field, row.check[field].trim()]));
    }
  } else if (['external', 'receipt'].includes(row.disposition)) {
    if (!['missing', 'owner', 'reopen'].every((field) => text(row[field]))) return null;
    for (const field of ['missing', 'owner', 'reopen']) out[field] = row[field].trim();
    if (row.provider !== undefined) {
      if (row.provider?.kind !== 'check-run' || !text(row.provider.name, 160) ||
          !Number.isSafeInteger(row.provider.appId) || row.provider.appId < 1) return null;
      out.provider = { kind: 'check-run', name: row.provider.name.trim(), appId: row.provider.appId };
    }
  }
  return out;
}

const candidateMatches = (a, b) => a?.headSha === b?.headSha && a?.baseSha === b?.baseSha && a?.inputs === b?.inputs;

// Observations are supplied by the existing check/authority owner, never by the repairing worker.
export function evaluateCorrectionEvidence({ findings, candidate, observations = [], attempts = [], remaining }) {
  if (!sha(candidate?.headSha) || !sha(candidate?.baseSha) || !hash(candidate?.inputs) ||
      !Array.isArray(findings) || !Array.isArray(attempts) || !Array.isArray(observations) ||
      !Number.isSafeInteger(remaining) || remaining < 0) throw new Error('Invalid correction evidence binding.');
  const groups = new Map(), deferred = new Map(), gaps = [];
  for (const finding of findings) {
    const row = correctionFinding(finding.correction);
    const invariant = finding.behavioral?.invariant;
    if (!row || !key(invariant)) {
      gaps.push({ id: finding.id, disposition: 'unclassified' });
      continue;
    }
    if (row.disposition === 'advisory') continue;
    if (row.severity === 'P2') {
      const id = correctionDigest([invariant, row.key]);
      if (!deferred.has(id)) deferred.set(id, { id, invariant, finding });
      continue;
    }
    if (!groups.has(invariant)) groups.set(invariant, []);
    groups.get(invariant).push(finding);
  }
  const ordered = [...groups].map(([invariant, members]) => ({
    invariant, findings: members.sort((a, b) => priority[a.correction.severity] - priority[b.correction.severity]),
  })).sort((a, b) => priority[a.findings[0].correction.severity] - priority[b.findings[0].correction.severity]);
  for (const { invariant, findings: blocking } of ordered) {
    for (const { correction } of blocking) deferred.delete(correctionDigest([invariant, correction.key]));
  }
  const result = (action, detail = {}) => ({ action, ...detail, groups: ordered, deferred: [...deferred.values()], gaps });
  if (attempts.some(({ effect }) => effect === 'unknown')) return result('reconcile');

  // A receipt or external requirement stays visible even when related source defects are repairable.
  const prerequisites = ordered.flatMap(({ findings }) => findings)
    .filter(({ correction }) => ['external', 'receipt'].includes(correction.disposition));
  const missing = prerequisites.filter(({ correction }) => !observations.some((receipt) =>
    receipt.kind === 'live-prerequisite' && receipt.finding === correction.key && receipt.owner === correction.owner &&
    hash(receipt.evidence) && candidateMatches(receipt.candidate, candidate)));
  if (missing.length) return result(missing.some(({ correction }) => correction.disposition === 'external') ? 'hold' : 'refresh', { missing });
  if (gaps.length) return result('inspect');
  if (prerequisites.length) return result('reassess');
  if (!ordered.length) return result('proceed');
  if (!remaining) return result('exhausted');

  const group = ordered[0];
  if (group.findings.some((finding) => !candidateMatches(finding.candidate, candidate))) return result('refresh');
  const checks = group.findings.map(({ correction }) => correction.check);
  const evidence = checks.map((check) => observations.find((receipt) =>
    receipt.kind === 'reproduced' && receipt.check === correctionDigest(check) && hash(receipt.evidence) &&
    candidateMatches(receipt.candidate, candidate))?.evidence);
  if (evidence.some((entry) => !entry)) return result('reproduce', { group, checks });
  // Previously observed causal inputs don't become new when reordered, relabelled, or checked on a new commit.
  const previous = new Set(attempts.flatMap(({ evidence }) => evidence ?? []));
  const identities = [...new Set(evidence)].sort();
  if (identities.every((entry) => previous.has(entry))) return result('stalled', { group });
  return result('repair', { group, attempt: { invariant: group.invariant, candidate, evidence: identities, checks } });
}
