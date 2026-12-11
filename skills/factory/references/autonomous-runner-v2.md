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

## Review convergence and host-session visibility

- **Severity-gated convergence:** Reviewers separate concrete P0/P1
  `blockingFindings` from non-blocking P2 `advisoryNotes`. Both are published in
  the PR `COMMENT` review, but only `blockingFindings` trigger another `Address`
  iteration.
- **Behavioral review history:** Findings retain their own IDs and responsible
  lenses. Each new behavioral observation names the invariant, trigger,
  expected and observed behavior, and evidence on the exact candidate. A lens
  change or shared file does not establish a reversal. A current failure of
  the same behavior after an independently verified fix supplies a decisive
  check for Address, not an automatic stop. Older findings without that
  evidence cannot establish a reversal. A reviewer or Address conflict
  report starts an independent read-only reassessment. Compatible
  requirements go back to Address if allowance remains; unverified claims,
  external blockers, and incomplete panels do not authorize delivery.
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
  resumes and follow-ups keep the original allowance and bounded evidence,
  except for finite increments explicitly selected through native input.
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

## Developer decisions

Factory journals one request before a further corrective write when it
confirms a product tradeoff or exhausts the allowance with actionable work.
A Review request links the verified review on the current PR head. A local
Test request records the owned checkout, exact local head and base, failed
command and bounded redacted output. It names the independently observed
published PR and head separately, or says no PR exists. Factory does not push a
failed candidate to create a link.

Open findings without behavioral metadata still require an evidence-backed
resolution from the lens that reported them. They are not evidence of a
reopened invariant, but a clean verdict alone does not close them.

The original parent session presents the question through native developer
input if available. A product selection chooses a behavior; it grants no
additional allowance. An exhaustion question offers one additional unit in
the original budget (a corrective batch or legacy iteration), or leaving the
work held. Cancellation or unavailable input does not imply consent. To
inspect the exact issue and request, then reopen or continue it in the
original parent session, use:

```json
{"action":"status","engine":"v2","host":"github.com","repository":"owner/repo","issue":123}
```

```json
{"action":"continue","engine":"v2","host":"github.com","repository":"owner/repo","issue":123,"requestId":"<exact ID from status>"}
```

Send these to `workloom_factory_runner`. Substitute the verified host for
GitHub Enterprise. `continue` accepts a request ID, **not an answer**. Only the
host-returned selection settles the request. If input is not available, status
shows the limitation and the exact reopen invocation; the request stays
pending. Do not copy a chat answer into tool arguments or use `start` or
`resume` to replace the request.

The controller rechecks the settled run, ownership, local and published
revisions, acceptance, and policy before admitting at most one same-item
successor. The successor checks them again before effects, preserves the
worktree, PR, endpoint and consumed allowance, and uses the ordinary Test,
Review, Prove and Deliver gates. It scans for trusted feedback on the current
published head before a repair can advance that head, and rechecks before proof
and delivery. The scan includes trusted review bodies, still-active change
requests, and trusted comments in unresolved threads, even when they reference
an earlier revision or a self or untrusted author replied later. Quoted markers
do not hide feedback. Factory journals active feedback before checkout cleanup
or repair. Only a complete scan of the exact published head can retire a
resolved thread, a dismissed or superseded review, or an earlier version of
an edited comment. Each bounded read requests the exact head, review threads,
unresolved-thread comments, and review bodies in one GitHub response. Factory
requires two complete reads to agree; matching cursor traversals cannot prove
completeness because GitHub does not provide a snapshot across pages. If any
required connection has more than 100 entries, Factory holds for manual
reconciliation instead of retiring feedback or proceeding with a partial read.
Unverifiable author identity or association also makes the scan incomplete;
a verifiably dismissed review is inactive even if its author was deleted.
Factory journals observations from incomplete scans but does not assess them,
reuse a stale assessment, dispatch a repair, or advance delivery until a
complete read reconciles them. A later complete scan can also clear an
oversized-feedback hold after the finding is shortened or no longer active.

An independent read-only assessment routes open feedback to Address within the
remaining allowance and records why handled or non-actionable feedback need not
be repaired again on that exact head, base and review inputs. A clean panel or
an Address report alone does not close hosted feedback. Factory does not resolve
threads or dismiss GitHub reviews, and a recorded assessment cannot waive a
native rule. New or edited feedback requires its own assessment, and an
incomplete successor scan holds even when earlier assessments were clean.
Changed or unverifiable candidates and
uncertain effects hold for reconciliation; neither a stale answer nor a
previously granted unit can authorize another destination or a policy waiver.
