# Agentic runner coordination

Fresh runner starts pin one logical decision owner per issue, including each
item of a compatible batch. The existing native workflow, owning skills,
verified receipts, review panel and selected endpoint remain in charge.
`--coordination deterministic` selects the original sequence on a fresh
start. An existing reservation always wins; neither resume nor retry changes
its selection. An unpinned historical run retains the original sequence.

The controller replays verified evidence to locate the first outstanding
gate. Completed phases do not run again because the process restarted. An
unfinished write still needs read-only reconciliation; an empty lookup does
not authorize replay. A single mandatory phase, including a required critique
or a verified private replan, needs no coordinator call.

At a real fork the controller supplies bounded scope, evidence fingerprints,
candidate, policy, remaining allowance and an enumerated action set. For
example, a choice between current actionable panel findings changes which
finding Address sees first. An independent re-review on the next candidate
determines which old findings still apply. Starting with v3, silence does not clear an old
finding: a required reviewer must give a current-candidate disposition with
evidence, with no opposing required reviewer, before it can be cleared. The coordinator
cannot override convergence limits, change a candidate, or route around a gate.

Fresh agentic runs pin v4 and call the existing workflow-local coordinator with its pinned
model and reasoning effort, not a separate decision service or session. Its
role uses the workflow-local SDK declaration with `tools: []` and
`infer: false`, not the general custom-agent `skills` or `mcpServers` fields.
It receives only the bounded snapshot. The controller matches the settled
native call and the pinned model settings before
accepting its structured choice. It rechecks live authorization, policy, issue,
plan and candidate evidence before dispatch. A single eligible next action
requires neither a model call nor a question.

The v4 reply names the exact snapshot and an eligible action. The two
explanations must be trimmed, safe single lines. Each field accepts up to
1,024 Unicode code points and persists at most 240. A safe field above 240
is replaced with a fixed notice; the other field and the decision stay intact.
The controller applies the same guard to a recovered native reply. It records
only the bounded form and rejects malformed, unsafe, oversized or foreign
replies with fixed diagnostics, without displaying their contents.
Already pinned v3 runs retain their original reply limit and recovery contract.

If the coordinator is unavailable before dispatch, or its call settles without
a usable answer or explicitly cannot choose, the runner can ask the developer
to select an eligible repair or verified read-only lens repeat. A foreign or
invalid structured choice does not authorize dispatch. Neither a developer
choice nor model prose grants approval, bypasses a gate or creates an action.

An accepted choice continues the same run and consumes one decision slot.
Canceling, losing the dialog response or lacking interactive UI pauses the
same run. Resume it from a session with interactive input to answer; each
activation asks at most once per decision and reuses the original charge.
A saved choice is not asked again. Stale evidence blocks dispatch, and an
unresolved model dispatch is reconciled, not sent again via another route.
Existing v1 and v2 runs keep their original route checks and escalation behavior.

At most eight decision calls and three read-only lens repeats are reserved
per issue. A malformed or interrupted proposal spends its reservation and
cannot start another call for that decision. Recover the exact original
required lens result when independently attributable. A repeat requires
complete native settlement, verified read-only activity and genuinely
unusable output, plus the same live candidate, policy and access. A settled
substantive hold is not a missing receipt. Only the affected lens repeats,
once per incident; verified peers and unresolved findings are preserved.

Status uses the same recorded evidence and does not run decisions. Offline
fixtures cover coordinator dispatch and escalation through the runner entry
point; they do not establish that a live host ran the scenarios. The native
history requirements for read-only lens recovery are unchanged.
