# Portable Factory control plane

Status: Draft
Parent epic: [#380](https://github.com/sebastienlevert/workloom/issues/380)
Planning issue: [#381](https://github.com/sebastienlevert/workloom/issues/381)
Source revision: `b8f4c7c29a663aabf84054488af51dfd21e3c264`

This document is a proposed target architecture and migration plan. It does not
describe a shipped CLI or make the proposal an accepted or implemented
contract. Existing Factory specifications continue to describe observed
behavior until the migration lands and those documents are updated.

The key words MUST, MUST NOT, SHOULD, SHOULD NOT, and MAY are used as defined by
BCP 14, RFC 2119, and RFC 8174.

## Problem and outcome

Factory must deliver the same issue-to-PR lifecycle through skills-only
experiences, workflow experiences, and harness-native experiences such as GitHub
Copilot CLI and Flight Deck. Today, the native workflow and the skill-led route
share concepts and repository helpers, but they do not share one executable
control plane. A frontend can reproduce admission, retry, journal, progress, or
delivery rules even when the intended behavior is the same.

This duplication creates four risks:

1. A response-shape problem can become a different product outcome in different
   frontends.
2. A valid partial result can be lost when one model response is rejected as a
   whole.
3. A model worker can accidentally receive controller responsibility through
   a copied or oversized phase prompt.
4. Recovery behavior can drift because run state, retry eligibility, and native
   receipts are interpreted by more than one owner.

The target outcome is one portable Factory core. The core owns durable truth,
state transitions, evidence, authority, and deterministic effects. Owner skills
own phase reasoning. Frontends own transport, scheduling, model selection,
sessions, progress, and optional native value.

The current boundaries are visible in the pinned
[native workflow](https://github.com/sebastienlevert/workloom/blob/b8f4c7c29a663aabf84054488af51dfd21e3c264/com.github.copilot/extensions/factory-draft-runner/v2/workflow.mjs),
[operation layer](https://github.com/sebastienlevert/workloom/blob/b8f4c7c29a663aabf84054488af51dfd21e3c264/com.github.copilot/extensions/factory-draft-runner/v2/reality.mjs),
and [shared intake](https://github.com/sebastienlevert/workloom/blob/b8f4c7c29a663aabf84054488af51dfd21e3c264/skills/factory/scripts/intake.mjs).

An issue delivered through a skills-only harness and the same issue delivered
through a workflow harness SHOULD reach the same valid core transition for
identical pinned inputs. Harness-specific telemetry MAY differ. Core meaning,
candidate identity, retained findings, correction counters, and terminal state
MUST NOT differ.

## Architecture in one view

```text
User request
    |
    v
+-------------------------------------------+
| Frontend adapter                          |
| - skill entry point                       |
| - native workflow command                 |
| - Copilot CLI / Flight Deck integration   |
| - CI or other shell-capable harness       |
+--------------------+----------------------+
                     |
                     | typed core command
                     v
+-------------------------------------------+
| Factory portable core                     |
| - request normalization                   |
| - admission and authority                 |
| - durable run state                       |
| - candidate and evidence binding          |
| - retained findings and dispositions      |
| - transition and retry decisions          |
| - budgets and recovery                    |
| - policy and delivery verification        |
+---------+----------------------+----------+
          |                      |
          | phase envelope       | operation request
          v                      v
+----------------------+  +----------------------------+
| Phase worker         |  | Operation adapters         |
| - loads owner skill  |  | - Git/worktree             |
| - reasons over input |  | - GitHub/gh/API            |
| - returns typed data |  | - tests and validation     |
| - has no state grant |  | - policy and receipts      |
+----------------------+  | - CI, queue, merge         |
                          +----------------------------+
          |                              |
          +--------------+---------------+
                         |
                         v
                verified core result
                         |
                         v
             ADVANCE / RETRY / REPAIR / HOLD
```

The lightweight CLI is the portable process boundary around the core:

```text
workloom-factory
    -> @workloom/factory-core
    -> operations and state adapters
```

The CLI is not a second orchestrator. Native Copilot tools, workflow code, and
skills-only coordinators SHOULD call the same core operations. They MAY add
transport and presentation. They MUST NOT copy transition policy.

## Responsibility boundaries

### Factory core

The core MUST own:

- request normalization and target verification;
- admission ownership and duplicate-run detection;
- exact issue, branch, worktree, PR, base, head, and candidate identity;
- original user authority and selected endpoint;
- durable run, batch, phase, receipt, and pending-effect state;
- accepted findings, observations, dispositions, and classification evidence;
- invariant grouping, correction budgets, and monotonic consumed counters;
- retry class, retry count, retry binding, and resume eligibility;
- policy, validation, review, publication, CI, queue, merge, and closure
  verification;
- transition decisions and terminal-state settlement.

The core MUST NOT:

- interpret an issue or design a source change;
- author an implementation, plan, review, or repair;
- infer substantive approval from a model response;
- select a different provider or backend after admission;
- use an unverified agent claim as Git, GitHub, test, or policy truth.

### Owner skills

The owner skill MUST own:

- the phase's reasoning procedure;
- required evidence and evidence limits;
- acceptance of phase-specific inputs;
- substantive result fields;
- safe phase-local checks;
- phase-specific uncertainty and hold guidance.

Examples:

| Phase | Owner |
| --- | --- |
| Readiness and selection | Triage |
| Private planning | Plan-issue and applicable plan contract |
| Planning and source implementation | Implement |
| Candidate review | Review and review-panel contract |
| Feedback triage | Triage |
| Source correction | Address |
| Acceptance proof | Prove |
| Draft/ready delivery | PR |
| Guarded ship and merge | Ship |

A workflow MAY supply the same owner skill to a fresh worker for every phase.
The workflow MUST NOT copy the skill's behavior into a separate permanent
prompt. It MAY pass a bounded phase envelope, candidate data, and transport
constraints.

### Phase worker

A phase worker MAY:

- read the exact candidate and evidence admitted by the core;
- load the pinned owner skill and relevant project contracts;
- reason about the requested phase;
- edit only the source worktree when the phase is source-writing;
- return one versioned phase result envelope.

A phase worker MUST NOT:

- select a new issue;
- advance the parent cursor;
- decide the retry class;
- reset a budget;
- admit another frontend;
- declare GitHub publication, merge, or issue closure without a core-verified
  receipt;
- erase or resolve a retained finding without a valid disposition.

### Workflow adapter

A workflow adapter MAY own:

- phase scheduling and concurrency;
- model and reasoning-effort selection;
- worker/session lifecycle;
- progress formatting;
- usage accounting;
- host-native notifications and wakeups;
- UI and developer-input presentation.

A workflow adapter MUST:

- reserve a phase only after the core permits it;
- bind the phase to an exact run and candidate;
- load the owner skill for reasoning;
- submit the worker result to the core;
- apply the core's `ADVANCE`, `RETRY`, `REPAIR`, `HOLD`, or
  `DECISION_REQUIRED` outcome;
- stop a phase when the core withdraws ownership or detects drift.

### Skills-only coordinator

A skills-only coordinator MAY orchestrate a complete Factory run by invoking
the CLI and owner skills directly. It MUST use the same core state format and
the same phase result contracts as a workflow. It MUST report unsupported agent,
GitHub, process, or delivery capabilities as holds. It MUST NOT silently fall
back to a different frontend.

### Optional harness capabilities

Copilot and Flight Deck MAY add:

- native subagent or session workers;
- model-family routing and effort escalation;
- live progress and elapsed/AIC reports;
- checkpoints, callbacks, and UI;
- richer native capability discovery;
- bounded parallel review panels.

These capabilities MAY be unavailable on another harness. The core MUST treat
missing optional telemetry as unavailable, not zero. Optional capabilities MUST
NOT change whether a candidate is current, a finding is open, a receipt is
valid, or a delivery is complete.

## Portable package boundary

The proposed package layout is:

```text
packages/factory-core/
  src/
    state/
    transitions/
    evidence/
    phases/
    operations/
    verification/
  bin/workloom-factory.mjs
  schemas/
  tests/
```

The package and binary names are proposals:

- package: `@workloom/factory-core`;
- CLI: `workloom-factory`.

Naming MUST be finalized in #381 before consumers depend on it. A package MUST
export a versioned JavaScript API and a stable CLI. Workflow code MUST import
the package or its internal core entry. It MUST NOT fork the transition code.

## CLI contract

The CLI MUST return JSON to stdout and diagnostics to stderr. A successful
machine-readable command MUST include a `schemaVersion`, `command`, and exact
`run` or `preview` identity.

The initial command groups are:

```text
workloom-factory preflight <original-request>
workloom-factory admit <preview-fingerprint>
workloom-factory status <run-or-issue>
workloom-factory reserve-phase <run> <phase> <input>
workloom-factory submit-result <run> <phase-result-file>
workloom-factory next <run>
workloom-factory resume <run-or-issue>
workloom-factory verify-candidate <run>
workloom-factory settle-delivery <run>
```

The CLI MAY expose lower-level read-only inspection commands for state, receipt,
finding, and operation records. Every mutating command MUST be exact-run bound.

The CLI MUST use stable exit classes:

| Exit | Meaning |
| --- | --- |
| 0 | The command completed and the JSON is authoritative for the command scope. |
| 2 | Input, schema, or version is invalid. |
| 3 | The current run is held; no further transition is authorized. |
| 4 | The operation is pending or uncertain and requires reconciliation. |
| 5 | A required host capability is unavailable. |
| 6 | A policy or authority gate denies the requested operation. |

Human-oriented rendering MAY be provided by a separate formatter. Core commands
MUST NOT require terminal colors, interactive prompts, Copilot-specific metadata,
or a particular shell.

## Phase result protocol

One phase envelope MUST be used across frontends:

```json
{
  "schemaVersion": 1,
  "run": {
    "id": "factory-run-id",
    "item": "factory-item-key"
  },
  "phase": "review",
  "ownerSkill": "workloom:review",
  "ownerRevision": "sha256:...",
  "attempt": {
    "id": "attempt-id",
    "generation": 1
  },
  "candidate": {
    "head": "commit-sha",
    "base": "commit-sha",
    "inputs": "sha256:...",
    "patchHash": "sha256:..."
  },
  "inputBinding": "sha256:...",
  "result": {
    "verdict": "changes_requested",
    "findings": [],
    "observations": [],
    "dispositions": [],
    "evidenceRequests": [],
    "complete": true
  },
  "artifacts": [],
  "usage": {
    "available": false
  }
}
```

The exact properties for each phase are defined by a versioned schema. The core
MUST validate the envelope before applying it.

The core MUST distinguish:

- `ACCEPTED`: all required substantive and serialization fields are valid;
- `PARTIAL`: independently valid entries are retained, but specified entries
  or fields are missing;
- `RETRYABLE`: no accepted truth is contradicted and a bounded same-binding
  retry can recover missing information;
- `REPAIR`: verified substantive findings admit a source correction;
- `DECISION_REQUIRED`: a valid tradeoff needs user input;
- `HOLD`: required evidence, authority, capability, policy, or identity is
  unavailable or contradictory.

The worker MUST NOT choose these transition labels. The worker returns a result.
The core assigns the transition after validation.

## Retained semantic state

Accepted findings and observations MUST be retained independently from the raw
response that introduced them. A conceptual finding record is:

```json
{
  "id": "16-hex-finding-id",
  "candidate": {
    "head": "commit-sha",
    "base": "commit-sha",
    "inputs": "sha256:...",
    "patchHash": "sha256:..."
  },
  "text": "P1: ...",
  "lenses": ["architecture", "engineering"],
  "state": "open",
  "attribution": "verified",
  "classification": null,
  "disposition": null
}
```

A partial response MAY add valid entries to retained state. It MUST NOT delete
or replace open entries. A retry MUST address only the unresolved IDs or fields
specified by the core. A clean retry MUST NOT erase a prior blocker unless the
applicable exact finding disposition resolves it.

The core MUST retain:

- original concern text;
- exact candidate binding;
- lens or owner attribution;
- behavioral observation and severity when valid;
- classification and classification source;
- disposition and current evidence;
- conflict or classification-conflict state;
- resolution and reopened history.

This rule applies to structured findings, malformed structured findings with
recoverable text, legacy `blockingFindings`, and partial classifier entries.

## Retry classes

Every retry MUST have a class, owner, binding, limit, and reason.

| Class | Controller action | Model action |
| --- | --- | --- |
| Serialization | Reuse the exact evidence and request only invalid or omitted fields. | Return the same meaning in valid fields. |
| Partial evidence | Retain valid IDs and request only missing IDs. | Classify or supply only requested IDs. |
| Provider failure | Retry the same bounded phase attempt. | No new reasoning scope. |
| Capacity | Reduce or page prompt evidence without changing candidate meaning. | Continue on the exact admitted evidence. |
| No-effect source recovery | Inspect exact native evidence and admit only verified no-write continuation. | Run only the permitted replacement phase when admitted. |
| Base movement | Rebind the candidate and revalidate affected evidence. | Reuse only explicitly retained reasoning. |
| Capability hold | Wait for the exact missing host capability. | No work starts or continues outside the hold. |

The core MUST prevent a retry from:

- changing endpoint or authority;
- resetting consumed correction budget;
- starting Build after a Review serialization failure;
- starting Review again after a transport failure with verified publication;
- replacing a valid partial result with a clean whole-result claim;
- widening the candidate or issue scope;
- switching frontend or backend after possible admission.

## End-to-end run

The following sequence describes one explicit single-issue merge run. Draft and
ready runs use the same sequence and stop at their selected endpoint.

### 1. Preflight

```text
frontend -> core.preflight(original request)
core     -> JSON preview
```

The core normalizes the issue, endpoint, limits, host, repository, actor, current
base, profile, policy, and selected route. It detects an existing owner and
returns `EXISTING` rather than starting a second run.

### 2. Admission

```text
frontend -> core.admit(preview fingerprint)
core     -> immutable run binding and first permitted transition
```

Admission MUST freeze:

- original authority reference;
- canonical issue and repository;
- issue acceptance hash;
- selected endpoint and execution mode;
- worktree, branch, base, and base revision;
- phase profile and skill revisions;
- correction and attempt limits;
- state schema version.

### 3. Discover and Plan

The workflow adapter reserves a Plan phase. It loads the planning owner skill
and sends a phase envelope with the exact issue, acceptance, repository inputs,
and required result contract. The worker returns a plan or a hold.

The core verifies:

- issue and acceptance binding;
- skill and schema version;
- plan completeness;
- capability and risk inventories;
- current base and policy;
- private-plan storage and optional publication authority.

Plan critique MAY run as a bounded workflow phase using the owner review or
critique contract. A failed critique returns to Plan. An accepted plan becomes
a verified receipt. The core, not the planner, authorizes Build.

### 4. Build

The core reserves one source-writing attempt for the exact plan and worktree.
The Implement owner performs the source work and focused checks.

The core observes the resulting commit, candidate patch, worktree cleanliness,
and source attempt receipt. A model report alone MUST NOT establish that a commit
exists.

### 5. Test

The deterministic Test operation runs the applicable repository checks and
binds each result to:

- candidate head and base;
- patch hash and input hash;
- command and arguments;
- timeout policy;
- Node/platform and environment fingerprint as allowed by policy;
- stdout/stderr digest and bounded diagnostic tail;
- exit code and settled-process receipt.

If a command fails after execution settles, the core MAY admit scoped repair.
If the command times out, cannot launch, or has uncertain process ownership, the
core MUST hold. It MUST NOT invent a source finding from a test-runner failure.

### 6. Review

The workflow adapter starts the Review owner on the exact candidate. The owner
skill produces findings, dispositions, evidence requests, coverage, and a
verdict.

The core:

1. checks the candidate and evidence-page binding;
2. normalizes safe serialization variation;
3. retains valid partial evidence;
4. validates lens coverage and inherited dispositions;
5. rejects clean or replacement responses that omit an open finding;
6. requests only missing IDs or fields when a bounded retry is eligible;
7. produces a repair admission or clean transition.

The workflow adapter MAY schedule a consolidated reviewer or bounded separate
lenses. That scheduling choice MUST NOT alter finding identity or retained state.

### 7. Classify and Address

If a source correction requires classification, the core selects the
outstanding findings and dispatches a read-only classification phase. It retains
every valid entry. Missing or invalid IDs are retried separately.

For admitted source findings, the Address owner receives:

- the exact candidate;
- retained findings grouped by invariant;
- accepted behavioral evidence;
- source anchors and decisive checks;
- the remaining correction budget.

The Address worker MUST NOT receive unrelated open findings as source authority.
The core verifies the correction commit and starts only affected validation and
review.

### 8. Prove

The Prove owner evaluates the current candidate against issue acceptance. The
core verifies that proof is current for the candidate and publishes or records
the exact proof receipt. Stale proof for an older head MUST NOT satisfy delivery.

### 9. Deliver

The core, through a verified operation adapter, evaluates:

- draft/ready state;
- PR and issue identity;
- actual base and head;
- required checks;
- review and proof receipts;
- branch protection and policy;
- independent approval where required;
- merge queue or direct merge capability;
- exact conditional authority.

A queue entry is a pending state, not merge completion. A model report is not
proof that a PR merged. The terminal merge transition requires the actual merge
commit, exact PR state, and issue-closure observation defined by the repository
policy.

## Transition result

After phase verification, the core returns a small machine-readable result:

```json
{
  "schemaVersion": 1,
  "runId": "factory-run-id",
  "action": "RETRY_FIELDS",
  "sameCandidate": true,
  "phase": "review",
  "retry": {
    "class": "serialization",
    "attemptsRemaining": 1,
    "fields": ["dispositions"]
  },
  "retainedFindingIds": ["c3116c6de210421a"],
  "reason": "missing required disposition"
}
```

The action set is proposed as:

```text
ADVANCE
RETRY_FIELDS
RETRY_IDS
REPAIR
DECISION_REQUIRED
WAIT
HOLD
TERMINAL
```

The frontend MAY render this result in prose, UI, or progress messages. It MUST
NOT reinterpret the action.

## State and persistence

The state store MUST provide:

- one immutable run ID and item ID;
- schema and format version;
- exact original request and authority reference;
- run, batch, slot, attempt, and generation identity;
- frontend binding and compatibility generation;
- candidate and receipt revisions;
- monotonic counters;
- retained semantic evidence;
- pending and settled operation intents;
- state transition log;
- bounded diagnostics and artifact references.

The state store SHOULD use local journal files for the first implementation if
the current journal semantics can be versioned and migrated safely. The storage
format is not required to be a database.

The state store MUST NOT contain:

- credentials or raw tokens;
- unrelated private prompts;
- unbounded transcripts;
- secrets copied from command output;
- unverified private evidence promoted to public state.

## Security and authority

The shared core MUST enforce:

- exact host and repository binding;
- correct GitHub account for the authorized target;
- no GitHub MCP fallback when the owning contract requires `gh`;
- original endpoint and consent preservation;
- no self-approval or merge-policy bypass;
- repository-relative source selectors;
- secret redaction before persistence and publication;
- no unbounded command execution;
- explicit timeouts and process ownership;
- exact worktree and branch ownership;
- no replay after an uncertain side effect;
- no silent frontend fallback.

The core MAY expose a read-only capability catalog. A declared capability MUST
NOT be treated as available until the adapter observes and verifies it.

## Compatibility

Migration MUST preserve the following:

1. Existing run identity and state interpretation.
2. Original frontend ownership and endpoint.
3. Pinned skill, model, and effort profiles.
4. In-flight worktrees, PRs, plans, and review evidence.
5. Correction and attempt counts.
6. Unknown or pending effects.
7. Historical status and receipt inspection.

An old run MAY be wrapped by a compatibility adapter. It MUST NOT be silently
recast as a new run. A fresh frontend invocation that cannot prove an existing
owner MUST hold instead of starting a second backend.

## Migration plan

| Wave | Goal | Child issues | Exit gate |
| --- | --- | --- | --- |
| P0.1 | Contract the shared architecture | [#381](https://github.com/sebastienlevert/workloom/issues/381), [#384](https://github.com/sebastienlevert/workloom/issues/384) | Requirements and phase schemas are reviewable. |
| P0.2 | Build the portable state and process boundary | [#382](https://github.com/sebastienlevert/workloom/issues/382), [#383](https://github.com/sebastienlevert/workloom/issues/383) | Core and CLI state fixtures pass without a native workflow. |
| P0.3 | Centralize transitions and retained evidence | [#385](https://github.com/sebastienlevert/workloom/issues/385), [#386](https://github.com/sebastienlevert/workloom/issues/386) | Incident and recovery scenarios pass through the same state machine. |
| P1.1 | Share operations and owner skills | [#387](https://github.com/sebastienlevert/workloom/issues/387), [#388](https://github.com/sebastienlevert/workloom/issues/388) | Existing phases use owner skills and portable operation receipts. |
| P1.2 | Run both frontends | [#389](https://github.com/sebastienlevert/workloom/issues/389), [#390](https://github.com/sebastienlevert/workloom/issues/390), [#360](https://github.com/sebastienlevert/workloom/issues/360) | Skills-only and workflow routes pass the same conformance corpus. |
| P2 | Retire duplicates and lock parity | [#391](https://github.com/sebastienlevert/workloom/issues/391), [#392](https://github.com/sebastienlevert/workloom/issues/392) | Existing-run migration, frontend parity, and removal evidence are verified. |

## Requirements

| ID | Priority | Requirement |
| --- | --- | --- |
| FP-01 | P0 | The portable core MUST expose one versioned state model for skills-only and workflow frontends. |
| FP-02 | P0 | The CLI MUST be a thin process boundary over that core and MUST NOT contain separate orchestration policy. |
| FP-03 | P0 | Every phase MUST return a versioned envelope that binds run, attempt, owner skill, candidate, and input evidence. |
| FP-04 | P0 | Owner skills MUST provide phase reasoning; workflow prompts MUST NOT copy the skill contract. |
| FP-05 | P0 | The core MUST retain substantive findings until exact attribution, disposition, or final supported resolution. |
| FP-06 | P0 | The core MUST retain independently valid partial entries and retry only missing IDs or fields. |
| FP-07 | P0 | A retry MUST preserve candidate, authority, endpoint, profile, and counters unless the transition explicitly permits revalidation. |
| FP-08 | P0 | Uncertain effects MUST remain pending and MUST NOT be replayed. |
| FP-09 | P0 | A frontend MUST apply `ADVANCE`, `RETRY`, `REPAIR`, `HOLD`, `DECISION_REQUIRED`, `WAIT`, and `TERMINAL` without reinterpretation. |
| FP-10 | P0 | A phase worker MUST NOT advance a batch, select another issue, reset a budget, or authorize delivery. |
| FP-11 | P0 | Candidate, issue, PR, branch, base, head, policy, and phase-skill bindings MUST be validated before use. |
| FP-12 | P1 | Git, GitHub, validation, policy, CI, queue, merge, and closure operations SHOULD use typed portable adapters. |
| FP-13 | P1 | The skills-only frontend MUST support the same supported lifecycle as the workflow frontend. |
| FP-14 | P1 | Copilot and Flight Deck adapters MAY add sessions, models, concurrency, progress, and usage without changing core truth. |
| FP-15 | P1 | Missing optional telemetry MUST be reported as unavailable, not zero. |
| FP-16 | P1 | A workflow MUST pin and load each phase's owner skill rather than carry a separately maintained behavioral prompt. |
| FP-17 | P1 | The portable core MUST preserve host/account isolation and redaction before persistence and publication. |
| FP-18 | P2 | Existing admitted runs MUST remain on their original binding or a verified compatibility adapter. |
| FP-19 | P2 | Duplicated controller implementations MUST be removed only after compatibility and conformance gates pass. |
| FP-20 | P2 | One conformance corpus MUST compare transition traces across supported frontends. |
| FP-21 | P2 | Live-host observations MUST remain distinct from deterministic fixture proof. |
| FP-22 | P2 | Legacy state MUST remain inspectable after runtime migration or code removal. |

## Acceptance criteria

- [ ] A skills-only frontend can reserve and complete every supported phase through
  the CLI without importing Copilot workflow APIs.
- [ ] A workflow frontend loads the same owner skills and submits the same phase
  envelopes.
- [ ] Identical pinned inputs produce the same transition trace and retained
  state across both frontends.
- [ ] A partial result retains valid entries and retries only the missing or
  invalid identifiers.
- [ ] A clean or replacement review retry cannot erase an open legacy blocker.
- [ ] An uncertain Git, GitHub, validation, queue, or merge operation stays
  pending and is reconciled rather than replayed.
- [ ] Copilot-specific model, session, progress, and usage data remains optional
  and cannot alter core state truth.
- [ ] Existing runs resume with original authority, endpoint, profile, state,
  worktree, counters, and pending effects.
- [ ] The old controller implementation is removed only after migration fixtures
  and live smoke evidence satisfy the approved cutover gate.

## Conformance scenarios

The conformance corpus SHOULD include:

| Scenario | Required equivalent outcome |
| --- | --- |
| Clean single-issue draft | Same accepted state and draft terminal receipt. |
| Review finding and one correction | Same retained finding, repair admission, corrected candidate, and review outcome. |
| Legacy blocker plus clean retry | Blocker remains open and retry fails until exact attribution or disposition. |
| Partial classifier result | Valid IDs remain; only missing IDs retry. |
| Provider failure | Same candidate and phase retry; no new review or Build. |
| Capacity failure | Paged evidence or bounded retry without changing candidate meaning. |
| Incomplete coverage | Hold with exact missing coverage; no source repair. |
| Base movement | Affected evidence invalidates; retained unaffected evidence is explicit. |
| Interrupted source write | Exact no-effect/partial/unknown paths remain distinct. |
| Validation timeout | Hold with settled-process requirement; no inferred defect. |
| Merge queue admission | WAIT state remains active until verified merge or owned withdrawal. |
| Policy denial | Same precise blocked reason without authority expansion. |
| Resume after restart | Same original owner, counters, endpoint, and pending intent. |
| Unsupported host capability | Hold before phase reservation or effect; no fallback. |

For each scenario, compare:

- run state digest;
- candidate binding;
- retained finding IDs and states;
- phase and retry sequence;
- consumed counters;
- operation intents and receipts;
- terminal action;
- public/private data boundaries.

## Non-goals

- This migration does not remove model reasoning from planning, implementation,
  review, classification, correction, or proof.
- It does not implement a daemon, a continuously refilling backlog, or a
  separate external queue.
- It does not replace GitHub policy, branch protection, required checks,
  independent approval, or owner consent.
- It does not define one universal agent transport for all harnesses.
- It does not require every optional Copilot or Flight Deck feature in every
  harness.
- It does not implement all phases as shell commands.
- It does not silently migrate an admitted run to a new frontend.
- It does not make a prompt or a planning document implementation authority.

## Open decisions

1. The exact package and binary names remain proposed.
2. The state store may remain journal files or move to a packaged local store;
   migration, integrity, and portability evidence will decide.
3. The generic agent transport required from a non-Copilot harness is not yet
   selected.
4. The minimum supported GitHub operation transport must preserve exact host and
   account behavior while remaining portable.
5. The compatibility window for native v1 records and unsupported native
   workflow selectors remains part of #391.
6. The epic must reconcile #185's native-default policy with #360's subagent
   backend proposal without silently changing existing run ownership.
7. The accepted status of ADR 0007 and any requirement narrowing must be
   recorded by project maintainers before implementation claims depend on them.

## Related work

- Parent epic: [#380](https://github.com/sebastienlevert/workloom/issues/380)
- Planning and ADR: [#381](https://github.com/sebastienlevert/workloom/issues/381)
- Core state: [#382](https://github.com/sebastienlevert/workloom/issues/382)
- CLI: [#383](https://github.com/sebastienlevert/workloom/issues/383)
- Phase contracts: [#384](https://github.com/sebastienlevert/workloom/issues/384)
- Deterministic transitions: [#385](https://github.com/sebastienlevert/workloom/issues/385)
- Retained evidence: [#386](https://github.com/sebastienlevert/workloom/issues/386)
- Owner-skill migration: [#387](https://github.com/sebastienlevert/workloom/issues/387)
- Operation adapters: [#388](https://github.com/sebastienlevert/workloom/issues/388)
- Skills-only runtime: [#389](https://github.com/sebastienlevert/workloom/issues/389)
- Copilot adapter: [#390](https://github.com/sebastienlevert/workloom/issues/390)
- Legacy cutover: [#391](https://github.com/sebastienlevert/workloom/issues/391)
- Conformance: [#392](https://github.com/sebastienlevert/workloom/issues/392)
- Reused subagent execution child: [#360](https://github.com/sebastienlevert/workloom/issues/360)
- Routing conflict: [#185](https://github.com/sebastienlevert/workloom/issues/185)
- v1 retirement: [#189](https://github.com/sebastienlevert/workloom/issues/189)
- Serialization incident: [#374](https://github.com/sebastienlevert/workloom/issues/374)
- Partial classifier incident: [#377](https://github.com/sebastienlevert/workloom/issues/377)
- Legacy blocker incident: [#378](https://github.com/sebastienlevert/workloom/issues/378)

## Verification

Planning verification for this document:

- repository spec and ADR links resolve;
- every P0-P2 issue maps to one or more requirements;
- no child issue duplicates an existing issue without an explicit reuse note;
- all normative claims distinguish implementation obligations from proposed
  architecture;
- `git diff --check` passes;
- repository documentation and marketplace validation passes.

Implementation verification belongs to #382-#392. The final migration proof
must use the shared conformance corpus and distinguish offline fixtures from
live-host observations.
