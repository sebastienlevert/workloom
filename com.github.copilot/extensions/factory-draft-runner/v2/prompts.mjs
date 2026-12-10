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

export const reviewerSchema = {
  type: 'object',
  required: ['clean', 'summary', 'findings'],
  properties: {
    clean: { type: 'boolean' },
    summary: { type: 'string' },
    findings: { type: 'string' },
  },
};

export function plannerPrompt({ issue, repository, base, baseSha, worktree, priorPlan, criticFeedback, round }) {
  return [
    `You are the Planner for ${repository}#${issue.number} (base ${base} @ ${baseSha.slice(0, 12)}).`,
    'Inspect the repository read-only (do NOT edit files, commit, push, or post to GitHub).',
    'Produce a concise, actionable Markdown implementation plan covering: scope, files to edit, key invariants, edge cases, and verification tests.',
    'Set blocked=true ONLY if a genuine missing requirement, permission, or external contradiction prevents any safe plan; explain clearly in reason.',
    `Worktree/checkout to inspect: ${worktree}`,
    '',
    `## Issue #${issue.number}: ${issue.title}`,
    issue.body || '(no description)',
    ...(priorPlan ? ['', `## Previous plan draft (round ${round - 1})`, priorPlan] : []),
    ...(criticFeedback ? ['', '## Independent critic feedback to address completely', criticFeedback] : []),
  ].join('\n');
}

export function criticPrompt({ issue, repository, base, baseSha, worktree, plan }) {
  return [
    `You are an independent read-only Plan Critic for ${repository}#${issue.number} (base ${base} @ ${baseSha.slice(0, 12)}).`,
    'Verify the plan against the actual codebase in the checkout. Do NOT edit files or write to GitHub.',
    'Focus on real architectural flaws, missed consumers, broken invariants, or untested edge cases — not formatting nits.',
    'Return verdict="accept" if the plan is solid and ready for implementation; verdict="revise" with full specific feedback if the planner can fix gaps; verdict="blocked" ONLY for an unresolvable external prerequisite or product contradiction.',
    `Checkout to inspect: ${worktree}`,
    '',
    `## Issue #${issue.number}: ${issue.title}`,
    issue.body || '(no description)',
    '',
    '## Proposed plan',
    plan,
  ].join('\n');
}

const taskInstructions = {
  implement: 'Implement the accepted plan completely in the task worktree. Add focused tests, run targeted checks, and commit your changes with a Conventional Commit message (no push, no PR creation — the controller handles pushing and PRs).',
  'resolve-conflicts': 'Resolve all Git merge conflicts cleanly while preserving BOTH the incoming target branch changes and this feature’s requirements. Run targeted tests and finish the merge commit (do not force-push or reset).',
  'fix-tests': 'Diagnose and fix the failing validation/test checks shown below. Keep changes scoped to the issue, verify the failing check passes locally, and commit your fix.',
  'fix-review': 'Address EVERY substantive review finding shown below. Verify your fix locally with focused tests and commit your changes on the same branch.',
  'fix-ci': 'Diagnose and fix the failing CI check from the failure logs below. Verify locally and commit your fix on the same branch.',
};

export function builderPrompt({ issue, repository, plan, worktree, branch, base, taskKind, details }) {
  return [
    `You are the Builder for ${repository}#${issue.number} in worktree ${worktree} (branch ${branch}, base ${base}).`,
    taskInstructions[taskKind] ?? taskInstructions.implement,
    'Work ONLY inside the assigned worktree. Never push directly to the base branch, never force-push, never merge the PR, and never weaken tests or gates to appear green.',
    'Set blocked=true ONLY if an external permission, missing credential, or unresolvable contradiction prevents proceeding; explain concretely in reason.',
    '',
    `## Issue #${issue.number}: ${issue.title}`,
    issue.body || '(no description)',
    ...(plan ? ['', '## Accepted plan', plan] : []),
    ...(details ? ['', `## Current work context (${taskKind})`, details] : []),
  ].join('\n');
}

const lensScopes = {
  architecture: 'Focus on boundaries, ownership, compatibility with existing saved state/contracts, failure/retry/rollback paths, and simpler alternatives.',
  engineering: 'Focus on correctness, issue acceptance criteria, edge cases, regressions, error handling, and meaningful test coverage.',
  security: 'Review trust boundaries, permissions, untrusted input, and sensitive-data exposure defensively. Never construct exploits or output real credentials.',
};

export function reviewerPrompt({ issue, repository, plan, pr, headSha, baseSha, worktree, diffStat, diff, lens }) {
  return [
    `You are an independent read-only ${lens} reviewer for ${repository} PR #${pr} (head ${headSha.slice(0, 12)}, base ${baseSha.slice(0, 12)}).`,
    lensScopes[lens] ?? 'Review the diff for consequential defects and regressions.',
    'Do NOT edit files, run destructive commands, or post to GitHub.',
    'Return clean=true if no consequential defects remain (ignore trivial style nits). Return clean=false with clear, detailed Markdown findings (file, line/symbol, trigger, impact, and concrete fix) if anything actionable must be fixed before delivery.',
    `Worktree for read-only inspection: ${worktree}`,
    '',
    `## Issue #${issue.number}: ${issue.title}`,
    issue.body || '(no description)',
    ...(plan ? ['', '## Accepted plan', plan] : []),
    '',
    '## Diff summary',
    diffStat || '(empty)',
    '',
    '## Authored diff',
    diff || '(empty)',
  ].join('\n');
}
