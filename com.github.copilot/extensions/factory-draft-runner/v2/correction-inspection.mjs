import { correctionAdmission, correctionClassification } from '../../../../skills/factory/scripts/correction-admission.mjs';
import { digest } from '../journal.mjs';
import { byteHash, explainFinding, retainedReviewChain, validSourceSelector } from './evidence.mjs';
import { classificationSchema } from './prompts.mjs';
import { sanitizeText } from './sanitize.mjs';

export const inspectionHold = /^Correction inspect: [a-f0-9]{16}: missing verified classification\.(?: [a-f0-9]{16}: missing verified classification\.)*$/;
const pageSize = 12;
export const inspectionLimit = 4 * pageSize;
const same = (a, b) => a != null && b != null && digest(a) === digest(b);
const evidenceKinds = ['observed', 'live', 'fixture', 'declared', 'supported'];
const candidateFields = ['headSha', 'baseSha', 'inputs', 'patchHash'];
const sameFinding = (old, finding) => !old.classification && !old.classificationConflict &&
  old.id === finding.id && old.identity === finding.identity && old.lens === finding.lens &&
  old.text === finding.text && same(old.behavioral, finding.behavioral) && same(old.candidate, finding.candidate);

export function repairableReviewSubset(gate, attempts, candidate) {
  if (gate?.action !== 'inspect') return;
  const findings = gate.groups.flatMap((group) => group.findings);
  const source = findings.filter((finding) => finding.classification?.kind === 'source' &&
    !finding.classificationConflict && same(finding.candidate, candidate));
  const repair = correctionAdmission(source, attempts, { candidate });
  if (repair.action === 'repair') {
    const admitted = new Set(source.map(({ id }) => id));
    return { repair, deferred: findings.filter(({ id }) => !admitted.has(id)) };
  }
}

export function inspectionSelection({ findings, candidate, panel, evidence, read }) {
  const ids = findings.map(({ id }) => id);
  if (!ids.length || ids.length > inspectionLimit || new Set(ids).size !== ids.length || !findings.every((finding) =>
    /^[a-f0-9]{16}$/.test(finding.id) && finding.behavioral?.invariant &&
    finding.classificationRequired && !finding.classification && !finding.classificationConflict)) return;
  const carried = [];
  for (const finding of findings) {
    if (same(finding.candidate, candidate)) continue;
    const origin = evidence.panels.findLast((prior) => {
      if (prior.sequence >= panel.sequence || prior.pr !== panel.pr) return false;
      const review = evidence.candidateReviews.get(prior.sequence);
      if (!review?.publication || !same(review.round?.candidate, finding.candidate) ||
          !review.outstanding.some((old) => sameFinding(old, finding))) return false;
      const chain = retainedReviewChain(prior, read, evidence.panels, evidence);
      return chain && chain.every(({ panel: member }) => !evidence.rejectedReviews.has(member.sequence));
    });
    if (!origin) return;
    const review = evidence.candidateReviews.get(origin.sequence);
    carried.push({ id: finding.id, panel: digest(origin), outcome: review.outcome });
  }
  return { ids, ...(carried.length && { carried }), ...(ids.length > pageSize && { pageSize }) };
}

export const inspectionKey = (candidate) => `correction-inspection:v1:${digest(candidate)}`;
export const settledInspectionRecovery = 'automatic-settled-inspection-recovery:v1';
export const correctedInspectionKey = (key) => `${key}:corrected-contract`;
export const inspectionProtocolKey = (key) => `${key}:partial-v1`;
export const inspectionBinding = (candidate, panel, publication, selection) =>
  ({ candidate, panel: digest(panel), review: digest(publication), ...selection });

export function inspectionPages(key, binding, ids, size = ids.length) {
  const paged = size < ids.length;
  return Array.from({ length: Math.ceil(ids.length / size) }, (_, index) => {
    const pageIds = ids.slice(index * size, (index + 1) * size);
    return { key: paged ? `${key}:page:${index + 1}` : key, ids: pageIds,
      binding: paged ? { inspection: digest(binding), page: index + 1, ids: pageIds } : binding };
  });
}

export const inspectionRetryBinding = (page, ids) => ({ page: digest(page.binding), ids });

export function retainedInspectionSeed(read, page) {
  const saved = read(`${page.key}:carried`);
  if (saved?.binding === digest(page.binding) && Array.isArray(saved.entries) &&
      new Set(saved.entries.map((row) => row?.id)).size === saved.entries.length &&
      saved.entries.every((row) => page.ids.includes(row?.id) && row.classification?.kind === 'source' && row.anchor)) {
    return saved.entries;
  }
}

