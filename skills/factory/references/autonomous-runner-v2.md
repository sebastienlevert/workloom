# Autonomous Factory runner v2

`workloom-factory-v2` is a thin, self-healing workflow engine registered beside
the original runner under the same `workloom_factory_runner` tool. Select it on
a fresh start with `engine: "v2"` (or `/factory owner/repo#123 --runner --v2`).

## Core split of responsibilities

| Layer | Owns |
|---|---|
| **Deterministic controller (`v2/reality.mjs`, `v2/plan.mjs`, `v2/workflow.mjs`)** | Live Git and GitHub facts, private Plan snapshots and panel receipts, worktree creation/reuse, `origin/<base>` merging and conflict detection, local validation (`git diff --check`, `npm run validate`, `npm test`), idempotent PR/comment/review creation, CI polling and failed-log extraction, original request and endpoint binding, trusted `APPROVALS.yml` and native branch-rule enforcement, and exact-`HEAD` guarded squash merge. |
| **Agent workers (`v2/prompts.mjs`)** | Engineering judgment in focused roles, including Planner, independent Plan Reviewer, Builder, and independent Candidate Reviewer. Workers cite exact-revision evidence and return structured coverage and finding dispositions. |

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
2. **Plan:** Discovers exact-base prerequisites and drafts an implementation
   plan. Plan is private by default. `publishPlan: true` can publish the accepted
   current plan on the original issue; drafts, diffs, and findings stay private.
3. **Review:** Independently reviews plans (`planReviewLenses`, defaulting to
   `reviewLenses`) and authored candidates (`reviewLenses`). New items pin
   `reviewTopology: "consolidated"` by default: one independent reviewer per
   panel covers the assigned perspectives (Architecture, Engineering, Security
   by default), distinct from the planner or source author. The reviewer returns
   one verdict, explicit coverage, and distinct findings labeled with their
   relevant lenses. Use `reviewTopology: "separate"` at admission when the
   repository requires separate reviewers. Unpinned legacy items retain
   separate review; same-item follow-ups cannot change topology. Review is not a
   GitHub approval. Plan and candidate holds remain separate and do not consume
   each other's budgets.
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

## Evidence at phase handoffs

A handoff verifies that the owning phase completed and that its result still
matches the admitted item and relevant inputs. It does not repeat the owner's
work or add a prerequisite. An eligible settled same-item continuation can
reuse current receipts; a different item cannot borrow them. Live acceptance,
checkout and repository write preflights still apply where required.

- **Plan → Build:** Reuse the independently accepted snapshot and complete panel.
  Cache only successful immutable prerequisite discovery within the run for the
  same repository, exact base and endpoint. Live acceptance, base and policy
  reads still apply before publication or a source dispatch. A changed binding
  returns to Plan within its original allowance.
- **Build/Address → Test → push:** The Test owner resolves one ordered suite
  from the admitted command configuration and the trusted base. A root
  `APPROVALS.md` clause `All required local checks must pass:` lists commands
  such as `npm test`, `npm run validate` and `git diff --check` in backticks.
  Overrides must run the exact required commands, not just use their labels.
  Required npm checks need a valid tracked candidate `package.json` with the
  named scripts. Missing or failed checks route to Test repair without a pass,
  push or proof. Repositories without those requirements retain their
  repository-specific or whitespace-only suite. A positive controller receipt
  binds the run/item, destination, clean head/tree, base and resolved
  requirements, full command specification and npm script definitions. A moved
  head or base (including a pre-push sync) or a changed suite needs fresh Test.
  Historical records without a positive Test receipt are not treated as passes.
- **Review → Prove → Deliver:** Review-only input changes invalidate the panel and
  dependent proof, not a matching Test result. Changed issue acceptance holds
  for scope reconciliation. Prove binds the PR, head/base, acceptance, verified
  review publication and complete Test receipt. Reuse the exact proof comment by
  readback. A missing or edited retained comment holds; an uncertain write is
  reconciled against its original intent instead of replayed. Fresh CI and
  native policy checks remain Deliver's responsibility, including required live
  preflights before ready or merge.

## Anti-oscillation & host-session visibility

