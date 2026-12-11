import { githubRoot, isCanonicalGitHubRepository } from '../../../../skills/setup-repo/scripts/github-target.mjs';
import { localTimestamp } from '../progress.mjs';
import { sanitizeText } from './sanitize.mjs';
import { decisionInvocation, describeDecision } from './decision.mjs';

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
const capitalize = (value) => value ? value.charAt(0).toUpperCase() + value.slice(1) : '';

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

/**
 * Best-effort, secret-redacted host-session progress reporter for Factory v2.
 * Never throws or alters control flow when logging is unavailable.
 */
export function createV2Reporter({ ctx, scope, headRepository, now = Date.now }) {
  const startedAt = now();
  const root = githubRoot(scope);
  const issueUrl = `${root}/issues/${scope.issue}`;
  const issueLink = mdLink(`Issue #${scope.issue}`, issueUrl);
  const records = [];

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

  function emit(line) {
    try {
      ctx.log(sanitizeText(line));
    } catch {
      /* Logging is strictly observational; never block workflow execution. */
    }
  }

  function logEntry(action, detail = '', pr = null, headSha = null) {
    const cleanDetail = sanitizeText(detail).trim();
    const prPart = formatPrPart(pr, headSha);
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
    const prPart = formatPrPart(pr, headSha);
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

  function formatFinishTable(outcome, mergeRepository) {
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
      ...records.map((r) => {
        const linkSuffix = r.links?.length ? ` ${r.links.map(({ label, url }) => mdLink(label, url)).join(' ')}` : '';
        const summary = clipSummary(`${r.summary}${linkSuffix}`);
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
    if (outcome.decision) table.push('', formatDecisionStatus(outcome.decision));
    return sanitizeText([...header, ...table].join('\n'));
  }

  return {
    startedAt,
    records,
    logEntry,
    logPhase,
    formatCommit,
    formatFinishTable,
  };
}
