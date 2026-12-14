import { correctionClassification } from '../../../../skills/factory/scripts/correction-admission.mjs';
import { digest } from '../journal.mjs';
import { byteHash, explainFinding, validSourceSelector } from './evidence.mjs';
import { classificationSchema } from './prompts.mjs';
import { sanitizeText } from './sanitize.mjs';

export const inspectionHold = /^Correction inspect: [a-f0-9]{16}: missing verified classification\.(?: [a-f0-9]{16}: missing verified classification\.)*$/;
const same = (a, b) => a != null && b != null && digest(a) === digest(b);

export function inspectionFindingIds(findings, candidate) {
  const ids = findings.map(({ id }) => id);
  return ids.length > 0 && ids.length <= 12 && new Set(ids).size === ids.length &&
    findings.every((finding) => /^[a-f0-9]{16}$/.test(finding.id) && finding.behavioral?.invariant &&
      finding.classificationRequired && !finding.classification && !finding.classificationConflict && same(finding.candidate, candidate))
    ? ids : null;
}

export const inspectionKey = (candidate) => `correction-inspection:v1:${digest(candidate)}`;

export function inspectionRequest({ candidate, checkout, findings, ids }) {
  const cp = Object.fromEntries(['headSha', 'baseSha', 'inputs', 'patchHash'].map((field) => [field, { type: 'string' }]));
  return {
    prompt: [
      'Independently classify the listed blocking findings on this exact candidate. Read-only: do not edit, publish, run a worker, or close or add findings.',
      `Echo candidate ${JSON.stringify(candidate)} exactly. Checkout for pinned Git reads: ${checkout}.`,
      'For each exact ID provide P0/P1 classification (source, receipt, or external), location, impact, untested, evidenceKind, source, and observation. Keep the existing severity and invariant. If evidence is insufficient, return an empty list.',
      'For source: use observed exact-head code evidence, a smallest correction and a decisive real-entry-point check. Include anchor {path,start,end,excerpt} for a range of at most 20 lines at the head; excerpt must be one exact line. For receipt/external: include missing, owner, and reopen. Do not infer a defect from absent evidence.',
      ...findings.map(explainFinding),
    ].join('\n'),
    schema: { type: 'object', required: ['candidate', 'entries'], properties: {
      candidate: { type: 'object', required: Object.keys(cp), properties: cp },
      entries: { type: 'array', maxItems: ids.length, items: { type: 'object', required: ['id', 'classification'], properties: {
        id: { type: 'string', enum: ids }, classification: classificationSchema,
        anchor: { type: 'object', required: ['path', 'start', 'end', 'excerpt'], properties: {
          path: { type: 'string' }, start: { type: 'integer' }, end: { type: 'integer' }, excerpt: { type: 'string' },
        } },
      } } },
    } },
  };
}

export async function inspectClassifications({ result, candidate, findings, readSource }) {
  const ids = inspectionFindingIds(findings, candidate);
  if (!ids || !same(result?.candidate, candidate) || !Array.isArray(result.entries) || result.entries.length !== ids.length) return;
  const verified = [];
  for (const finding of findings) {
    const matches = result.entries.filter((entry) => entry?.id === finding.id);
    const classification = matches.length === 1 && correctionClassification(matches[0].classification, sanitizeText);
    const severity = /^\s*(?:\*\*)?(P[012])\b/i.exec(finding.text)?.[1]?.toUpperCase();
    if (!classification || classification.kind === 'improvement' || classification.previous ||
        severity && classification.severity !== severity) return;
    let anchor;
    if (classification.kind === 'source') {
      const { path, start, end, excerpt } = matches[0].anchor ?? {};
      if (classification.evidenceKind !== 'observed' || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
          !validSourceSelector({ path, start, end }) || end - start >= 20 ||
          typeof excerpt !== 'string' || excerpt.trim().length < 8 || excerpt.length > 240 || /[\r\n]/.test(excerpt)) return;
      const pinned = await readSource({ revision: candidate.headSha, path, start, end });
      if (pinned?.revision !== candidate.headSha || pinned.path !== path || pinned.start !== start || pinned.end !== end ||
          typeof pinned.text !== 'string' || !pinned.text.split(/\r?\n/).some((line) => line.trim() === excerpt.trim()) ||
          byteHash(Buffer.from(pinned.text)) !== pinned.rangeHash) return;
      anchor = { path, start, end, rangeHash: pinned.rangeHash };
    }
    verified.push({ id: finding.id, classification, ...(anchor && { anchor }) });
  }
  return verified;
}
