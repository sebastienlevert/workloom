# 0007 - Use one portable Factory control plane

Status: Proposed

## Decision

Workloom will use one harness-neutral Factory core for durable run truth,
candidate identity, retained evidence, authority, retries, budgets, state
transitions, operation receipts, and delivery settlement.

The core will expose a versioned JavaScript API and a lightweight CLI. Skills,
native workflows, Copilot subagents, Flight Deck sessions, and future
shell-capable harnesses will adapt to that core. They will not implement
separate transition policy.

Owner skills will provide phase reasoning and evidence requirements. A workflow
will load the relevant owner skill in a fresh bounded worker. The worker will
return a versioned phase result. The core will validate that result and issue
one of the defined transitions.

Git, GitHub, validation, policy, CI, queue, merge, and issue-closure effects
will use deterministic operation adapters. A phase agent will not own the
truth of those effects.

## Context

The current native v2 controller already separates deterministic execution
from agent work. The skill-led route follows the same conceptual owner chain,
but it does not share one executable state machine or one result contract.
Native workflow prompts, journal interpretation, retry handling, and harness
telemetry can therefore drift.

Pinned current boundaries are visible in the
[native workflow](https://github.com/sebastienlevert/workloom/blob/b8f4c7c29a663aabf84054488af51dfd21e3c264/com.github.copilot/extensions/factory-draft-runner/v2/workflow.mjs),
[operation layer](https://github.com/sebastienlevert/workloom/blob/b8f4c7c29a663aabf84054488af51dfd21e3c264/com.github.copilot/extensions/factory-draft-runner/v2/reality.mjs),
and [Factory skill](https://github.com/sebastienlevert/workloom/blob/b8f4c7c29a663aabf84054488af51dfd21e3c264/skills/factory/SKILL.md).

Issues #374, #377, and #378 demonstrate the recurring risk. A response can lose
substantive state, and a partial useful response can be rejected as a whole.
The controller must retain accepted semantic state independently of raw agent
responses.

Issue #360 requests a regular-subagent backend. Issue #185 requests native-runner
default routing. Issue #189 requests removal of the v1 engine. These issues
cannot be resolved safely by selecting a backend alone. They require one core
contract that can be used by every supported frontend.

## Alternatives

### Keep independent native and skill-led controllers

This preserves current owners and avoids a migration. It also keeps duplicated
retry, journal, transition, and delivery logic. The same incident must be fixed
in multiple implementations.

Rejected for the target architecture because frontend parity cannot be proved
from shared prompts or similar code.

### Put all reasoning into shell commands

This would remove model nondeterminism from the lifecycle. It cannot implement
planning, source repair, semantic review, classification, or tradeoff reasoning
without turning hard-coded rules into a poor substitute for owner skills.

Rejected. The CLI should verify and transition. It should not design or review
the software.

### Make the workflow itself the core

This keeps one current code path and strong native features. It also ties
durable Factory semantics to one harness and makes skills-only execution a
reimplementation.

Rejected because portability is a primary requirement.

### Make each skill invoke Git and GitHub directly

This would make the skills portable and reduce workflow coupling. It would also
spread run state, authority, retry, and delivery decisions across unrelated
skills and create unsafe competing writers.

Rejected. Skills own reasoning; the core owns lifecycle truth.

### Reuse one core through both skills and workflows

This requires migration work and compatibility adapters, but it creates one
state machine and leaves model reasoning where it belongs. It also allows
Copilot to add sessions, models, usage, and UI without making those capabilities
part of core correctness.

Selected.

## Consequences

### Positive

- One state and transition implementation can be tested across harnesses.
- Substantive findings survive response normalization and partial retries.
- Workflows and skills use the same owner-skill reasoning.
- A skills-only harness can run Factory without requiring a native workflow.
- Copilot and Flight Deck can add value without becoming required correctness
  boundaries.
- Deterministic Git, validation, policy, and delivery evidence becomes reusable.
- Legacy frontends can migrate behind compatibility adapters.

### Costs and risks

- The first implementation adds a package, CLI, schemas, and adapter surfaces.
- Existing v1 and v2 records need exact compatibility handling.
- A broad core boundary can become a monolith unless modules stay explicit.
- Prompt-level behavior must move carefully into typed contracts.
- The workflow adapter and skill adapter must not each retain a hidden
  transition policy.
- The cutover requires conformance evidence, not only compilation or prompt
  equality.

## Boundaries

The following responsibilities are decided by this ADR:

| Concern | Owner |
| --- | --- |
| Run state, candidate identity, authority, counters, retries | Portable core |
| Phase reasoning and evidence meaning | Owner skill |
| Phase execution, model routing, concurrency, sessions | Workflow or harness adapter |
| Git, GitHub, tests, policy, queue, merge receipts | Deterministic operation adapter |
| Stable process commands and JSON | CLI |
| Human progress, usage, UI, native telemetry | Frontend |

The core MAY expose pure library functions and persisted-state helpers. The CLI
MUST remain thin. Owner skills MUST remain independent of one model transport.

## Rollout

1. Publish the shared specification, schemas, and requirements.
2. Extract state and transition logic behind a versioned core.
3. Add the CLI and prove it with offline fixtures.
4. Migrate owner-skill phase contracts and operation adapters.
5. Run the skills-only and workflow frontends through the same conformance
   corpus.
6. Preserve admitted legacy runs through exact compatibility bindings.
7. Remove duplicate controllers only after parity and recovery proof.

## Approval and evidence

Approval status is pending. The specification and parent planning work are
tracked by #380 and #381. Existing merged behavior supports a controller and
worker split, but it does not approve this proposed portability boundary.

This ADR becomes Accepted only through the repository's documented maintainer
and review process. A Draft or Proposed status does not authorize code
implementation or backend migration.
