# Deterministic merge endpoint

The user must explicitly select `/factory owner/repo#123 --runner --merge`.
Copilot Autopilot can run this route; the session mode does not grant merge
consent, approve tools, or replace any independent review. This remains one
explicit issue with one native worker at a time.

Use the [draft runner contract](draft-runner.md) for kickoff, owner mechanics
and recovery. The explicit merge endpoint is the only exception to that
contract's draft-only scope. Pass `endpoint: "merge"` and
`mergeConsent: "--runner --merge"` only for the user's actual invocation
together with its stable `authorityRef`. Status, resume, and Autopilot cannot
upgrade a draft endpoint. The explicit promotion route below handles that case.

After a settled Triage or Plan Critique hold, `--runner --retry --merge`
preserves the original merge endpoint under the single-issue retry rules.
It does not change merge authority or skip any merge gate.

## Promote a verified draft

For Factory v2, use the same explicit promotion with `--v2`. The host must
independently attest that exact fresh human invocation in the owning session.
The successor retains the original checkout, PR and repair budget; it only
revalidates the settled draft's plan, acceptance, validation, independent
review and proof. It never repairs or republishes them to make a stale draft
eligible. See [autonomous delivery and recovery](autonomous-runner-v2.md#delivery-authority-and-recovery)
for the v2 write boundary and queue capability requirements.

Use `/factory owner/repo#123 --runner --promote --merge` in the session that
owns the completed single-issue `verified-draft` run. Require both flags and
fresh explicit merge consent. Do not combine this route with batch, checkpoint,
retry or continuation flags. A portable Proof-hold checkpoint is a different
operation and cannot supply promotion authority. A completed continuation can
be promoted from its owning session under fresh merge consent. The runner
verifies checkpoint-seeded receipts against the original continuation binding
without requiring phase starts for those receipts.

1. Read runner `status` for the exact original issue. Verify the original
   authenticated actor, branch, worktree, current base, and existing same-repo
   draft. Retain the original effective head (including any correction). Do not
   fetch into or modify the checkout, PR, issue, or proof to make them match.
2. Call the registered runner with `action: "promote"` and the full original
   `scope`, replacing only `authorityRef` with the fresh request reference and
   selecting `endpoint: "merge"` and `mergeConsent: "--runner --merge"`.
   The runner reserves one versioned successor and preserves the draft run.
3. The successor revalidates the original plan, issue, exact draft, published
   proof and validation read-only. If the original evidence is missing, stale
   or insufficient for merge acceptance, it holds. It never republishes
   proof, replans, implements, or creates another PR. It then runs fresh merge
   readiness, guarded Ship, and independent final verification.
   If the pinned planning model or reasoning level is unavailable before
   revalidation starts, the successor pauses without reserving a worker. Use
   `--runner --resume` after that pair returns; resume keeps the same selection.
4. Use `--status` or `--resume` for that successor; never promote again after
   an uncertain admission or submission. Status distinguishes not submitted by
   this continuation, observed submission or queue admission without verified
   merge, unknown submission, and a verified merge that closed the issue.
   A queue receipt is not a merge; resume reconciles existing effects read-only.

The runner completes the same draft checkpoint first, including plan critique
where triggered, implementation validation, review and published proof.
It then runs a separate read-only merge-readiness review of the actual
candidate, CI, discussions, proof, and native and trusted policy requirements.
That receipt is not approval and does not authorize a merge on its own.

Once those gates pass, the runner calls the existing [Ship](../../ship/SKILL.md)
owner for one bounded pass on that exact PR. Ship rechecks the candidate and
policy, uses existing conditional consent for readying, and routes any eligible
approval and closure through the existing owners. No additional approval prompt
is needed merely because the next step is merge; actual permission requests,
mandatory independent review and owner-only policy decisions stay binding.
Ship must not create a scheduled watch or another agent for this runner. A new
head/base or a required source repair pauses this endpoint rather than expanding
the authorized candidate or entering a separate repair loop.

For both readiness and Ship, do not infer an atomic base requirement from
an exact-base preflight or the absence of branch protection. When verified
policy and effective rules permit direct merge, use the Merge owner's fresh
preflight and expected-head submission. When stronger enforcement or a queue
is required, use that native mechanism or hold with the exact requirement.

Only the final read-only verification can complete the run: GitHub must show
the exact PR merged with the reported commit, and the original issue must be
closed by that PR. If the merge response is lost or native queue admission is
still pending, do not resubmit. Resume checks the original operation read-only
after the native attempt settles. Queue admission is never merge. Missing
evidence or an actual gate remains a hold, not a reason to bypass it.
