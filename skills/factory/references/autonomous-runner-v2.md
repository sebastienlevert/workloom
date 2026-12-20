# Autonomous Factory runner v2

`workloom-factory-v2` is a thin, self-healing workflow engine registered beside
the original runner under the same `workloom_factory_runner` tool. The shared
[`/workloom:factory` intake](../SKILL.md#shared-start-intake) selects it on
supported fresh starts. `--runner --v2` remains an advanced compatibility input.

## Sequential merge batches

From a checkout or a bare worktree container whose fetch and push `origin`
agree, submit one finite selection, for example
`/workloom:factory 227 228-231 --merge`. Use short
numbers, `#N`, issue URLs or `owner/repo#N` selectors for that same repository.
Ascending ranges are inclusive. Alias duplicates keep their first occurrence;
the limit is 16 distinct issues. This route does not accept parallelism,
automatic selection, or a non-merge endpoint. The v1 `scopes` draft protocol
is unchanged.

The runner validates the full selection before creating a worktree or
starting a native run. It reads GitHub's incoming blocked-by relations and
explicit `Depends on #N` declarations in issue bodies. Use one declaration
per prerequisite; an issue URL or Markdown link can replace `#N`. A declaration
can include an explanation, but incidental references are not dependencies.
Factory displays a stable dependency order
and preserves input order among eligible issues. Cycles and unavailable
relationship evidence prevent kickoff. An unresolved external prerequisite
holds its dependent without admitting the external issue.
The blocked-by reader retries only transient read failures, at most twice.
Each attempt reads the full listing; partial pages and previous dependency
graphs never substitute for a successful fresh read. A persistent failure
holds the item and reports the known failure category without raw CLI output.

The original scoped request controls every item; the host may ask for one
batch confirmation if it cannot directly verify all command arguments.
Factory refreshes the target and rechecks prerequisites at each admission.
Each issue runs in its own native workflow with its own Plan, review, proof,
validation, and merge gates. Observation continues in the owning session
after kickoff returns. The controller releases the slot only after
attributable merge, verified issue closure, and native settlement. A draft,
CI wait, or queue entry is not a completed item.

Use `/workloom:factory status <batch-id>` for the original and current orders,
active issue/run/PR, and pending work. Use `/workloom:factory resume <batch-id>`
in the original session to recheck a held item or recover after interruption.
To continue without looking up a batch ID, use `/workloom:factory #227 --continue`
from a checkout with an unambiguous GitHub origin. Any original member selects
the same batch, even if the member was already delivered, is pending, or is
still linked after release. For a standalone issue it resumes that issue.
Use `owner/repo#227` or an issue URL if the repository is not clear. An exact
`/workloom:factory <batch-id> --continue` also works.
New native batch confirmation is recorded against the exact roster and session
history, so a reload can verify it without asking again. If an older batch lacks
that receipt, explicit recovery can ask once to continue the original repository,
actor, issue set, and merge endpoint.
It resumes an interrupted attempt when possible, otherwise admits one
successor for an eligible settled hold using the same checkout, work, and
budgets. A separately verified merge and issue closure may settle an item
after its native attempt is quiescent and possible effects are reconciled.
Do not resubmit the list. Status and resume can also use an exact member with
`--runner --v2 --status` or `--runner --v2 --resume`. If a native start or
delivery effect is unknown, Factory holds rather than replaying the write or
skipping to the next issue.

### Resuming after a reload

In the original session, use `/workloom:factory <run-id> --resume` or
`/workloom:factory owner/repo#123 --resume`. Use an exact run ID if the issue
owner is ambiguous. Resume preserves the admitted endpoint, actor, checkout,
branch, PR and remaining budgets. It attaches to live work, resumes the same
interrupted native run, or reserves one successor for a verified settled hold.
An unchanged validated draft resumes at the unfinished review or delivery
gate, not at Plan or Build. Moved revisions invalidate only the affected
evidence; unknown writes are reconciled, not repeated.

After provider registration, Factory checks a bounded set of this session's
current journal owners by exact run ID. The host list only prioritizes those
reads. Startup briefly rechecks unavailable or transitional native metadata
without replaying a resume. For existing batches, capable hosts page relevant
authority events backward to the retained confirmation or invocation anchor.
Unverifiable history holds recovery, and unrelated review history does not
have to be loaded. A provider-disconnected halt needs native resume eligibility,
verified zero live workers and current authority to resume automatically.
For versioned candidate Review, Factory retains the exact prepared publication
and panel, then records dispatch immediately before the GitHub write. An
unlaunched publication can reuse the sealed review without rerunning the
reviewer. A launched or legacy unknown write is never retried on the same
candidate. When a verified target fast-forwards, an attributable prior advisory
intent with complete readback may be recorded as historical (not as delivered).
Factory then evaluates the new candidate without replaying the old review.
When a sealed candidate Review lacks classifications for blocking findings,
Factory inspects the exact missing IDs read-only. It retains independently
verified entries and makes one retry pass over only missing, duplicate or
invalid IDs. Source repair still requires current pinned source evidence and
normal correction admission. If the retry is exhausted, the hold reports a
reason for each unresolved ID and keeps the verified entries.
For focused repair checks, the controller owns policy/input freshness. The
independent verifier observes rejection and success on the exact Git candidate,
not an opaque policy digest. An attributable settled legacy hold after base
integration can continue once on the same tested draft under this contract.
An in-flight or failed new-contract verification is not replayed.
An unresolved finding carried into a fresh sealed Review can be inspected
alongside new findings when its exact origin is an earlier sealed, unrejected
Review on the same PR. Factory reuses a saved source classification only if
the finding and its behavioral evidence are unchanged and a fresh Git read
at the current head matches the saved source range hash. A settled legacy
hold for this case gets one separate same-slot recovery, not a repeated
inspection of a candidate with a retained attempt.
An exact candidate can have up to four classification pages of 12 findings.
Verified entries survive interruption. An unresolved ID may use its remaining
retry, but a launched retry is never repeated. This inspection sends the ordered
set to correction admission only after all requested IDs verify. A larger set
reports an explicit capacity hold. A legacy
hold that never dispatched because it needed multiple pages has one separate
same-slot startup recovery, even when the smaller recovery claims were used.
The inspection contract distinguishes source classification from observed
evidence. A source alias and Windows separators are accepted only with an
exact, repository-relative pinned Git anchor. Provider-ready recovery can
continue one evidenced legacy hold for incomplete coverage, a missing or
duplicate finding ID, or an invalid or mismatched pinned source anchor.
The checkout must remain clean, with the same owned draft and sealed published
review. The recovery does not replay Build, Test, Review or publication, or
charge a source correction. A moved target or changed inputs must establish
fresh evidence outside this recovery.
A settled legacy one-call
rejection can use one separately recorded corrected-contract inspection;
verified or unknown effects are not replayed.
When a sealed current Review already has an admissible source subset, Factory
can route that subset to Address without classifying all the remaining findings
first. The remaining findings stay open. An exact settled legacy mixed hold
can recover once on the original draft through the same startup path.
Before publication, only the issue acceptance GET gets bounded transient
transport retries. If that read exhausts its retries after Test, provider-ready
recovery can start one same-slot successor with exact passing Test and clean
checkout evidence, the original owned draft, and no competing publication.
This does not retry publication writes or bypass current acceptance checks.
For the exact final candidate verdict validation hold, Factory can also
admit one same-item successor for the active batch member. The original
attempt must be settled, the owned draft still open at the retained head,
the review incomplete and verifiable, and no conflicting effects pending.
The successor keeps the original draft, repair budget, batch slot and
endpoint, and reuses still-valid Test evidence. Automatic recovery never
prompts, starts a replacement batch, or replays completed members. If only an earlier
native dialog was lost, explicit resume can ask once for the original job and
endpoint. It cannot replace revoked authority or approve a different endpoint.
Inspect the exact run's status for its phase, recovery state and any remaining
hold. An uncertain resume receipt refers to the same run; do not start again.

Recovery starts with a read-only Discover pass, not the last recorded phase
name. Factory distinguishes a retained Plan, recorded independent acceptance
and a bounded or consolidated handoff (not approval). It checks the original
checkout and remote candidate, native worker settlement and pending effects
before resuming. The workflow verifies the current gates again before writing.
If a provider disconnect interrupted an unpublished Test repair and its
settled worker left the exact clean starting checkout unchanged, Factory can
reconcile that repair as having no source effect. It resumes the same run and
batch slot at Test, without replaying Build or refunding the interrupted
repair. A still-failing Test can authorize a new repair within the remaining
budget. Changed source or ambiguous effects still hold.

If the initial Build was interrupted in an unpublished batch worktree, Factory
can resume in Address without replaying Build. It verifies the exact settled
worker, starting checkout, retained Plan and a bounded partial-source snapshot.
The snapshot is not an acceptance or a commit. Factory rechecks the saved bytes
before dispatch, and any forward target is integrated before Test and delivery.
Staged, unsupported, changed or competing effects still hold.
On later batch recovery, the partial stays historical only if its exact resumed
Address source intent and completed-worker checkpoint verify that it was settled.
If the exact Plan draft survived but its first critique never reached the
dispatch fence, Factory reviews that draft without rerunning the planner or
charging another Plan round. A draft on stale inputs cannot close the gate.

For new source writes, Factory distinguishes a reservation from the durable
dispatch fence. A reservation without a fence is not a dispatched worker.
After a settled worker reports its exact HEAD, Factory can record a checkpoint
for an attributable commit, a proven unchanged checkout, or explicitly
reported partial work on the same HEAD. A complete commit goes to Test or
the next due gate; a verified partial checkpoint goes to Address on the same
checkout and uses the original repair budget. A checkpoint never replaces
Plan acceptance, Test, or delivery evidence.

When a settled Build or Address worker reports a blocker, Factory shows its
bounded, sanitized reason even when Plan is private. The result identifies it
as worker-reported; it is not controller verification or permission to proceed.
Private Plan or review excerpts, local paths, and credentials are not displayed
or retained as diagnostics. If no safe detail remains, Factory reports that
explicitly instead of directing the developer to an inaccessible worker.

Candidate reviewers receive a bounded controller-owned Test receipt for the
exact head and base. It lists only completed commands and explicitly distinguishes
missing exhaustive-suite and packaged-entry-point evidence; a quick smoke command
does not imply either. Safe reviewer blocker details can be shown without
disclosing private Plan or review excerpts, local paths, or credentials.

If a write crossed its dispatch fence without a verifiable outcome, Factory
preserves any changes and reports the missing evidence. An unchanged HEAD,
a clean checkout or a stopped worker alone does not permit another write.
This includes older dirty checkouts without an attributable checkpoint; inspect
the original worker and checkout before deciding what to keep. Do not clean
the checkout or start a replacement just to clear the hold.

#### Recover an unattributed initial Build

Use the ordinary `--continue` command in the original session. If Factory can
verify the halted initial Build and safely inventory its saved changes, it asks
once whether to keep the listed paths. It preserves any verified leftover
Factory fixture outside the source checkout, prepares and verifies a local
commit, and continues the original job. It does not push during preparation.
Declining or changing the snapshot leaves the job held; provider reconnect
does not ask or adopt legacy changes on its own.

Staged changes, unknown artifacts, or competing effects are not automatically
reconciled. For an unsupported checkout, the original owner can still
explicitly adopt a reviewed rescue commit:

1. Verify the exact halted run and the assigned checkout. Inspect the staged,
   unstaged, and untracked changes. Preserve unrelated files and disposable
   fixtures outside the checkout without deleting them or adding them to the
   commit. Never stage everything indiscriminately.
2. In that same checkout and branch, create one local commit containing only
   the reviewed, in-scope candidate. Its only parent must be the interrupted
   Build's recorded starting HEAD. Verify the complete commit and a clean,
   idle checkout. Do not push or merge the target first. If the current target
   object is unavailable locally, fetch it without merging and retry the
   verification.
3. Run `/workloom:factory adopt-source <run-id> <full-commit-sha>` in the
   original session. Confirm only the exact commit named in the native prompt.
   Factory records owner provenance, not worker completion, and does not
   modify the checkout, publish, or launch a worker.
4. Continue the original job with `/workloom:factory <run-id> --continue`.
   Discover rechecks the receipt and checkout. It retains the original Plan
   provenance, re-evaluates current inputs after a normal target advance, and
   proceeds to Test and the usual review, proof, and delivery gates. A change
   to the confirmed candidate or a competing effect remains a hold. Other
   batch members do not advance until the original delivery is verified.

`/workloom:factory release <batch-id> #<issue>` explicitly removes a settled
active member after confirming its identity and effects. This keeps its
history and checkout and does not mark it delivered. Eligible independent
items can continue; dependents wait for a verified merge of the prerequisite.
`/workloom:factory resume-member <batch-id> #<issue>` recovers a released member
using its own original task binding, not a second batch or checkout. Resume
the original batch to observe its verified delivery and continue any
dependents. Neither action accepts generated authority, new issue scope, or
additional budget.

### Session reset

`/workloom:factory --reset --dry-run` previews native Factory jobs and batches
owned by this session and reports known leftovers. `--reset` confirms that
roster, atomically discards its active tracking and pending queue, and fences
old attempts against new writes or continuation. It requests cancellation only
for exact owned runs and reports cancellation separately. An unknown old effect
or cancellation result does not restore an abandoned reservation or require
repeating reset. Unsupported or unattributed ownership is reported separately.

Reset preserves history, issues, PRs, branches and worktrees and starts nothing.
A new start uses fresh authority, destinations and budgets. A possible old
writer or preserved competing PR holds only its affected issue: stop and verify
the exact writer, or finish or explicitly close the existing PR before trying
that issue again. Reset does not retry or declare the old effect settled.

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

### Start over

`/workloom:factory <issue> --restart` previews a settled standalone attempt
and requests one confirmation for the exact retirement and selected endpoint.
`--force` instead requires a current, exact host-verified user invocation and
never prompts. Use `--dry-run` to inspect without retiring anything. This is a
new admission with current acceptance and target, not `--continue` with a
different endpoint.

In an existing native sequential batch, use
`/workloom:factory <current-issue> --ship --force` (or the equivalent original
merge endpoint) only for the current worker-settled, undelivered member. The
preview identifies its slot and the artifacts to retire. The batch ID,
completed prefix and pending order stay intact. The fresh user command
authorizes only that replacement; the original batch request still governs
queue advancement. The batch waits for verified replacement delivery before
admitting the next member. Pending, released and delivered members are not
eligible.

Only provably owned clean worktrees and exact branch tips may be removed, and
only the exact unmerged PR may be closed. Unknown ownership, ignored local
files, uncertain effects and live writers hold. The old discussion and workflow
journal remain; the replacement links from the closed PR when published.
Interrupted effects are read back, not blindly retried. Host permissions and all
new candidate delivery gates still apply.

### Controller-owned validation

Fresh admissions pin validation protocol 1 and runner defaults. Bound Build and
Address source workers run focused checks and commit; controller Test alone owns
the required stable-candidate full gate. Standalone owner behavior is unchanged.
Worker prose is not a passing receipt. Reuse requires the exact candidate/base,
suite/deadline definitions and current runtime/environment inputs.

Trusted-base `.workloom/factory.json` can supply bounded `validation.timeoutMs`
and exact-label `commandTimeouts`; see the
[configuration and fixture guide](../../../docs/factory-guide.md#native-test-ownership-and-deadlines).
Runner defaults are pinned across continuation, while legacy admissions retain
their original interpretation. Timeouts/launch/unknown execution hold without a
source repair or correction charge; settled test failures still use Address.
An unresolved Test intent prevents sync, source work or replay. A local
in-flight guard is not a host/process-isolation guarantee.

## Delivery authority and recovery

- A current direct `/workloom:factory` single-issue command authorizes its
  exact endpoint (a full issue URL identifies a GitHub Enterprise host).
  For fresh admissions, even complete skill arguments from a previous user
  turn do not authorize a start. A complete invocation needs a recent host
  timestamp on the skill event or an exact linked slash message; if neither
  verifies freshness, it holds. An already-admitted run keeps its original
  request when the user asks an unrelated question.
  When the host omits the skill arguments, the runner requires a native
  event-chain link between the exact slash message and the root user-invoked
  Factory skill in the owning session. Missing, stale, or ambiguous evidence
  holds without a dialog. Prose, generated flags, agent calls, unbound native
  command callbacks, and intake fingerprints do not provide authority.
- A bare issue selects draft. `--merge`, `--mode merge`, or `--ship` without
  a non-merge override supplies conditional merge consent for that issue
  through Implement, Ship and guarded Merge or queue admission, without a
  second question. Draft and ready cannot merge. This does not bypass review,
  validation, proof, current-head packaging, approvals, or repository rules.
- The runner rechecks the original request, current actor, and ownership
  before reserving work, mutating the checkout, launching a writer, posting an
  independent review, or making a guarded delivery write. Same-item
  continuations (including after provider recreation) preserve the original
  endpoint, owner, request, branch, checkout,
  and repair budget. A changed scope is not a continuation. Historical
  confirmation receipts and separate batch and destructive retirement gates
  retain their recovery rules.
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

## Review convergence and host-session visibility

- **Independent Plan review:** Factory verifies a bounded, NUL-delimited
  exact-base Git inventory and reads discovered policy, template, validation, and
  delivery blobs. Only a complete successful read can establish absence within
  that scope. The reviewer receives that inventory directly. The planner
  separates issue requirements, non-goals, hypotheses, and evidence. For
  bounded Plan admissions, edit paths, prerequisite notes and section mappings
  are optional review hints: a usable draft reaches review even if hints are
  missing or malformed. Incomplete mappings use full review and cannot waive
  policy. Merge-only sign-off is not a draft prerequisite.
- **Private Plan revisions:** The first panel reviews the full draft. Later
  panels receive a controller-verified delta, affected requirements and source
  dependencies, plus open findings and proposed responses. Reviewers can request
  the complete current draft and pinned source ranges. They see the entire
  dependency map and must independently verify the impact boundary across all
  assigned lenses before prior coverage carries forward. Widen only for a
  material change or impact that cannot be bounded; record the reason. A
  repeated unchanged draft retains the previous evidence instead of running a
  full panel again. Inconsistent journal receipts still hold.
  Broader impact alone does not make a full panel incomplete; reviewers report
  blockers as concrete findings. Broader impact from a complete full panel
  also prevents the next panel from using a delta. New dispatches bind the
  receipt semantics; unversioned receipts retain their original rules on recovery.
  Independent review receipts are bound to immutable private snapshots. Every
  assigned lens must be accounted for and the responsible reviewer must
  explicitly   verify closure of each P0/P1 blocker. Partial panels retain findings but
  cannot close them. Missing or unverifiable planner responses leave their
  findings open; give the planner specific feedback without discarding the draft.
  Stop only for a concrete barrier to Build, such as mutually exclusive sourced
  requirements or an unavailable required dependency. Same-item recovery retains
  the original iteration allowance and its evidence.
  New native v2 admissions use a short outcome, scope, approach, risk, and
  verification brief; Build owns implementation details. One item-wide launch
  budget covers both Plan reviews: 8 launches by default, or the greater of 8
  and the number of admitted review passes times the number of independent
  reviewer assignments plus 2 (at most 18). Every host launch attempt is
  charged before dispatch, including evidence pages and retries. Retained
  charges are not reset on recovery. Unknown calls are not replayed. Repeated
  requests that add no pinned evidence end the review as incomplete.
  Status separates logical reviews from actual launches, and shows the review
  mode and new, open, and closed IDs without exposing private evidence.
- **Plan-to-Build handoff:** Before opt-in Plan publication and initial Build or
  `Address (implement)`, Factory rechecks live acceptance, exact base, policy
  inputs, snapshot, and panel receipts. New native v2 items admit at most two
  draft-and-review passes: full first, delta-first on the revision. A clean
  first review can hand off early. Otherwise consolidate once from the usable
  draft and retained assessments before Build, with no third review or
  separate widened panel. This is not Plan approval. Carry open findings and
  any missing coverage privately into Build, targeted tests, and candidate
  review. A missing usable current plan or a real prerequisite still holds.
  It does not replace or waive any candidate or delivery gate. Existing items
  retain their admitted planning rules. A clean `--no-ff` base sync can add commits
  without adding any authored source. Ahead count and a worker's `done` message
  alone never authorize testing or publishing an unpublished candidate. Factory
  checks exact Git tree identities and attributable source and sync receipts
  before choosing the next task and on recovery. A recovered authored candidate
  uses the exact private revision and its acceptance or bounded handoff bound
  to the source claim, even if recovery occurs before the first Test. Missing
  evidence holds.
- **Severity-gated convergence:** Only concrete P0/P1 findings can trigger
  another `Address` iteration only after
  [correction admission](correction-contract.md); advice never blocks and verified
  P2s are tracked separately through the issue owner. A new blocker
  identifies a consequential defect introduced or exposed by the change, or a
  specific applicable existing requirement, with its source, impact and next
  action. Unrelated inherited concerns and optional prerequisites are advisory.
  When reviewers
  see a private Plan, the PR `COMMENT` review publishes only controller-owned
  facts (verdicts, assigned lenses, finding IDs, and disposition status).
  Reviewer prose stays in private evidence for
  Address; opt-in Plan publication remains a separate exact-plan operation.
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
  fixed panel call, path, patch, section or comparison ceilings. The same
  pinned evidence can be requested again, alone or with new evidence.
  Stale or unavailable evidence, a missing page acknowledgement, or a host
  that cannot fit the smallest admissible page holds review. Cancellation
  and native resource budgets still apply.
- **Candidate receipts and continuation:** Each new panel has a versioned
  dispatch tied to the exact revisions, review assignment and inputs.
  Acknowledgements advance the ordered evidence chain, not the verdict.
  Each page requires its exact acknowledgement in the response schema.
  A missing or incorrect acknowledgement gets one retry of the same page,
  without accepting any content or requests from the rejected response.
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
  ask for the full Plan, whole files or inclusive exact-base ranges, and reread without
  spending a Plan round. A range extending beyond EOF returns its actual
  extent. If a literal tree lookup confirms a requested path is absent, the
  controller sends the other verified results and identifies that path as
  unavailable in the same round. The notice is not source evidence. Denied,
  unverifiable, or mismatched source still holds with a bounded diagnosis.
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
  During paged candidate review, `observations` returns the completed section
  observations available so far, including an empty result before any section
  completes. If an evidence selector is unavailable, the controller explains
  the lookup result, delivers the rest of the request, and continues the same
  panel. A lookup notice counts as neither source evidence nor final coverage.
  This includes literal source paths verified absent at the pinned revision;
  denied, malformed, or unverifiable source remains a hold. Exact rereads can
  reuse verified bytes. If a completed lookup adds no evidence or findings,
  the reviewer gets one guided reread. If that still adds nothing, Factory
  requests one verdict-only synthesis on the same stage and pinned evidence.
  Previously supplied patch sections are retained separately from source
  rereads and take priority within the bounded synthesis window. If any
  previously supplied section does not fit, the prompt identifies its ID.
  Section coverage applies to that section; final synthesis still evaluates
  the complete comparison and its outstanding findings.
  The reviewer must acknowledge the evidence, cover every assigned lens, and
  account for outstanding findings using only controller-issued IDs. Factory
  normalizes controller-known empty fields and equivalent legacy finding text
  before validating the verdict; missing substantive evidence never counts as
  clean. An invalid final reply gets one correction on the same evidence page
  if it fits. If only serialization errors remain after a serialization-only
  failure, Factory can ask a fresh reviewer to finalize that same page once.
  Neither turn can request more evidence or drop supported findings. A
  consolidated finding with malformed lens attribution must receive valid
  attribution for the same concern on the same page or hold; a clean reply
  cannot erase it. A consolidated legacy blocker without structured findings
  must be re-attributed unchanged or resolved through the matching inherited
  finding with independently inspected evidence; a clean correction cannot
  erase it or publish clean coverage. If the exact concern cannot fit safely
  within the finding or prompt bounds, Review holds without redispatching.
  Exhaustion retains acknowledged evidence and valid
  provisional findings without recording final coverage or publishing a
  review, and names the invalid fields.
  Overlapping ranges
  only count as new evidence when they expose new bytes. Actual capacity
  paging and new review stages are not subject to this no-progress check.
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
  base sync; ancestry alone is insufficient. Uncommitted changes and pending
  merges normally hold on recovery. The narrow exception is a controller-owned
  integration on the existing open PR: before merging, Factory claims the exact
  clean revision, target, checkout and owning attempt. A separate durable
  launch fence distinguishes an unsent reservation from an uncertain Git write.
  If the PR still names the same target and Git proves its projected SHA is
  an ancestor of the stable, independently verified target tip, Factory
  integrates that tip without waiting for the projection to catch up.
  Unverified or divergent projections and actual target movement still
  require bounded refresh or a hold. Delivery evidence uses the current
  target and, for a lagging projection, independently verifies GitHub's
  named base ref without changing native queue receipt checks.
  On provider ready, one same-item successor can recover the exact settled
  base-refresh hold if every integration reserved by that attempt has a
  verified pre-launch retirement. Older intents without launch evidence are
  not assumed unsent. A normal Git conflict
  exit can retain an independent witness of the merge state, index and conflict
  tree. The witness excludes only Git-ignored files under root `node_modules/`;
  other unexpected files still hold. CRLF checkout bytes must match the pinned
  blob after plain Git text conversion, with the raw bytes retained in the witness.
  On startup, Factory can re-observe the specific settled conflict-witness hold,
  record the exact already-launched conflict once, and resume the same batch
  slot without rerunning Git. If checkout evidence is unstable, no worker starts; reobserve
  read-only after settlement. Only a settled owner with matching live PR,
  original authority, and an unchanged witness can resume directly in
  `Address(resolve-conflicts)`. Observation is free; the Address dispatch
  consumes one repair. If the target fast-forwarded, Address settles only the
  witnessed merge, then Factory integrates the current tip before validation
  or publication. A moved candidate returns to Discover and exact-base Plan
  evaluation before current Test, Review, Proof and delivery; it does not
  get a new Build, Plan allowance, branch or PR. An uncertain merge or Address write is not replayed,
  and aborting the merge is not a recorded resolution. Batch release and
  historical delivery cannot adopt an unresolved integration. Fetch and push
  destinations must match the admitted repository.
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
  are distinct from measured `0 AIC`. Usage comes from the exact native run
  and agent calls, including retries, failed attempts, and retained same-run
  attempts on resume. Reusing an existing receipt does not charge it again.
  Active measurements are labeled `so far` until the native call settles.
  While Build is active, the host session also gets a live-only update every
  five minutes of Builder time. Updates distinguish verified tool completions
  from current activity; a finished command does not mean tests passed. If no
  new work can be verified, the update says so. Updates stop when the attempt
  leaves Build; resume does not replay missed intervals. Address is unchanged.
  The final phase summary shows per-attempt usage and labels partial or grouped
  subtotals. Review panel subtotals overlap their lenses, so the total never
  adds both. The inclusive native run total takes precedence; when unavailable,
  the total is a partial sum of disjoint measured attempts, or `Unavailable` if
  none were measured. Breakdown coverage is reported separately as of the
  observation. Missing or delayed usage does not change delivery.
  Details and verified GitHub links remain in the final phase summary and the
  existing status surfaces. The summary links verified commits to exact
  revisions, using the fork repository for a verified fork head. Local or
  otherwise unverified hashes remain plain text. Logging errors never block delivery.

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
