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

## Granular configurable phases

`workloom-factory-v2` declares and transitions through eight distinct phases so
`overview`, `status`, and host-session logs show exact progress and each phase
can be configured independently via `phases.<name>` (`model`, `reasoningEffort`,
and optional `guidance`):

1. **Discover:** Inspects live Git/GitHub state, worktree, base SHA, and existing PR.
   An already-merged PR completes immediately; an existing open PR with commits
   skips planning and enters validation/review directly.
2. **Plan:** Drafts a private (or `publishPlan: true` published) implementation
   plan.
3. **Review (reusable):** Unified multi-lens independent review engine
   (`reviewLenses`, or `planReviewLenses` for plan review) reused across **Plan**
   review, **Build** review, and post-**Address** re-review.
4. **Build:** Initial greenfield implementation of the accepted plan in the
   isolated task worktree.
5. **Test:** Deterministic local validation (`git diff --check`, `npm run validate`,
   `npm test`, or repo-specific commands).
6. **Address:** Dedicated repair phase handling merge conflicts / target-branch
   movement, failing local tests, P0/P1 blocking review findings, live human PR
   comments, and failing hosted CI logs.
7. **Prove:** Publishes the idempotent revision-bound delivery proof comment.
8. **Deliver:** Monitors CI (with bounded monotonic `ctx.pause`), rechecks target
   freshness, evaluates trusted `APPROVALS.yml` and native branch rules, marks
   ready, and submits exact-`HEAD` squash merge.

## Anti-oscillation & host-session visibility

- **Severity-gated convergence:** Reviewers separate concrete P0/P1
  `blockingFindings` from non-blocking P2 `advisoryNotes`. Both are published in
  the PR `COMMENT` review, but only `blockingFindings` trigger another `Address`
  iteration.
- **Cross-round review memory & oscillation detection:** Prior round verdicts and
  fixes are passed to subsequent `Review` and `Address` turns. Explicit
  `conflict` verdicts or alternating cross-lens reversals on overlapping files
  settle immediately as `blocked` with both competing constraints summarized.
- **Independent candidate review:** Each lens starts with the canonical PR URL,
  exact head and target base, assigned range, issue acceptance, and open
  findings, not the patch or changed-file list. The first panel reviews the
  complete authored patch. A verified successor of a complete panel
  can use the exact repair delta, checking fixes, affected callers and
  invariants, and new regressions. Findings remain open until the responsible
  independent lens verifies their resolution in a complete panel with current
  inputs. Incomplete or stale panels retain reported blockers for reassessment,
  but their verdicts and dispositions cannot authorize delivery.
  Blocked or conflicted panels are reassessed on follow-up, even on the same
  head. Changed base/review inputs, broader contracts, missing evidence, or
  unverifiable ancestry or delta widen review; an incomplete full patch holds
  delivery. Completeness comes from the diff reader's result, not diagnostic
  text quoted in the patch. Truncated, invalid, and unavailable reads are
  reported separately. Review and proof are bound to live acceptance, the
  candidate, review policy and verified publication.
  All endpoints hold when branch protection or effective rules cannot be verified.
- **On-demand candidate evidence:** Each lens asks for the inventory and exact
  patch together or separately, and may ask for pinned source ranges in the
  same request or follow-ups. The controller checks the PR's file count and
  pagination using host-qualified `gh api`, checking its head and target base
  before and after discovery. It accounts for both rename paths when comparing
  that listing to the full Git inventory. The PR listing is not a repair-delta
  inventory: the exact Git range may include paths reverted out of the PR.
  Floating GitHub patches do not prove the range, so the controller serves the
  exact Git bytes, with deleted paths readable at the starting revision and
  additions at the head. Pinned reads can include unchanged callers and tests.
- **Complete coverage, including sectioned patches:** Requested patches through
  48,000 bytes for a delta or 160,000 bytes for a full review fit in a single
  evidence prompt. Above those thresholds, the controller verifies contiguous
  UTF-8 byte ranges that reconstruct the exact Git patch. Each lens reads every
  section and gives a final synthesis; it can request related sections and
  pinned source together for cross-file reasoning. The controller retains
  compact receipts bound to the exact range, inventory, lens and delivered
  bytes, not patch bodies. An inventory-only lookup, a claimed read, another
  lens's receipt, or a legacy result does not count as coverage. Before
  assessment or reuse, it checks coverage, the measured Git comparison, and
  live candidate and review inputs.
  Sectioning does not widen a delta, consume a repair, or change delivery gates.
  The bounded path allows 384,000 patch bytes, up to 20 sections of at most
  32,000 bytes each, 128,000 bytes per prompt, and 144 panel calls including
  retries. If evidence cannot fit or be verified, the hold reports scope,
  from/head/base, measured patch bytes, the limit and missing coverage.
  Split the change or arrange complete independent review within the limits;
  neither a truncated diff nor a sample can satisfy the gate. If GitHub
  discovery or the reviewer read protocol is unavailable, restore the reader
  and retry on the verified candidate.
- **Durable repair budget:** New admissions pin Factory's `correctionCycles`
  limit (or the explicit `maxIterations` override). Each dispatched corrective
  source batch, including conflicts or failed attempts, consumes one repair.
  Initial Build, clean syncs, independent panels, and CI waits do not spend it.
  The last repair can still be reviewed, proved, and delivered. Same-item
  resumes and follow-ups keep the original allowance and bounded evidence.
  An interrupted worker without an attributable checkout outcome holds even
  if the worker is settled and the checkout has advanced. Recovery requires
  an exact match to retained checkout evidence, including any observed clean
  base sync; ancestry alone is insufficient. A dirty checkout is compared by
  content before cleanup, and uncommitted changes or pending merges hold on
  recovery. Fetch and push destinations must match the admitted repository.
  Legacy items keep their original iteration accounting across other admissions;
  a follow-up holds if the original maximum cannot be verified. Status reports repair
  usage, full and delta panels, and reasons for widening separately.
- **Rich host-session progress logs (`v2/progress.mjs`):** Start and resume
  suppress standalone phase names; the active phase remains visible in
  `status` and `overview`. Timestamped, secret-redacted milestones and the final
  phase summary table link verified commits to their exact revisions on GitHub,
  using the fork repository for a verified fork head. Local or otherwise
  unverified hashes remain plain text. Logging errors never block delivery.
