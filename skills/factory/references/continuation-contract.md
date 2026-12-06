# Flight Deck parent continuation

This is the compatibility contract for verified existing checkpoint-bound
batches. New Flight Deck batches use [runtime signals](runtime-signals.md) and
must not create this checkpoint as a fallback or run both.

Use this contract only when this Factory run actually selects Flight Deck.
Regular subagents use native completion notifications, known-ID reads and scoped
messaging; they create no Factory checkpoint. Plugin installation or an enabled
desktop elsewhere is not evidence that this run uses Flight Deck.

An actual Flight Deck Factory start authorizes **one parent-owned native
checkpoint per batch** while admitted children need reconciliation. It runs in
the original parent conversation, not a feature coordinator or another CLI.
It is not a recurring backlog factory, a per-child watcher, a reporting timer,
or a duplicate of a coordinator's Ship checkpoint. Editing this contract,
dry-run and status requests create no schedules.

## Arm before launch

1. Verify Flight Deck is explicitly selected or in use through a current native
   session/workspace binding for this run. Freeze that backend. Otherwise use
   regular subagents. A selected backend that becomes unavailable remains a
   hold; never replace its children through another backend.
2. Verify the parent's host exposes native scheduled-prompt create, list/readback
   and stop, and can wake this same conversation while it is idle. In Copilot,
   use the actual `manage_schedule` tool; other hosts need advertised equivalents.
   Missing capability pauses unattended admission **before child launch**.
   Native progress reads or a prompt mentioning callbacks do not provide a wake.
3. Save the batch's original parent ID/generation, unique checkpoint ID, state
   reference and pinned `continuation.flightDeck` policy from config.json.
   The defaults select a two-minute interval, at most 240 checks and an absolute
   eight-hour lifetime. These are reconciliation limits, not correction cycles.
   Existing records retain their limits, consumption and expiry after config edits.
4. Use the read-only [helper](../scripts/continuation.mjs) to prepare the record
   and short prompt. Inspect existing native schedules in this parent and recover
   the exact batch/checkpoint marker before creating anything. Persist creation
   intent first. Create one recurring interval prompt using supported arguments,
   then retain and read back its actual ID, target, interval and complete prompt.
   Bind that known receipt in the saved record before launching a child.
   Unknown creation is not permission for a second attempt or schedule.

The helper's CLI accepts bounded session-local JSON:

```text
node <toolkit>\skills\factory\scripts\continuation.mjs route <selection.json>
node <toolkit>\skills\factory\scripts\continuation.mjs prepare <input.json> [config.json]
node <toolkit>\skills\factory\scripts\continuation.mjs bind <input.json>
node <toolkit>\skills\factory\scripts\continuation.mjs begin <input.json>
node <toolkit>\skills\factory\scripts\continuation.mjs settle <input.json>
```

`route` accepts `flightDeckRequested`, verified `flightDeckInUse` and optional
`boundBackend`. Availability alone does not choose the backend.
`prepare` requires `backend`, verified `schedulerAvailable`, `binding`,
`stateReference` and `now`; it refuses an existing `state`. Binding contains
`batchId`, `parentSessionId`, `parentGeneration` and `checkpointId`.
`bind` requires the prepared `state`, matching `binding` and verified `scheduleId`.
`begin` requires that saved `state`, matching `binding`, unique parent-allocated
`passId`, current `now`, `parentState`, reconciled `occupiedSlots`, and native
`schedule: {id, status}`. `settle` uses the same state/binding/pass, `scheduleId`,
`now`, parent state and occupied count after the bounded pass.

Outputs select arm/bound/reconcile/wait/ignore/stop/blocked decisions; they do not
execute a tool, independently verify observations, grant permission or advance
a cursor. Persist the complete returned state before the next affected action.
The pass ID is a local ownership fence, not a fabricated native notification ID.

## One bounded reconciliation pass

1. Read the original batch and continuation records before child or GitHub work.
   Verify this is the original parent, not a worker, and the scheduled prompt's
   exact batch/checkpoint/generation and native schedule match the saved receipt.
   Reject stale/foreign/early/duplicate passes. No catch-up replay. A running or
   interrupted pass remains owned until its exact jobs/results are reconciled;
   another prompt cannot clear it because enough time elapsed.
2. Allocate a pass ID, call `begin`, and persist its consumed count and active
   ownership **before native child reads**. Stop/blocked/ignore never starts child
   work. Count attempted checks even when observations are incomplete.
3. Read only admitted Flight Deck children by saved session ID, app/process/
   generation fences and launch/start receipts. Persist their last-applied report
   IDs and monotonic usage/correction watermarks. Discard stale or foreign reports;
   partial/evicted progress is unavailable, not a completed job. Idle/readiness
   turns do not satisfy a started feature's selected endpoint.
   Use the [status return protocol](status-contract.md) to read back the exact
   native tab/report and correlate its event/sequence/fingerprint. Captured status
   is not yet parent application; unavailable or mismatched capture stays pending.
4. Reconcile progress, context-needed, permission attention, failure and terminal
   signals. Queue one scoped same-child reply only when existing authority permits
   it, retaining its native receipt. Unknown delivery is not replayed. Ask the user
   for genuinely missing decisions; never answer permissions, inject terminal
   input or use active steering without explicit intent. Do not resend a queued
   start merely because the child is idle.
5. Verify each reported terminal result through Factory's actual endpoint and
   owned-cleanup gates. Keep waiting/unknown slots occupied. Only this original
   parent may apply a verified result once, release capacity, advance the completed
   prefix, grant a merge turn and admit eligible next work within the original
   finite batch scope. Child Ship/component ticks do none of those actions.
   Reconcile the parent-owned candidate/budget and persist/read back its status
   acknowledgement before confirming application. Received-but-unapplied updates
   name the missing fields/owner, not generic silence. Reuse acknowledgements
   without another prompt; piggyback only a necessary bound reply.
6. Report meaningful changes, not every quiet check. Settle this exact pass after
   its owned bounded work finishes, preserving consumed counts and scheduling the
   next eligible check from settlement, not replaying missed periods.

Do not repeat every child's review/proof/CI pipeline here. Native phase subagents
still return to their feature coordinator by completion notifications; the
parent checkpoint observes only feature coordinators. At most one Factory
checkpoint exists for the batch, independent of feature concurrency.

## Stop and recover

On parent stop/completion, no occupied children, a stable human-only blocker,
expiry or check exhaustion, stop only the recorded native checkpoint and verify
its absence/cancellation receipt. Preserve child identity, active-pass/queue
uncertainty, worktrees, original consent, correction budgets and occupied slots.
Pending technical waits use parent state `waiting`; stable holds use `blocked`
or `paused` and do not acquire endless wakeups.

The host may queue recurring prompts; Workloom's pass/eligibility guards are not
proof of host coalescing. The absolute expiry is checked on wake, not an invented
native TTL. Do not claim automatic cancellation while the parent is exited.
Resume reconciles the original parent/backend, exact native schedule and any
unfinished pass first. A missing record, partial saved limits, changed process,
unknown create/cancel or unverified parent prevents replacement/replay.
No helper invocation or config edit resets the finite allowance. A renewed
expired allowance requires explicit owner intent and verified retirement of the
old checkpoint, while retaining feature/correction/admission state.

If no supported continuation can be armed or recovered, return an honest paused
batch and exact blocker, not unattended progress or a sleeping connected parent.
This is periodic reconciliation, **not real-time completion delivery**. Its
contract/CLI tests do not establish live host/model adherence.
