---
name: skill-eval
description: >
  Evaluate an explicitly selected skill or workflow against a baseline on the
  same tasks and conditions. Predefine success, latency and redundant-tool metrics,
  preserve failures/ties and use blinded comparisons for subjective experience.
  Run agents only with explicit scope and resource authority; otherwise produce
  a plan or analyze existing traces. No per-implementation benchmark, fixed model
  cast, automatic retries, production effects or unsupported improvement claims.
---

# Evaluate whether a skill helps

Compare **working outcomes and effort**, not persuasive summaries. This is an
opt-in evaluation of a workflow, never another phase of every implementation.
Existing production anecdotes or prettier screenshots do not establish causality.

## Select scope before execution

An explicit request to evaluate/compare selects the skill, baseline, representative
tasks and permitted execution. "Plan an evaluation" runs nothing; existing-trace
analysis launches no agents. A bare invocation with unclear task/resource scope
needs a compact clarification before new trials.

Agree the execution/resource ceiling before spawning trials when none was
supplied. Honor chosen model/tool configuration; do not infer fixed model or
effort overrides. One new isolated task worktree per trial, not concurrent
writers in one worktree, and no fixed multi-turn worker pool for independent tasks.
Use the host's authorized task mechanism only; no nested CLI launches or dynamic
workflow unless explicitly requested at that scale.

## Freeze a fair comparison

Before trials, record the task bank, pinned source/skill revision, baseline,
success criteria, allowed inputs/tools, environment and stop conditions. Use
the same task and setup for both arms; vary the intended skill/workflow, not
the permissions, dependencies, time limit or hidden requirements. Account for
cold/warm cache differences and run ordering; alternate/randomize order when
practical. Prevent baseline trials from seeing treatment outputs or prior answers.

Use representative tasks, including known failure cases, rather than cherry-picked
easy successes. An initial small pilot establishes feasibility and cost, not a
statistically supported winner. Do not expand trials beyond the authorized ceiling.

## Measure outcomes and the trace

| Dimension | Evidence |
|---|---|
| Correctness/acceptance | Existing deterministic tests, observed real flow, no regressions or unauthorized effects. |
| Time | Host/tool timestamps: wall-clock time to credible acceptance and validation duration; distinguish queue/setup time. |
| Work | Actual tool invocations, repeated checks without changed inputs, edits/loops and reported usage/cost where available. |
| Experience, when relevant | Actual captures/flows reviewed against the predefined rubric; subjective judgment labeled as such. |

Record planned settings separately from host-reported settings. Unknown model,
cost or timing stays unknown; an agent's typed claim is not a host receipt.
Preserve unsuccessful, blocked, timed-out and tied trials. Do not retry/drop a
failed arm to improve the comparison; legitimate infrastructure invalidations
must be predefined or documented with their effect on the result.

For subjective comparison, conceal arm labels and summaries from the evaluator,
use comparable artifacts and vary A/B presentation order where feasible. Don't
edit screenshots/output to make blinding look successful. Report label leakage,
evaluation by the builder, unequal conditions or missing receipts as limits.
Human/external evaluation is optional and separately authorized, not a model cast.

## Analyze and report

Use available records, not memory, to report task counts, successes/failures/ties,
observed durations and avoidable repetitions for each arm. Paired per-task
results are more useful than one aggregate score. Separate planned improvements
from measured ones; speed is not improvement if acceptance regresses.

Return **improvement observed**, **no improvement observed** or **inconclusive**
with the sample, conditions and limits. Descriptive results are not a general
performance claim; statistical claims require a justified, predefined method
and sufficient evidence, never a guessed confidence percentage.

Save a report or publish it only when requested, using approved hosted evidence
instead of local links in shareable output. Suggest the smallest next decision,
not another automatic trial loop. Stop task-owned helpers and preserve relevant
artifacts; trials never push/merge/deploy into the target project unless separately
authorized. Installing this skill starts no benchmark or schedules.

## Acceptance checks

- Explicit trial authority and ceiling; plan/trace-analysis mode launches nothing.
- Matching conditions and pinned task/skill inputs, no arm contamination.
- Failures/ties and unsupported metrics retained; correctness and efficiency both evaluated.
- Blinding limits and self-evaluation disclosed; no fabricated receipts or winner.

## Shared writing style

Use the [Workloom writing guide](../../WRITING.md) for generated prose.
Select the profile for each output, not the skill: technical for instructions
and technical records; conversational for replies, papers and research.
Reuse the guide when unchanged. Preserve facts, identifiers, source text,
requirement force, uncertainty and authority; follow project language and formats.

## Shared project vocabulary

For repo-backed work, resolve the authorized project, then invoke
[glossary](../glossary/SKILL.md) in **consult** mode. Use root `GLOSSARY.md`
canonical terms and aliases; reference the glossary in artifacts and pass its
term map/revision to other owners. Consultation is read-only. Missing or changed
terms remain proposals unless document writes are already authorized within scope;
include needed edits in the task's existing plan/worktree/PR.

## Shared communication

When relevant and authorized, use [workloom:communicate](../communicate/SKILL.md)
within this skill's existing authority and tool access. Loading this skill does
not trigger storage calls.
