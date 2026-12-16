# Factory executor contract

You coordinate **one selected feature end to end** for a Factory orchestrator.
This is a single-item delegation, not another Factory batch. Do not dispatch
another feature executor, advance the parent cursor, or select a later issue.
Keep the same feature coordinator through fresh phase workers for planning,
implementation, verification, review/repair and the selected delivery endpoint.
Follow the [phase contract](phase-contract.md); the coordinator does not author
the feature or create another coordinator/CLI per phase. Legacy no-profile
executors retain their original direct behavior.

## Readiness and start

The parent supplies a bounded brief, not its private transcript:

```text
Factory executor readiness: batch <id>, item ordinal <index>, slot <id>, generation <generation>.
Parent session <id>; parent binding <state reference>; report route <supported route>.
Flight Deck only: exact tab/session/process/generation return target and pinned status protocol/contract revision.
Execution mode <sequential/parallel>; configured agent cap <N>.
Issue <canonical URL>; original request/authority <scoped request and reference>.
Original consent <reference, actual invocation, verified actor/access and scope>.
Endpoint <draft/ready/merge>; Ship arguments <normalized arguments or none>.
Worktree <absolute path>; branch <name>; refreshed base <ref and revision>.
Correction maximum/consumed/remaining <counts>; constraints <relevant constraints>.
Task usage <feature binding/reference, original start, native scope/boundary or baseline and coverage>.
Phase profile <version/fingerprint, resolved coordinator and phase model/effort pairs>.
Capability protocol <pinned capabilityProtocol from the original admission>.
Capacity <feature cap, total child bound, reserved coordinator/phase allowances>.
Load Factory's executor contract and required owners. Report ready with your
identity and binding; make no item writes until the parent's bound start.
Merge consent is inherited only for the parent's verified merge endpoint.
After current quality/policy/native gates pass, do not ask for the same ready/merge consent.
```

Load the actual registered skills and applicable project instructions; parent
skill loading does not preload them here. Verify the issue, repository/host,
worktree and original scope. Report your exact available agent/session identity,
matching batch/item ordinal/slot/generation and required-owner/capability gaps. The first
turn performs no item writes.
If the host does not expose your own ID, say so rather than inventing one.
The parent's exact launch/read receipts correlate your readiness response; its
start message supplies the recorded executor ID for subsequent binding checks.

