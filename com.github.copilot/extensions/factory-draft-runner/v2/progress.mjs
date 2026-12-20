import { stripVTControlCharacters } from 'node:util';
import { githubRoot, isCanonicalGitHubRepository } from '../../../../skills/setup-repo/scripts/github-target.mjs';
import { localTimestamp } from '../progress.mjs';
import { sanitizeText } from './sanitize.mjs';
import { decisionInvocation, describeDecision } from './decision.mjs';
import { formatUsageCredits, summarizeUsage } from './usage.mjs';

export function formatDecisionStatus(decision) {
  const states = {
    pending: 'No verified delivery yet.',
    unconfirmed: 'Delivery could not be confirmed; no answer was accepted.',
    unavailable: 'Trusted native developer input is unavailable; no answer was accepted.',
    cancelled: 'Native input was cancelled; no answer was accepted.',
    invalid: 'Native input did not contain a valid selection; no answer was accepted.',
    stale: 'The exact candidate or its evidence could not be verified; no answer was accepted.',
    answered: 'Verified native selection recorded; no successor implied.',
    held: 'The developer chose to leave the work held.',
  };
  return sanitizeText([
    describeDecision(decision),
    `Developer input: ${states[decision.state]}`,
    ...(decision.deliveryReason ? [decision.deliveryReason] : []),
    `Status: workloom_factory_runner ${JSON.stringify(decisionInvocation(decision, 'status'))}`,
    ...(decision.state === 'held' ? [] : [
      `In the original parent session, to reopen or continue when native input is available: workloom_factory_runner ${JSON.stringify(decisionInvocation(decision, 'continue'))}`,
    ]),
  ].join('\n\n'));
}

const thinkingLabels = {
  none: 'None',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra high',
  max: 'Maximum',
};

const mdLink = (label, url) => `[${label}](${url})`;
const escapeCell = (value) => String(value ?? '').replace(/\r?\n/g, ' ').replace(/\|/g, '&#124;').trim();
const capitalize = (value) => typeof value === 'string' && value ? value.charAt(0).toUpperCase() + value.slice(1) : '';

function clipSummary(value, limit = 260) {
  const cell = escapeCell(value);
  let end = 0;
  for (const link of cell.matchAll(/\[([^\[\]]*)\]\([^()]*\)/g)) {
    const width = link.index - end + link[1].length;
    if (width > limit) return cell.slice(0, Math.min(end + limit, link.index)).trimEnd();
    limit -= width;
    end = link.index + link[0].length;
  }
  return cell.slice(0, end + limit);
}

