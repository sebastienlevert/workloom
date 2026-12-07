import { githubRoot } from '../../../skills/setup-repo/scripts/github-target.mjs';

const narrative = {
  triage: ['Check the exact issue, ownership, and checkout prerequisites before planning.',
    'The issue and its prerequisites passed the readiness check.'],
  plan: ['Publish a plan on the original issue before any implementation writes.',
    'The planning worker published and read back the original-issue plan.'],
  'draft-plan': ['Draft or revise the plan privately, without a GitHub write.',
    'The private plan revision was recorded.'],
  'draft-critique': ['Challenge the exact private plan revision independently.',
    'A separate reviewer accepted this exact plan revision.'],
  critique: ['The pinned process policy requires a separate plan review for the recorded risks.',
    'A separate reviewer accepted the exact plan and its verification coverage.'],
  'verify-recovered-plan': ['Recheck the recovered plan, issue and destination before Implement.',
    'The plan, issue and destination still match the accepted recovery.'],
  implement: ['Implement only the bound plan in the reserved worktree; validate and push one draft.',
    'The implementation worker validated the candidate and published a draft. Review and proof are still required.'],
  validate: ['Run the repository gate on the frozen draft.', 'The exact draft passed the repository gate.'],
  review: ['Review the exact draft candidate before investing in proof or accepting delivery.',
    'The review found no actionable findings on the bound candidate.'],
  'publish-review': ['Publish one exact-head panel COMMENT.', 'Verified one consolidated native COMMENT.'],
  correct: ['Fix the in-scope finding on the existing draft and validate the new head.',
    'The correction was validated and pushed to the same draft. Its new head needs fresh review and proof.'],
  revalidate: ['Run the repository gate on the corrected draft.', 'The exact corrected draft passed the repository gate.'],
  're-review': ['Check that the correction resolves the finding without introducing regressions.',
    'The corrected candidate passed review. Proof can now run at the new head.'],
  'publish-re-review': ['Publish the corrected-head panel COMMENT.', 'Verified the corrected revision’s consolidated COMMENT.'],
  proof: ['Verify the requested outcome and publish evidence on the same draft.',
    'The proof worker published and verified delivery evidence for the bound candidate.'],
  assess: ['Independently verify the draft state, issue linkage, and current review and proof.',
    'The draft, original issue linkage, and required evidence passed assessment.'],
  'merge-check': ['Check current CI, review, proof and trusted policy before Ship can act.',
    'The independent readiness check passed. Ship still rechecks all merge gates before acting.'],
  ship: ['Use the explicitly authorized Ship endpoint on the exact candidate; never bypass a merge gate.',
    'Ship reported the merge commit. The runner will independently verify the PR and issue closure.'],
  'verify-merge': ['Independently verify the recorded merge and original issue closure on GitHub.',
    'The merged PR and original issue closure were independently verified.'],
  'ready-check': ['Check current validation, review, proof and policy before readying.',
    'The bound draft is eligible to be marked ready for review.'],
  ready: ['Mark this exact PR ready; no approval or merge.',
    'The PR owner reported the ready transition; final readback is still required.'],
  'verify-ready': ['Verify the same open, non-draft PR and open original issue.',
    'The PR is ready for review, not merged. The original issue is still open.'],
};

export function localTimestamp(value) {
  if (!Number.isSafeInteger(value) || value <= 0 || value > 8.64e15) return null;
  const minutes = -new Date(value).getTimezoneOffset();
  const wallClock = new Date(value + minutes * 60_000);
  if (!Number.isFinite(wallClock.getTime())) return null;
  const pad = (part) => String(part).padStart(2, '0');
  const offset = `${minutes < 0 ? '-' : '+'}${pad(Math.floor(Math.abs(minutes) / 60))}:${pad(Math.abs(minutes) % 60)}`;
  return `${wallClock.toISOString().slice(0, -1)}${offset}`;
}

