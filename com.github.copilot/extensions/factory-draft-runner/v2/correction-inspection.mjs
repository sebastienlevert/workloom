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
          !review.outstanding.some((old) => !old.classification && !old.classificationConflict &&
            old.id === finding.id && old.identity === finding.identity && old.lens === finding.lens &&
            old.text === finding.text && same(old.behavioral, finding.behavioral) && same(old.candidate, finding.candidate))) return false;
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
export const inspectionBinding = (candidate, panel, publication, selection) =>
  ({ candidate, panel: digest(panel), review: digest(publication), ...selection });

export function inspectionRequest({ candidate, checkout, findings, ids, carried = [] }) {
  const cp = Object.fromEntries(['headSha', 'baseSha', 'inputs', 'patchHash'].map((field) => [field, { type: 'string' }]));
  return {
    prompt: [
      'Independently classify the listed blocking findings on this exact candidate. Read-only: do not edit, publish, run a worker, or close or add findings.',
      `Echo candidate ${JSON.stringify(candidate)} exactly. Checkout for pinned Git reads: ${checkout}.`,
      `For each exact ID provide P0/P1 classification (source, receipt, or external), location, impact, untested, evidenceKind, source, and observation. Allowed evidenceKind values: ${evidenceKinds.join(', ')}. Keep the existing severity and invariant. If evidence is insufficient, return an empty list.`,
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

export async function inspectClassifications({ result, candidate, findings, readSource }) {
  const reject = (reason, id) => ({ failure: { reason, ...(id && { id }) } });
  if (!result || result.__failed) return reject('no classifier response');
  if (!same(result.candidate, candidate)) return reject('candidate echo does not match');
  if (!Array.isArray(result.entries) || result.entries.length !== findings.length) return reject('incomplete finding coverage');
  const verified = [];
  for (const finding of findings) {
    const { id } = finding;
    const matches = result.entries.filter((entry) => entry?.id === finding.id);
    if (matches.length !== 1) return reject('missing or duplicate finding ID', id);
    const proposed = matches[0].classification;
    const evidenceKind = proposed?.kind === 'source' && proposed.evidenceKind === 'source' ? 'observed' : proposed?.evidenceKind;
    if (!evidenceKinds.includes(evidenceKind)) return reject('unsupported evidence kind', id);
    const classification = correctionClassification({ ...proposed, evidenceKind }, sanitizeText);
    const severity = /^\s*(?:\*\*)?(P[012])\b/i.exec(finding.text)?.[1]?.toUpperCase();
    if (!classification || classification.kind === 'improvement' || classification.previous ||
        severity && classification.severity !== severity) return reject('invalid classification fields', id);
    let anchor;
    if (classification.kind === 'source') {
      const { path: selector, start, end, excerpt } = matches[0].anchor ?? {};
      const path = typeof selector === 'string' ? selector.replaceAll('\\', '/') : selector;
      if (classification.evidenceKind !== 'observed' || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
          !validSourceSelector({ path, start, end }) || end - start >= 20 ||
          typeof excerpt !== 'string' || excerpt.trim().length < 8 || excerpt.length > 240 || /[\r\n]/.test(excerpt)) {
        return reject('invalid pinned source anchor', id);
      }
      const pinned = await readSource({ revision: candidate.headSha, path, start, end });
      if (pinned?.revision !== candidate.headSha || pinned.path !== path || pinned.start !== start || pinned.end !== end ||
          typeof pinned.text !== 'string' || !pinned.text.split(/\r?\n/).some((line) => line.trim() === excerpt.trim()) ||
          byteHash(Buffer.from(pinned.text)) !== pinned.rangeHash) return reject('source anchor did not match pinned Git evidence', id);
      anchor = { path, start, end, rangeHash: pinned.rangeHash };
    }
    verified.push({ id: finding.id, classification, ...(anchor && { anchor }) });
  }
  return { entries: verified };
}