export function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  const totalSeconds = Math.round(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours}h ${minutes}m ${seconds}s`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}

function logStamp(nowMs = Date.now()) {
  const iso = localTimestamp(nowMs);
  return iso ? `[${iso.slice(0, 19)}]` : '[unavailable]';
}

function liveCell(value, fallback, limit = 64) {
  if (typeof value !== 'string') return fallback;
  const text = stripVTControlCharacters(value).replace(/[\p{Cc}\p{Cf}]/gu, (char) => /\s/.test(char) ? char : '');
  const clean = sanitizeText(text).replace(/\s+/gu, ' ').replace(/\|/g, '¦').trim();
  return [...clean].slice(0, limit).join('').trimEnd() || fallback;
}

function modelLabel(id) {
  if (typeof id !== 'string') return;
  const gpt = /^gpt-(\d+(?:\.\d+)?)(?:-([a-z][a-z-]*))?$/.exec(id);
  if (gpt) return ['GPT', gpt[1], ...(gpt[2]?.split('-').map(capitalize) ?? [])].join(' ');
  const claude = /^claude-(haiku|sonnet|opus)-(\d+(?:\.\d+)?)$/.exec(id);
  if (claude) return `Claude ${capitalize(claude[1])} ${claude[2]}`;
  const other = /^(gemini|grok|mai)-(\w+(?:[.-][a-z0-9]+)*)$/.exec(id);
  if (other) return [other[1] === 'mai' ? 'MAI' : capitalize(other[1]), ...other[2].split('-').map(capitalize)].join(' ');
}

function liveDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  const seconds = Math.floor(ms / 1000);
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor(seconds / 60) % 60;
  const pad = (number) => String(number).padStart(2, '0');
  return `${hours ? `${hours}:${pad(minutes)}` : minutes}:${pad(seconds % 60)}`;
}

function formatCredits({ aiCredits, usage, attempts, subtotal }, live) {
  const measured = attempts?.length ? summarizeUsage(attempts) : undefined;
  const numeric = measured?.nanoAiu !== undefined ? formatUsageCredits(measured.nanoAiu)
    : Number.isFinite(aiCredits) && aiCredits >= 0 ? aiCredits : undefined;
  if (numeric !== undefined) {
    const coverage = [measured?.partial && 'partial', measured?.soFar && 'so far', subtotal && 'subtotal'].filter(Boolean);
    return `${numeric}${live ? ' AIC' : ''}${coverage.length ? ` (${coverage.join(', ')})` : ''}`;
  }
  if (usage === 'none' || attempts?.length === 0 && usage !== 'pending') return 'No model call';
  return `${usage === 'pending' ? 'Pending' : 'Unavailable'}${live ? ' AIC' : ''}`;
}

/**
 * Best-effort, secret-redacted host-session progress reporter for Factory v2.
 * Never throws or alters control flow when logging is unavailable.
 */
export function createV2Reporter({ ctx, scope, headRepository, modelName, meter, now = Date.now }) {
  const startedAt = now();
  const root = githubRoot(scope);
  const issueUrl = `${root}/issues/${scope.issue}`;
  const issueLink = mdLink(`Issue #${scope.issue}`, issueUrl);
  const records = [];
  let verifiedPr;

  function observeVerifiedPr(number) {
    if (Number.isSafeInteger(number) && number > 0) verifiedPr ??= number;
  }

  function formatCommit(sha, repository) {
    if (typeof sha !== 'string' || !sha) return '—';
    const label = `\`${sha.slice(0, 7)}\``;
    if (sha.length !== 40 || !/^[a-f0-9]+$/i.test(sha) || typeof repository !== 'string' ||
        repository.trim() !== repository || !isCanonicalGitHubRepository(repository.toLowerCase())) return label;
    return mdLink(label, `${githubRoot({ host: scope.host, repository })}/commit/${sha}`);
  }

  function formatPrPart(pr, headSha) {
    if (!pr) return 'PR not yet published';
    const prUrl = typeof pr === 'object' ? pr.url : `${root}/pull/${pr}`;
    const prNum = typeof pr === 'object' ? pr.number : pr;
    const shaPart = headSha ? ` (${formatCommit(headSha, headRepository?.(prNum, headSha))})` : '';
    return `${mdLink(`PR #${prNum}`, prUrl)}${shaPart}`;
  }

  function emit(phase, status, { model, reasoningEffort, elapsedMs, aiCredits, usage, attempts, subtotal }) {
    try {
      const stamp = new Date(now()).toISOString().replace(/\.\d{3}Z$/, 'Z');
      const modelCall = usage !== 'none' && (usage === 'pending' || attempts?.length !== 0) ||
        Number.isFinite(aiCredits) && aiCredits >= 0;
      const effort = typeof reasoningEffort === 'string' && Object.hasOwn(thinkingLabels, reasoningEffort)
        ? thinkingLabels[reasoningEffort] : 'Unknown';
      void Promise.resolve(ctx.log([
        `[${stamp}] Issue #${liveCell(String(scope.issue), 'Unknown')}`,
        verifiedPr ? `PR #${verifiedPr}` : 'none',
        liveCell(phase, 'Unknown'),
        liveCell(status, 'Unknown', 48),
        modelCall ? liveCell(modelName?.(model) ?? modelLabel(model), 'Unknown') : '—',
        modelCall ? effort : '—',
        liveDuration(elapsedMs),
        formatCredits({ aiCredits, usage, attempts, subtotal }, true),
        '',
      ].join(' | ').trimEnd())).catch(() => {});
    } catch {
      /* Logging is strictly observational; never block workflow execution. */
    }
  }

  function logEntry(action) {
    emit('Factory', action, { usage: 'none' });
  }

  function logPhase(phase, status, detail = '', opts = {}) {
    const {
      model = null,
      reasoningEffort = null,
      elapsedMs = null,
      aiCredits = null,
      links = [],
      record = true,
      statusLabel = capitalize(status).replaceAll('_', ' '),
      usage = 'none',
      attempts,
      subtotal = false,
    } = opts;
    if (record) {
      records.push({
        phase,
        status: capitalize(status),
        summary: sanitizeText(detail).trim(),
        elapsedMs: Number.isFinite(elapsedMs) ? elapsedMs : null,
        aiCredits: Number.isFinite(aiCredits) && aiCredits >= 0 ? aiCredits : null,
        usage,
        attempts: attempts?.slice(),
        subtotal,
        model: model ?? null,
        reasoningEffort: reasoningEffort ?? null,
        links,
      });
    }
    emit(phase, statusLabel, { model, reasoningEffort, elapsedMs, aiCredits, usage, attempts, subtotal });
  }

  function logDiagnostic(phase, status, opts = {}) {
    emit(phase, status, { usage: 'none', ...opts });
  }

  function formatFinishTable(outcome, mergeRepository, finishedAt = now()) {
    const totalMs = Math.max(0, finishedAt - startedAt);
    const usage = summarizeUsage(meter?.attempts ?? []);
    const covered = new Set(records.filter((row) => !row.subtotal).flatMap((row) => row.attempts ?? []));
    const attemptRows = (meter?.attempts ?? []).filter((attempt) => !covered.has(attempt)).map((attempt) => ({
      phase: attempt.phase,
      summary: attempt.retained ? 'Retained native attempt from this run.' : 'Native worker attempt.',
      status: capitalize(attempt.result ?? 'pending'),
      elapsedMs: attempt.endedAt === undefined ? null : attempt.endedAt - attempt.startedAt,
      ...attempt.modelOpts,
      usage: attempt.endedAt === undefined ? 'pending' : 'complete',
      attempts: [attempt],
    }));
    const total = meter?.total === undefined
      ? usage.nanoAiu === undefined ? 'Unavailable' : `${formatUsageCredits(usage.nanoAiu)} (partial${usage.soFar ? ', so far' : ''})`
      : `${formatUsageCredits(meter.total)} (native total)`;
    const breakdown = `${usage.measured}/${usage.count} observed model attempts measured${usage.soFar ? ', some so far' : ''}`;
    const asOf = meter?.totalAt === undefined ? 'this report' : logStamp(meter.totalAt);
    const header = [
      `${logStamp(now())} Factory v2 summary: ${outcome.status}`,
      '',
      issueLink,
      `Outcome: ${outcome.status} (endpoint: ${outcome.endpoint}${outcome.repairs ? '' : `, iterations: ${outcome.iterations ?? 0}`})`,
      ...(outcome.planHandoff ? [`Plan handed to Build after ${outcome.planHandoff.iterations} iterations without independent approval. Open: ${outcome.planHandoff.open.join(', ') || 'none'}.`] : []),
      ...(outcome.correctionDispatches ? [`Correction dispatches in this attempt: ${Object.entries(outcome.correctionDispatches)
        .map(([kind, count]) => `${kind} ${count}`).join(', ')}.`] : []),
      ...(outcome.improvementTracking ?? []).map(({ findingKey, url, reason }) =>
        `Non-blocking P2 ${findingKey}: ${url ?? reason}`),
      ...(outcome.repairs ? [
        `Repairs: ${outcome.repairs.consumed} consumed, ${outcome.repairs.remaining} remaining (maximum ${outcome.repairs.maximum}).`,
        `Candidate panels: ${outcome.reviewPanels.full} full, ${outcome.reviewPanels.delta} delta${outcome.reviewPanels.latest
          ? ` (latest ${outcome.reviewPanels.latest}${outcome.reviewPanels.reason ? `: ${outcome.reviewPanels.reason}` : ''})` : ''}.`,
        ...(outcome.reviewScope?.reused ? [`Reused verified ${outcome.reviewScope.mode} panel for unchanged candidate inputs.`] : []),
        ...(outcome.reviewScope?.reason && outcome.reviewScope.reason !== outcome.reviewPanels.reason
          ? [`Review scope: ${outcome.reviewScope.mode} — ${outcome.reviewScope.reason}.`] : []),
      ] : []),
      ...(outcome.prUrl ? [formatPrPart({ number: outcome.pr, url: outcome.prUrl }, outcome.headSha)] : []),
      ...(outcome.mergeCommit ? [`Merge commit: ${formatCommit(outcome.mergeCommit, mergeRepository)}`] : []),
      ...(outcome.planUrl ? [`Plan comment: ${mdLink('Plan', outcome.planUrl)}`] : []),
      ...(outcome.reviewUrl ? [`Latest review: ${mdLink('Review', outcome.reviewUrl)}`] : []),
      ...(outcome.proofUrl ? [`Delivery proof: ${mdLink('Proof', outcome.proofUrl)}`] : []),
    ];

    const table = [
      '',
      '| Phase | Status | Summary | Elapsed | AIC | Model | Thinking |',
      '| --- | --- | --- | ---: | ---: | --- | --- |',
      ...[...records, ...attemptRows].map((r) => {
        const linkSuffix = r.links?.length ? ` ${r.links.map(({ label, url }) => mdLink(label, url)).join(' ')}` : '';
        const summary = clipSummary(`${r.summary}${linkSuffix}`);
        return `| ${escapeCell(r.phase)} | ${escapeCell(r.status)} | ${summary || '—'} | ` +
          `${r.elapsedMs !== null ? formatDuration(r.elapsedMs) : '—'} | ` +
          `${formatCredits(r, false)} | ` +
          `${escapeCell(r.model ?? '—')} | ${escapeCell(thinkingLabels[r.reasoningEffort] ?? r.reasoningEffort ?? '—')} |`;
      }),
      `| **Total** | — | Run wall-clock time; usage as of ${asOf}. Breakdown: ${breakdown}. | ${formatDuration(totalMs)} | ${total} | — | — |`,
    ];

    if (outcome.blocker) {
      table.push('', `Blocker: ${sanitizeText(outcome.blocker)}`);
    }
    if (outcome.decision) table.push('', formatDecisionStatus(outcome.decision));
    return sanitizeText([...header, ...table].join('\n'));
  }

  return {
    startedAt,
    records,
    logEntry,
    logPhase,
    logDiagnostic,
    observeVerifiedPr,
    formatCommit,
    formatFinishTable,
  };
}