export async function readUsage(workflow, runId) {
  const labels = new Map();
  try {
    const detail = await workflow.getRunDetail(runId);
    if (detail.runId !== runId || !Array.isArray(detail.agents)) return labels;
    for (const agent of detail.agents) {
      if (agent.runId !== runId || typeof agent.label !== 'string') continue;
      // Ambiguous attribution must not be reported as a measured charge.
      labels.set(agent.label, labels.has(agent.label) ? null : agent);
    }
  } catch { /* Older or unavailable runtimes have no attributable observations. */ }
  return labels;
}

function stepUsage({ attempt, mode, status }, labels) {
  if (!attempt || ['skipped', 'pending'].includes(status)) return [];
  const panel = attempt.panelProtocol && ['review', 're-review'].includes(attempt.phase);
  const keys = panel ? [...labels.keys()].filter((key) => key.startsWith(`${attempt.attemptId}:lens:`))
    : (mode === 'reconcile' ? ['execute', 'reconcile'] : ['execute']).map((kind) => `${attempt.attemptId}:${kind}`);
  return keys.map((key) => {
    const kind = key.split(':').at(-1);
    const agent = labels.get(key);
    const startedAt = localTimestamp(agent?.startedAt);
    const end = localTimestamp(agent?.completedAt);
    const endedAt = end && (!startedAt || agent.completedAt >= agent.startedAt) ? end : null;
    const nanoAiu = Number.isSafeInteger(agent?.consumedNanoAiu) && agent.consumedNanoAiu >= 0
      ? agent.consumedNanoAiu : null;
    const observed = (value) => typeof value === 'string' && /^[a-zA-Z0-9._:/-]{1,100}$/.test(value) ? value : null;
    return { attempt: kind, startedAt, endedAt, nanoAiu,
      model: { requested: attempt.selection.model, resolved: observed(agent?.model?.resolved) },
      reasoningEffort: { requested: attempt.selection.reasoningEffort, resolved: observed(agent?.reasoningEffort?.resolved) },
      aiCredits: nanoAiu === null ? null : nanoAiu / 1_000_000_000,
      coverage: nanoAiu === null ? 'unavailable' : endedAt ? 'reported' : 'so-far' };
  });
}

