# Confirm Flight Deck status return

Use this protocol for Workloom Factory feature coordinators actually using
Flight Deck. Regular subagents and native phase workers retain their normal
completion/messaging route; no acknowledgement agent, extra watcher or approval
prompt is added. Pin this protocol/contract revision in the new run's record;
the helper's status binding is only the exact identity projection listed below.
Legacy runs do not infer confirmation from an idle process or an old report.

## Three different receipts

- **Captured:** the exact native report is read back with matching child
  tab/session/process/generation, event ID, packet fingerprint and current state.
- **Received:** the original parent recorded that status but still needs to
  reconcile a candidate, budget or consumed-count difference.
- **Applied:** the original parent independently reconciled its own ledger,
  persisted/read back the acknowledgement and the child can match that record.

None is native permission, approval, a new start, task completion or endpoint
proof. Only the parent's existing endpoint/cleanup gates release capacity.
Reporting remains best-effort: unavailable telemetry alone does not interrupt
already-authorized work. Existing readiness, changed-authority, inactive-parent
and terminal-handoff guards still apply; a status cannot repair missing authority.

## Bind the return route before start

Retain distinct original-parent identity/generation, batch/item/slot, executor
generation and exact native `tabId`, `sessionId`, `processInstanceId` and
`ownerGeneration`. The create/read receipt supplies actual identities; a prompt
cannot create ancestry or a callback registration.

Use the current Flight Deck plugin's advertised schemas. Its explicit reporter
uses `sessionId` and nested `report`; `get_session_status` reads by `tabId` and
may return an `items` envelope. Do not substitute one ID for the other. At the
readiness handshake, verify the child's report/readback route before the parent's
bound start. If the host cannot expose the identity or deliver the report, retain
the starting slot and name the capability gap, without a replacement session,
silent backend switch, private-store scrape, permission answer or restart.

## Send and capture a meaningful status

Keep one bounded status packet in the child's own task artifacts. Its version,
event ID and monotonic sequence bind the original parent/item and native child,
phase/kind, recorded maximum/consumption, known PR/head pair and concise summary.
Use [status-confirmation.mjs](../scripts/status-confirmation.mjs) to normalize it
and prepare its fingerprint/short report summary.

Call the actual reporter with the exact child `sessionId`, the prepared summary
and nested `report.operationId` equal to the status ID. Use native taskState
`working` for ready/progress, `blocked` for context-needed/blocked, and `completed`
only for the selected terminal handoff with complete artifacts/manifest. Include
the packet as an authorized generated artifact, not a private CLI store or raw
transcript. Pass root-message fences only when genuinely exposed.

Read back the latest exact child status/report, not only a possibly evicted
history page. Verify identity, event/summary and stale/mismatch flags. A transport
success or report admission alone is not confirmation. Preserve unknown capture
with its original ID and reconcile through supported bounded reads; never
automatically replay an uncertain report or create a new ID to hide it.
Ordinary future changed statuses retain monotonic sequence/history.

## Original-parent acknowledgement

On a [runtime notice](runtime-signals.md), or a verified legacy checkpoint,
the original parent verifies capture and
the original start/authority. Independently verify PR ownership/revision and any
actual owner budget amendment before changing its ledger. Never accept a larger
maximum just because the child reported one. Preserve monotonic consumption.

Supply the helper with the status, native observation and a parent item view:
matching `binding`, `revision`, `maximum`, `consumed`, `prNumber`, `head` and optional
`statusAck`. Binding contains `batchId`, `parentSessionId`, `parentGeneration`,
`itemOrdinal`, `slotId`, `executorGeneration`, `tabId`, `sessionId`,
`processInstanceId` and `ownerGeneration`. Missing candidate uses paired nulls.

`pending-capture` is not an acknowledgement. `reconcile` returns **received**
with precise missing fields; it changes no budget or candidate. `acknowledge`
returns **applied** only against the already-reconciled parent values.
The helper proposes `parentUpdate` for this per-item status subrecord; only the
actual original parent may merge it into the existing ledger. Do not replace
the batch record, discard authority/cursors or overwrite other items with a
projected status view. Read back its revision/acknowledgement before saying the
status is confirmed.
Reject stale, foreign, conflicting and incomplete data; reuse equivalent receipts.
These are metadata checks, not independent observation or caller authentication.

Piggyback the acknowledgement on the child's existing parent-binding reads,
readiness/start or necessary context/continuation reply. Use native queue receipts
when a reply is needed; admission is not execution. A queued prompt alone cannot
authenticate the parent or supply approval. Do not send an ACK prompt for every
heartbeat, start another worker, duplicate Ship watching or rerun unchanged work.
Expose received-but-unapplied updates and their responsible owner visibly.

The child calls `confirm` with the exact packet and read-back parent record.
Only `confirmed` means this status was applied. `waiting`/`ignore` never becomes
implicit approval. A confirmation cannot change the original issue, endpoint,
budget authority, start, model profile or cleanup requirements.

```text
node <toolkit>\skills\factory\scripts\status-confirmation.mjs prepare <status.json>
node <toolkit>\skills\factory\scripts\status-confirmation.mjs acknowledge <input.json>
node <toolkit>\skills\factory\scripts\status-confirmation.mjs confirm <input.json>
```

The CLI reads bounded metadata and executes no network calls or ledger writes.
Its fixtures establish the protocol/decision contract, not live SDK delivery.
Unavailable old-session adapters remain real host capability gaps; this skill
cannot migrate them, resume a stopped parent or promise that reporting is fixed
merely because a plugin was reinstalled.
