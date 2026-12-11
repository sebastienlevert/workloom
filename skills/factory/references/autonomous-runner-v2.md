# Autonomous Factory runner v2

`workloom-factory-v2` is a thin, self-healing workflow engine registered beside
the original runner under the same `workloom_factory_runner` tool. Select it on
a fresh start with `engine: "v2"` (or `/factory owner/repo#123 --runner --v2`).

## Core split of responsibilities

| Layer | Owns |
|---|---|
| **Deterministic controller (`v2/controller.mjs`, `v2/reality.mjs`, `v2/workflow.mjs`)** | Original request and endpoint ownership, live Git and GitHub facts, worktree setup and validation, verified review and proof publication, trusted-policy and native gates, and journaled exact-candidate delivery. |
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
8. **Deliver:** Monitors CI (with bounded monotonic `ctx.pause`) and checks the
   exact candidate against trusted policy and both native rule sources. Draft
   submits no ready or merge; ready-only verifies the ready transition and
   stops. Merge runs the full gate again on the non-draft PR immediately
   before submitting. The expected head is enforced by the native merge API;
   the target base and evidence are freshly checked, not atomically pinned
   by that head guard.

## Delivery authority and recovery

- Use the exact qualified issue with the user-invoked Factory skill and
  `--runner --v2` (use a full issue URL for GitHub Enterprise). The host must expose the original skill invocation as
  directly user-invoked with its arguments. Generated flags, a saved authority
  reference, or a worker's report are not consent. If the host cannot prove
  the request is current, the runner holds. Same-item continuations preserve
  the endpoint, owner, original request, branch, checkout, and repair budget.
- The runner pins supported regular root policy files and verified absences
  from the exact base tree. It evaluates supported sidecars with the bundled
  evaluator and enforces the supported Workloom Markdown policy by blob
  identity, alongside the sidecar it requires. Unknown Markdown, unsupported
  applicable hierarchy, unreadable blobs and changed policy do not fall back
  to Simple approvals. Policy renewal is an explicit owner decision.
- Required review threads are read separately from advisory feedback, to the
  last page on the exact candidate. Check results must come from the expected
  integration, including the repository's **Validate marketplace** workflow
  for Workloom's required `packaging` check. Unimplemented native conditions
  hold rather than relying on a recognized rule shape.
- Before candidate recovery and each delivery effect, reconcile native
  auto-merge and queue intent. An uncertain ready, merge, enqueue or withdrawal
  remains an outstanding native effect across attempts, even if the PR is
  open or the queue entry is absent. Never replay it automatically. Queue
  admission requires both expected-head support and native observation and
  withdrawal by exact entry identity. A host whose dequeue takes only a PR
  ID cannot safely remove an owned entry while excluding a replacement, so
  this runner holds before admission on that host. There is no direct fallback.

## Anti-oscillation & host-session visibility

- **Severity-gated convergence:** Reviewers separate concrete P0/P1
  `blockingFindings` from non-blocking P2 `advisoryNotes`. Both are published in
  the PR `COMMENT` review, but only `blockingFindings` trigger another `Address`
  iteration.
- **Cross-round review memory & oscillation detection:** Prior round verdicts and
  fixes are passed to subsequent `Review` and `Address` turns. Explicit
  `conflict` verdicts or alternating cross-lens reversals on overlapping files
  settle immediately as `blocked` with both competing constraints summarized.
- **Independent candidate review:** The first panel sees the complete authored
  patch and original issue acceptance. A verified successor of a complete panel
  can use the exact repair delta, checking fixes, affected callers and
  invariants, and new regressions. Findings remain open until the responsible
  independent lens verifies their resolution in a complete panel with current
  inputs. Incomplete or stale panels retain reported blockers for reassessment,
  but their verdicts and dispositions cannot authorize delivery.
  Blocked or conflicted panels are reassessed on follow-up, even on the same
  head. Changed base/review inputs, broader contracts, missing evidence, or
  unverifiable ancestry or delta widen review; an incomplete full patch holds
  delivery. Review and proof are bound to live acceptance, the candidate,
  review policy and verified publication.
  All endpoints hold when branch protection or effective rules cannot be verified.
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