export function describeProgress({ phase, attempt, candidate, status, receipt, reason, mode, historical }, scope, nativeStatus, labels) {
  const { id, title } = phase;
  const [purpose, passed] = attempt?.critiqueRecovery && id === 'plan'
    ? ['Read the revised original plan without publishing.', 'Recovered the revised original plan without publishing.']
    : attempt?.critiqueRecovery && id === 'critique'
      ? ['Independently review the recovered plan, regardless of its risk signals.', narrative.critique[1]]
      : narrative[id];
  const draft = ['implement', 'correct'].includes(id) && status === 'passed'
    ? receipt : attempt?.inputs.correct ?? attempt?.inputs.implement ?? candidate;
  const links = [];
  if (receipt?.url) links.push({ label: ({ plan: 'Plan comment', implement: 'Draft PR', correct: 'Corrected draft', proof: 'Proof comment' })[id], url: receipt.url });
  if (id === 'assess' && receipt) links.push({ label: 'Verified draft', url: attempt.inputs.implement.url });
  if (id === 'verify-ready' && receipt) links.push({ label: 'Ready PR', url: attempt.inputs.implement.url });
  if (receipt?.publication) links.push({ label: 'Panel review', url: receipt.publication.url });
  if (id === 'verify-merge' && receipt) links.push({ label: 'Verified merge commit',
    url: `${githubRoot(scope)}/commit/${receipt.mergeCommit}` });
  const reportedReason = reason ?? receipt?.finding ??
    (attempt?.privateCritiqueProtocol || historical && id === 'draft-critique' ? undefined : receipt?.feedback?.observation);
  const detail = {
    started: mode === 'reconcile'
      ? 'The previous dispatch has no verified result. Check existing evidence read-only; do not repeat the write.'
      : purpose,
    passed: `${mode === 'reconcile' ? 'Recovered existing evidence without replaying the work. ' : ''}${
      receipt?.validationState === 'pending' ? 'Frozen draft published; the separate repository gate is still pending.'
        : receipt?.feedback ? 'Actionable feedback was verified; no successful gate is inferred.'
        : ['review', 're-review'].includes(id) && receipt?.clean === false ? 'Review identified an actionable finding. Correction is required before proof.' : passed}${
      id === 'assess' ? ({
        merge: ' Next: merge-readiness checks.', ready: ' Next: ready eligibility.', draft: ' The runner stops at draft.',
      })[scope.endpoint] : ''}`,
    blocked: 'This step is on hold. No later phase was dispatched.',
    retrying: 'A settled handoff failure permits one fresh critique of the same private revision.',
    interrupted: 'No verified result. Pausing for read-only reconciliation; no write was replayed.',
    skipped: 'No recorded plan risk triggered a separate critique under the pinned policy.',
    pending: purpose,
    'awaiting-evidence': mode === 'reconcile' ? 'Read-only recovery intent recorded; no verified result is recorded yet.'
      : ['paused', 'halted', 'error'].includes(nativeStatus)
        ? 'Original intent has no verified outcome. On explicit resume, reconcile the existing effect without replay.'
        : 'Dispatch intent recorded; no verified result is recorded yet.',
  }[status];
  return {
    issue: { number: scope.issue, url: `${githubRoot(scope)}/issues/${scope.issue}` },
    pr: draft ? { number: draft.pr, url: draft.url, head: draft.head } : null,
    phase: title, status, detail: historical && status === 'passed' ? `Reused predecessor evidence. ${detail}` : detail,
    ...(reportedReason ? { reason: reportedReason } : {}),
    ...(links.length ? { links } : {}),
    ...(attempt && ['started', 'awaiting-evidence', 'passed', 'blocked'].includes(status)
      ? { requestedModel: attempt.selection.model, requestedEffort: attempt.selection.reasoningEffort } : {}),
    ...(status === 'awaiting-evidence' && nativeStatus ? { nativeStatus } : {}),
    ...(labels ? { usage: historical ? [] : stepUsage({ attempt, mode, status }, labels) } : {}),
  };
}

const displayTime = (value) => value?.slice(0, 19) ?? 'unavailable';
const logStamp = () => `[${displayTime(localTimestamp(Date.now()))}]`;
const link = (label, url) => `[${label}](${url})`;

export function logEntry(ctx, scope, action, phase, pr) {
  try {
    const root = githubRoot(scope);
    const issue = link(`Issue #${scope.issue}`, `${root}/issues/${scope.issue}`);
    const candidate = pr ? link(`PR #${pr}`, `${root}/pull/${pr}`) : 'PR not yet published';
    ctx.log(`${logStamp()} ${issue} | ${candidate} | Factory: ${action}. Endpoint: ${scope.endpoint}. ${phase}.`);
  } catch { /* Entry visibility must not change execution. */ }
}

function formatCredits(step) {
  return step.aiCredits === null ? 'AI Credits unavailable'
    : `${step.aiCredits} AI Credits${step.coverage === 'so-far' ? ' so far' : ''}`;
}

const thinking = { none: 'None', minimal: 'Minimal', low: 'Low', medium: 'Medium',
  high: 'High', xhigh: 'Extra high', max: 'Maximum' };
const modelName = (id, names) => id == null ? 'unreported'
  : names && Object.hasOwn(names, id) ? names[id] : 'display name unavailable';
const thinkingName = (id) => Object.hasOwn(thinking, id) ? thinking[id] : 'unreported';
const capitalize = (status) => status[0].toUpperCase() + status.slice(1);

function formatModel(model, effort, step, names) {
  const requested = `${modelName(model, names)} / ${thinkingName(effort)}`;
  if (!step) return `Model / thinking requested: ${requested}`;
  const actual = `${modelName(step.model.resolved, names)} / ${thinkingName(step.reasoningEffort.resolved)}`;
  const matches = step.model.resolved === model && step.reasoningEffort.resolved === effort;
  return `Model / thinking used: ${actual}${matches ? '' : ` (requested: ${requested})`}`;
}

