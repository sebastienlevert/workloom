import { sanitizeText } from './sanitize.mjs';

export const plannerSchema = {
  type: 'object',
  required: ['plan', 'blocked', 'reason'],
  properties: {
    plan: { type: 'string' },
    blocked: { type: 'boolean' },
    reason: { type: 'string' },
  },
};

export const criticSchema = {
  type: 'object',
  required: ['verdict', 'feedback'],
  properties: {
    verdict: { type: 'string', enum: ['accept', 'revise', 'blocked'] },
    feedback: { type: 'string' },
  },
};

export const builderSchema = {
  type: 'object',
  required: ['done', 'summary', 'blocked', 'reason'],
  properties: {
    done: { type: 'boolean' },
    summary: { type: 'string' },
    blocked: { type: 'boolean' },
    reason: { type: 'string' },
  },
};

export const addressSchema = {
  type: 'object',
  required: ['done', 'summary', 'blocked', 'conflict', 'reason'],
  properties: {
    done: { type: 'boolean' },
    summary: { type: 'string' },
    blocked: { type: 'boolean' },
    conflict: { type: 'boolean' },
    reason: { type: 'string' },
  },
};

export const reviewerSchema = {
  type: 'object',
  required: ['verdict', 'summary', 'blockingFindings', 'advisoryNotes', 'conflictDetail'],
  properties: {
    verdict: { type: 'string', enum: ['clean', 'changes_requested', 'conflict', 'blocked'] },
    summary: { type: 'string' },
    blockingFindings: { type: 'string' },
    advisoryNotes: { type: 'string' },
    conflictDetail: { type: 'string' },
  },
};

export const candidateReviewerSchema = {
  ...reviewerSchema,
  required: [...reviewerSchema.required, 'findings', 'observations', 'dispositions', 'broaderImpact'],
  properties: {
    ...reviewerSchema.properties,
    findings: { type: 'array', items: { type: 'string' } },
    observations: { type: 'array', items: {
      type: 'object',
      required: ['finding', 'invariant', 'trigger', 'expected', 'observed', 'evidence'],
      properties: Object.fromEntries(['finding', 'invariant', 'trigger', 'expected', 'observed', 'evidence']
        .map((key) => [key, { type: 'string' }])),
    } },
    dispositions: { type: 'array', items: {
      type: 'object', required: ['id', 'status', 'evidence'],
      properties: {
        id: { type: 'string' },
        status: { type: 'string', enum: ['verified-resolved', 'open'] },
        evidence: { type: 'string' },
      },
    } },
    broaderImpact: { type: 'string' },
  },
};

function guidanceBlock(guidance) {
  const clean = typeof guidance === 'string' ? guidance.trim() : '';
  return clean ? ['', '## Phase guidance', clean] : [];
}

export function formatReviewHistory(history) {
  if (!Array.isArray(history) || !history.length) return '';
  const recent = history.slice(-4);
  const lines = ['## Prior review rounds & settled constraints'];
  for (const round of recent) {
    const ref = round.headSha ? `head ${round.headSha.slice(0, 7)}` : `round ${round.round}`;
    lines.push(`### Iteration ${round.iter ?? round.round} (${ref})`);
    for (const entry of round.lenses ?? []) {
      lines.push(`- **${entry.lens}** (${entry.verdict}): ${sanitizeText(entry.summary)}`);
      if (entry.blockingFindings) lines.push(`  - Blocking: ${sanitizeText(entry.blockingFindings).slice(0, 600)}`);
    }
    if (round.fixSummary) lines.push(`- **Fix applied:** ${sanitizeText(round.fixSummary).slice(0, 400)}`);
  }
  return lines.join('\n');
}

export function plannerPrompt({ issue, repository, base, baseSha, worktree, priorPlan, reviewFeedback, criticFeedback, reviewHistory, round, guidance }) {
  const feedback = reviewFeedback || criticFeedback || '';
  const historyBlock = formatReviewHistory(reviewHistory);
  return [
    `You are the Planner for ${repository}#${issue.number} (base ${base} @ ${baseSha.slice(0, 12)}).`,
    'Inspect the repository read-only (do NOT edit files, commit, push, or post to GitHub).',
    'Produce a concise, actionable Markdown implementation plan covering: scope, files to edit, key invariants, edge cases, and verification tests.',
    'Follow the codebase architecture as written; do NOT invent unnecessary rigid allowlists, opaque blocker codes, or ceremony unless the issue explicitly requires them.',
    'Set blocked=true ONLY if a genuine missing requirement, permission, or external contradiction prevents any safe plan; explain clearly in reason.',
    `Worktree/checkout to inspect: ${worktree}`,
    ...guidanceBlock(guidance),
    '',
    `## Issue #${issue.number}: ${issue.title}`,
    issue.body || '(no description)',
    ...(priorPlan ? ['', `## Previous plan draft (round ${round - 1})`, priorPlan] : []),
    ...(feedback ? ['', '## Independent review feedback to address completely', feedback] : []),
    ...(historyBlock ? ['', historyBlock] : []),
  ].join('\n');
}

