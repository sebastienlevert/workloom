# Flight Deck runtime signals and model selection

New Flight Deck batches use the Workloom `workloom_factory_events` Copilot SDK
extension tool. Discover it in the original parent and call `status` before
creating anything. If it is unavailable or launch is denied, hold admission.
Do not install, approve, reload, restart or change settings on the user's behalf
to bypass a hold. Regular subagents use native notifications. The
[legacy checkpoint](continuation-contract.md) is only for verified existing
checkpoint-bound runs; do not start it alongside the extension.

## Select the model before feature work

1. In the parent, call `resolve` to validate the bundled editable Factory
   config against the session's selectable model catalog. Pin the returned
   fingerprint and exact model/effort pairs. Do not infer entitlement from
   model names, substitute host defaults or turn on a disabled model.
2. Use native session creation with the verified saved profile. Current Flight
   Deck schemas do not accept per-launch model/effort; the first turn may run
   on the saved profile's model. In that **setup-only** turn, the new feature
   coordinator calls `configure-coordinator` with the parent's pinned
   `configFingerprint`. The joined child SDK selects the coordinator's model
   and reasoning effort and reads them back from `session.model.getCurrent`.
   Do not route any feature work in the bootstrap turn.
3. Include that SDK receipt in the bound readiness report: exact child session,
   model, effort, provider when present, and fingerprint. The parent reconciles
   it through [status readback](status-contract.md) before sending the bound
   start. The child calls `check-coordinator` again at start. A missing tool,
   mismatch, denial or unsupported model is a hold. No reconfiguration of
   existing sessions, global settings, saved profiles or model allowances.
4. Inside the coordinator, use native `task` with each phase's exact `model`
   and `reasoning_effort` from the same profile. Before its separate bound
   start, use `check-phase` with the exact returned `agentId`, `phase`,
   `configFingerprint`, and `escalate` when applicable. It compares the
   SDK's `subagent.configured` receipt with the requested pair. Pin configured
   escalation only for a justified new attempt;
   do not inherit the coordinator model when the phase override is unavailable.

## Arm, deliver and reconcile

Use `arm` in the original parent after recording exact native creation receipts
and before bound starts. Pass the batch ID, stable registration ID, parent
generation, configured endpoint, app instance and occupied child bindings.
Each child has a unique item key, tab/session/process IDs, native generation
and wall-clock `notBefore` in milliseconds from its readiness launch. A
temporary child also carries the original temporary task ID. This registration
does not create native ancestry. Use `arm` with the same registration to update
the occupied set after verified cleanup or admission; never rebind an existing
item key to a different process. Cap this route at 16 occupied slots, in
addition to existing limits, and stop after the last child settles.

The extension observes an immediate snapshot and then serial bounded reads at
`continuation.flightDeck.signalPollSeconds` (default five seconds). No model
turn runs just to check. A result, response end, attention or observation gap
queues one coalesced notice to the joined parent using SDK enqueue, not steering.
Do not infer success from an idle or ended response. No report body or child
instructions are injected into the parent prompt.

For parent-to-child start/continuation/context, use `send` with the existing
batch ID, `childKey`, unique `operationId` and a bounded scoped prompt. The
extension uses the exact native transient queue and returns receipt metadata.
Temporary tasks only accept a `requestId` and matching `response` to their
current non-permission clarification; never use ordinary prompt delivery or
answer an approval. Use `reconcile` with the same operation ID after admission
or uncertain delivery; do not replay the write. A transport receipt is not
child execution, assent or status application. The child still verifies the
original ledger/start before work.

On a queued `WORKLOOM_FACTORY_NOTICE`, call `read` using its exact batch and
notice IDs. The extension distinguishes SDK send admission, a matching consumed
message event and this root tool read. Independently reconcile each event's
exact child status, authority, result and cleanup using the existing Factory
gates. Persist the parent ledger first, then `acknowledge` exactly the event IDs
read. New observations are not cleared by an earlier acknowledgement. This
acknowledgement is not the child's [applied-status receipt](status-contract.md)
and does not release a slot or grant a merge turn.

Use `stop` for the exact owned batch at completion or explicit stop. Observe
pending sends/receipts until reconciled. Expiry and shutdown stop observation,
not children; a stopped parent is never reopened. A reload holds the old
registration; only an explicit original-scope `arm` with `resume: true` can
recover it within the original expiry, after unknown delivery is reconciled.
Do not create another registration to reset the allowance. If a gap prevents
confirmation, report it and preserve original ownership.
