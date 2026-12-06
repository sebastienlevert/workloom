# Shared Factory checkpoint

This is a one-use handoff for a settled single-issue run held at Prove with an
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

Use `checkpointBody` in `extensions/factory-draft-runner/checkpoint.mjs` for the
format: visible status and links followed by the `workloom:factory-checkpoint:v1`
HTML comment containing the exported JSON. Hidden does not mean private.
Never publish paths, credentials, consent, or raw worker results. A null metric
means unavailable.

## Continue

Use `--runner --continue` for draft or `--runner --continue --merge` for
guarded merge. This is a new invocation under the current verified actor.
Read the exact issue and paginated comments, validate the unique checkpoint,
verify the maintainer author, and recheck the linked draft, original plan,
authoritative acceptance, and current target. Prepare or reuse a clean isolated
worktree of the existing PR branch at its recorded head using ordinary grants.
Do not create a second feature branch or write over local changes.

Call `continue` with the normal single-issue scope (fresh authority reference,
local worktree, current actor and explicitly selected endpoint) and the parsed
`checkpoint` object. The recovery worker independently verifies the remote
evidence and acquires the one-use `refs/tags/workloom-factory/issue-<number>`
claim at the checkpoint head via atomic create. A comment is never a lock.
Existing, unverified or unknown claims block; never replace, delete or expire
a claim automatically. A claim intentionally persists after the continuation
and does not permit another takeover or resume from a different session.

The continuation reuses verified planning and implementation, re-reviews the
existing candidate, and proceeds to Proof and the selected delivery gates.
No policy, review requirement or deployment acceptance is waived. The original
run and usage remain separate. Status and ordinary resumable native interruptions
belong to the new session after admission. Report the exact blocker instead of
restarting Factory if any of these prerequisites cannot be verified.
