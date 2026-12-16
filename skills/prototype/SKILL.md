---
name: prototype
description: >
  Build an explicitly requested small interactive prototype to test one product
  assumption before committing to full implementation. Use existing project
  tooling, clearly label fixtures/stubs and unfinished behavior, run the central
  flow and capture real visual evidence when there is UI. Keep it separate from
  production acceptance; persist authorized code via a task branch and draft PR.
  No mandatory review cast, production deploy, automatic ship or scope expansion.
---

# Prototype one useful experience

Test **one named assumption** with the smallest running slice that answers it.
A prototype is a decision aid, not a shortcut to calling a feature complete.
Start only on explicit prototype/mockup/experiment intent, never because an
implementation task looks difficult or time is short.

## Bound the experiment

Recover the question, intended user, central flow and what evidence would change
the decision. Preserve any supplied deadline/resource limit; do not invent a
fixed duration or consume all remaining time. Ask only for material ambiguity.
Use reversible defaults and the existing design/stack, not a taste-variant fleet.

State what will work, what is fixture/stub data and what is intentionally out of
scope. Label those limits visibly in the prototype and its PR/evidence. Never
present a fake login, payment, save, API response or generated illustration as
an observed production result. Do not silently hide required acceptance to meet
a deadline; an unmet assumption is a legitimate result.

## Build and observe

For persisted code, use [implement's isolation/delivery rules](../implement/SKILL.md):
fresh remote base, dedicated task worktree/branch, owned files, project checks,
push and draft PR. Reuse an existing task only for a confirmed same-task follow-up.
Keep experimental routes/assets isolated from production entry points; integrate
or enable them only with explicit authority. No commits to the default branch.

Prefer the project's existing framework; a standalone file is reasonable only
for a standalone experiment. Add no dependencies unless the question requires
them. Implement the central interaction; do not build speculative extra features.

Run the shortest meaningful scenario and applicable project checks. For UI use
Playwright CLI or an explicit existing-runner fallback, inspect actual captures
and the [focused experience matrix](../prove/references/experience-matrix.md).
If one correction clearly addresses the demonstrated issue, fix and recheck it;
otherwise report the unresolved assumption instead of an open-ended polish loop.
Stop task-owned test services afterward.

## Deliver an honest decision

Return **supported**, **not supported** or **insufficient evidence**, with the
question, observed outcome, run instructions, fixture/unfinished limits and
capture references. If there is a PR, publish authorized evidence through
[prove](../prove/SKILL.md) using `purpose: "prototype"` and visible prototype
labeling. A prototype verdict can never satisfy ship's delivery-proof gate.

Name the smallest remaining work needed for real implementation; do not start
it or ship/merge/deploy automatically. Neither the mockup nor a later demo may
waive required tests, independent reviews, policies or owner decisions.

## Acceptance checks

- Explicit experiment intent, one assumption and no mandatory agent/variant cast.
- Actual central flow demonstrated; fixtures and missing functionality disclosed.
- No production-route enablement or acceptance claims from prototype evidence.
- Stops on a supported/unsupported/unknown result, preserving task scope and gates.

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