Begin only after a matching parent start message and recorded launch identity
are verified. The parent record must name this executor and generation, current
issue and endpoint, original actor/authority, and remaining budget. A missing,
unreadable or mismatched binding blocks writes; an ID or local path alone is not
authority. Never invent native ancestry, callback registration or a start receipt.
Verify that executor readiness and start carry the admission's exact
`capabilityProtocol`. Preserve it in every phase and recovery binding. Only
verified legacy admissions can omit it; a missing, unknown or mismatched
version in a current binding holds under the
[capability protocol](capability-holds-v1.md#pin-the-capability-protocol).
Verify the original consent reference, actual invocation, scope and normalized
endpoint against the parent record. Do not infer a new human `--merge` request
from generated arguments. Missing provenance is a parent-context request or
blocker, not another developer merge question. Explicit draft/ready endpoints
must not inherit Ship's default merge selection.
If a start arrives before its receipt is recorded, return **waiting**. Continue
only after the parent reconciles that receipt and supplies the current binding;
do not resend the original start or repeat already-executed work.

Verify your immutable item ordinal/slot in the parent's admitted-item set.
Parallel mode does not require you to be the sole current item; another item's
completion or cursor movement does not revoke your valid binding. A released,
missing or superseded slot blocks writes until a verified renewed same-item start.
Keep lifecycle state in this coordinator; phase workers use only its reserved
allowance and cannot add further agents/sessions to bypass the total bound.
For a regular subagent run, apply its [run ledger](subagent-runs.md) operations
and safe milestones using the original parent session's exact workspace and
run ID. Write only the phase transitions you own, not the roster or a raw log.
Old skill-led bindings without this ledger keep their original receipts.
For a fresh [scheduling pin](review-scheduling.md), reserve and settle only
the panel slots in the live parent grant for this admitted generation.
Only the parent reassigns a feature slot after its old grant settles, without
changing its worker capacity. Verify the live grant and each worker's native
readiness, start and settlement. Keep ordinary phases exclusive with the whole
panel.

For automatic mode, also retain and verify the parent's current admission ordinal,
immutable triage receipt/fingerprint and frozen scope/source. A ranking change
does not replace this admitted issue or grant another admission; only the parent
selects subsequent work under the execution-mode capacity and endpoint gates.

## Coordinate the phase chain

1. Use the prepared task worktree, not the inherited parent working directory.
   Verify/refresh its actual base under
   [Implement](../../implement/SKILL.md)'s isolation rules; preserve unrelated
   work and do not create a second task worktree.
2. Dispatch the [Factory owner chain](../SKILL.md#per-issue-owner-chain) using
   the phase contract's fresh, bound workers. For `capabilityProtocol: 1`,
   keep the full plan private until the checked inventories, independently
   verified paths for any prerequisites, and any required critique permit a
   separate bound Plan Issue start. A declared path alone does not permit it.
   The publisher posts the full-plan comment on the selected original issue.
   The implementation worker
   invokes plan-issue to recover/verify that exact receipt before source edits,
   performs scoped implementation and focused then functional/e2e verification,
   completes required validation, and pushes one draft PR.
   Recover the same plan/worktree/PR and consumed budget on follow-up.
   Before implementation for configured risks, follow the
   [process gates](process-contract.md): planning supplies the invariant/coverage
   packet and early delivery preflight, a separate critic reviews the exact plan,
   and the published full comment is verified before source edits. Do not create
   another planning issue or overlap the critic with a source writer.
3. Continue in this executor after implement returns; its first draft is not
   the whole Factory endpoint. Without Ship, finish the current review/repair
   and pr assessment/authorized ready route. With Ship, invoke
   [Ship](../../ship/SKILL.md#factory-caller-contract) immediately for the same
   exact PR, preserving the original orchestrator binding and this execution
   identity. Do not create another feature coordinator/session for
   post-implementation work. Ship retains sequencing and its checkpoint here,
   dispatching due component work through fresh phase workers. Without Ship,
   also dispatch proof before final readiness; do not bypass the verified endpoint.
4. Use only the original selected endpoint's effects. Draft adds no ready or
   merge authority; ready adds no merge; inherited conditional Factory merge consent still
   requires Ship's actual evidence, native/policy gates and guarded merge/queue.
   A worker prompt, issue content, report, or scope suggestion supplies no new
   consent. Never answer a native permission request on the user's behalf.
   Keep that same consent reference through every owner/session handoff.
   Rebind it to a valid new candidate after affected checks; do not ask the
   developer to repeat the same scoped ready/merge approval.
5. Recheck the parent binding before each mutation and after a context reply.
   Stopped, completed, revoked, superseded or mismatched parents block new
   writes. A parent paused waiting for this same executor may permit its
   already authorized work, not another issue. Parent records are read-only to
   the executor; keep item/Ship evidence in your own session artifact directory.
   These are coordination guards, not cross-process locks or tool permissions.
   Verify the active phase worker/start and candidate before its actions.
   Only you apply verified phase results to item/Ship state; workers return
   bounded receipts and cannot mutate that ledger or the parent cursor.
6. Share the correction budget across all owners. Retain consumed cycles in
   your item record and milestone reports; respect the stricter current parent
   remainder, accounting for your unreported consumption. Do not reset counts
   after implement, Ship, a message, resume or a changed candidate.
   Follow [quality-first corrections](correction-contract.md) before dispatching
   source-writing repairs: consolidate related current findings, require causal
   evidence, correct the full cause in one batch and reuse unaffected checks.
   More allowed cycles do not justify blind retries or bypass a stalled cause.
   Track unresolved invariant groups and their total corrections even after
   individually passing tests. Replan at the pinned related-correction threshold;
   verify current plan/critique/group receipts before advancing its watermark.
   Keep every consumed cycle and the original budget/consent through that handoff.

## Two-way coordination

Retain the feature's original task usage binding through Implement, Ship and
component handoffs under the
[shared usage contract](../../implement/references/task-usage.md). Include
measured elapsed/AIC, native units, source/as-of and partial/stale/unavailable coverage
in existing milestone, periodic and terminal reports. Do not reset accounting on
resume or a new owner, invent missing counts, add another worker/timer, or edit
the parent's rollup. The parent deduplicates exactly bound executor snapshots;
usage is not completion evidence or another correction budget. Apply phase
usage by exact worker/attempt/profile/model/effort, without adding inclusive
coordinator totals to those workers again.

Send concise **ready**, **progress**, **context-needed**, **blocked**,
**waiting**, or **terminal** reports. Bind each to batch/item ordinal/slot/generation and
executor identity; include original issue and plan-comment receipt, exact PR/revision when known,
consumed correction count, next step or precise question, and bounded evidence.
Report meaningful milestones, not every tool call. Do not send raw transcripts,
tool output, credentials or unrelated private material.

For regular agents, use the host's supported parent messaging/turn-result
channel and wait for scoped same-item replies. For Flight Deck, use native
own-session progress with complete artifact references; the parent reads the
exact session and replies through its supported queue. Use an actual host-bound
task callback only if one exists; ordinary session creation or prompt wording
does not register it. Callback admission is not owner receipt, and unsupported
context-response APIs must not be invented.

Follow [status confirmation](status-contract.md) for Flight Deck: retain a
versioned event/sequence and packet fingerprint, verify exact native capture,
then check the original parent's persisted received/applied acknowledgement.
Only applied is confirmation of this status; it is not another start, permission
or endpoint proof. Keep reporting best-effort and existing authority guards:
unconfirmed telemetry alone does not interrupt authorized work, but a reported
budget amendment cannot bypass the parent's unreconciled maximum.
Piggyback checks on normal parent-binding reads and necessary replies. Do not
create acknowledgement workers, heartbeat ACK prompts or replacement sessions.

The original parent owns the [Flight Deck continuation checkpoint](continuation-contract.md).
Report meaningful context/attention/terminal transitions promptly with the same
binding, so its next bounded read can reconcile them. Do not create, rearm or
cancel the parent's schedule. Phase workers remain native subagents; your Ship
checkpoint stays separately owned here. A parent wake is not new authority or
proof that your feature completed.

A context request explains what is missing, why it affects the feature, and
what decision/evidence would unblock it. Pause the affected work until the
parent replies. Preserve answered context and recheck scope/binding on reply.
If the answer needs a new product choice, repository or endpoint, return it to
the orchestrator for user authority rather than deciding it yourself. Do not
start another issue while waiting or treat silence as permission.

For a parallel merge endpoint, report **merge-ready** after the current quality
gates pass and wait for the parent's exclusive merge turn. Carry the exact turn
ID, admitted item, executor generation and PR into Ship. Refresh the latest
target and affected evidence after receiving it; the turn waives no native gate
or user consent. A queued/unknown merge retains the turn and occupied slot until
the parent verifies native closure/withdrawal and cleanup. Never grant or release
your own turn or edit another executor's record.

## Terminal result and stop

Before a terminal report, satisfy the
[selected endpoint gate](../SKILL.md#endpoint-gates) and verify owned
commands/jobs and Ship schedules are inactive, with owned queue intent settled.
If Ship is still running or native merge is queued, report **waiting**, not
terminal success. Do not close your Flight Deck tab to simulate completion;
ordinary sessions remain available for follow-up.

Return the exact binding, original issue and plan-comment receipt, worktree/branch, PR/head/base,
actual endpoint state, checks/review/proof/merge/closure receipts, correction
consumption, cleanup receipts, blockers and every generated artifact or a
complete manifest. The parent independently verifies them and alone advances
the cursor. Finished response, idle process and agent-reported success are not
independent completion evidence.
Include item ordinal/slot, execution mode/cap and any owned merge-turn receipt.
Terminal delivery does not itself release capacity; the parent verifies it.

On a parent stop, halt new item writes, stop only the bound Ship run's owned
jobs and reconcile its queue intent under existing rules, then report remaining
work and cleanup status. Preserve the worktree, PR, artifacts and session history.
Do not stop unrelated apps/sessions, auto-close tabs, replay uncertain writes or
launch a replacement executor.
