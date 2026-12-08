# Agentic runner coordination v1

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
determines which old findings still apply; retain the old evidence and record
when a finding is no longer reported before moving to proof. The coordinator
cannot override convergence limits, change a candidate, or route around a gate.

The workflow-local coordinator declaration has no tools. This declaration
alone does not prove effective route isolation. The adapter must independently
verify isolation on the exact route before making a decision call. If the
host cannot supply that observation, stop at the fork without a model call
or a silent deterministic fallback. Live authorization, policy, issue, plan
and candidate evidence is checked again before acting on a verified proposal.
Free-text explanations cannot authorize new actions.

At most eight decision calls and three read-only lens repeats are reserved
per issue. A malformed or interrupted proposal spends its reservation and
cannot start another call for that decision. Recover the exact original
required lens result when independently attributable. A repeat requires
complete native settlement, verified read-only activity and genuinely
unusable output, plus the same live candidate, policy and access. A settled
substantive hold is not a missing receipt. Only the affected lens repeats,
once per incident; verified peers and unresolved findings are preserved.

Status uses the same recorded evidence and does not run decisions. The current
CLI's declaration and ordinary workflow/event APIs do not by themselves
verify route isolation or complete read-only history. Offline fixtures exercise
positive and unavailable observations through the registered workflow; they
do not establish those native capabilities for a live run.
