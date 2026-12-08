# Workloom glossary

Use this vocabulary when developers and agents discuss Workloom's workflows.
Definitions describe documented contracts, not proof of runtime success or
permission to perform an action. Native state names and user authority stay intact.

Coverage: workflow contracts and representative skill-discovery code at
`b892dac2f2a5cb54a4305b2b14bc1eb7e04719c0`, with comment-based planning updated at
`86fa93b33859f31b9d1a8202cc9e1a327b7186cd`; automatic Factory, clarification and
executor contracts are updated through `34b537e87e2b77c45d83e0c21c6fdc46075865ef`.
This is not an inventory of every
identifier or a reconstruction of hidden business intent. The new glossary
owner is Proposed; pending feature changes are not presented as current contracts.
Execution-mode and merge-turn entries record the proposed parallel extension
tracked by issue59, not permission to launch or merge work.

## Terms

### Glossary
**Definition:** The repository-root vocabulary connecting canonical concepts, their aliases, boundaries, relationships and evidence.
**Scope:** Shared project language; not a permission or architecture-approval gate.
**Relationships:** Defines terms used by [skills](#skill), [workflows](#workflow) and their [artifacts](#artifact).
**Status:** Proposed.
**Evidence:** [Glossary work issue](https://github.com/sebastienlevert/workloom/issues/51), [current plan comment](https://github.com/sebastienlevert/workloom/issues/51#issuecomment-7434532279).

### Skill
**Definition:** A reusable, discoverable instruction entry that owns a focused task.
**Scope:** Workloom's bundled skills, not a native host command with a coincidentally similar name.
**Relationships:** Invoked by a [workflow](#workflow); may act as an [owner skill](#owner-skill).
**Code mappings:** `SKILL.md` frontmatter `name`, checked against its directory by `readSkillInventory`.
**Status:** Documented.
**Evidence:** [Catalog](https://github.com/sebastienlevert/workloom/blob/b892dac2f2a5cb54a4305b2b14bc1eb7e04719c0/README.md), [discovery validator](https://github.com/sebastienlevert/workloom/blob/b892dac2f2a5cb54a4305b2b14bc1eb7e04719c0/scripts/validate-marketplace.mjs).

### Writing profile
**Definition:** The output-specific prose convention from Workloom's bundled WRITING.md: technical clarity with IETF requirement levels, or clear conversational narrative.
**Scope:** Technical records use the technical profile; replies, papers and research use the conversational profile, even for technical subjects.
**Relationships:** Guides how a [skill](#skill) writes an [artifact](#artifact) using the project's [glossary](#glossary).
**Distinctions:** Style does not change facts, requirement force, status or authority; a clear sentence is not verified evidence or formal STE compliance.
**Status:** Proposed.
**Evidence:** [Writing-profile work issue](https://github.com/sebastienlevert/workloom/issues/61), [implementation plan](https://github.com/sebastienlevert/workloom/issues/61#issuecomment-7439627795).

### Workflow
**Definition:** A scoped sequence of owning skills that delivers a requested outcome.
**Relationships:** Invokes [skills](#skill), preserves [authority](#authority), and produces [artifacts](#artifact).
**Distinctions:** Loading one skill does not authorize the entire sequence.
**Status:** Documented.
**Evidence:** [Workflow entry point](https://github.com/sebastienlevert/workloom/blob/b892dac2f2a5cb54a4305b2b14bc1eb7e04719c0/skills/init-toolkit/assets/AGENTS.md).

### Task usage report
**Definition:** A bounded developer-facing observation of elapsed wall-clock time and measured AI Credits (AIC) for one original task, with native units/source, as-of and coverage.
**Scope:** Implementation/delivery check-ins, not unrelated prior work in a reused session.
**Relationships:** Describes a [workflow](#workflow) within its [scope](#scope), including exactly bound [feature executors](#feature-executor).
**Distinctions:** Native credits are not estimated from tokens or money; inclusive parent/child totals are not counted twice. It is not context-window occupancy, an account budget, an ETA, [authority](#authority) or completion proof.
**Status:** Proposed.
**Evidence:** [Task usage work issue](https://github.com/sebastienlevert/workloom/issues/66), [implementation plan](https://github.com/sebastienlevert/workloom/issues/66#issuecomment-7442571903).

### Factory invariant group
**Definition:** A stable causal obligation with verified producer contributions, current dispositions and a retained set of distinct correction attempts.
**Scope:** Agentic Factory runner revision 2; an exact accepted plan can anchor aliases from multiple review lenses.
**Relationships:** Binds [verification evidence](#verification-evidence) to the [plan comment](#plan-comment) and the [feature executor](#feature-executor).
**Distinctions:** A lens-local ID is a producer identifier, not proof of a common cause. An ambiguous partition leaves the existing balances unchanged and holds source repair.
**Status:** Proposed.
**Evidence:** [Issue 125's whole-path plan](https://github.com/sebastienlevert/workloom/issues/125#issuecomment-7497903244).

### Owner skill
**Definition:** The skill responsible for a particular operation and its verification; callers reuse its contract rather than copying it.
**Aliases:** Owning skill.
**Scope:** Operational responsibility, not a human assignee or permission holder.
**Relationships:** Is a [skill](#skill) invoked by a [workflow](#workflow).
**Status:** Documented.
**Evidence:** [Factory owner chain](https://github.com/sebastienlevert/workloom/blob/b892dac2f2a5cb54a4305b2b14bc1eb7e04719c0/skills/factory/SKILL.md).

### Artifact
**Definition:** A usable output such as a document, issue, PR-hosted proof or other requested deliverable.
**Relationships:** Produced by a [workflow](#workflow) within its [scope](#scope); may include [verification evidence](#verification-evidence).
**Distinctions:** A reference or completion claim alone does not verify its contents.
**Status:** Documented.
**Evidence:** [Paper delivery](https://github.com/sebastienlevert/workloom/blob/b892dac2f2a5cb54a4305b2b14bc1eb7e04719c0/skills/paper/SKILL.md), [proof delivery](https://github.com/sebastienlevert/workloom/blob/b892dac2f2a5cb54a4305b2b14bc1eb7e04719c0/skills/prove/SKILL.md).

### Scope
**Definition:** The bounded outcome, affected surfaces, constraints and non-goals of a task.
**Relationships:** Bounds an [issue](#issue) or [workflow](#workflow); is preserved separately from [authority](#authority).
**Distinctions:** Scope, severity and disposition are different judgments.
**Status:** Documented.
**Evidence:** [Issue scope](https://github.com/sebastienlevert/workloom/blob/b892dac2f2a5cb54a4305b2b14bc1eb7e04719c0/skills/new-issue/SKILL.md), [triage boundaries](https://github.com/sebastienlevert/workloom/blob/b892dac2f2a5cb54a4305b2b14bc1eb7e04719c0/skills/triage/SKILL.md).

### Authority
**Definition:** The actual user-requested and policy-permitted effects an owner may perform for the exact task.
**Relationships:** Constrains a [workflow](#workflow) within its [scope](#scope).
**Distinctions:** Skill loading, issue content, glossary definitions and successful checks do not grant permission; [approval](#approval) alone does not authorize merge.
**Status:** Documented.
**Evidence:** [Factory authority](https://github.com/sebastienlevert/workloom/blob/b892dac2f2a5cb54a4305b2b14bc1eb7e04719c0/skills/factory/SKILL.md), [Ship authority](https://github.com/sebastienlevert/workloom/blob/b892dac2f2a5cb54a4305b2b14bc1eb7e04719c0/skills/ship/SKILL.md).

### Acceptance criterion
**Definition:** An observable result that establishes whether the requested outcome has been achieved.
**Relationships:** Belongs to an [issue](#issue) or [specification](#specification); is checked by [verification evidence](#verification-evidence).
**Distinctions:** A proposed check is not a performed check or a passing result.
**Status:** Documented.
**Evidence:** [Issue acceptance](https://github.com/sebastienlevert/workloom/blob/b892dac2f2a5cb54a4305b2b14bc1eb7e04719c0/skills/new-issue/SKILL.md), [verification planning](https://github.com/sebastienlevert/workloom/blob/b892dac2f2a5cb54a4305b2b14bc1eb7e04719c0/skills/test-plan/SKILL.md).

### Issue
**Definition:** A project-native GitHub work item describing one coherent outcome, its evidence, scope and observable acceptance.
**Relationships:** Expresses [scope](#scope) and [acceptance criteria](#acceptance-criterion); a [source issue](#source-issue) carries its [plan comment](#plan-comment).
**Distinctions:** Creating an issue does not authorize implementation.
**Status:** Documented.
**Evidence:** [New issue](https://github.com/sebastienlevert/workloom/blob/b892dac2f2a5cb54a4305b2b14bc1eb7e04719c0/skills/new-issue/SKILL.md).

### Source issue
**Definition:** The existing issue whose original outcome and acceptance an implementation execution must preserve.
**Relationships:** Is an [issue](#issue), with implementation planning in its [plan comment](#plan-comment).
**Distinctions:** The issue body owns outcome/acceptance; the verified comment owns planning. The issue number alone does not satisfy the plan gate.
**Status:** Documented.
**Evidence:** [Plan-issue source ownership](https://github.com/sebastienlevert/workloom/blob/86fa93b33859f31b9d1a8202cc9e1a327b7186cd/skills/plan-issue/SKILL.md).

### Plan comment
**Definition:** The complete current implementation plan in an owned, verified comment on the original work issue, maintained by exact comment ID.
**Scope:** Planning provenance and the pre-edit gate; not another work item or implementation authority.
**Relationships:** Belongs to the [source issue](#source-issue), records the [task worktree](#task-worktree) and verification plan, and replaces the legacy [execution-plan issue](#execution-plan-issue) model.
**Distinctions:** Updates and resume reuse the same comment; a chat/local plan or issue body does not replace its verified receipt.
**Status:** Documented.
**Evidence:** [Comment owner](https://github.com/sebastienlevert/workloom/blob/86fa93b33859f31b9d1a8202cc9e1a327b7186cd/skills/plan-issue/SKILL.md), [implementation gate](https://github.com/sebastienlevert/workloom/blob/86fa93b33859f31b9d1a8202cc9e1a327b7186cd/skills/implement/SKILL.md).

### Execution-plan issue
**Definition:** The legacy separate planning-issue model used before plans moved into comments on the original issue.
**Scope:** Historical references only; no new linked planning issues are created.
**Relationships:** Was an [issue](#issue); current planning uses a [plan comment](#plan-comment) on the [source issue](#source-issue).
**Distinctions:** Existing records and this anchor are preserved, not recreated or accepted as the current plan-comment gate.
**Status:** Deprecated.
**Evidence:** [Historical owner](https://github.com/sebastienlevert/workloom/blob/b892dac2f2a5cb54a4305b2b14bc1eb7e04719c0/skills/plan-issue/SKILL.md), [replacement contract](https://github.com/sebastienlevert/workloom/blob/86fa93b33859f31b9d1a8202cc9e1a327b7186cd/skills/plan-issue/SKILL.md).

### Epic
**Definition:** A parent planning surface for a product outcome and its boundaries; coherent child issues are independently verifiable slices.
**Relationships:** Groups [issues](#issue) within a release [scope](#scope).
**Distinctions:** Parent creation does not authorize invented children; child counts alone are not epic completion.
**Status:** Documented.
**Evidence:** [New epic](https://github.com/sebastienlevert/workloom/blob/b892dac2f2a5cb54a4305b2b14bc1eb7e04719c0/skills/new-epic/SKILL.md).

### Specification
**Definition:** The project-native behavioral contract describing requirements, boundaries and observable acceptance.
**Relationships:** Is an [artifact](#artifact) defining [scope](#scope) and [acceptance criteria](#acceptance-criterion).
**Distinctions:** An [ADR](#adr) owns decision rationale rather than duplicating behavioral requirements.
**Status:** Documented.
**Evidence:** [New spec](https://github.com/sebastienlevert/workloom/blob/b892dac2f2a5cb54a4305b2b14bc1eb7e04719c0/skills/new-spec/SKILL.md), [ADR responsibility](https://github.com/sebastienlevert/workloom/blob/b892dac2f2a5cb54a4305b2b14bc1eb7e04719c0/skills/new-adr/SKILL.md).

### ADR
**Definition:** An architecture decision record explaining a significant durable choice, alternatives, rationale and consequences.
**Aliases:** Architecture decision record.
**Relationships:** Is an [artifact](#artifact) explaining choices related to a [specification](#specification).
**Distinctions:** Proposed is not Accepted; Accepted is not implemented or verified.
**Status:** Documented.
**Evidence:** [New ADR](https://github.com/sebastienlevert/workloom/blob/b892dac2f2a5cb54a4305b2b14bc1eb7e04719c0/skills/new-adr/SKILL.md).

### Task worktree
**Definition:** An isolated checkout and branch for the exact task, placed beside the base checkout under the repository's layout.
**Aliases:** Task checkout.
**Relationships:** Hosts implementation tracked by a [source issue](#source-issue) and its [plan comment](#plan-comment), producing a [candidate](#candidate).
**Distinctions:** It is not the repository container or an unrelated shared checkout.
**Status:** Documented.
**Evidence:** [Repository layout](https://github.com/sebastienlevert/workloom/blob/b892dac2f2a5cb54a4305b2b14bc1eb7e04719c0/skills/setup-repo/SKILL.md), [implementation isolation](https://github.com/sebastienlevert/workloom/blob/b892dac2f2a5cb54a4305b2b14bc1eb7e04719c0/skills/implement/SKILL.md).

### Candidate
**Definition:** The exact feature revision and target context evaluated for review, validation, proof or merge.
**Relationships:** Binds [head](#head) and [base](#base); is assessed through [review](#review) and [verification evidence](#verification-evidence).
**Distinctions:** Evidence for an older candidate is not automatically current.
**Status:** Documented.
**Evidence:** [PR readiness](https://github.com/sebastienlevert/workloom/blob/b892dac2f2a5cb54a4305b2b14bc1eb7e04719c0/skills/pr/SKILL.md), [proof inputs](https://github.com/sebastienlevert/workloom/blob/b892dac2f2a5cb54a4305b2b14bc1eb7e04719c0/skills/prove/SKILL.md).

### Head
**Definition:** The feature repository, branch and exact commit revision under evaluation.
**Scope:** PR/candidate identity, not an unbound latest revision.
**Relationships:** Is part of a [candidate](#candidate) compared with its [base](#base).
**Status:** Documented.
**Evidence:** [PR target identity](https://github.com/sebastienlevert/workloom/blob/b892dac2f2a5cb54a4305b2b14bc1eb7e04719c0/skills/pr/SKILL.md).

### Base
**Definition:** The actual target branch and observed revision into which the feature is intended to integrate.
**Relationships:** Is part of a [candidate](#candidate); target movement may invalidate evidence for its [head](#head).
**Distinctions:** The base is not always main; integrating base into head is not merging the PR.
**Status:** Documented.
**Evidence:** [Resolve target movement](https://github.com/sebastienlevert/workloom/blob/b892dac2f2a5cb54a4305b2b14bc1eb7e04719c0/skills/resolve/SKILL.md), [base selection](https://github.com/sebastienlevert/workloom/blob/b892dac2f2a5cb54a4305b2b14bc1eb7e04719c0/skills/implement/SKILL.md).

### Draft PR
**Definition:** A pushed pull request explicitly delivered in draft state for review, without implying readying or merge.
**Aliases:** Draft pull request.
**Relationships:** Publishes a [candidate](#candidate) from a [task worktree](#task-worktree), with links to completed [issues](#issue).
**Distinctions:** Draft creation does not close linked issues or establish delivery proof by itself.
**Status:** Documented.
**Evidence:** [Implementation delivery](https://github.com/sebastienlevert/workloom/blob/b892dac2f2a5cb54a4305b2b14bc1eb7e04719c0/skills/implement/SKILL.md), [PR issue closure](https://github.com/sebastienlevert/workloom/blob/b892dac2f2a5cb54a4305b2b14bc1eb7e04719c0/skills/pr/SKILL.md).

### Review
**Definition:** A revision-bound assessment of consequential findings and evidence limits, advisory unless publication is authorized.
**Relationships:** Assesses a [candidate](#candidate); is distinct from native [approval](#approval).
**Distinctions:** A clean COMMENT review is not an APPROVE review, a fix or merge authority.
**Status:** Documented.
**Evidence:** [Review modes](https://github.com/sebastienlevert/workloom/blob/b892dac2f2a5cb54a4305b2b14bc1eb7e04719c0/skills/review/SKILL.md).

### Approval
**Definition:** An eligible native GitHub APPROVE review bound to an exact commit under the actual applicable policy.
**Scope:** Native PR review contribution, not a tool-permission answer or general user consent.
**Relationships:** Applies to a [candidate](#candidate) after [review](#review); still respects [authority](#authority).
**Distinctions:** Self-approval is not permitted; approval alone never supplies merge authority.
**Status:** Documented.
**Evidence:** [Approve](https://github.com/sebastienlevert/workloom/blob/b892dac2f2a5cb54a4305b2b14bc1eb7e04719c0/skills/approve/SKILL.md), [Ship consent](https://github.com/sebastienlevert/workloom/blob/b892dac2f2a5cb54a4305b2b14bc1eb7e04719c0/skills/ship/SKILL.md).

### Verification evidence
**Definition:** Observed checks or scenarios tied to the actual tested revision and relevant inputs, with results and limitations.
**Relationships:** Checks [acceptance criteria](#acceptance-criterion) for a [candidate](#candidate); contributes to [proof](#proof).
**Distinctions:** Proposed tests, mocks, startup-only probes and stale passes are not equivalent to current functional evidence.
**Status:** Documented.
**Evidence:** [Implementation validation](https://github.com/sebastienlevert/workloom/blob/b892dac2f2a5cb54a4305b2b14bc1eb7e04719c0/skills/implement/SKILL.md), [proof verification](https://github.com/sebastienlevert/workloom/blob/b892dac2f2a5cb54a4305b2b14bc1eb7e04719c0/skills/prove/SKILL.md).

### Proof
**Definition:** Current observed acceptance evidence, with applicable media/evaluation and verified revision-bound PR-comment publication for delivery.
**Relationships:** Uses [verification evidence](#verification-evidence) and [artifacts](#artifact) for the exact [candidate](#candidate).
**Distinctions:** Prototype evidence stays labeled and cannot satisfy a production delivery-proof gate.
**Status:** Documented.
**Evidence:** [Prove](https://github.com/sebastienlevert/workloom/blob/b892dac2f2a5cb54a4305b2b14bc1eb7e04719c0/skills/prove/SKILL.md), [prototype limits](https://github.com/sebastienlevert/workloom/blob/b892dac2f2a5cb54a4305b2b14bc1eb7e04719c0/skills/prototype/SKILL.md).

### Factory batch
**Definition:** A finite delivery run over an ordered issue list or a bounded automatic selection scope, with retained admission/correction limits and per-item recovery state.
**Relationships:** Is a [workflow](#workflow) processing [source issues](#source-issue) through [feature executors](#feature-executor), using an [execution mode](#execution-mode), creating [draft PRs](#draft-pr) and optionally using a [Ship run](#ship-run).
**Distinctions:** Pending/queued is not completed; the completed-prefix cursor cannot skip an unfinished item.
**Status:** Documented.
**Evidence:** [Current Factory](https://github.com/sebastienlevert/workloom/blob/34b537e87e2b77c45d83e0c21c6fdc46075865ef/skills/factory/SKILL.md).

### Execution mode
**Definition:** Factory's sequential or explicitly bounded-parallel dispatch choice, independent of its draft/ready/merge endpoint.
**Code mappings:** Sequential default or `--sequential`; `--parallel --max-agents N` supplies a positive finite occupied-slot cap.
**Relationships:** Bounds concurrent [feature executors](#feature-executor) in a [Factory batch](#factory-batch); parallel closure uses a [merge turn](#merge-turn).
**Distinctions:** Concurrency, total admissions and per-item correction budgets are different limits; waiting/starting/unknown cleanup still occupies a slot.
**Status:** Proposed.
**Evidence:** [Parallel execution work issue](https://github.com/sebastienlevert/workloom/issues/59), [implementation plan](https://github.com/sebastienlevert/workloom/issues/59#issuecomment-7438094142).

### Merge turn
**Definition:** The parent's exclusive coordination turn for one admitted feature executor's exact PR closure in a parallel Factory batch.
**Relationships:** Coordinates a [feature executor](#feature-executor) and its [Ship run](#ship-run) within a [Factory batch](#factory-batch).
**Distinctions:** It is not user authority, a cross-process GitHub lock or [queue admission](#queue-admission); queued/unknown closure retains the turn until reconciled.
**Status:** Proposed.
**Evidence:** [Parallel execution work issue](https://github.com/sebastienlevert/workloom/issues/59), [closure plan](https://github.com/sebastienlevert/workloom/issues/59#issuecomment-7438094142).

### Feature executor
**Definition:** The single child agent or session retaining lifecycle ownership for one admitted feature. In phase mode it is the feature coordinator, dispatching bounded workers rather than authoring the feature itself.
**Aliases:** Feature coordinator, in phase-coordinated runs; legacy direct executor remains a historical execution mode.
**Relationships:** Coordinates one item of a [Factory batch](#factory-batch), preserves its [plan comment](#plan-comment), dispatches [phase workers](#phase-worker), and owns the same feature's [Ship run](#ship-run) when selected.
**Distinctions:** The orchestrator alone selects work and advances the parent cursor; an idle worker or terminal claim is not verified completion.
**Status:** Documented.
**Evidence:** [Executor contract](https://github.com/sebastienlevert/workloom/blob/34b537e87e2b77c45d83e0c21c6fdc46075865ef/skills/factory/references/executor-contract.md).

### Factory draft runner
**Definition:** The controller that dispatches existing Workloom skill workers and advances only on matching durable receipts toward the selected delivery endpoint.
**Relationships:** Implements a bounded [Factory batch](#factory-batch) through native workers while retaining the existing [plan comment](#plan-comment) and [draft PR](#draft-pr) contracts.
**Distinctions:** It is not a second implementation or merge policy. An interrupted dispatch is reconciled read-only, not automatically replayed; a journal receipt does not grant [authority](#authority).
**Status:** Documented.
**Evidence:** [Runner contract at the implementation base](https://github.com/sebastienlevert/workloom/blob/bcd3a3421c5b1d2b133e53fd4c46c69d552cd54b/skills/factory/references/draft-runner.md); [delivery issue](https://github.com/sebastienlevert/workloom/issues/78).

### Agentic runner coordinator
**Definition:** The workflow-owned no-tool role that chooses an eligible next action for one item from a controller-verified menu.
**Relationships:** The [Factory draft runner](#factory-draft-runner) verifies the frontier and dispatches the selected owner. The choice binds to an exact predecessor receipt and cannot grant [authority](#authority).
**Distinctions:** It is not the [feature executor](#feature-executor), a phase worker, or another scheduler. The deterministic selector omits the decision role; both routes still verify all gates.
**Status:** Documented.
**Evidence:** [Original acceptance](https://github.com/sebastienlevert/workloom/issues/125); [verified implementation plan](https://github.com/sebastienlevert/workloom/issues/125#issuecomment-7497903244).

### Phase worker
**Definition:** A fresh child agent executing one explicitly started, candidate-bound delivery phase for a persistent feature coordinator.
**Relationships:** Belongs to a [feature executor](#feature-executor), uses a [phase profile](#phase-profile), returns [verification evidence](#verification-evidence) and preserves [authority](#authority).
**Distinctions:** It cannot select another issue, advance the parent cursor, take over the Ship scheduler or delegate further. A fresh model is not an independent GitHub approval.
**Status:** Proposed.
**Evidence:** [Phase-agent work issue](https://github.com/sebastienlevert/workloom/issues/68).

### Factory continuation checkpoint
**Definition:** One finite, parent-owned scheduled reconciliation pass source for a Factory batch using Flight Deck feature coordinators.
**Relationships:** Observes [feature executors](#feature-executor) in a [Factory batch](#factory-batch); the original parent verifies [terminal handoffs](#terminal-handoff) before releasing slots.
**Distinctions:** It is not a callback binding, real-time completion proof, a child Ship checkpoint, a correction budget or a recurring backlog factory. Regular subagents use native notifications without this schedule.
**Code mappings:** Factory config.json continuation.flightDeck and continuation.mjs; original-parent schedule/pass/expiry receipts.
**Status:** Proposed.
**Evidence:** [Continuation work issue](https://github.com/sebastienlevert/workloom/issues/72).

### Status acknowledgement
**Definition:** The original Factory parent's correlated record that a Flight Deck child status was received or applied after exact native capture and ledger reconciliation.
**Relationships:** Connects a [feature executor](#feature-executor) and [Factory batch](#factory-batch) through the [continuation checkpoint](#factory-continuation-checkpoint).
**Distinctions:** Capture, receipt and application are separate; an acknowledgement is not [authority](#authority), a new start, approval or [terminal handoff](#terminal-handoff).
**Status:** Proposed.
**Evidence:** [Status confirmation work issue](https://github.com/sebastienlevert/workloom/issues/74).

### Phase profile
**Definition:** The versioned, fingerprinted model/default-effort/escalation mapping resolved against advertised host capabilities. Trusted-base routing overrides take precedence over personal per-repository routing; omitted roles keep the bundled defaults.
**Relationships:** Selects execution settings for [phase workers](#phase-worker) and their [feature executor](#feature-executor), reported by [task usage](#task-usage-report).
**Distinctions:** Routing overrides cannot change the bundled correction, process, or continuation settings. A profile is not permission or merge consent, and edits do not change an active run's pin.
**Status:** Documented.
**Evidence:** [Repository routing work issue](https://github.com/sebastienlevert/workloom/issues/120), [implementation plan](https://github.com/sebastienlevert/workloom/issues/120#issuecomment-7484320759).

### Invariant group
**Definition:** A stable acceptance/state guarantee connecting related findings across coherent correction batches, including those whose individual tests pass.
**Relationships:** Belongs to a [feature executor](#feature-executor), connects [acceptance criteria](#acceptance-criterion) to [verification evidence](#verification-evidence), and may require a [convergence replan](#convergence-replan).
**Distinctions:** Not a test name, commit or isolated root-cause label. Counts persist; resolved groups keep history without forcing more source work.
**Status:** Proposed.
**Evidence:** [Convergence work issue](https://github.com/sebastienlevert/workloom/issues/70).

### Convergence replan
**Definition:** A bounded whole-path reassessment when unresolved invariant-group corrections reach the pinned process threshold, followed by verified current plan/critic and group-watermark receipts.
**Relationships:** Uses an [invariant group](#invariant-group), updates the same [plan comment](#plan-comment) and is coordinated through existing [phase workers](#phase-worker).
**Distinctions:** Replanning does not reset budgets, grant permissions, supply merge approval or replace native ownership. Structural decision metadata is not observation proof.
**Status:** Proposed.
**Evidence:** [Convergence work issue](https://github.com/sebastienlevert/workloom/issues/70), [implementation plan](https://github.com/sebastienlevert/workloom/issues/70#issuecomment-7457403859).

### Automatic admission
**Definition:** The parent's recorded selection of one current eligible issue within a frozen repository/source scope and finite admission limit.
**Relationships:** Adds one [source issue](#source-issue) to a [Factory batch](#factory-batch), binding its [feature executor](#feature-executor) to an immutable triage receipt.
**Distinctions:** A recommendation is not an admission; reprioritization cannot replace an active admitted issue; only verified completion and cleanup permit reselection.
**Status:** Documented.
**Evidence:** [Automatic delivery](https://github.com/sebastienlevert/workloom/blob/34b537e87e2b77c45d83e0c21c6fdc46075865ef/skills/factory/SKILL.md), [selection receipt](https://github.com/sebastienlevert/workloom/blob/34b537e87e2b77c45d83e0c21c6fdc46075865ef/skills/triage/SKILL.md).

### Confirmed brief
**Definition:** The user's confirmed context, decisions, scope, observable success and explicit deferrals for an ADR, epic or issue.
**Relationships:** Informs an [ADR](#adr), [epic](#epic) or [issue](#issue) within its existing [authority](#authority).
**Distinctions:** Confirmation does not resolve an incomplete material gap, accept architecture, authorize publication or permit child creation.
**Status:** Documented.
**Evidence:** [Clarify handoff](https://github.com/sebastienlevert/workloom/blob/34b537e87e2b77c45d83e0c21c6fdc46075865ef/skills/clarify/SKILL.md).

### Creation triage
**Definition:** The impact assessment and scoped native-priority application performed for one authorized newly created issue.
**Relationships:** Assesses an [issue](#issue) against its [scope](#scope) and board commitments; respects the original creation [authority](#authority).
**Distinctions:** Draft assessment is read-only; missing native mapping remains priority pending; creation does not authorize backlog reordering or Project setup.
**Status:** Proposed.
**Evidence:** [Creation-triage work issue](https://github.com/sebastienlevert/workloom/issues/55), [implementation plan](https://github.com/sebastienlevert/workloom/issues/55#issuecomment-7434908102).

### Ship run
**Definition:** One exact-PR lifecycle with bound authority, current evidence, owner sequencing and one native checkpoint while useful pending work remains.
**Relationships:** Is a [workflow](#workflow) operating on a [candidate](#candidate) and [proof](#proof), ending at a [terminal handoff](#terminal-handoff) or verified merge.
**Distinctions:** An actual new Ship start defaults to merge unless a non-merge endpoint is selected; loading or mentioning the skill is not consent. All closure remains conditional on real gates.
**Status:** Documented.
**Evidence:** [Original Ship contract](https://github.com/sebastienlevert/workloom/blob/b892dac2f2a5cb54a4305b2b14bc1eb7e04719c0/skills/ship/SKILL.md), [watch record](https://github.com/sebastienlevert/workloom/blob/b892dac2f2a5cb54a4305b2b14bc1eb7e04719c0/skills/ship/references/watch-contract.md), [default-merge extension](https://github.com/sebastienlevert/workloom/issues/64).

### Conditional merge consent
**Definition:** The original user's scoped merge-selecting workflow invocation, retained through verified handoffs and bound to current candidate and gate evidence.
**Scope:** Actual default Ship/Factory ship starts or explicit merge modes; explicit draft/ready endpoints and legacy non-merge runs do not acquire it.
**Relationships:** Preserves [authority](#authority) for a [Ship run](#ship-run) and its [feature executor](#feature-executor), evaluated against a [candidate](#candidate).
**Distinctions:** Generated flags or agent reports cannot create it; it is not a native approving review, a tool-permission answer or a waiver of required independent reviews.
**Status:** Proposed.
**Evidence:** [Automatic-consent work issue](https://github.com/sebastienlevert/workloom/issues/64), [implementation plan](https://github.com/sebastienlevert/workloom/issues/64#issuecomment-7440056037).

### Queue admission
**Definition:** Acceptance of the exact candidate into the required native merge queue.
**Scope:** GitHub merge-queue admission in these workflow contracts.
**Relationships:** May leave a [Ship run](#ship-run) or [Factory batch](#factory-batch) waiting for the actual merge outcome.
**Distinctions:** Queued is not merged; cancellation of a session/job does not retract queue intent.
**Status:** Documented.
**Evidence:** [Merge outcomes](https://github.com/sebastienlevert/workloom/blob/b892dac2f2a5cb54a4305b2b14bc1eb7e04719c0/skills/merge/SKILL.md), [queue lifecycle](https://github.com/sebastienlevert/workloom/blob/b892dac2f2a5cb54a4305b2b14bc1eb7e04719c0/skills/ship/SKILL.md).

### Terminal handoff
**Definition:** A verified inactive owner result at its authorized endpoint, with current evidence and owned-job/queue cleanup accounted for.
**Scope:** Factory caller endpoint handoff; not any stopped or blocked turn.
**Relationships:** Returned by a [Ship run](#ship-run) to its [Factory batch](#factory-batch) when called by Factory.
**Distinctions:** A finished response, idle indicator, completion claim or [queue admission](#queue-admission) alone does not establish the endpoint.
**Status:** Documented.
**Evidence:** [Factory caller handoff](https://github.com/sebastienlevert/workloom/blob/b892dac2f2a5cb54a4305b2b14bc1eb7e04719c0/skills/ship/SKILL.md), [endpoint gates](https://github.com/sebastienlevert/workloom/blob/b892dac2f2a5cb54a4305b2b14bc1eb7e04719c0/skills/factory/SKILL.md).
