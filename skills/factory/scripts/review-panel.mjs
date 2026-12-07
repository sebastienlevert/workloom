import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { githubHost, githubRoot } from '../../setup-repo/scripts/github-target.mjs';

export const panelVersion = 1;
const hash = (value) => createHash('sha256').update(value).digest('hex');
const binding = (value) => hash(JSON.stringify(value, (_key, current) => current && typeof current === 'object' && !Array.isArray(current)
  ? Object.fromEntries(Object.keys(current).sort().map((key) => [key, current[key]])) : current));
const text = (value, maximum) => typeof value === 'string' && value.trim().length > 0 &&
  value.length <= maximum && !/[\x00-\x1f<>]/.test(value);
const sha = (value) => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const defaults = [
  { id: 'architecture', required: true, scope: 'Argue the simplest viable alternative. Challenge owners and competing sources of truth with concrete failure, retry, concurrency, version skew and rollback sequences where relevant. A blocking finding must name the invariant, trigger, impact and smallest correction. If clean, explain the strongest objections tested and why they did not hold.' },
  { id: 'engineering', required: true, scope: 'Check issue acceptance, implementation correctness, failure behavior, regressions and relevant validation.' },
  { id: 'security', required: true, scope: 'Review permissions, trust boundaries, sensitive data and untrusted input defensively; do not construct or reproduce exploits.' },
];

export function normalizeLenses(overrides = []) {
  assert(Array.isArray(overrides) && overrides.length <= 6, 'Review panel policy exceeds its bounded lens count');
  const lenses = new Map(defaults.map((lens) => [lens.id, lens]));
  const seen = new Set();
  for (const lens of overrides) {
    assert(lens && typeof lens.id === 'string' && /^[a-z][a-z0-9-]{0,31}$/.test(lens.id) && !seen.has(lens.id) &&
      Object.keys(lens).every((key) => ['id', 'scope', 'required'].includes(key)) &&
      (lens.scope === undefined || text(lens.scope, 600)) &&
      (lens.required === undefined || typeof lens.required === 'boolean'), 'Malformed or duplicate review lens');
    seen.add(lens.id);
    const prior = lenses.get(lens.id);
    assert(prior || lens.scope, 'An added lens requires scope');
    lenses.set(lens.id, { id: lens.id, required: lens.required ?? prior?.required ?? true,
      scope: lens.scope ?? prior?.scope });
  }
  assert(lenses.size <= 6, 'At most six review lenses are supported');
  return [...lenses.values()];
}

export function reviewPanelPolicy(baseSha, source) {
  assert(sha(baseSha) && (source === null || Buffer.isBuffer(source) && source.length <= 65536), 'Bound policy bytes required');
  const lines = source === null ? [] : new TextDecoder('utf-8', { fatal: true }).decode(source).split(/\r?\n/);
  const start = lines.flatMap((line, i) => /^\s*```workloom-review-panel\b/.test(line) ? [i] : []);
  assert(start.length <= 1, 'Multiple review panel blocks');
  let overrides = [];
  if (start.length) {
    const from = start[0];
    const end = lines.findIndex((line, i) => i > from && line === '```');
    assert(lines[from] === '```workloom-review-panel' && end > from, 'Malformed review panel block');
    overrides = JSON.parse(lines.slice(from + 1, end).join('\n'));
    assert(Array.isArray(overrides), 'Review panel block must be a JSON array of lens overrides');
  }
  return { version: panelVersion, baseSha, policySha256: source === null ? null : hash(source), lenses: normalizeLenses(overrides) };
}

export function reviewPanelAttempts({ panel, candidate, attempt }) {
  assert(panel?.version === panelVersion && sha(candidate?.head) && sha(candidate?.baseSha) &&
    candidate.baseSha === panel.baseSha && Number.isSafeInteger(candidate.pr) && candidate.pr > 0 &&
    text(candidate.repository, 160) && (candidate.host === undefined || githubHost(candidate.host) === candidate.host) &&
    text(attempt, 240) &&
    (panel.policySha256 === null || /^[a-f0-9]{64}$/.test(panel.policySha256)) &&
    binding(normalizeLenses(panel.lenses)) === binding(panel.lenses), 'Invalid panel binding or incompatible protocol');
  if (panel.policySha256 === null) assert(binding(panel.lenses) === binding(defaults), 'No policy may not override default lenses');
  return panel.lenses.map((lens) => {
    const scope = { version: panelVersion, candidate, attempt, lens, policySha256: panel.policySha256 };
    return { ...scope, binding: binding(scope) };
  });
}

