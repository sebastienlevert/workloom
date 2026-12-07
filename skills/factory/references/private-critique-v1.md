# Private Plan Critique handoff v1

For private Plan Critique only, the Factory controller reads the reserved
journal entry and the complete producing draft receipt before native dispatch.
The read-only Review worker verifies the supplied receipt, dispatch fingerprint
and unmodified private draft. The worker does not open a journal path. The
controller binds the result to that dispatch and revision. Plan Issue still
requires accepted critique of the exact required revision. Publication,
Implement and delivery retain their own journal and live checks.

An exact, settled failure of this handoff before review can use one fresh
read-only reviewer on the same plan. The controller reserves the retry once
for the run, before later intents or effects. This does not count as a plan
correction or reset the budget. An actionable finding follows the normal feedback
loop. A second handoff failure holds. A generic blocker, permission denial,
unverified result or hold-form follow-up does not authorize a retry. Recovery
can read a saved native result; it cannot send the old dispatch again.
The controller verifies the complete ordered reviewer event history, including
ephemeral events. Only a verified Review skill load may precede the failure
reply. Unmatched streamed output, permission events or an older receipt based
on partial history cannot authorize an inline retry.

## Recover an eligible legacy hold

In the original session, request `/factory owner/repo#123 --runner --retry`.
Keep the original endpoint; include `--merge` if it was originally selected.
Do not create or change a branch, worktree, PR or issue comment.

1. Verify the original issue, authenticated actor's current write access,
   exact base SHA, push destination and reserved branch and checkout. Require
   the original issue to be open with no competing linked or branch PR,
   no local or remote branch or checkout occupying the destination, and no
   comment carrying the original plan marker. Use the bound GitHub host.
2. Read the complete live issue body and native issue creation and last-edit
   times (`createdAt` and `lastEditedAt`). Confirm from GitHub that the body
   predates the original run and did not change after it started. If creation,
   edits or history cannot be verified, hold. In the `retry` input, supply
   the original `scope` with fresh `authorityRef` and `retryEvidence` with
   `issueBodySha256` (SHA-256 of the unmodified UTF-8 body), `issueCreatedAt`
   and `issueLastEditedAt` (UTC timestamps from GitHub, or `null` for a
   verified never-edited body). Caller evidence is not acceptance.
3. Factory requires the exact settled native task and its matching read-only
   reviewer, the complete original journal chain and no pending input,
   unexplained record, or later intent or effect. For a legacy untyped hold,
   the native evidence must show the exact mandatory journal entry read,
   a structured missing-file failure (not a permission denial) and the
   matching blocked reply. A reason string by itself is insufficient.
4. The exclusive successor reuses the original profile, revision, marker,
   and consumed budget. Its first worker independently checks live scope and
   issue acceptance, then critiques the same private draft. Plan Issue
   rechecks before publication. If the scope, destination or acceptance
   changed, or native evidence is no longer available, the successor holds.
   Do not replay an uncertain admission or publication.

Status and resume follow the reserved successor. Neither operation grants
retry authority. Previously pinned runs keep their original contracts; no one
should rewrite, remove or downgrade their records to release a hold.
