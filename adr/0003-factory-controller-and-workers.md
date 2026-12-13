# 0003 — Separate Factory’s controller from its workers

Status: Recovered — architectural approval unverified

## Implemented choice and scope

The native v2 [workflow](https://github.com/sebastienlevert/workloom/blob/1379e8c2da44efd3940cfc78b2716c142b1148f5/com.github.copilot/extensions/factory-draft-runner/v2/workflow.mjs)
and [reality layer](https://github.com/sebastienlevert/workloom/blob/1379e8c2da44efd3940cfc78b2716c142b1148f5/com.github.copilot/extensions/factory-draft-runner/v2/reality.mjs)
own Git/GitHub truth, receipts and delivery writes. Workers perform scoped
planning, building and review. One normalized Factory intake selects a
supported execution owner before admission; it does not make the two engines
interchangeable after admission. See [Factory execution](../specs/factory-execution.md).

## Documented rationale and alternatives

[PR #171](https://github.com/sebastienlevert/workloom/pull/171) describes the
original choice: bounded recovery and deterministic effects, with concise
worker roles that need not manipulate controller tokens or internal logs.
It documents keeping v1 beside v2 rather than replacing it at introduction.
[Issue #235](https://github.com/sebastienlevert/workloom/issues/235) later
explains why a shared primary command replaced separate backend-facing
entry paths; it retains execution owners and compatibility inputs.
No record of every backend design considered was identified.

## Consequences

Review can cite exact-revision evidence without worker reports becoming
authority. The controller must reject or recheck stale bindings and might
hold when a native effect cannot be verified. The original opt-in routing
described in PR #171 is historical; [PR #261](https://github.com/sebastienlevert/workloom/pull/261)
and the current spec describe the supported fresh-start route.

## Approval evidence

The merged changes and contract document the implemented split. Independent
architectural approval was not established by the evidence inspected.
