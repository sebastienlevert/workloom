import { sanitizeText } from './sanitize.mjs';

export const plannerSchema = {
  type: 'object',
  required: ['plan', 'blocked', 'reason', 'responses'],
  properties: {
    plan: { type: 'string' },
    blocked: { type: 'boolean' },
    reason: { type: 'string' },
    responses: { type: 'array', items: {
      type: 'object', required: ['id', 'kind', 'evidence', 'source'],
      properties: {
        id: { type: 'string' },
        kind: { type: 'string', enum: ['revision', 'fact', 'impediment'] },
        evidence: { type: 'string' },
        source: { type: 'string' },
      },
    } },
  },
};

export const planReviewerSchema = {
  type: 'object',
  required: ['revision', 'verdict', 'advisoryNotes', 'findings', 'dispositions'],
  properties: {
    revision: { type: 'string' },
    verdict: { type: 'string', enum: ['clean', 'changes_requested', 'conflict', 'blocked'] },
    advisoryNotes: { type: 'string' },
    findings: { type: 'array', items: {
      type: 'object',
      required: ['kind', 'requirement', 'source', 'correction', 'action', 'opposingRequirement', 'opposingSource', 'owner'],
      properties: {
        kind: { type: 'string', enum: ['revision', 'fact', 'decision', 'external'] },
        ...Object.fromEntries(['requirement', 'source', 'correction', 'action', 'opposingRequirement', 'opposingSource', 'owner']
          .map((key) => [key, { type: 'string' }])),
      },
    } },
    dispositions: { type: 'array', items: {
      type: 'object', required: ['id', 'status', 'evidence'],
      properties: {
        id: { type: 'string' },
        status: { type: 'string', enum: ['verified-resolved', 'open'] },
        evidence: { type: 'string' },
      },
    } },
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
  required: [...reviewerSchema.required, 'findings', 'dispositions', 'broaderImpact'],
  properties: {
    ...reviewerSchema.properties,
    findings: { type: 'array', items: { type: 'string' } },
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

function planGrounding({ baseSha, acceptance, endpoint, outstanding, responses, clarification }) {
  const grouped = Map.groupBy(outstanding ?? [], (finding) => finding.correction);
  return [
    `Exact trusted base: ${baseSha}; issue acceptance: ${acceptance}; selected endpoint: ${endpoint}.`,
    'Inspect applicable AGENTS.md, trusted APPROVALS.md/YAML and affected implementation and delivery paths at that commit (e.g. git show <SHA>:<path>, not the candidate checkout). Account for existing behavior the change would expose.',
    'Separate sourced requirements and existing behavior from non-goals, hypotheses and verified evidence. Distinguish prerequisites you can verify now (such as policy or evaluator availability) from future-PR-only checks (such as current-head packaging or native reviews). Future checks are required delivery gates, not evidence already obtained or automatically Plan blockers.',
    ...(clarification ? ['## Private host-confirmed continuation (not additional authority)',
      JSON.stringify(clarification)] : []),
    ...(grouped.size ? ['## Outstanding consequential Plan findings (unclipped)',
      ...[...grouped].flatMap(([correction, findings]) => [
        `### Shared correction: ${correction}`,
        ...findings.map((finding) => `- [${finding.id}] ${finding.lens}: ${JSON.stringify(finding)}`),
      ])] : []),
    ...(responses?.length ? ['## Proposed responses (not independent evidence)', JSON.stringify(responses)] : []),
  ];
}

export function plannerPrompt({ issue, repository, base, baseSha, worktree, priorPlan, reviewFeedback, criticFeedback, reviewHistory, round, guidance, ...grounding }) {
  const feedback = reviewFeedback || criticFeedback || '';
  const historyBlock = formatReviewHistory(reviewHistory);
  return [
    `You are the Planner for ${repository}#${issue.number} (base ${base} @ ${baseSha.slice(0, 12)}).`,
    'Inspect the repository read-only (do NOT edit files, commit, push, or post to GitHub).',
    'Produce a concise, actionable Markdown implementation plan covering: scope, files to edit, key invariants, edge cases, and verification tests.',
    'Follow the codebase architecture as written; do NOT invent unnecessary rigid allowlists, opaque blocker codes, or ceremony unless the issue explicitly requires them.',
    'Verify discoverable facts read-only and revise fixable gaps. Include the relevant evidence and decisions in the complete plan. Respond once to every open ID in responses: revision with an exact changed passage in the new plan, fact with the verified evidence and source, or impediment with what prevents resolution. Use an empty list when there are no open IDs.',
    'Bring unresolved decisions or prerequisites to the panel as impediments in the draft; set blocked=true with a specific reason only if no safe draft can be written at all.',
    `Worktree/checkout to inspect: ${worktree}`,
    ...guidanceBlock(guidance),
    '',
    `## Issue #${issue.number}: ${issue.title}`,
    issue.body || '(no description)',
    ...planGrounding({ baseSha, ...grounding }),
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
    'If two review lenses demand mutually contradictory designs that cannot both be satisfied, set conflict=true (and blocked=true) and summarize both competing constraints clearly in reason instead of oscillating.',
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
  guidance,
  acceptance,
  endpoint,
  revision,
  responses,
  clarification,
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
    ...(isPlan ? [
      `Reviewed revision (echo exactly in revision): ${revision}`,
      'Put only concrete P0/P1 findings in findings; P2 advice belongs in advisoryNotes. For each new blocker, cite the requirement and source, use a short stable correction group for a common cause, and name the next action.',
      'Use revision for an in-scope change, or fact for evidence the planner can verify read-only. Use decision only for a conflict a developer must resolve (cite opposingRequirement and opposingSource; action is the exact question). Use external only for an unavailable prerequisite (name owner and action). Use empty strings for inapplicable fields.',
      'Set verdict to conflict for any decision, blocked for an external prerequisite otherwise, changes_requested for other findings, or clean for no findings. Do not refile an open finding; explicitly dispose of its ID instead.',
      'For each open ID from your lens, report open or verified-resolved in dispositions with independent, concrete evidence on this exact revised draft. Do not dispose of another lens’s findings. Silence or a planner assertion is not resolution.',
      ...planGrounding({ baseSha, acceptance, endpoint, outstanding, responses, clarification }),
    ] : [
    'Severity rules:',
    '- Put ONLY concrete P0/P1 defects (broken requirements, real bugs, data loss, exploitable security flaws, broken compatibility, or missing critical coverage) in blockingFindings and set verdict="changes_requested".',
    '- Put P2 suggestions, speculative hardening ideas, or style improvements in advisoryNotes; if no P0/P1 defects exist, set verdict="clean" and blockingFindings="".',
    '- Respect constraints already requested and resolved by other lenses in prior rounds. Do NOT silently demand reverting another lens’s settled fix; if two requirements genuinely contradict each other, set verdict="conflict" and explain both sides in conflictDetail.',
    '- Set verdict="blocked" ONLY for an unresolvable external prerequisite or product contradiction.',
    ]),
    `Worktree/checkout for read-only inspection: ${worktree}`,
    ...guidanceBlock(guidance),
    '',
    `## Issue #${issue.number}: ${issue.title}`,
    issue.body || '(no description)',
    ...(plan ? ['', isPlan ? '## Proposed plan to review' : '## Accepted plan', plan] : []),
    ...(!isPlan ? [
      '',
      'Do not quote the private plan in publication-bound review findings or summaries.',
      `Exact revisions: head ${headSha}, base ${baseSha}${previousHead ? `, last reviewed head ${previousHead}` : ''}.`,
      ...(mode === 'delta' ? [
        'Review scope: affected repair delta. Verify each targeted fix, trace newly affected callers and invariants, and report regressions introduced or exposed by the delta. Do not re-audit unchanged, unrelated areas.',
        'If the delta affects broader contracts that cannot be covered by affected callers and invariants, explain why in broaderImpact (otherwise use an empty string).',
      ] : [`Review scope: full authored candidate.${wideningReason ? ` Reason: ${wideningReason}.` : ''}`]),
      'List actionable blockers separately in findings, keeping common-cause symptoms together.',
      ...(outstanding?.length ? [
        'For each prior finding from your lens, return its exact id and status in dispositions. Use verified-resolved only with concrete independent evidence on this revision. Omission leaves it open.',
        ...outstanding.map((f) => `- [${f.id}] ${f.lens}: ${f.text}`),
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

export function reviewerPrompt(params) {
  return reviewPrompt({ ...params, subject: 'candidate' });
}
