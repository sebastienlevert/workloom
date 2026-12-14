import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { readFileSync } from 'node:fs';

const fingerprint = (parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const text = (value) => typeof value === 'string' && value.trim() && value.length <= 512;
const same = (left, right) => left?.head === right?.head && left?.base === right?.base && left?.policy === right?.policy;
const priority = { P0: 0, P1: 1, P2: 2 };
const dispositions = ['source', 'receipt', 'external', 'inspection'];

export function validClassification(value) {
  return value && Object.hasOwn(priority, value.severity) && dispositions.includes(value.disposition) &&
    ['location', 'impact', 'rationale', 'untested'].every((key) => text(value[key])) &&
    (value.disposition !== 'source' || ['correction', 'check'].every((key) => text(value[key]))) &&
    (!['receipt', 'external'].includes(value.disposition) || text(value.needed)) &&
    (value.owner === undefined || Boolean(text(value.owner)));
}

function evidenceIdentity(finding, candidate) {
  const receipt = finding.progress;
  if (!receipt || !same(receipt.candidate, candidate) || !text(receipt.input) ||
      !text(receipt.observation) || !text(receipt.check) ||
      !['input', 'causal'].includes(receipt.kind) ||
      !['live', 'behavior'].includes(receipt.proof)) return null;
  const input = receipt.input.trim().toLowerCase();
  if ([candidate.head, candidate.base, candidate.policy].some((value) => typeof value === 'string' && value.toLowerCase() === input)) return null;
  // Input is a verified artifact/version or a stable observation identifier, never a head or a plan revision.
  return fingerprint(input);
}

export function correctionAdmission({ candidate, findings, attempts = [], remaining }) {
  const classified = findings.some(({ classification }) => classification !== undefined);
  const rows = findings.map((finding) => {
    const classification = finding.classification;
    const usable = validClassification(classification);
    return { ...finding, severity: usable ? classification.severity : 'P1',
      disposition: usable ? classification.disposition : !classified ? 'source' : 'inspection',
      current: same(finding.candidate, candidate),
      evidenceId: evidenceIdentity(finding, candidate) };
  }).sort((a, b) => priority[a.severity] - priority[b.severity]);
  const blocking = rows.filter(({ severity, advisory }) => !advisory && severity !== 'P2');
  const deferred = rows.filter(({ severity, disposition, current }) => severity === 'P2' && current &&
    disposition === 'source');
  const finish = (action, detail = {}) => ({ action, ...detail, blocking, deferred });
  if (attempts.some(({ state }) => state === 'unknown')) {
    return finish('reconcile', { reason: 'An earlier correction has an unknown effect. Reconcile the original write read-only; do not replay it.' });
  }
  if (!blocking.length) return finish('pass');
  for (const finding of blocking) {
    const { classification, invariant } = finding;
    if (!finding.current || finding.disposition === 'receipt') {
      return finish('refresh', { reason: `${invariant}: ${classification?.needed ?? 'current exact-candidate evidence'}; owner: ${classification?.owner ?? 'review owner'}. Refresh read-only.`, finding });
    }
    if (finding.disposition === 'external') {
      return finish('hold', { reason: `${invariant}: ${classification.needed}; owner: ${classification.owner ?? 'unknown'}. Resume only after verifying this prerequisite live.`, finding });
    }
    if (finding.disposition === 'inspection') {
      return finish('inspect', { reason: `${invariant}: independent evidence does not establish an actionable source defect.`, finding });
    }
  }
  if (!Number.isSafeInteger(remaining) || remaining <= 0) return finish('exhausted', { reason: 'No verified correction rounds remain.' });
  const groups = new Map();
  for (const row of blocking) {
    if (!groups.has(row.invariant)) groups.set(row.invariant, []);
    groups.get(row.invariant).push(row);
  }
  const eligible = [];
  const stalled = [];
  for (const [invariant, group] of groups) {
    const prior = attempts.filter((entry) => entry.invariant === invariant && entry.state !== 'resolved');
    const seen = new Set(prior.flatMap(({ evidenceIds }) => evidenceIds ?? []));
    // Not every observation in a group has to change; at least one must actually
    // make the specific next correction testable under the current policy.
    if (prior.length && !group.some(({ evidenceId }) => evidenceId && !seen.has(evidenceId))) {
      stalled.push(invariant);
      continue;
    }
    eligible.push({ invariant, findings: group, attempt: {
      invariant, candidate, findingIds: group.map(({ id }) => id),
      evidenceIds: [...new Set(group.map(({ evidenceId }) => evidenceId).filter(Boolean))],
    } });
  }
  if (!eligible.length || blocking.some(({ severity, invariant }) =>
    severity === 'P0' && stalled.includes(invariant)) && eligible.every(({ findings }) => findings[0].severity !== 'P0')) {
    return finish('hold', { reason: `No new causal evidence for ${stalled.join(', ')}. Supply a verified changed input or a new decisive observation; a new commit or replan is insufficient.` });
  }
  return finish('repair', { groups: eligible, stalled });
}

export const deferredFindingKey = (finding) => fingerprint([finding.invariant, finding.distinct ?? finding.trigger]
  .map((value) => typeof value === 'string' ? value.trim().toLowerCase() : value));

export async function trackDeferredFinding({ finding, source, root, journal, lookup, create }) {
  const id = deferredFindingKey(finding);
  const marker = `<!-- workloom:deferred:${id} -->`;
  const key = `factory:deferred:${fingerprint([root.toLowerCase(), id])}`;
  const gap = (trackingGap) => ({ id, source, trackingGap });
  const valid = (url) => typeof url === 'string' && url.startsWith(`${root}/issues/`) &&
    /^[1-9]\d*$/.test(url.slice(`${root}/issues/`.length));
  if (!journal || !lookup) return gap('No durable same-repository issue lookup is available.');
  const intent = journal.read(key);
  const retained = journal.read(`${key}:issue`);
  let match = await lookup({ marker, url: retained?.url });
  if (valid(match)) return { id, source, url: match };
  if (intent || retained) return gap('Earlier issue creation or reuse is unverified. Reconcile read-only; do not create again.');
  if (!create) return gap('No authorized issue owner with publishable evidence is available.');
  if (!journal.claim(key, { marker, source })) return gap('Competing issue creation intent; reconcile read-only.');
  const result = await create({ marker, source, finding });
  match = await lookup({ marker, url: result?.reused === true && valid(result.url) ? result.url : undefined });
  if (!valid(match)) return gap('Could not verify issue creation or reuse. Reconcile read-only; do not create again.');
  if (!journal.claim(`${key}:issue`, { url: match })) return gap('Competing issue readback; reconcile read-only.');
  return { id, source, url: match };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    console.log(JSON.stringify(correctionAdmission(JSON.parse(readFileSync(process.argv[2] ?? 0, 'utf8')))));
  } catch (error) {
    console.error(`Could not evaluate correction admission: ${error.message}`);
    process.exitCode = 1;
  }
}
