import { correctionClassification } from '../../../../skills/factory/scripts/correction-admission.mjs';
import { digest } from '../journal.mjs';
import { sanitizeText } from './sanitize.mjs';

export const focusedRepairHold = 'Independent focused rejection and success were not verified; no new panel was dispatched.';
export const focusedRepairKey = (repair, current) => `focused-repair:${digest([repair.candidate, repair.checks, current])}`;
export const focusedControllerKey = (key) => `${key}:controller-inputs`;

export function focusedRepairReceipt(repair, result, headSha) {
  const findings = repair?.checks ?? [];
  if (!findings.length) return null;
  const rows = result?.focusedChecks;
  if (result?.done !== true || headSha === repair.candidate.headSha || !Array.isArray(rows) || rows.length !== findings.length) return null;
  const pending = new Set(findings);
  for (const row of rows) {
    if (!pending.delete(row?.finding) || row.before !== repair.candidate.headSha || row.after !== headSha ||
        !['entryPoint', 'command', 'failure', 'rejection', 'success'].every((name) =>
          typeof row[name] === 'string' && row[name].trim() && row[name].length <= 400) ||
        new Set([row.failure.trim(), row.rejection.trim(), row.success.trim()]).size !== 3) return null;
  }
  return { headSha, baseSha: repair.candidate.baseSha, inputs: repair.candidate.inputs,
    checks: rows.map((row) => Object.fromEntries(['finding', 'entryPoint', 'command', 'failure', 'rejection', 'success']
      .map((name) => [name, sanitizeText(row[name])]))) };
}

export function verifiedImprovements(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry) => {
    const finding = correctionClassification(entry, sanitizeText);
    return finding?.kind === 'improvement' ? [finding] : [];
  });
}

export const followUpSchema = { type: 'object', required: ['status', 'number', 'evidence'],
  properties: { status: { type: 'string', enum: ['created', 'reused', 'unavailable'] },
    number: { type: 'integer' }, evidence: { type: 'string' } } };

export async function trackDeferredImprovements({ findings, repository, original, reviewUrl, allowCreate, read, claim, file, verify, aborted }) {
  const outcomes = [];
  for (const [findingKey, finding] of new Map(findings.map((row) => [row.findingKey, row]))) {
    const identity = digest([repository.toLowerCase(), findingKey]);
    const key = `p2:${identity}`;
    const marker = `<!-- workloom:p2:${identity} -->`;
    const gap = (reason) => outcomes.push({ findingKey, reason });
    const prior = read(key);
    try {
      if (read(`${key}:verified`)) {
        const { number } = read(`${key}:verified`);
        outcomes.push({ findingKey, url: await verify(number) });
        continue;
      }
      if (!prior && (!allowCreate || !claim(key, { original, reviewUrl }))) {
        gap('No durable issue-creation reservation; reconcile through the issue owner.');
        continue;
      }
      const source = prior?.reviewUrl ?? reviewUrl;
      const result = await file({ finding, marker, source, reconcileOnly: Boolean(prior) });
      if (!['created', 'reused'].includes(result?.status) || prior && result.status !== 'reused' ||
          !Number.isSafeInteger(result.number) || result.number <= 0 || result.number === original ||
          typeof result.evidence !== 'string' || !result.evidence.trim()) {
        gap(prior ? 'Prior issue creation has no verified result; reconcile read-only before another write.'
          : 'Issue owner could not verify a same-repository follow-up; reconcile before another write.');
        continue;
      }
      const url = await verify(result.number, result.status === 'created' ? { marker, source } : undefined);
      if (!claim(`${key}:verified`, { number: result.number })) {
        gap('Follow-up exists, but its durable receipt could not be recorded.');
        continue;
      }
      outcomes.push({ findingKey, url });
    } catch (error) {
      if (aborted(error)) throw error;
      gap('Follow-up could not be verified; reconcile through its issue owner without replaying creation.');
    }
  }
  return outcomes;
}
