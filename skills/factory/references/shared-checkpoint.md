# Shared Factory checkpoint

This is an account-owned handoff for a settled single-issue run held at Prove with an
unchanged draft, before Ship. It is not native session resume. Do not use it
for batches, changed candidates, unknown effects, or to adopt active work.

## Publish

In the original session, `--runner --checkpoint` calls the runner's
`checkpoint` action with repository and issue. It exports public metadata,
not authorization. Confirm the open draft, exact revisions and original plan
still match. Read all issue comments and check for a checkpoint marker.
With explicit publication authority, create one comment on the original issue
using `gh`, not the issue body or plan comment. Reuse an identical comment;
hold on conflicting or multiple comments, and reconcile an uncertain write
before doing anything further. Read back the exact author, issue, ID and body.

Use `checkpointBody` in `com.github.copilot/extensions/factory-draft-runner/checkpoint.mjs` for the
format: visible status and links followed by the `workloom:factory-checkpoint:v1`
HTML comment containing the exported JSON. Hidden does not mean private.
Never publish paths, credentials, consent, or raw worker results. A null metric
means unavailable.

The JSON uses version 1 for an ordinary GitHub.com hold, version 2 for a
published-plan Critique retry on GitHub.com, and version 3 for legacy
Enterprise holds with a bound `host`. Version 4 uses the same fields to identify
a private Plan Critique recovery, with `host` only on Enterprise. If
`planRunId` is present, it identifies the original plan marker and `runId`
identifies the settled proof hold. Otherwise `runId` identifies both. Keep the
exported version and IDs unchanged.

## Continue

Use `--runner --continue` for draft or `--runner --continue --merge` for
guarded merge. This is a new invocation under the current verified actor.
Read the exact issue and paginated comments, validate the unique checkpoint,
verify the signed-in account matches both the checkpoint and original plan
authors and still has write access, and recheck the linked draft, original plan,
authoritative acceptance, and current target. Prepare or reuse a clean isolated
worktree of the existing PR branch at its recorded head using ordinary grants.
Do not create a second feature branch or write over local changes.

Call `continue` with the normal single-issue scope (fresh authority reference,
local worktree, current actor and explicitly selected endpoint) and the parsed
`checkpoint` object. The recovery worker independently verifies the account
and remote evidence without creating a ref or changing GitHub state. The
session journal reserves one continuation locally. The comment identifies the
owner but is not a lock across sessions: do not run two continuations for the
same issue. Unknown prior effects or active work still block continuation.
A terminal recovery failure may be retried once with a fresh invocation in the
same scope, only if no recovery receipt was recorded and delivery never began.
The original attempt remains in history. A known active or uncertain attempt
cannot be replaced.

If the original run is in the current journal, the continuation reuses its
verified planning and implementation receipts after read-only live verification.
For legacy checkpoints (versions 1–3), the worker can also reconstruct those
receipts from current evidence in another session. For version 4, continue in
the original session with the verified private recovery binding. Factory
requires the complete live issue body's SHA-256 to match the acceptance
fingerprint in that binding. A changed body or missing evidence blocks
continuation. The public checkpoint does not carry the fingerprint. These
paths re-review the existing candidate before Proof and the selected delivery
gates.
If that continuation later ends on hold at Check merge readiness, the same
session can use the same checkpoint with a fresh `--runner --continue --merge`
invocation once. Factory requires an unchanged candidate, saved receipts
through Verify draft, and no Ship dispatch. It rechecks the published proof
read-only and reruns merge readiness without republishing proof.

A settled Ship hold can similarly be continued by a fresh explicit invocation.
Each settled attempt permits at most one successor. Before starting another
delivery attempt, Factory independently checks the unchanged draft, published
proof, and GitHub's timeline, queue and auto-merge state for effects of the
prior attempt. Uncertain submissions, changed candidates and observed effects
block this path. It reruns readiness before Ship can act.
No policy, review requirement or deployment acceptance is waived. The original
run and usage remain separate. Status and ordinary resumable native interruptions
belong to the new session after admission. Report the exact blocker instead of
restarting Factory if any of these prerequisites cannot be verified.

Versions 1–4 keep their existing eligibility; they do not transport
[agentic decision records](agentic-coordination-v1.md). Scheduled panel chains
remain ineligible for shared proof-checkpoint export. Use same-session
status/resume for the original run; promotion verifies a settled draft from
its original journal. A legacy checkpoint must not seed a new agentic budget.
