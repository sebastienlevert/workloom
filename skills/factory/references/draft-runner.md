# Deterministic draft runner

The Factory skill is the entry point. The runner owns sequencing and recovery;
Workloom's existing skills own substantive work and all project effects.
This opt-in route handles one explicit issue, with native subagents in sequence,
and stops at a verified draft. It does not use Flight Deck child sessions,
parallel batches, automatic correction loops, or Ship/merge. A substantive
hold or failed acceptance stops the affected run instead of guessing a repair.

## Kickoff

For `factory owner/repo#123 --runner`, first verify the exact canonical open
GitHub issue, actual authenticated actor, actual target and current base SHA,
existing work ownership, and the available isolated worktree destination on
the repository drive. Use normal Implement worktree naming/layout. Reserve the
absolute destination and its branch in the launch input; do not create the
worktree or post the plan here. Pass a bounded stable reference to this actual
user request, not a transcript or credentials. Reject mixed options, another
repository, or a claimed existing branch whose ownership cannot be established.

Use the tool named in the [Factory skill](../SKILL.md) and call `start`:

```text
scope: { repository, issue, actor, authorityRef, base, baseSha,
         branch, worktree, endpoint: "draft", backend: "subagent" }
```

The joined Copilot host must expose plugin extensions, native workflow
execution and the selectable model catalog. Respect normal launch consent,
tool permissions and workflow eligibility. An explicit start needs no second
confirmation in Interactive or Autopilot mode. Plan mode and an unverified
host mode cannot execute. Native Input Required is reserved for real holds,
not kickoff. Do not edit settings, invoke an unbound workflow, or silently
fall back. The extension resolves the bundled
profile once, preserves the model/effort pairs and process policy, and returns
the native run ID. The native host owns execution and emits completion. The
start receipt is not draft delivery. Do not issue the next phase from chat.

## Bound skill workers

The state machine calls Triage, Plan Issue, Review for the conditionally
required plan critique, Implement, Review of the draft, Prove, then PR
assessment. Each worker receives the actual owning `SKILL.md` instructions from
the Workloom package and runs only its scoped operation. The runner pins those
instructions and this contract for recovery; it does not reimplement the owners.
The host admits one worker at a time and applies the
pinned phase model/effort. The runner's prior durable intent and this dispatch
are the bound start for this route; do not ask for a second model-authored
start or spawn a separate coordinator. This does not change the old Factory
executor/phase handshake. Verify the original scope before taking any effect
and follow every skill, repo, host and permission gate. A missing skill or
native prerequisite is a concrete blocker, not permission to bypass it.

Echo the exact attempt ID and binding, with verified evidence only. A passed
result advances only on the same base, current candidate and required receipt
chain. A worker report alone is not independent native evidence: Implement
checks the original plan before editing; later owners re-read the candidate;
the final PR assessment independently checks draft state, exact head/base,
original issue closing link, plan/validation/review/current proof and owned
cleanup. Missing evidence, target/head drift or a required repair stops the
runner; it does not automatically manipulate the candidate or weaken gates.

Plan and proof owners retain attempt-bound comment markers so a read-only
recovery can find the exact prior publication. Implement uses the reserved
branch/worktree and the original issue's existing plan; it must not create a
new plan, branch or PR because a result was lost. No plan or proof comment is
ever considered verified from a marker without exact readback and correlation.

## Resume and recovery

Use `factory status <batch-id>` for legacy batches. For this runner use
`factory owner/repo#123 --runner --status` or `--resume`; pass the original
`repository` and `issue` to tool `status` or `resume` in the same root
session. The controller recovers the original frozen scope from its journal.
The engine records immutable intent before dispatch and reuses matching
completed receipts. A pending intent reserves the slot; following native
lease settlement, resume uses a separate read-only owner check for that phase.
If the prior exact effect and evidence cannot be proven, it holds. It never
retries uncertain GitHub writes or starts another implementation on resume.
Unclear initial native admission and unreadable journal records also hold.

This journal is session-local, not a cross-session project lock or an
authorization store. Do not remove or alter it to get another attempt, run
the same issue in another session, or change its endpoint on resume.
Use the native workflow status and result to distinguish a verified draft from
a blocked, interrupted, or merely admitted run. No runner state grants
approval, merges a PR, or releases other Factory slots.