export function logProgress(ctx, scope, entry, usage, modelNames) {
  const item = describeProgress(entry, scope, undefined, usage);
  const links = item.links?.filter(({ url }) => url !== item.pr?.url)
    .map(({ label, url }) => link(label, url)).join(' | ');
  const issue = link(`Issue #${item.issue.number}`, item.issue.url);
  const pr = item.pr ? `${link(`PR #${item.pr.number}`, item.pr.url)} (\`${item.pr.head.slice(0, 7)}\`)` : 'PR not yet published';
  const reason = item.reason ? ` Reason: ${item.reason}` : '';
  const step = item.usage?.find((record) => record.attempt === entry.mode);
  const model = entry.attempt
    ? ` ${formatModel(entry.attempt.selection.model, entry.attempt.selection.reasoningEffort,
      item.status === 'started' ? undefined : step ?? { model: {}, reasoningEffort: {} }, modelNames)}.` : '';
  const measurement = step ? ` Usage${step.attempt === 'reconcile' ? ' (recovery)' : ''}: ${formatCredits(step)}.` : '';
  // A visibility failure must not change execution or receipt handling.
  try {
    ctx.log(`${logStamp()} ${issue} | ${pr} | ${item.phase}: ${capitalize(item.status)}. ${item.detail}${reason}${model}${measurement}${links ? ` ${links}` : ''}`);
  } catch { /* The native run and local journal remain authoritative. */ }
}

const outcomeLabel = {
  'verified-draft': 'Verified draft PR',
  'verified-ready': 'Verified ready PR',
  'verified-merge': 'Merged and issue closure verified',
  blocked: 'On hold',
  retrying: 'Handoff failed',
  pending: 'Not started',
  interrupted: 'Interrupted; awaiting reconciliation',
};

const duration = (milliseconds) => {
  if (!Number.isSafeInteger(milliseconds) || milliseconds < 0) return 'Unavailable';
  if (milliseconds > 0 && milliseconds < 1000) return `${milliseconds}ms`;
  const seconds = Math.floor(milliseconds / 1000);
  const parts = [Math.floor(seconds / 3600) && `${Math.floor(seconds / 3600)}h`,
    Math.floor(seconds / 60) % 60 && `${Math.floor(seconds / 60) % 60}m`, `${seconds % 60}s`];
  return parts.filter(Boolean).join(' ');
};
const row = (...cells) => `| ${cells.map((cell) => cell.replaceAll('|', '\\|').replace(/\s+/g, ' ').trim()).join(' | ')} |`;
const columns = '| Phase | Status | Summary | Elapsed | AIC | Model | Thinking |\n| --- | --- | --- | ---: | ---: | --- | --- |';
const missing = '—';
const measurable = (value) => Number.isSafeInteger(value) && value >= 0;
const formatNanoAiu = (value) => `${value / 1_000_000_000n}${`.${String(value % 1_000_000_000n).padStart(9, '0')}`.replace(/\.?0+$/, '')}`;
const setting = (requested, resolved, name) => resolved === requested ? name(resolved)
  : `${name(resolved)} (requested: ${name(requested)})`;

function phaseRows(item, names, { summary, reconciled = false, asOf, prefix = [] } = {}) {
  const { phase, status, usage, detail, reason } = item;
  const links = item.links?.map(({ label, url }) => link(label, url)) ?? [];
  const description = [summary ?? detail, reason, ...links].filter(Boolean).join(' ');
  const label = status === 'pending' ? 'Not started'
    : status === 'awaiting-evidence' && item.nativeStatus === 'running' ? 'Running'
      : capitalize(status.replaceAll('-', ' '));
  if (!usage.length) return [row(...prefix, phase, label, description, missing, missing, missing, missing)];
  return usage.map((step) => {
    const recovery = step.attempt === 'reconcile';
    const superseded = reconciled && !recovery;
    const end = step.endedAt ?? (label === 'Running' && !superseded ? asOf : null);
    return row(...prefix, `${phase}${recovery ? ' (recovery)' : ''}`, superseded ? 'Reconciled' : label,
      superseded ? 'Original attempt; see read-only recovery below.' : description,
      duration(Date.parse(end) - Date.parse(step.startedAt)),
      step.aiCredits === null ? 'Unavailable' : `${step.aiCredits}${step.coverage === 'so-far' ? ' so far' : ''}`,
      setting(step.model.requested, step.model.resolved, (id) => modelName(id, names)),
      setting(step.reasoningEffort.requested, step.reasoningEffort.resolved, thinkingName));
  });
}

