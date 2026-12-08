# Bounded Factory review scheduling v1

The [review panel contract](review-panel.md) owns policy, individual receipts,
consolidation and the exact-candidate COMMENT. This contract changes only
dispatch and joins for a new run with a scheduling pin. Legacy runs keep their
original serial dispatch and instruction digests.

## Reserve at kickoff

`--review-lens-concurrency N` accepts integers 1–6 on a new start; default 3,
with 1 selecting serial. Forward the choice to runner `start` as
`reviewLensConcurrency`. The value is a per-panel ceiling, not a feature cap.
Pin version, requested width, backend and verified aggregate ceiling against
the original kickoff. Report the requested and effective widths, aggregate
ceiling and any fallback. Neither the request nor a child report proves
native capacity.

The runner requests no higher native worker ceiling than its original single
or batch admission: one worker on single/sequential starts, and the existing
explicit worker ceiling on parallel batches. It intersects that bound with
`getRunDetail(runId).approved.maxConcurrentSubagents` before opening parallel
work and accounts for ordinary phases in the same allocator. A total allowance
(`maxTotalSubagents`) is not evidence of simultaneous capacity. If only serial
capacity can be established, use one worker. If native ownership cannot be
established, hold.

On the model-coordinated route, verify the host's actual nested worker
capabilities and available total capacity before reserving slots. The parent
retains coordinator headroom and assigns disjoint named worker slots to the
reusable feature slots. Each needs at least one worker slot; only spare verified
capacity may add more. This does not increase `--max-agents`, or an existing
host or run limit. A Flight Deck coordinator uses its verified native nested
route; do not create additional desktop sessions for lenses. Missing wider
capacity keeps a proven serial route serial. Unknown ownership is a hold,
not a reason to switch backend.

Compute the grants with `review-panel.mjs grants <input.json>` using the
`allocation` object below. `id` is the parent batch ID, and `slots` lists
every named feature slot in allocation order, including empty slots.
Persist the allocation, returned fingerprint and worker-slot map before
launch. The allocation and per-slot caps stay fixed on resume and refill.

The parent binds each admitted item to its slot and exact generation in the
existing admission record. The first generation on a slot has no `prior`.
Before assigning that slot to the next generation, verify terminal observation
and cleanup for the exact prior grant, including its coordinator, workers
and pending effects. Persist the new grant once. A live, unknown, or
unverified prior grant keeps the slot occupied; do not skip a generation,
replace an uncertain start, or use another slot's settlement. Other slots
remain independent.

## Reserve, start and settle

The model coordinator uses `review-panel.mjs schedule <input.json>` with the
usual `panel` and `candidate`, this structured `attempt`, and the settlement
`ledger` (empty before the first reservation):

```json
{
  "attempt": {
    "id": "coordinator:review-1",
    "allocation": {
      "id": "factory-batch",
      "pin": { "version": 1, "requested": 3, "aggregateLimit": 4, "backend": "subagent" },
      "slots": ["feature-1"],
      "coordinatorSlots": 1
    },
    "grant": {
      "allocationFingerprint": "<fingerprint returned by grants>",
      "slot": "feature-1",
      "generation": 1
    }
  },
  "ledger": []
}
```

For later generations, `grant.prior` carries the same `allocationFingerprint`
and `slot`, the immediately preceding `generation`, `status: "settled"` and
the exact terminal observation reference `source`. The coordinator checks
the live parent record, not just a matching fingerprint: the CLI checks
structure and cannot observe native ownership or make an old grant current.
Persist the structured attempt before reserving lenses. Use the unique phase
attempt ID and the original parent allocation and grant. The lens binding
includes both; an old generation's receipts cannot count after refill.
Do not substitute a legacy string or edit a bound attempt. Persist each proposed
reservation with its `subject.binding`, named `slot` and
`status: "reserved"` before requesting that exact worker's readiness.
Reserve only the returned slots, recheck the allocation, candidate and pinned
review model/effort, and send each admitted lens its own bound start without
waiting for its peer to finish. Use the individual lens handoff without peer
verdicts. The coordinator alone advances its private ledger. Record the native
`agentId`, `readyId` and `startId` with `status: "started"`; use
`status: "settled"` with exact terminal observation `source` only after native
cleanup. A confirmed no-start gap uses `status: "not-started"` and `source`,
without worker or slot IDs. Unknown or interrupted attempt ownership remains
occupied. An ordinary worker and a panel cannot overlap for the same item.

The runner follows the same boundary through per-lens immutable intent and
result keys and exact native call identities. A reject, missing reply or
cancelled workflow does not prove a worker settled. Reconcile the original
dispatch; never rerun it to obtain a replacement receipt. Account for every
started worker, preserve verified peer evidence, and do not release the
feature while a lens is unresolved. A settled missing required receipt blocks
publication; a settled or positively never-started advisory gap is labeled.
Selective recovery remains a separate owner.

Re-run `schedule` on the verified ledger as evidence changes. It checks
structure, not native truth or authority. Both `consolidate` and `published`
require the original structured attempt, its eligible ledger and top-level
`receipts`.
Consolidate in policy order. Reserve one Post on the exact head/base and body
hash after settlement, recheck the live target, and reconcile any unknown
COMMENT read-only. Distinguish actionable findings from missing evidence.
Apply the same rules on every validated corrected head. Repair, proof and
delivery do not bypass the join.

Report each lens and exact native call once, with availability and usage.
Do not add overlapping lens durations to obtain panel wall time or substitute
zero for missing metering.

The [agentic runner](agentic-coordination-v1.md#selective-lens-recovery) uses
these same native permits for recovery. Settle the original lanes before
considering a retry; do not free an unknown permit. An exhausted or
unattested history cannot authorize a replacement lane.