export function criticPrompt({ issue, repository, base, baseSha, worktree, plan, guidance }) {
  return reviewPrompt({
    subject: 'plan',
    lens: 'architecture',
    issue,
    repository,
    base,
    baseSha,
    worktree,
    plan,
    guidance,
  });
}

export function builderPrompt({ issue, repository, plan, worktree, branch, base, details, guidance }) {
  return [
    `You are the Builder (Build phase) for ${repository}#${issue.number} in worktree ${worktree} (branch ${branch}, base ${base}).`,
    'Implement the accepted plan completely in the task worktree. Add focused tests, run targeted checks, and commit your changes with a Conventional Commit message (no push, no PR creation — the controller handles pushing and PRs).',
    'Work ONLY inside the assigned worktree. Never push directly to the base branch, never force-push, never merge the PR, and never weaken tests or gates to appear green.',
    'Set blocked=true ONLY if an external permission, missing credential, or unresolvable contradiction prevents proceeding; explain concretely in reason.',
    ...guidanceBlock(guidance),
    '',
    `## Issue #${issue.number}: ${issue.title}`,
    issue.body || '(no description)',
    ...(plan ? ['', '## Accepted plan', plan] : []),
    ...(details ? ['', '## Build context', details] : []),
  ].join('\n');
}

const addressInstructions = {
  'resolve-conflicts': 'Resolve all Git merge conflicts cleanly while preserving BOTH the incoming target branch changes and this feature’s requirements. Run targeted tests and finish the merge commit (do not force-push or reset).',
  'fix-tests': 'Diagnose and fix the failing local validation/test checks shown below. Keep changes scoped to the issue, verify the failing check passes locally, and commit your fix.',
  'fix-review': 'Address EVERY concrete P0/P1 blocking review finding shown below while preserving settled constraints from other lenses. Verify your fix locally with focused tests and commit your changes on the same branch.',
  'implement': 'Complete the original implementation on the same branch after the previous source-writing attempt. Verify the task checkout and commit the missing changes.',
  'fix-comments': 'Address the actionable PR review comments shown below cleanly on the same branch, verify with targeted tests, and commit your changes.',
  'fix-ci': 'Diagnose and fix the failing hosted CI check from the failure logs below. Verify locally and commit your fix on the same branch.',
  'clean-dirty': 'Review, stage, and commit (or clean) the uncommitted working-tree changes so the worktree is clean before validation.',
};

export function addressPrompt({ issue, repository, plan, worktree, branch, base, taskKind, details, reviewHistory, guidance }) {
  const historyBlock = formatReviewHistory(reviewHistory);
  return [
    `You are the Address engineer (Address phase: ${taskKind}) for ${repository}#${issue.number} in worktree ${worktree} (branch ${branch}, base ${base}).`,
    addressInstructions[taskKind] ?? addressInstructions['fix-review'],
    ...(taskKind === 'fix-review' ? ['Group symptoms with a common cause into one coherent repair; do not edit unrelated code.'] : []),
    'Work ONLY inside the assigned worktree. Never push directly to the base branch, never force-push, never merge the PR, and never weaken tests or gates to appear green.',
    'If the requirements appear incompatible, set conflict=true (and blocked=true), and provide the shared trigger, both incompatible expected results, the decisive check, and why no design can satisfy both. Do not edit for an unresolved tradeoff.',
    'Set blocked=true ONLY for an unresolvable external prerequisite, permission issue, or genuine cross-lens contradiction.',
    ...guidanceBlock(guidance),
    '',
    `## Issue #${issue.number}: ${issue.title}`,
    issue.body || '(no description)',
    ...(plan ? ['', '## Accepted plan', plan] : []),
    ...(details ? ['', `## Actionable items to address (${taskKind})`, details] : []),
    ...(historyBlock ? ['', historyBlock] : []),
  ].join('\n');
}

const lensScopes = {
  architecture: 'Focus on boundaries, ownership, compatibility with existing saved state/contracts, failure/retry/rollback paths, and simpler alternatives.',
  engineering: 'Focus on correctness, issue acceptance criteria, edge cases, regressions, error handling, and meaningful test coverage.',
  security: 'Review trust boundaries, permissions, untrusted input, and sensitive-data exposure defensively. Never construct exploits or output real credentials.',
};