- **Independent Plan review:** Factory verifies a bounded, NUL-delimited
  exact-base Git inventory and reads discovered policy, template, validation, and
  delivery blobs. Only a complete successful read can establish absence within
  that scope. The planner accounts for applicable inputs and separates issue
  requirements, non-goals, hypotheses, and evidence. Merge-only sign-off is not a
  draft prerequisite.
- **Private Plan revisions:** The first panel reviews the full draft. Later
  panels receive a controller-verified delta, affected requirements and source
  dependencies, plus open findings and proposed responses. Reviewers can request
  the complete current draft and pinned source ranges. They see the entire
  dependency map and must independently verify the impact boundary across all
  assigned lenses before prior coverage carries forward. A delta with broader impact or an unverified
  boundary widens to a full panel. Changed scope, approach, base, or input
  binding also requires full review. Missing or inconsistent receipts hold.
  Broader impact alone does not make a full panel incomplete; reviewers report
  blockers as concrete findings. Broader impact from a complete full panel
  also prevents the next panel from using a delta. New dispatches bind the
  receipt semantics; unversioned receipts retain their original rules on recovery.
  Independent review receipts are bound to immutable private snapshots. Every
  assigned lens must be accounted for and the responsible reviewer must
  explicitly verify closure of each P0/P1 blocker. Partial panels retain
  blockers but cannot close them.
  Decisions go to Clarify with both sourced constraints; external holds identify
  the owner and missing prerequisite. A settled same-item continuation can
  spend a remaining round to check a substantive correction or newly observed
  evidence, even when the base and policy have not changed. The responsible reviewer
  verifies external evidence independently; unchanged work does not trigger a
  repeat panel. Advice and retries do not extend the admitted allowance.
  Status shows the review mode and new, open, and closed IDs without exposing
  private evidence.
- **Plan-to-Build handoff:** Before opt-in Plan publication and initial Build or
  `Address (implement)`, Factory rechecks live acceptance, exact base, policy
  inputs, snapshot, and panel receipts. A clean `--no-ff` base sync can add commits
  without adding any authored source. Ahead count and a worker's `done` message
  alone never authorize testing or publishing an unpublished candidate. Factory
  checks exact Git tree identities and attributable source and sync receipts
  before choosing the next task and on recovery. A recovered authored candidate
  uses the exact private, independently accepted revision bound to its source
  claim, even if recovery occurs before the first Test. Missing evidence holds.
- **Severity-gated convergence:** Only concrete P0/P1 findings can trigger
  another `Address` iteration; P2 `advisoryNotes` never block. A new blocker
  identifies a consequential defect introduced or exposed by the change, or a
  specific applicable existing requirement, with its source, impact and next
  action. Unrelated inherited concerns and optional prerequisites are advisory.
  When reviewers
  see a private Plan, the PR `COMMENT` review publishes only controller-owned
  facts (verdicts, assigned lenses, finding IDs, and disposition status).
  Reviewer prose stays in private evidence for
  Address; opt-in Plan publication remains a separate exact-plan operation.
- **Cross-round review memory & oscillation detection:** Prior round verdicts and
  fixes are passed to subsequent `Review` and `Address` turns. Explicit
  `conflict` verdicts or alternating cross-lens reversals on overlapping files
  settle immediately as `blocked` with both competing constraints summarized.
- **Independent candidate review:** The first panel sees the complete authored
  patch and original issue acceptance. A verified successor of a complete panel
  can use the exact repair delta, checking fixes, affected callers and
  invariants, and new regressions. Findings remain open until the responsible
  independent reviewer verifies their resolution in a complete panel with current
  inputs. Incomplete or stale panels retain reported blockers for reassessment,
  but their verdicts and dispositions cannot authorize delivery.
  Malformed finding entries do not discard sound blockers from the same
  revision-bound reply; they invalidate its coverage and dispositions.
  Blocked or conflicted panels are reassessed on follow-up, even on the same
  head. Changed base/review inputs, broader contracts, missing evidence, or
  unverifiable ancestry or delta widen review; an incomplete full patch holds
  delivery. Completeness comes from the diff reader's result, not diagnostic
  text quoted in the patch. Truncated, invalid, and unavailable reads are
  reported separately. Review and proof are bound to live acceptance, the
  candidate, review policy and verified publication.
  All endpoints hold when branch protection or effective rules cannot be verified.