export function formatStatus(status, modelNames) {
  const rows = (status.items ?? [status]).map(({ issue, endpoint, timeline, current, timelineStatus }, index) => {
    const number = issue.split('/').at(-1);
    const pr = timeline?.findLast((entry) => entry.pr)?.pr;
    const prefix = [link(`Issue #${number}`, issue), pr ? link(`PR #${pr.number}`, pr.url) : missing, endpoint];
    const result = status.items ? status.result?.items?.[index] : status.result;
    const phase = current ?? timeline?.findLast((entry) => entry.status === 'passed');
    if (!phase || (result?.phase && phase.status === 'pending')) {
      return row(...prefix, result?.phase ?? missing, outcomeLabel[result?.status] ?? 'Unavailable',
        result?.reason ?? (timelineStatus ? `Timeline ${timelineStatus}.` : 'No verified phase.'), missing, missing, missing, missing);
    }
    return phaseRows({ ...phase, usage: phase.usage.slice(-1) }, modelNames, { asOf: status.asOf, prefix })[0];
  });
  const header = columns.split('\n').map((line, index) => index === 0
    ? `| Issue | PR | Endpoint ${line}` : `| --- | --- | --- ${line}`);
  const mergeState = {
    'not-submitted': 'Not submitted by this continuation',
    'submitted-unverified': 'Submission observed; merge not verified',
    'queued-unverified': 'Queue admission observed; merge not verified',
    'merged-unverified': 'Ship recorded a merge; final verification is incomplete',
    'verified-merged': 'Merge and original issue closure verified',
    unknown: 'Submission outcome unknown; read-only reconciliation only',
  }[status.mergeState];
  return [`Factory status: ${capitalize(status.nativeStatus)}${status.result?.status ? ` — ${outcomeLabel[status.result.status] ?? status.result.status}` : ''}${status.attention === 'input-required' ? ' — Input required' : ''}`,
    ...(mergeState ? [`Merge: ${mergeState}.`] : []),
    '', ...header, ...rows].join('\n');
}

function overviewCredits(native, workers) {
  const total = native.consumed?.nanoAiu;
  if (measurable(total)) return `${formatNanoAiu(BigInt(total))} (native total)`;
  if (!Array.isArray(workers)) return 'Unavailable';
  const attempts = new Map();
  const calls = new Map();
  let partial = !measurable(native.totalSpawnedAgentCount);
  for (const agent of workers) {
    if (agent?.runId !== native.runId || typeof agent.agentId !== 'string' || !agent.agentId ||
      typeof agent.toolCallId !== 'string' || !agent.toolCallId) {
      partial = true;
      continue;
    }
    const credit = measurable(agent.consumedNanoAiu) ? agent.consumedNanoAiu : null;
    const previous = attempts.get(agent.agentId);
    attempts.set(agent.agentId, previous === undefined ? { call: agent.toolCallId, credit } :
      previous?.call === agent.toolCallId && previous.credit === credit ? previous : null);
    const owner = calls.get(agent.toolCallId);
    calls.set(agent.toolCallId, owner === undefined || owner === agent.agentId ? agent.agentId : null);
  }
  let sum = 0n, measured = 0;
  for (const [id, attempt] of attempts) {
    if (!attempt || attempt.credit === null || calls.get(attempt.call) !== id) {
      partial = true;
      continue;
    }
    sum += BigInt(attempt.credit);
    measured++;
  }
  partial ||= attempts.size !== native.totalSpawnedAgentCount;
  return measured ? `${formatNanoAiu(sum)} (${partial ? 'partial workers' : 'workers only'})` : 'Unavailable';
}