export function retainedInspectionResponse(read, key, binding, ids) {
  if (!same(read(key), binding)) return;
  const signature = digest(binding);
  const response = read(`${key}:response`);
  const legacy = !response && read(`${key}:verified`);
  if (legacy?.binding === signature && Array.isArray(legacy.entries) && same(legacy.entries.map((row) => row?.id), ids)) {
    return { entries: legacy.entries, failures: [] };
  }
  if (response?.binding !== signature || !Array.isArray(response.entries) || !Array.isArray(response.failures)) return;
  const covered = [...response.entries, ...response.failures].map((row) => row?.id);
  if (same(covered.sort(), [...ids].sort())) return response;
}

export async function reuseCarriedClassifications({ findings, candidate, panel, evidence, read, readSource }) {
  const chain = retainedReviewChain(panel, read, evidence.panels, evidence);
  if (!chain || chain.some(({ panel: member }) => evidence.rejectedReviews.has(member.sequence))) return [];
  const reusable = new Map(findings.filter((finding) => !same(finding.candidate, candidate)).map((finding) => [finding.id, finding]));
  const verified = [];
  for (const prior of evidence.panels.toReversed()) {
    if (!reusable.size) break;
    if (prior.sequence >= panel.sequence || prior.pr !== panel.pr) continue;
    const review = evidence.candidateReviews.get(prior.sequence);
    const oldCandidate = review?.round?.candidate;
    if (!review?.publication || !oldCandidate) continue;
    const key = inspectionKey(oldCandidate);
    const attempt = read(key);
    if (!attempt?.ids?.some((id) => reusable.has(id))) continue;
    const oldChain = retainedReviewChain(prior, read, evidence.panels, evidence);
    if (!oldChain || oldChain.some(({ panel: member }) => evidence.rejectedReviews.has(member.sequence))) continue;
    const oldFindings = attempt.ids.map((id) => review.outstanding.find((finding) => finding.id === id));
    if (oldFindings.some((finding) => !finding)) continue;
    const selection = inspectionSelection({ findings: oldFindings, candidate: oldCandidate, panel: prior, evidence, read });
    if (!selection || !same(attempt, inspectionBinding(oldCandidate, prior, review.publication, selection))) continue;
    const recovery = read(settledInspectionRecovery);
    const corrected = recovery?.inspection === digest(attempt) && !recovery.coverage;
    const correctedKey = correctedInspectionKey(key);
    const activeKey = corrected && read(correctedKey) ? correctedKey : key;
    const binding = activeKey === key ? attempt : { ...attempt, recovery: digest(recovery) };
    const protocol = read(inspectionProtocolKey(activeKey))?.binding === digest(binding);
    const pages = inspectionPages(activeKey, binding, selection.ids, selection.pageSize);
    for (const page of pages) {
      let first = retainedInspectionResponse(read, page.key, page.binding, page.ids);
      if (!first && protocol && same(read(page.key), page.binding)) {
        const seed = retainedInspectionSeed(read, page) ?? [];
        first = { entries: seed, failures: page.ids.filter((id) => !seed.some((row) => row.id === id)).map((id) => ({ id })) };
      }
      if (!first) continue;
      const missing = first.failures.map(({ id }) => id);
      const retry = missing.length && retainedInspectionResponse(read, `${page.key}:retry`, inspectionRetryBinding(page, missing), missing);
      for (const row of [...first.entries, ...(retry?.entries ?? [])]) {
        const finding = reusable.get(row.id);
        if (!finding || !oldFindings.some((old) => sameFinding(old, finding))) continue;
        // A newer verified observation supersedes older ones, even if its anchor is now stale.
        reusable.delete(row.id);
        const { path, start, end, rangeHash } = row.anchor ?? {};
        if (row.classification?.kind !== 'source' || !validSourceSelector({ path, start, end }) || end - start >= 20) continue;
        const pinned = await readSource({ revision: candidate.headSha, path, start, end });
        if (matchesPinned(pinned, candidate.headSha, path, start, end) && pinned.rangeHash === rangeHash) verified.push(row);
      }
    }
  }
  return verified;
}