An explicit [verified-draft promotion](merge-runner.md#promote-a-verified-draft)
uses a separately reserved same-session successor under fresh merge authority.
It preserves this run's draft endpoint and receipts; ordinary resume never
upgrades delivery.

## Retry a settled pre-write hold

After resolving the prerequisite, explicitly invoke
`/factory owner/repo#123 --runner --retry`. Include `--merge` if the original
endpoint was guarded merge. Follow the kickoff checks again, verifying the issue
is still open, the exact actor still has write access, and no competing
issue-linked or branch PR, local or remote branch, or checkout claims the
reserved destination. Call `retry` with the same single-issue kickoff scope
and a fresh `authorityRef`. Keep the original actor, branch, checkout, base
branch, backend and endpoint. Do not create the worktree or post the plan at
kickoff.

- **Triage:** Require native completion and a matching verified Triage hold
  in the original journal. Use the refreshed `baseSha`; the successor starts
  at Triage and otherwise follows ordinary planning.
- **Plan Critique:** Require a completed native run with a matching blocked
  Critique receipt, verified Triage and Plan, no pending input, and no later
  intent, result, reconciliation, or observed effect. Require the exact original
  `baseSha`. Correct the existing owned plan separately before invoking retry;
  retry never edits or replaces it. The successor recovers the same comment
  read-only, verifies the original ID, target, author and marker, and requires
  a different full-body fingerprint and independently corroborated original
  acceptance. A fresh reviewer must accept that exact revision even when its
  actual risk list is empty. Factory verifies the live plan, issue and
  destination again immediately before dispatch; Implement rechecks them
  before its first effect. An unverifiable original acceptance, mismatched
  evidence or intervening change is a hold.

The original run and journal stay unchanged. Status reports the predecessor
as `retryOf`; status and resume address the one reserved successor, even after
a lost admission reply. A second retry, batch, checkpoint adoption, later hold
or unknown state cannot start another run. Use resume, not retry, for interrupted
attempts that may have made changes.

<!-- workloom:base-movement:v1 -->
## Private base movement v1

New feedback-loop bindings pin this protocol. Their kickoff scope remains
immutable. The original GitHub provider, repository, issue, actor, target
branch, reservation, endpoint and consent remain bound. The effective **base**
includes the verified exact revision on that branch; see the
[project glossary](../../../GLOSSARY.md#base).

Triage records five fingerprints in `privateBase`. Use exact UTF-8 bytes for
the issue body (`acceptance`). For other fields, hash UTF-8 JSON with object
keys sorted recursively and unordered sets sorted by stable identity; retain
array order wherever it affects a requirement. Check the issue's identity,
open state and title separately. Both the initial Triage receipt and the
nested Triage receipt from base revalidation require `title`: the exact issue
title on one line, at most 180 characters.

| Field | Verified input |
| --- | --- |
| `dependencies` | Blocking issue identities and readiness, and applicable source or dependency requirements. An unavailable relationship read is not an empty list. |
| `access` | Canonical host, repository and actor, original authority and effective scoped write access. |
| `destination` | Canonical fetch and push identities, bound branch and checkout, and verified absence of competing refs, checkouts, issue-linked or branch PRs and the original plan marker. |
| `policy` | Applicable project instructions and effective delivery, validation, panel, approval and active native rules and branch protection, including check sources. Do not hash observations' changing SHA stamps, clocks or URLs. Verified policy absence is distinct from unavailable evidence. |

Draft Plan or Critique can report a typed `base-moved` observation for its
exact attempt, not change the base. Plan Issue can report it at the final
pre-POST fence only if it verified no write was attempted and no publication
or competing effect exists. Factory uses a new read-only Triage attempt to
read the same provider, compare exact revisions, and verify a strict
fast-forward. Triage independently rechecks the original requirements and
the free destination on the observed tip. Re-read that live ref before
returning. Another tip, changed requirements, a rewind or divergence, or
unknown evidence holds. The revalidated receipt pins current policy
provenance without changing effective policy or authority.

An exclusive journal claim ties a transition to the exact predecessor and
observation, verifying attempt, old and new SHA, next private revision,
and correction charge. Status and execution replay the same chain. They
never replace an in-progress attempt or an incomplete record. Retain the
last draft and ordered findings, and require fresh independent critique of
the new base even when the plan bytes and marker are unchanged. Recheck
the live ref before publication and before Implement's first effect and
first source edit. A move after POST is published-plan drift: retain the
one comment and stop this stale source route. Reconcile uncertain writes
read-only; finding no comment after an uncertain POST is not permission to
send another.

### Explicit recovery of pre-publication base drift

Use the original session's `--retry` with fresh retry authority, retaining
the exact original scope and endpoint. Pass the verified current tip in
`scope.baseSha`. For legacy, untyped holds, pass `movementEvidence` with
`issueBodySha256`, `issueCreatedAt` and `issueLastEditedAt` (including a
verified null for an unedited issue). Read these values from the original
provider. Do not change the issue, comment, branch, checkout or PR. The
operator's SHA or old worker's blocker text does not establish drift.

Require a completed native run and exact settled Draft Plan or Critique
worker, matching journal frontier, no pending input or unknown outcome
and no later dispatch or effect. For an older untyped hold, the exact
ordered native worker history must corroborate the original intent read
and a successful read of the changed, bound provider ref. The worker
reply, start and observed tip must agree with the immutable records. If
native history is unavailable or does not prove the read, hold. The
Triage owner must also corroborate original acceptance, dependency and
policy evidence and the current free destination before a new draft.

If legacy Triage omitted the issue title, the independent Triage worker
must verify the original title from the bound issue's complete native
rename history. The history corroborates the live title only if it shows
no rename at or after the original native run's start second. Return the
verified historical title separately from the fresh Triage receipt. Hold
on a rename at or after that cutoff, missing or inconsistent history, or
a title mismatch. A live title alone is not historical evidence.

Reserve one successor in the normal retry slot. Keep the original
authority, start scope, marker, plan, findings and consumed/pending
charges; bind the retry authority separately. Do not replay uncertain
admission. Status and resume follow that reservation. Shared proof
checkpoint export/adoption and draft promotion do not carry a moved
private-planning chain in this version. Older journals keep their
original execution semantics.

<!-- workloom:repository-routing:v1 -->
## Repository phase routing

Before reserving a new run or compatible batch, the controller resolves one
profile for the verified target and exact base. It uses the same
[resolver and precedence](phase-contract.md#one-editable-model-profile) as
model-coordinated Factory, with the native selectable catalog. The private
kickoff pins the source kind, exact byte SHA-256, effective configuration
fingerprint and resolved selections, not a personal path or original file.
Worker attempts bind the frozen role, selections and source evidence. A
reservation loser observes the winner rather than using its own snapshot.

The runner uses `planning` for Triage, Plan and plan recovery, `implementation`
for Implement and corrections, and `review` for critique, candidate lenses and
ready/merge eligibility. `proof` covers Prove and ready/merge outcome
verification. `delivery` covers separate validation, panel publication,
assessment and authorized ready/merge transitions. The native workflow handles
the coordinator bookkeeping without launching a separate `coordinator` worker.

Status, reconciliation and resume keep the original pin and attempt format.
If the original selections are no longer available on the host, hold instead
of selecting alternatives. Profile edits do not reset the correction budget
or change delivery authority.

<!-- workloom:terminal-hold-reporting -->
## Terminal holds and interrupted decisions

A settled blocker ends the run without asking for acknowledgement. Factory
logs and returns the summary, including the held phase, the available reason
and what to do next. Status can show the same controller-checked detail after
reconnect. Workers with a checked phase start or private Critique handoff
give a current blocker as allowlisted codes with bounded fields where applicable:
a coverage threshold, same-repository dependency issue number, or service type for
a refused connection. When no specific code fits, workers can report an allowlisted
resource and condition, such as exhausted disk space or an out-of-sync package
lockfile. Factory omits free-form reasons, raw logs, hosts, paths, and test filenames.
When no detail can be shared safely,
it points to the bound phase attempt for read-only inspection in the native
workflow history, if available. Factory attributes the reported detail
to the worker and stores it separately from the gate receipts. It does not authorize
retry or change the blocked outcome.
A classified capability hold retains its own prescribed action.

The summary names the reserved branch and worktree identifier without
exposing the local path. It distinguishes a verified worktree registration,
a missing checkout and unverified local state. Factory checks registration
against the session's repository. After registration is verified, a bounded
enumeration can report that untracked entries were observed, without reading
tracked contents or invoking clean filters. It omits filenames and does not
claim that a checkout is clean. Use the branch in the repository's worktree
list to locate the checkout.
The report does not infer that nothing was pushed from a missing PR receipt.
A failed full gate after implementation
is not a no-effect preflight hold: keep the work, inspect the reserved checkout
and obtain a passing full gate before seeking authorized continuation.
Factory shows a retry command for verified Triage and Plan Critique holds
or independently verified no-effect Implement start failures. The terminal
report does not wait indefinitely for optional native history or usage.
Invalid routing pins settle with per-issue guidance and do not authorize a retry
or write replay. Unverified native worker ownership pauses without a question.
Use `--runner --resume` in the original session to recheck ownership read-only;
another unavailable or unsettled observation leaves the same reservation
resumable without dispatching workers.
If recovery guidance cannot be verified in time, inspect status after
settlement. Plan Critique
requires a separately corrected owned plan on the unchanged base; Implement
requires unchanged acceptance and plan plus independent confirmation that the
reserved destination remains unclaimed. Retry still requires fresh authority
and normal live checks. An actual interruption can offer read-only
reconciliation or leaving the run paused. Neither choice replays an uncertain
write. On restart, explicit retry or proof checkpoint export, Factory can
retire an old acknowledgement-only input claim after verifying the terminal
hold. A completed hold from an unavailable acknowledgement form can use the
normal recovery path when the original outcome and both acknowledgement records
match. This does not answer or clear any reconciliation request.

A blocked shared checkpoint recovery reports the failed prerequisite, saved
draft and reserved checkout. It also notes unverified acceptance when the
worker could not establish it; no phase advances without the required hash.
Where the checkpoint contract permits another
attempt, the summary points to a fresh `--continue` invocation. If prior
effects cannot be ruled out, reconcile them read-only; do not replay.