const overviewText = (value) => typeof value === 'string' && value.trim()
  ? value.trim().replace(/\s+/g, ' ').slice(0, 96).replace(/[!"#&'()*<>[\\\]_`{|}~]/g, (char) => `&#${char.charCodeAt(0)};`)
  : missing;

function overviewRow({ native, scopes, items, attention, observedAt, workers }) {
  const status = {
    pending: 'Awaiting approval',
    running: attention === 'input-required' ? 'Waiting for input' : 'Running',
    paused: 'Paused (resumable)',
    halted: 'Halted (resumable)',
    error: 'Error (resumable)',
  }[native.status];
  const issueLink = (scope) => link(`#${scope.issue}`, `${githubRoot(scope)}/issues/${scope.issue}`);
  const show = (scope, item, batch) => {
    const root = githubRoot(scope);
    const pr = item.current?.pr ?? item.timeline?.findLast((entry) => entry.pr)?.pr;
    const step = overviewText(native.status === 'pending' && item.current?.status === 'pending'
      ? undefined : item.current?.phase);
    return [
      issueLink(scope),
      Number.isSafeInteger(pr?.number) && pr.number > 0 ? link(`#${pr.number}`, `${root}/pull/${pr.number}`) : missing,
      batch ? `#${scope.issue}: ${step}` : step,
    ];
  };
  let cells;
  let label = status;
  if (scopes.length === 1) {
    cells = show(scopes[0], items[0], false);
  } else {
    const running = [];
    const queued = [];
    let unknown = 0;
    for (const [ordinal, item] of items.entries()) {
      if (item.timelineStatus) unknown++;
      else if (item.current && (item.current.status !== 'pending' || item.timeline?.some(({ status }) => status === 'passed'))) {
        running.push(show(scopes[ordinal], item, true));
      } else if (item.current?.status === 'pending') queued.push(scopes[ordinal]);
    }
    const limit = 3;
    const visible = running.slice(0, limit);
    if (visible.length) {
      cells = [0, 1, 2].map((index) => visible.map((item) => item[index]).join('; '));
    } else {
      const members = queued.length ? queued : scopes;
      const issues = members.slice(0, limit).map(issueLink);
      if (members.length > limit) issues.push(`+${members.length - limit} more`);
      cells = [issues.join('; ') || missing, missing,
        unknown ? 'No active item verified' : queued.length === items.length ? 'No item started' : 'No active item'];
    }
    if (running.length > visible.length) label += `; +${running.length - visible.length} more active`;
    label += `; ${queued.length} queued`;
    if (unknown) label += `; ${unknown} item status unavailable`;
  }
  const startedAt = native.startedAt;
  const elapsed = localTimestamp(startedAt) && localTimestamp(observedAt) ? duration(observedAt - startedAt) : 'Unavailable';
  return row(...cells, label, overviewCredits(native, workers), elapsed);
}

export function formatOverview(rows, coverage, asOf) {
  const heading = `Factory workflows in this CLI session (as of ${localTimestamp(asOf) ?? 'unavailable'})`;
  if (coverage === 'unavailable') return `${heading}\n\nNative workflow listing is unavailable.`;
  const caveat = coverage === 'incomplete' ? '\n\nCoverage is incomplete; only verified workflows are shown.' : '';
  if (!rows.length) return `${heading}${caveat}\n\n${coverage === 'complete'
    ? 'No active Factory workflows were found.' : 'No active Factory workflow could be verified in this snapshot.'}`;
  return [heading + caveat, '',
    '| Issue | PR | Current step | Status | AI credits used so far | Elapsed |',
    '| --- | --- | --- | --- | ---: | ---: |',
    ...rows.map(overviewRow), '',
    'Credits show the native run total or measured direct workers only, at the run observation. Elapsed is wall-clock time from run start.',
  ].join('\n');
}

export function formatFinish(items, labels, modelNames, startedAt) {
  const counts = new Map();
  const observed = [];
  const endedAt = Date.now();
  const details = items.map(({ scope, result, timeline }) => {
    const label = outcomeLabel[result.status] ?? 'Outcome unavailable';
    counts.set(label, (counts.get(label) ?? 0) + 1);
    const issue = link(`Issue #${scope.issue}`, `${githubRoot(scope)}/issues/${scope.issue}`);
    const title = timeline.find(({ phase }) => phase.id === 'triage')?.receipt?.title;
    const plan = timeline.find(({ phase }) => phase.id === 'plan')?.receipt;
    const implementation = timeline.find(({ phase }) => phase.id === 'implement')?.receipt;
    const correction = timeline.findLast(({ phase }) => phase.id === 'correct')?.receipt;
    const proof = timeline.findLast(({ phase, receipt }) => phase.id === 'proof' && receipt?.result === 'proven')?.receipt;
    const shipped = timeline.find(({ phase }) => phase.id === 'ship')?.receipt;
    const deferred = plan?.postMergeChecks;
    const links = [
      implementation && link(`PR #${implementation.pr}`, implementation.url),
      plan && link('Plan', plan.url),
      proof && link('Proof', proof.url),
      result.mergeUrl && link('Merge commit', result.mergeUrl),
    ].filter(Boolean);
    const outcome = [
      `${issue}${title ? `: ${title}` : ''}`,
      `Outcome: ${label}${result.phase ? ` (${result.phase})` : ''}`,
      ...(shipped && result.status !== 'verified-merge'
        ? ['Ship recorded a merge; final acceptance is not verified.'] : []),
      ...(deferred ? [`Post-merge checks: ${result.status === 'verified-merge' ? 'Verified' : 'Not yet verified'} (${deferred.length}).`] : []),
      ...(result.reason ? [`Why: ${result.reason}`] : []),
      ...(implementation ? [`Implemented: ${implementation.summary ?? 'A description was not recorded in the implementation receipt.'}`]
        : ['PR: No verified PR receipt']),
      ...(correction?.summary ? [`Corrected after review: ${correction.summary}`] : []),
      ...(links.length ? [`Links: ${links.join(' | ')}`] : []),
    ];
    const rows = timeline.flatMap((entry) => {
      const item = describeProgress(entry, scope, undefined, labels);
      const { id } = entry.phase;
      observed.push(...item.usage);
      const summary = entry.status === 'skipped' && id !== 'critique' ? 'No correction attempt was scheduled.'
        : [item.detail, entry.receipt?.summary].filter(Boolean).join(' ');
      return phaseRows(item, modelNames, { summary, reconciled: entry.mode === 'reconcile' });
    });
    return { outcome: outcome.join('\n'), rows };
  });
  const summary = items.length === 1 ? [...counts.keys()][0]
    : [...counts].map(([label, count]) => `${count} ${label.toLowerCase()}`).join('; ');
  const measured = observed.filter((step) => step.nanoAiu !== null);
  const nanoAiu = measured.reduce((sum, step) => sum + BigInt(step.nanoAiu), 0n);
  const credits = formatNanoAiu(nanoAiu);
  const coverage = [
    measured.length !== observed.length && 'partial',
    measured.some(({ coverage }) => coverage === 'so-far') && 'so far',
  ].filter(Boolean).join(', ');
  const total = row('**Total**', '—', 'Run wall-clock time; measured worker AIC.',
    Number.isSafeInteger(startedAt) && startedAt > 0 ? duration(endedAt - startedAt) : 'Unavailable',
    measured.length ? `${credits}${coverage ? ` (${coverage})` : ''}` : observed.length ? 'Unavailable' : missing,
    missing, missing);
  return [`${logStamp()} Factory summary: ${summary}`, ...details.map(({ outcome, rows }, i) =>
    `${outcome}\n\n${[columns, ...rows, ...(i === details.length - 1 ? [total] : [])].join('\n')}`)].join('\n\n');
}
