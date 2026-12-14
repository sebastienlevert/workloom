import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const retainedEvidence = ({ evidenceKind, source, observation }) => ({ evidenceKind, source, observation });
const key = (value) => typeof value === 'string' && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value) && value.length <= 120;
const text = (value) => typeof value === 'string' && Boolean(value.trim()) && value.length <= 400;
const severity = ({ classification, text: body }) => classification?.severity ?? (/^\s*(?:\*\*)?P0\b/i.test(body) ? 'P0' : 'P1');

export function correctionClassification(value, clean = (value) => value) {
  const { severity, kind, evidenceKind, previous, ...fields } = value ?? {};
  const required = ['location', 'impact', 'untested', 'source', 'observation'];
  if (kind === 'source' || kind === 'improvement') required.push('correction', 'check');
  if (kind === 'receipt' || kind === 'external') required.push('missing', 'reopen');
  if (!['source', 'receipt', 'external', 'improvement'].includes(kind) ||
      !(kind === 'improvement' ? severity === 'P2' && key(fields.findingKey) : ['P0', 'P1'].includes(severity)) ||
      !['observed', 'live', 'fixture', 'declared', 'supported'].includes(evidenceKind) ||
      (kind === 'source' || kind === 'improvement') && !['observed', 'live'].includes(evidenceKind) ||
      !required.every((name) => text(fields[name])) ||
      previous !== undefined && !/^[a-f0-9]{64}$/.test(previous)) return null;
  const result = { severity, kind, evidenceKind,
    ...Object.fromEntries(required.map((name) => [name, clean(fields[name]).trim()])),
    ...(kind === 'receipt' || kind === 'external' ? { owner: text(fields.owner) ? clean(fields.owner).trim() : 'unknown' } : {}),
    ...(kind === 'improvement' && { findingKey: fields.findingKey }),
    ...(previous && { previous }) };
  return required.every((name) => text(result[name])) ? result : null;
}

export function evidenceIdentity(evidence) {
  return hash([evidence.evidenceKind, evidence.source, evidence.observation]);
}

export function materialChange(current, prior, { live = false } = {}) {
  return Boolean(current && (live ? current.evidenceKind === 'live' : ['live', 'observed'].includes(current.evidenceKind)) &&
    current.previous === evidenceIdentity(prior) &&
    current.observation.trim().toLowerCase() !== prior.observation.trim().toLowerCase() &&
    current.source !== prior.source);
}

export function prerequisiteChange(current, prior) {
  return Boolean(prior && (prior.kind === 'source' || prior.owner !== 'unknown') &&
    current?.kind === prior.kind && current.owner === prior.owner &&
    materialChange(current, prior, { live: prior.kind !== 'source' }));
}

export function correctionAdmission(findings, attempts = [], { remaining, candidate, refresh, used = [] } = {}) {
  const blockers = findings.filter((finding) => severity(finding) !== 'P2');
  const ordered = [...blockers].sort((a, b) => severity(a).localeCompare(severity(b)));
  const byInvariant = new Map();
  for (const finding of ordered) {
    const invariant = finding.behavioral?.invariant ?? finding.invariant ?? `finding-${finding.id}`;
    if (!key(invariant)) throw new Error('Review finding lacks a stable invariant.');
    const group = byInvariant.get(invariant) ?? { invariant, findings: [], evidence: [] };
    group.findings.push(finding);
    if (finding.classification) group.evidence.push(finding.classification);
    byInvariant.set(invariant, group);
  }
  const groups = [...byInvariant.values()];
  const settled = new Set(['done', 'settled', 'failed', 'empty', 'blocked', 'incomplete', 'conflict', 'no-effect']);
  if (attempts.some(({ status }) => !settled.has(status))) return { action: 'reconcile', groups };
  if (!groups.length) return { action: 'none', groups };
  const missing = ordered.filter(({ classification }) => ['external', 'receipt'].includes(classification?.kind));
  if (missing.length) {
    if (['headSha', 'baseSha', 'inputs'].every((name) => candidate?.[name] && candidate[name] === refresh?.candidate?.[name]) &&
        Array.isArray(refresh.receipts) && refresh.receipts.length === missing.length && missing.every(({ id, classification }) => {
          const receipts = refresh.receipts.filter((entry) => entry?.id === id);
          const current = receipts.length === 1 && correctionClassification(receipts[0].classification);
          return prerequisiteChange(current, classification) && !used.includes(evidenceIdentity(current));
        })) return { action: 'reassess', groups };
    return { action: missing.some(({ classification }) => classification.kind === 'external') ? 'hold' : 'refresh',
      groups, missing };
  }
  if (remaining === 0) return { action: 'exhausted', groups };
  const unclassified = ordered.filter((finding) => finding.classificationRequired && (!finding.classification ||
    finding.candidate && candidate && ['headSha', 'baseSha', 'inputs'].some((name) => finding.candidate[name] !== candidate[name])));
  if (unclassified.length) return { action: 'inspect', groups, missing: unclassified };
  for (const group of groups) {
    if (!group.findings.some(({ classificationRequired, classification }) => classificationRequired || classification)) continue;
    const prior = attempts.flatMap(({ groups }) => groups.filter(({ invariant }) => invariant === group.invariant));
    if (!prior.length) continue;
    const priorEvidence = prior.flatMap(({ evidence }) => evidence);
    if (!group.evidence.some((current) =>
      prior.at(-1).evidence.some((old) => materialChange(current, old)) &&
      !priorEvidence.some((old) => current.observation === old.observation || evidenceIdentity(current) === evidenceIdentity(old)))) {
      return { action: 'stalled', groups, invariant: group.invariant };
    }
  }
  return { action: 'repair', groups, receipt: { candidate,
    groups: groups.map(({ invariant, evidence, findings }) => ({
      invariant, evidence: evidence.map(retainedEvidence), findings: findings.map(({ id }) => id),
    })) } };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const { findings, attempts, options } = JSON.parse(readFileSync(process.argv[2] ?? 0, 'utf8'));
    const classified = findings.map((finding) => ({ ...finding, classificationRequired: true,
      classification: correctionClassification(finding.classification) }));
    console.log(JSON.stringify(correctionAdmission(classified, attempts, options)));
  } catch (error) {
    console.error(`Cannot establish correction admission: ${error.message}`);
    process.exitCode = 1;
  }
}
