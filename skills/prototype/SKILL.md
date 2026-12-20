---
name: prototype
description: >
  Build an explicitly requested, app-faithful, offline HTML prototype to test one
  product assumption. Use a static view, a click-through or fixture-backed
  interactions. Label simulated and unfinished behavior and verify the relevant
  experience. Keep prototype evidence separate from production acceptance;
  persist authorized code via a task branch and draft PR.
  No mandatory review cast, production deploy, automatic ship or scope expansion.
---

# Prototype one useful experience

Test **one named assumption** with the smallest artifact that answers it.
A prototype is a decision aid, not a shortcut to calling a feature complete.
Start only on explicit prototype/mockup/experiment intent, never because an
implementation task looks difficult or time is short.

## Bound the experiment

For repository-backed work, first resolve the canonical issue ID in the target
repository. If the issue ID is unresolved, stop before authoring the repository
artifact. Confirm the assumption, intended user and the observation that
would distinguish success from failure. Preserve any supplied deadline or
resource limit; do not invent a fixed duration or consume all remaining time.
Ask only for material ambiguity.

For persisted code, use [implement's isolation/delivery rules](../implement/SKILL.md):
fresh remote base, dedicated task worktree/branch, owned files, project checks,
push and draft PR. Reuse an existing task only for a confirmed same-task follow-up.
No commits to the default branch.

## Inspect the target experience

Before building, inspect the target application's structure: pages or views,
platform shell, components, theme and design tokens, icons, navigation, content
conventions and framework conventions. Trace representative flows and states.
Use existing prototypes as examples. Look for a prototype template in project
guidance and repository files, including existing prototype directories. If a
template exists, use it as the starting point. Do not assume a fixed template
filename.

When live access is both available and authorized, capture relevant native
screens and compare the rendered prototype against them before claiming visual
or UX parity. Record the source and scope of the comparison. If live capture is
unavailable or not authorized, use accessible repository source and existing
prototypes as fallback evidence. Disclose that limitation and leave native
parity unverified. Do not invent missing navigation, controls, states or hierarchy.

## Build an offline HTML artifact

For repository-backed work, use `prototypes/<issue-id>/index.html` as the primary
entry point, with `<issue-id>` set to the canonical issue ID. Use self-contained
HTML with CSS and JavaScript as needed. The artifact must work offline by
opening `index.html` directly.

HTML-only does not mean one physical file. Use repository-local CSS, JavaScript,
icons and fixtures; reuse the shell, theme tokens, icons and components across
related entry points. Verify that shared assets load when opened directly from
disk. Do not require a build, CDN, external runtime or network service. Do not
add application dependencies, run the production framework or route the
prototype through production entry points.

Mirror the observed shell and interaction model, whether web, Windows, CLI or
another product surface. Choose the least fidelity that answers the question:
a static representation of the target state, a linear click-through or richer
fixture-backed interactions. Do not build speculative features or design variants.
For click-through review, optionally use stable URL parameters to open relevant
states, views, modals or themes without a server or external state.

Keep a visible **Prototype** label throughout. Label fixture data, simulated
actions, missing functionality and out-of-scope behavior where they appear.
Carry those limits into the PR and evidence. Keep interactions local; do not
call production APIs or create production side effects. Never present stubbed
login, saving, payments, API responses or generated output as production behavior.
An unmet assumption is a legitimate result; do not hide gaps to meet a deadline.

## Verify the experience

Run the shortest meaningful scenario and applicable project checks. For an
interactive prototype, exercise the central flow, affected states and relevant
keyboard interactions. For a static prototype, verify the rendered target state
instead of adding fake interactions. Check relevant light and dark themes and
narrow layouts. Use Playwright CLI or an explicit existing-runner fallback and
the [focused experience matrix](../prove/references/experience-matrix.md).

Capture and inspect relevant screenshots of the current artifact. Screenshots
do not replace behavioral verification. Reconcile any disagreement between
source and screenshots; never present a stale capture as current evidence.
If one correction clearly addresses the demonstrated issue, fix and recheck it;
otherwise report the unresolved assumption instead of an open-ended polish loop.
Stop task-owned test services afterward.

## Deliver an honest decision

Return **supported**, **not supported** or **insufficient evidence**, with the
question, observed prototype outcome, instructions to open and try it, fixture
and unfinished limits, source and scope of any native comparison or fallback,
and capture references. If there is a PR, publish authorized evidence through
[prove](../prove/SKILL.md) using `purpose: "prototype"` and visible prototype
labeling. Prototype evidence establishes neither production acceptance nor
delivery readiness. A prototype verdict can never satisfy ship's delivery-proof
gate.

Name the smallest remaining work needed for real implementation; do not start
it or ship/merge/deploy automatically. Neither the mockup nor a later demo may
waive required tests, independent reviews, policies or owner decisions.

## Acceptance checks

- Explicit experiment intent, one assumption and no mandatory agent/variant cast.
- Canonical issue resolved before repository authoring; primary entry opens offline.
- Observed product shell and patterns; native parity only within verified scope.
- Relevant flow or rendered static state verified; fixtures and limits disclosed.
- No production-route enablement or acceptance claims from prototype evidence.
- Stops on a supported, not supported or insufficient evidence verdict without shipping.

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
