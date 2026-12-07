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
