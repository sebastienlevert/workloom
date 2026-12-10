import { githubRoot } from '../../../../skills/setup-repo/scripts/github-target.mjs';
import { localTimestamp } from '../progress.mjs';
import { sanitizeText } from './sanitize.mjs';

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
const capitalize = (value) => value ? value.charAt(0).toUpperCase() + value.slice(1) : '';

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

function formatModelTag(model, reasoningEffort) {
  if (!model && !reasoningEffort) return '';
  const parts = [];
  if (model) parts.push(`Model: ${model}`);
  if (reasoningEffort) parts.push(`Thinking: ${thinkingLabels[reasoningEffort] ?? reasoningEffort}`);
  return parts.length ? ` (${parts.join(', ')})` : '';
}

function formatCreditsTag(aiCredits) {
  if (typeof aiCredits !== 'number' || !Number.isFinite(aiCredits)) return '';
  return ` Usage: ${Number(aiCredits.toFixed(4))} AI Credits.`;
}

function formatPrPart(root, pr, headSha) {
  if (!pr) return 'PR not yet published';
  const prUrl = typeof pr === 'object' ? pr.url : `${root}/pull/${pr}`;
  const prNum = typeof pr === 'object' ? pr.number : pr;
  const shaPart = headSha ? ` (\`${headSha.slice(0, 7)}\`)` : '';
  return `${mdLink(`PR #${prNum}`, prUrl)}${shaPart}`;
}

/**
 * Best-effort, secret-redacted host-session progress reporter for Factory v2.
 * Never throws or alters control flow when logging is unavailable.
 */
export function createV2Reporter({ ctx, scope, now = Date.now }) {
  const startedAt = now();
  const root = githubRoot(scope);
  const issueUrl = `${root}/issues/${scope.issue}`;
  const issueLink = mdLink(`Issue #${scope.issue}`, issueUrl);
  const records = [];

  function emit(line) {
    try {
      ctx.log(sanitizeText(line));
    } catch {
      /* Logging is strictly observational; never block workflow execution. */
    }
  }

  function logEntry(action, detail = '', pr = null, headSha = null) {
    const cleanDetail = sanitizeText(detail).trim();
    const prPart = formatPrPart(root, pr, headSha);
    emit(
      `${logStamp(now())} ${issueLink} | ${prPart} | Factory v2: ${capitalize(action)}. ` +
      `Endpoint: ${scope.endpoint}.${cleanDetail ? ` ${cleanDetail}` : ''}`
    );
  }

  function logPhase(phase, status, detail = '', opts = {}) {
    const {
      pr = null,
      headSha = null,
      model = null,
      reasoningEffort = null,
      elapsedMs = null,
      aiCredits = null,
      links = [],
      record = true,
    } = opts;
    const cleanDetail = sanitizeText(detail).trim();
    const prPart = formatPrPart(root, pr, headSha);
    const modelTag = formatModelTag(model, reasoningEffort);
    const elapsedTag = Number.isFinite(elapsedMs) ? ` Elapsed: ${formatDuration(elapsedMs)}.` : '';
    const creditsTag = formatCreditsTag(aiCredits);
    const linkPart = links.length
      ? ` ${links.map(({ label, url }) => mdLink(label, url)).join(' | ')}`
      : '';

    emit(
      `${logStamp(now())} ${issueLink} | ${prPart} | ${phase}: ${capitalize(status)}. ` +
      `${cleanDetail}${modelTag}${elapsedTag}${creditsTag}${linkPart}`
    );

    if (record) {
      records.push({
        phase,
        status: capitalize(status),
        summary: cleanDetail,
        elapsedMs: Number.isFinite(elapsedMs) ? elapsedMs : null,
        aiCredits: typeof aiCredits === 'number' && Number.isFinite(aiCredits) ? aiCredits : null,
        model: model ?? null,
        reasoningEffort: reasoningEffort ?? null,
        links,
      });
    }
  }

  function formatFinishTable(outcome) {
    const totalMs = Math.max(0, now() - startedAt);
    const measuredCredits = records.filter((r) => r.aiCredits !== null).reduce((sum, r) => sum + r.aiCredits, 0);
    const hasCredits = records.some((r) => r.aiCredits !== null);
    const header = [
      `${logStamp(now())} Factory v2 summary: ${outcome.status}`,
      '',
      issueLink,
      `Outcome: ${outcome.status} (endpoint: ${outcome.endpoint}${outcome.repairs ? '' : `, iterations: ${outcome.iterations ?? 0}`})`,
      ...(outcome.repairs ? [
        `Repairs: ${outcome.repairs.consumed} consumed, ${outcome.repairs.remaining} remaining (maximum ${outcome.repairs.maximum}).`,
        `Candidate panels: ${outcome.reviewPanels.full} full, ${outcome.reviewPanels.delta} delta${outcome.reviewPanels.latest
          ? ` (latest ${outcome.reviewPanels.latest}${outcome.reviewPanels.reason ? `: ${outcome.reviewPanels.reason}` : ''})` : ''}.`,
        ...(outcome.reviewScope?.reused ? [`Reused verified ${outcome.reviewScope.mode} panel for unchanged candidate inputs.`] : []),
        ...(outcome.reviewScope?.reason && outcome.reviewScope.reason !== outcome.reviewPanels.reason
          ? [`Review scope: ${outcome.reviewScope.mode} — ${outcome.reviewScope.reason}.`] : []),
      ] : []),
      ...(outcome.prUrl ? [mdLink(`PR #${outcome.pr}`, outcome.prUrl) + (outcome.headSha ? ` (\`${outcome.headSha.slice(0, 7)}\`)` : '')] : []),
      ...(outcome.mergeCommit ? [`Merge commit: \`${outcome.mergeCommit.slice(0, 12)}\``] : []),
      ...(outcome.planUrl ? [`Plan comment: ${mdLink('Plan', outcome.planUrl)}`] : []),
      ...(outcome.reviewUrl ? [`Latest review: ${mdLink('Review', outcome.reviewUrl)}`] : []),
      ...(outcome.proofUrl ? [`Delivery proof: ${mdLink('Proof', outcome.proofUrl)}`] : []),
    ];

    const table = [
      '',
      '| Phase | Status | Summary | Elapsed | AIC | Model | Thinking |',
      '| --- | --- | --- | ---: | ---: | --- | --- |',
      ...records.map((r) => {
        const linkSuffix = r.links?.length ? ` ${r.links.map(({ label, url }) => mdLink(label, url)).join(' ')}` : '';
        const summary = escapeCell(`${r.summary}${linkSuffix}`).slice(0, 260);
        return `| ${escapeCell(r.phase)} | ${escapeCell(r.status)} | ${summary || '—'} | ` +
          `${r.elapsedMs !== null ? formatDuration(r.elapsedMs) : '—'} | ` +
          `${r.aiCredits !== null ? Number(r.aiCredits.toFixed(4)) : '—'} | ` +
          `${escapeCell(r.model ?? '—')} | ${escapeCell(thinkingLabels[r.reasoningEffort] ?? r.reasoningEffort ?? '—')} |`;
      }),
      `| **Total** | — | Run wall-clock time; measured step AIC. | ${formatDuration(totalMs)} | ${hasCredits ? Number(measuredCredits.toFixed(4)) : 'Unavailable'} | — | — |`,
    ];

    if (outcome.blocker) {
      table.push('', `Blocker: ${sanitizeText(outcome.blocker)}`);
    }
    return sanitizeText([...header, ...table].join('\n'));
  }

  return {
    startedAt,
    records,
    logEntry,
    logPhase,
    formatFinishTable,
  };
}