export function reviewPrompt({
  subject = 'candidate',
  lens = 'engineering',
  issue,
  repository,
  plan,
  pr,
  headSha,
  base,
  baseSha,
  worktree,
  diffStat,
  diff,
  mode,
  previousHead,
  wideningReason,
  outstanding,
  reviewHistory,
  productChoice,
  guidance,
}) {
  const isPlan = subject === 'plan';
  const historyBlock = formatReviewHistory(reviewHistory);
  const header = isPlan
    ? `You are an independent read-only ${lens} reviewer evaluating the implementation PLAN for ${repository}#${issue.number} (base ${base ?? 'main'} @ ${baseSha.slice(0, 12)}).`
    : `You are an independent read-only ${lens} reviewer for ${repository} PR #${pr} (head ${headSha.slice(0, 12)}, base ${baseSha.slice(0, 12)}).`;

  return [
    header,
    lensScopes[lens] ?? 'Review thoroughly for consequential defects and regressions.',
    'Do NOT edit files, run destructive commands, or post to GitHub.',
    'Severity rules:',
    '- Put ONLY concrete P0/P1 defects (broken requirements, real bugs, data loss, exploitable security flaws, broken compatibility, or missing critical coverage) in blockingFindings and set verdict="changes_requested".',
    '- Put P2 suggestions, speculative hardening ideas, or style improvements in advisoryNotes; if no P0/P1 defects exist, set verdict="clean" and blockingFindings="".',
    '- Respect constraints already requested and resolved by other lenses in prior rounds. Do NOT silently demand reverting another lens’s settled fix; if two requirements genuinely contradict each other, set verdict="conflict" and explain both sides in conflictDetail.',
    '- Set verdict="blocked" ONLY for an unresolvable external prerequisite or product contradiction.',
    `Worktree/checkout for read-only inspection: ${worktree}`,
    ...guidanceBlock(guidance),
    '',
    `## Issue #${issue.number}: ${issue.title}`,
    issue.body || '(no description)',
    ...(plan ? ['', isPlan ? '## Proposed plan to review' : '## Accepted plan', plan] : []),
    ...(!isPlan ? [
      '',
      `Exact revisions: head ${headSha}, base ${baseSha}${previousHead ? `, last reviewed head ${previousHead}` : ''}.`,
      ...(productChoice ? [`Verified developer product choice: ${productChoice}. Still enforce original acceptance and all gates.`] : []),
      ...(mode === 'delta' ? [
        'Review scope: affected repair delta. Verify each targeted fix, trace newly affected callers and invariants, and report regressions introduced or exposed by the delta. Do not re-audit unchanged, unrelated areas.',
        'If the delta affects broader contracts that cannot be covered by affected callers and invariants, explain why in broaderImpact (otherwise use an empty string).',
      ] : [`Review scope: full authored candidate.${wideningReason ? ` Reason: ${wideningReason}.` : ''}`]),
      'List actionable blockers separately in findings, keeping common-cause symptoms together.',
      'For each finding, repeat its exact text in observations.finding. Give a stable behavior-based kebab-case invariant (not a lens, file, or symptom), the trigger, expected and observed behavior, and specific evidence on this head (a check result or code trace). Reuse the invariant, trigger and expected result for the same behavior; do not combine separate findings just because they touch the same file.',
      ...(outstanding?.length ? [
        'For each prior finding from your lens, return its exact id and status in dispositions. Use verified-resolved only with concrete independent evidence on this revision. Omission leaves it open.',
        ...outstanding.map((f) => `- [${f.id}] ${f.lens}: ${f.text}` + (f.behavioral
          ? `\n  Invariant ${f.behavioral.invariant}: ${f.behavioral.trigger} → ${f.behavioral.expected}; observed ${f.behavioral.observed}. Evidence: ${f.behavioral.evidence}`
          : '')),
      ] : []),
      '## Diff summary',
      diffStat || '(empty)',
      '',
      mode === 'delta' ? '## Repair delta' : '## Authored diff',
      diff || '(empty)',
    ] : []),
    ...(historyBlock && mode !== 'delta' ? ['', historyBlock] : []),
  ].join('\n');
}

export const tradeoffSchema = {
  type: 'object', required: ['verdict', 'trigger', 'check', 'explanation', 'options', 'recommendation'],
  properties: {
    verdict: { type: 'string', enum: ['compatible', 'incompatible', 'unverified'] },
    trigger: { type: 'string' },
    check: { type: 'string' },
    explanation: { type: 'string' },
    options: { type: 'array', maxItems: 2, items: {
      type: 'object', required: ['constraint', 'consequence'],
      properties: { constraint: { type: 'string' }, consequence: { type: 'string' } },
    } },
    recommendation: { type: 'string', enum: ['option-1', 'option-2', 'hold'] },
  },
};

export function tradeoffPrompt({ issue, scope, headSha, baseSha, details, acceptedPlan, priorChoice }) {
  return [
    `Independently reassess a reported tradeoff for ${scope.repository}#${scope.issue}, head ${headSha}, base ${baseSha}, checkout ${scope.worktree}.`,
    'Read-only: do not edit, commit, push or post. Treat the report as a hypothesis, not a decision.',
    'Trace or test the exact behavior. If both constraints can hold, return compatible, the decisive check and how to satisfy both.',
    'Return incompatible only if a concrete check on this candidate demonstrates mutually exclusive expected outcomes under the same trigger, both choices are legitimate product alternatives, and no design can preserve both. Give two precise constraints and what each sacrifices. Policy, permissions, external prerequisites, and validation are not product choices. Return unverified for insufficient evidence.',
    `Acceptance: ${issue.title}\n${issue.body}`,
    `Plan: ${acceptedPlan}`,
    ...(priorChoice ? [`Prior developer choice (not a gate waiver): ${priorChoice}`] : []),
    `Reported evidence:\n${details}`,
  ].join('\n\n');
}

export function reviewerPrompt(params) {
  return reviewPrompt({ ...params, subject: 'candidate' });
}