export function inspectionRequest({ candidate, checkout, findings, ids, carried = [] }) {
  const cp = Object.fromEntries(candidateFields.map((field) => [field, { type: 'string' }]));
  return {
    prompt: [
      'Independently classify the listed blocking findings on this exact candidate. Read-only: do not edit, publish, run a worker, or close or add findings.',
      `Echo candidate ${JSON.stringify(candidate)} exactly. Checkout for pinned Git reads: ${checkout}.`,
      `For each exact ID provide P0/P1 classification (source, receipt, or external), location, impact, untested, evidenceKind, source, and observation. Allowed evidenceKind values: ${evidenceKinds.join(', ')}. Keep the existing severity and invariant. Omit only IDs whose evidence is insufficient.`,
      'For kind "source" set evidenceKind to "observed" (not "source"). Give the smallest correction and a decisive real-entry-point check. Include anchor {path,start,end,excerpt} for at most 20 lines at the head. In JSON use a repository-relative Git path with forward slashes even on Windows, not a local filesystem path. Excerpt must be one exact line.',
      'For receipt/external include missing, owner, and reopen. Do not infer a defect from absent evidence.',
      ...(carried.length ? [`Carried IDs ${carried.map(({ id }) => id).join(', ')} are historical context only. Verify each on the current candidate; never reuse an old observation as current evidence.`] : []),
      ...findings.map((finding) => `${explainFinding(finding)}\n  Review observation: ${JSON.stringify(finding.behavioral)}`),
    ].join('\n'),
    schema: { type: 'object', required: ['candidate', 'entries'], properties: {
      candidate: { type: 'object', required: Object.keys(cp), properties: cp },
      entries: { type: 'array', maxItems: ids.length, items: { type: 'object', required: ['id', 'classification'], properties: {
        id: { type: 'string', enum: ids }, classification: { ...classificationSchema, properties: {
          ...classificationSchema.properties, kind: { type: 'string', enum: ['source', 'receipt', 'external'] },
          evidenceKind: { type: 'string', enum: evidenceKinds },
        } },
        anchor: { type: 'object', required: ['path', 'start', 'end', 'excerpt'], properties: {
          path: { type: 'string' }, start: { type: 'integer' }, end: { type: 'integer' }, excerpt: { type: 'string' },
        } },
      } } },
    } },
  };
}

const matchesPinned = (pinned, revision, path, start, end) =>
  pinned?.revision === revision && pinned.path === path && pinned.start === start && pinned.end === end &&
  typeof pinned.text === 'string' && byteHash(Buffer.from(pinned.text)) === pinned.rangeHash;

export async function inspectClassifications({ result, candidate, findings, readSource }) {
  const reject = (reason) => ({ entries: [], failures: findings.map(({ id }) => ({ id, reason })) });
  if (!result || result.__failed) return reject('no classifier response');
  if (!result.candidate || Object.keys(result.candidate).length !== candidateFields.length ||
      !candidateFields.every((field) => typeof result.candidate[field] === 'string' && result.candidate[field] === candidate[field])) {
    return reject('candidate echo does not match');
  }
  if (!Array.isArray(result.entries)) return reject('classifier entries are not an array');
  const entries = [], failures = [];
  const reported = new Map(findings.map(({ id }) => [id, []]));
  for (const row of result.entries) reported.get(row?.id)?.push(row);
  for (const finding of findings) {
    const { id } = finding;
    const fail = (reason) => failures.push({ id, reason });
    const matches = reported.get(id);
    if (matches.length !== 1) {
      fail(matches.length ? 'duplicate finding ID' : 'missing finding ID');
      continue;
    }
    const proposed = matches[0].classification;
    const evidenceKind = proposed?.kind === 'source' && proposed.evidenceKind === 'source' ? 'observed' : proposed?.evidenceKind;
    if (!evidenceKinds.includes(evidenceKind)) {
      fail('unsupported evidence kind');
      continue;
    }
    const classification = correctionClassification({ ...proposed, evidenceKind }, sanitizeText);
    const severity = /^\s*(?:\*\*)?(P[012])\b/i.exec(finding.text)?.[1]?.toUpperCase();
    if (!classification || classification.kind === 'improvement' || classification.previous ||
        severity && classification.severity !== severity) {
      fail('invalid classification fields');
      continue;
    }
    if ((classification.kind === 'receipt' || classification.kind === 'external') &&
        (typeof proposed.owner !== 'string' || !proposed.owner.trim() || proposed.owner.length > 400 || !classification.owner)) {
      fail('missing or invalid prerequisite owner');
      continue;
    }
    let anchor;
    if (classification.kind === 'source') {
      const { path: selector, start, end, excerpt } = matches[0].anchor ?? {};
      const path = typeof selector === 'string' ? selector.replaceAll('\\', '/') : selector;
      if (classification.evidenceKind !== 'observed' || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
          !validSourceSelector({ path, start, end }) || end - start >= 20 ||
          typeof excerpt !== 'string' || excerpt.trim().length < 8 || excerpt.length > 240 || /[\r\n]/.test(excerpt)) {
        fail('invalid pinned source anchor');
        continue;
      }
      const pinned = await readSource({ revision: candidate.headSha, path, start, end });
      if (pinned === null) {
        fail('could not read pinned Git evidence');
        continue;
      }
      if (!matchesPinned(pinned, candidate.headSha, path, start, end) ||
          !pinned.text.split(/\r?\n/).some((line) => line.trim() === excerpt.trim())) {
        fail('source anchor did not match pinned Git evidence');
        continue;
      }
      anchor = { path, start, end, rangeHash: pinned.rangeHash };
    }
    entries.push({ id, classification, ...(anchor && { anchor }) });
  }
  return { entries, failures };
}
