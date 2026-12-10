# Autonomous Factory runner v2

`workloom-factory-v2` is a thin, self-healing workflow engine registered beside
the original runner under the same `workloom_factory_runner` tool. Select it on
a fresh start with `engine: "v2"` (or `/factory owner/repo#123 --runner --v2`).

## Core split of responsibilities

| Layer | Owns |
|---|---|
| **Deterministic controller (`v2/reality.mjs`, `v2/workflow.mjs`)** | Live Git and GitHub facts, worktree creation/reuse, `origin/<base>` merging and conflict detection, local validation (`git diff --check`, `npm run validate`, `npm test`), idempotent PR/comment/review creation, CI polling and failed-log extraction, trusted `APPROVALS.yml` and native branch-rule enforcement, and exact-`HEAD` guarded squash merge. |
| **Agent workers (`v2/prompts.mjs`)** | High-latitude engineering judgment in four focused roles (**Planner**, **Critic**, **Builder**, **Reviewer**) using short 2–5 KB prompts and unconstrained Markdown prose. |

Workers never echo SHA-256 phase tokens, parse internal `events.jsonl` logs, or
fit findings into 160-character presentation caps. Outbound sanitization
(`v2/sanitize.mjs`) redacts recognizable credentials at GitHub/log boundaries
without discarding valid findings.

## Self-healing convergent loop

1. **Discover reality:** Reads live issue, base SHA, worktree, and existing PR.
   An already-merged PR completes immediately; an existing open PR with commits
   resumes straight into validation/review without redoing planning or creating
   a duplicate PR.
2. **Private Plan & Critique:** Planner and a fresh independent Critic iterate
   in memory (default up to `maxPlanRounds: 3`), preserving full Markdown
   feedback and automatically retrying transient read-only failures. A plan
   comment is published only when `publishPlan: true`.
3. **Convergent Build → Sync → Validate → Review → CI → Deliver** (bounded by
   `maxIterations`, default `5`):
   - Automatically merges `origin/<base>` when the target advances; routes
     merge conflicts straight to **Builder**.
   - Runs local validation deterministically; feeds exact failure tails to
     **Builder**.
   - Runs independent parallel **Reviewers** via `ctx.parallel` on the exact
     `base..head` diff, posts one idempotent `COMMENT` review, and routes full
     prose findings to **Builder**.
   - Posts an idempotent delivery proof comment. Stops cleanly at `draft`.
   - For `ready` / `merge`: monitors CI on exact `HEAD`, feeds failed CI logs
     (`gh run view --log-failed`) back to **Builder**, rechecks `origin/<base>`
     freshness, enforces explicit merge consent + trusted `APPROVALS.yml` +
     native branch rules, marks ready, and submits a guarded exact-`HEAD` squash
     merge.
4. **Immediate honest settlement:** Genuine blockers or exhausted budgets settle
   immediately with the full sanitized reason, PR/worktree links, and next step.
   No single-option `"Keep on hold"` modal or opaque placeholder replacement.
