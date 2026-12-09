# Private Plan Critique handoff v2

Fresh Factory runs using inline private Plan Critique pin this contract before
dispatch. Status, resume and successor reconstruction use the recorded pin.
Existing v1 and non-inline runs keep their original contracts.

The controller verifies the reserved attempt and full private draft before and
after dispatch. The Review worker checks the inline handoff against the exact
draft and returns a matching handoff fingerprint. It does not open a journal.
Only the exact `handoff-unusable` reply reports a packet rejection before
evaluation. It does not grant permission to retry or publish the plan.

The controller diagnoses the failure using the exact native reviewer and
spawning call, observed settlement, matching terminal reply, and any verified
Review invocation. It compares the native skill event's source path and full
content against the pinned bundled Review owner; a name or a tool's output alone
is not provenance. Cancellation, permission activity, mismatched or incomplete
evidence and unexpected activity keep the run held. Only fixed controller
diagnostics are displayed, not event payloads, skill content, private plans or
paths.

Even matching event pages do not attest complete history. Ephemeral events can
be pruned; a persisted snapshot covers durable events only. A v2 handoff
failure never produces a retry receipt, including on resume. If the initial
dispatch outcome is unknown, reconcile only the original attempt; never replay
it. A normally completed critique still follows the usual acceptance or
feedback loop.
