import assert from 'node:assert/strict';
import { digest } from '../journal.mjs';
import { sanitizeText } from './sanitize.mjs';

export const issueAcceptance = (issue, number) => {
  assert(issue?.number === number && typeof issue.title === 'string' && typeof issue.body === 'string',
    'Original issue acceptance could not be read completely.');
  return digest([issue.number, issue.title, issue.body]);
};

export const boundedText = (value, limit = 1_500) => sanitizeText(value).slice(0, limit);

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
    const settled = byKey.get(`assessment:${sequence}`) ?? byKey.get(`review:${sequence}`) ?? byKey.get(`observed-findings:${sequence}`);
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

function addFindings(open, result, text, candidate) {
  const { lens } = result;
  const clean = sanitizeText(text);
  assert(clean && clean.length <= 4_000, 'Independent blocking findings are absent or exceed the evidence bound.');
  const id = digest([lens, clean]).slice(0, 16);
  const observations = Array.isArray(result.observations) ? result.observations : [];
  const matches = observations.filter((row) => row?.finding === text);
  const row = matches.length === 1 ? matches[0] : null;
  const fields = ['invariant', 'trigger', 'expected', 'observed', 'evidence'];
  const behavioral = row && fields.every((key) => typeof row[key] === 'string' && row[key].trim() &&
    row[key].length <= 400) && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(row.invariant) &&
    row.expected !== row.observed
    ? Object.fromEntries(fields.map((key) => [key, boundedText(row[key], 400).trim()])) : null;
  if (!open.has(id) || behavioral) {
    open.set(id, { id, lens, text: clean, ...(candidate && { candidate }), ...(behavioral && { behavioral }) });
  }
}

export function assessFindings(results, previous, candidate) {
  const open = new Map(previous.map((finding) => [finding.id, finding]));
  const resolved = [];
  for (const result of results) {
    for (const disposition of Array.isArray(result.dispositions) ? result.dispositions : []) {
      const finding = open.get(disposition?.id);
      if (finding?.lens === result.lens && disposition.status === 'verified-resolved' &&
          ['clean', 'changes_requested'].includes(result.verdict) &&
          typeof disposition.evidence === 'string' && disposition.evidence.trim()) {
        open.delete(finding.id);
        resolved.push({ id: finding.id, lens: finding.lens, evidence: boundedText(disposition.evidence, 400),
          ...(finding.behavioral && { behavioral: finding.behavioral, candidate, failedOn: finding.candidate }) });
      }
    }
    if (result.verdict === 'changes_requested' || result.verdict === 'conflict') {
      const individual = Array.isArray(result.findings) ? result.findings : [];
      const findings = individual.length ? individual : result.verdict === 'conflict'
        ? (result.blockingFindings ? [result.blockingFindings] : []) : [result.blockingFindings || result.summary];
      for (const text of findings) addFindings(open, result, text, candidate);
    }
  }
  const outstanding = [...open.values()];
  assert(Buffer.byteLength(JSON.stringify({ outstanding, resolved })) <= 24_000,
    'Independent findings exceed the bounded review evidence; manual reconciliation is required.');
  return { outstanding, resolved: resolved.filter(({ id }) => !open.has(id)) };
}

export function reopenedInvariants(outstanding, verifiedReviews, candidate) {
  return outstanding.flatMap((finding) => {
    const behavior = finding.behavioral;
    if (!behavior || finding.candidate?.headSha !== candidate.headSha ||
        finding.candidate?.patchHash !== candidate.patchHash) return [];
    for (const review of verifiedReviews.toReversed()) {
      if (review.headSha === candidate.headSha || review.baseSha !== candidate.baseSha || review.inputs !== candidate.inputs) continue;
      const fix = review.resolved?.find((row) => row.candidate?.headSha === review.headSha &&
        row.failedOn?.headSha !== review.headSha && row.failedOn?.patchHash &&
        ['invariant', 'trigger', 'expected'].every((key) => row.behavioral?.[key] === behavior[key]));
      if (fix) return [{ finding, fix, verifiedAt: review.headSha, url: review.publication.url }];
    }
    return [];
  });
}

export function completeDiff(diff) {
  return Boolean(diff && diff.truncated !== true && Array.isArray(diff.files) &&
    typeof diff.patch === 'string' && (diff.patch.trim() || diff.files.length === 0) &&
    !diff.patch.includes('...[diff truncated at '));
}

const broadContractPath = /(?:^|\/)(?:AGENTS\.md|APPROVALS\.(?:md|ya?ml)|CODEOWNERS|package(?:-lock)?\.json|[^/]+\.schema\.json|extension\.json)$|^\.github\/|^skills\/[^/]+\/(?:SKILL\.md$|references\/.*contract\.md$)/i;
export const touchesBroadContract = (files) => files.some((file) => broadContractPath.test(file));
