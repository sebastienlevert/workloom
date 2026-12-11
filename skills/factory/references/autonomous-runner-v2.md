# Autonomous Factory runner v2

`workloom-factory-v2` is a thin, self-healing workflow engine registered beside
the original runner under the same `workloom_factory_runner` tool. Select it on
a fresh start with `engine: "v2"` (or `/factory owner/repo#123 --runner --v2`).

## Core split of responsibilities

| Layer | Owns |
|---|---|
| **Deterministic controller (`v2/reality.mjs`, `v2/workflow.mjs`)** | Live Git and GitHub facts, worktree creation/reuse, `origin/<base>` merging and conflict detection, local validation (`git diff --check`, `npm run validate`, `npm test`), idempotent PR/comment/review creation, CI polling and failed-log extraction, trusted `APPROVALS.yml` and native branch-rule enforcement, and exact-`HEAD` guarded squash merge. |
| **Agent workers (`v2/prompts.mjs`)** | Read-only planning and independent review, plus scoped Build and Address work. Plan text is Markdown; findings and dispositions use bounded structured evidence. |

Plan reviewers identify the exact draft revision they evaluated. Workers do not
parse internal `events.jsonl` logs or fit findings into 160-character presentation caps. Outbound sanitization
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
2. **Plan:** Drafts a private implementation plan against the exact original
   issue acceptance, synchronized base, and endpoint. Only an independently
   accepted plan can be published with `publishPlan: true`.
3. **Review:** Independent lenses inspect the Plan before Build and the candidate
   after Build or Address. `planReviewLenses` defaults to `reviewLenses`; only
   candidate review uses the full-patch/delta protocol.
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

## Plan holds and continuation

The planner and lenses read applicable instructions, policies and affected
delivery paths at the trusted base. A check that can run only on a future PR is
a delivery gate, not evidence already obtained or automatically a Plan blocker.
Plan revision and read-only fact verification use the configured round limit
(three by default). A repeated draft stops rather than consuming another panel.

The private item journal records each consequential finding by ID, owning lens,
originating draft and requirement. A shared correction does not replace distinct
IDs. Each next draft must answer every open ID; only its owning lens can verify
resolution on the exact revised draft in a complete panel. Silence, partial
panels, malformed or stale responses, and planner assertions cannot clear a
finding. Evidence overflow holds rather than dropping findings. Logs and ordinary
status show round, lenses, IDs and next steps, not draft or critique text.

For a completed Plan hold, use an explicit v2 `start`, not native `resume`.
Use v2 `status` with `planPredecessor: "<held run ID>"` in the original root
session to read the private question or prerequisite. For a developer decision,
use Clarify and confirm the answer in the host prompt on same-item `start`.
The reply is private and bound to the predecessor, question, actor, issue
acceptance and base; the fresh planner and panel both receive it. Comments and
phase guidance are not answers. For an external prerequisite, contact the
named owner and confirm what changed; the panel still verifies that evidence.
Missing or stale input holds. The continuation does not raise round limits,
remove lenses, or grant any new authority.

Changed issue title or body holds the original item. To review revised
acceptance, explicitly authorize a separate v2 `start` with distinct authority,
branch and worktree, naming the held run in `planPredecessor`. This brings
forward its open findings for reassessment, not the old acceptance or Build
authority. An already open PR continues through candidate validation without
starting another initial Build.

Immediately before the first source dispatch, after syncing the checkout, the
runner checks the open issue and live base against the accepted plan receipt.
Changed inputs require fresh Plan review; a pre-Build checkout conflict does
not start Address. An oversized or truncated authored patch **after** Build
holds candidate **Review**, not Plan.

## Candidate convergence and host-session visibility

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