export function verifyLens(attempt, receipt) {
  assert(receipt?.version === panelVersion && receipt.binding === attempt.binding && receipt.lens === attempt.lens.id &&
    binding(receipt.candidate) === binding(attempt.candidate) &&
    Object.keys(receipt).every((key) => ['version', 'binding', 'lens', 'candidate', 'summary', 'finding'].includes(key)) &&
    text(receipt.summary, 450), 'Stale, foreign or invalid lens receipt');
  if (receipt.finding !== undefined) {
    const f = receipt.finding;
    assert(f && typeof f === 'object' && Object.keys(f).length === 5 &&
      ['invariant', 'trigger', 'impact', 'correction', 'evidence'].every((key) => text(f[key], 160)),
    'A finding requires a concrete invariant, trigger, impact, correction and evidence');
  }
  return receipt;
}

export function consolidatePanel(attempts, receipts) {
  const matching = new Map(attempts.map((attempt) => [attempt.binding, attempt]));
  const byBinding = new Map();
  for (const receipt of receipts) {
    const attempt = matching.get(receipt?.binding);
    assert(attempt && !byBinding.has(receipt.binding), 'Foreign or duplicate lens receipt');
    byBinding.set(receipt.binding, verifyLens(attempt, receipt));
  }
  const missing = attempts.filter((attempt) => !byBinding.has(attempt.binding));
  assert(!missing.some(({ lens }) => lens.required), 'Missing required review lens evidence');
  const groups = new Map();
  for (const attempt of attempts) {
    const finding = byBinding.get(attempt.binding)?.finding;
    if (!finding) continue;
    const key = binding([finding.invariant, finding.trigger, finding.evidence].map((item) => item.trim().toLowerCase()));
    const group = groups.get(key) ?? { reports: [], actionable: false };
    group.reports.push({ lens: attempt.lens.id, finding });
    group.actionable ||= attempt.lens.required;
    groups.set(key, group);
  }
  const summaries = attempts.map(({ binding: key, lens }) => `- **${lens.id}** (${lens.required ? 'required' : 'advisory'}): ${byBinding.get(key)?.summary ?? 'unavailable'}`);
  const findings = [...groups.values()];
  const sections = findings.map(({ reports, actionable }) => [
    `- **${actionable ? 'Actionable' : 'Advisory'}** (${reports.map(({ lens }) => lens).join(', ')}): ${reports[0].finding.invariant}`,
    ...reports.map(({ lens, finding: f }) => `  - ${lens}: ${f.trigger}; ${f.impact}. Correction: ${f.correction}. Evidence: ${f.evidence}.`),
  ].join('\n'));
  const { candidate } = attempts[0];
  const body = [`Workloom review panel v${panelVersion} on head ${candidate.head}, base ${candidate.baseSha}.`,
    ...summaries, '', ...(!findings.some(({ actionable }) => actionable) ? ['No actionable findings.'] : []), ...sections].join('\n');
  return { candidate, body, bodySha256: hash(body), findings };
}

export function verifyPanelPublication(panel, receipt, actor) {
  const { candidate, bodySha256 } = panel;
  assert(receipt?.version === panelVersion && receipt.state === 'COMMENTED' &&
    receipt.bodySha256 === bodySha256 && receipt.actor === actor &&
    binding(receipt.candidate) === binding(candidate) && Number.isSafeInteger(receipt.id) && receipt.id > 0 &&
    receipt.url === `${githubRoot(candidate)}/pull/${candidate.pr}#pullrequestreview-${receipt.id}`,
  'Missing or foreign exact-candidate COMMENT publication');
  return receipt.url;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [command, first, second] = process.argv.slice(2);
    if (command === 'policy') {
      assert(second, 'Usage: review-panel.mjs policy <base-sha> <file|--absent>');
      console.log(JSON.stringify(reviewPanelPolicy(first, second === '--absent' ? null : readFileSync(second))));
    } else {
      const input = JSON.parse(readFileSync(first, 'utf8'));
      const attempts = reviewPanelAttempts(input);
      assert(['dispatch', 'consolidate', 'published'].includes(command), 'Unknown review-panel operation');
      if (command === 'dispatch') console.log(JSON.stringify(attempts));
      else {
        const panel = consolidatePanel(attempts, input.receipts);
        console.log(JSON.stringify(command === 'published'
          ? { source: verifyPanelPublication(panel, input.publication, input.actor), findings: panel.findings } : panel));
      }
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
