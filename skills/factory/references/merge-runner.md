# Deterministic merge endpoint

The user must explicitly select `/factory owner/repo#123 --runner --merge`.
Copilot Autopilot can run this route; the session mode does not grant merge
consent, approve tools, or replace any independent review. This remains one
explicit issue with one native worker at a time.

Use the [draft runner contract](draft-runner.md) for kickoff, owner mechanics
and recovery. The explicit merge endpoint is the only exception to that
contract's draft-only scope. Pass `endpoint: "merge"` and
`mergeConsent: "--runner --merge"` only for the user's actual invocation
together with its stable `authorityRef`. An existing draft run cannot be
promoted by status, resume, or Autopilot. No other execution or delivery flags
may be combined with this route except its explicit endpoint selection.
After a settled Triage or Plan Critique hold, `--runner --retry --merge`
explicitly preserves the original merge endpoint under the single-issue retry
rules. It does not change merge authority or skip any merge gate.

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