- **On-demand candidate handoff:** The initial reviewer assignment identifies the
  PR, exact comparison, lens, acceptance, and any outstanding findings without
  including the patch or file inventory. The reviewer requests both from the
  controller. The controller verifies complete GitHub file discovery and exact
  candidate identity, and uses pinned Git objects for the actual patch,
  repair-delta inventory and any requested source. The request is not itself
  review coverage or a verdict.
- **Candidate evidence paging:** The 48,000-byte delta and 160,000-byte full
  thresholds choose inline or sectioned presentation; they do not limit the
  evidence. The controller reads the exact Git patch and NUL-delimited path
  inventory through successful EOF. Contiguous UTF-8 byte ranges must
  reconstruct the patch and preserve binary patch text and mode changes.
  Each reviewer receives the complete inventory and every required patch
  byte. Sectioned review also requires final synthesis. In every layout, the
  reviewer can ask for related sections, whole files or inclusive source
  ranges from the comparison start, candidate head or target base, including
  in follow-up requests. Source comes from pinned Git blobs, never the
  mutable checkout. If a range reaches past EOF, the returned extent says so.
  The controller pages initial evidence and follow-up context when the host
  advertises a byte capacity or rejects a prompt for capacity. There are no
  fixed panel call, path, patch, section or comparison ceilings. A repeated
  request without progress, stale or unavailable evidence, a missing page
  acknowledgement or a host that cannot fit the smallest admissible page
  holds review. Cancellation and native resource budgets still apply.
- **Candidate receipts and continuation:** Each new panel has a versioned
  dispatch tied to the exact revisions, review assignment and inputs.
  Acknowledgements advance the ordered evidence chain, not the verdict.
  Findings observed before a final reply remain open; only complete
  independent coverage and final dispositions can authorize proof or delivery.
  The session keeps hashes, evidence references and sanitized findings in a
  dedicated store, not source, patch bodies or transcripts in the run journal.
  Historical receipts verify under their original format. An authorized
  same-item continuation can dispatch a new panel on a settled held candidate
  without rewriting receipts, replacing its PR or worktree, or refunding
  Plan rounds or repairs. A context request does not widen a delta or consume
  a Plan round or repair.
- **Plan context:** New items pin a read-only context protocol. The reviewer may
  ask for whole files or inclusive exact-base ranges, and ask again without
  spending a Plan round. A range extending beyond EOF returns its actual
  extent; a missing or mismatched source holds with a bounded diagnosis.
  Advertised model capacity and explicit capacity rejections can split context
  into pages without dropping evidence. The reviewer acknowledges each paged
  input and carries its observations forward before returning final coverage.
  The controller binds the dispatched pages and retains findings without
  storing source text in the receipt. Older items retain their admitted protocol.
- **Reviewer continuation:** Plan context and candidate follow-ups use the same
  workflow-scoped reviewer role when exposed by the host. A role is not a
  persistent conversation handle: the reviewer returns cumulative observations
  with its acknowledgement so the next turn can compare evidence without
  relying on model memory. Without named-role support the controller still
  uses one independent route for a consolidated panel, not a per-lens fallback.
  An unavailable configured reviewer or incomplete coverage holds.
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
- **Host-session progress logs (`v2/progress.mjs`):** Start and resume
  suppress standalone phase names; the active phase remains visible in
  `status` and `overview`. Each secret-redacted milestone or diagnostic is one
  line, for example:
  `[2026-12-12T04:06:25Z] Issue #212 | none | Plan | Drafting plan (1/3) | GPT 6.2 Sol | High | — | Pending AIC |`
  The PR field is `none` until verified. `Unknown` means the model or thinking
  level is not known; `—` means no model metadata applies or no elapsed time was
  measured for the event. Elapsed time uses `m:ss` or `h:mm:ss`. Credits are
  measured, not estimated: `Pending AIC`, `Unavailable AIC`, and `No model call`
  are distinct from measured `0 AIC`.
  Details and verified GitHub links remain in the final phase summary and the
  existing status surfaces. The summary links verified commits to exact
  revisions, using the fork repository for a verified fork head. Local or
  otherwise unverified hashes remain plain text. Logging errors never block delivery.
