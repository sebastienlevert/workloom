---
name: test-plan
description: >
  Derive a concise, risk-based test plan from a task, local changes, or a PR in
  any project. Cover intended behavior, important edge cases, compatibility,
  and existing validation commands. Use for "test plan" or "what should I test".
  Standalone use is read-only and runs no tests. Also supplies the lightweight
  planning step inside implement without requiring a second review or artifact.
---

# Test plan

Answer "what evidence would establish this change works?" using the actual
requirements and affected paths. A small change gets a small plan, not a test
strategy document.

## Derive the plan

1. Resolve the requested task, local change set, or exact PR/head/base. Preserve
   provided acceptance criteria and read applicable project instructions.
2. Inspect the intended behavior, changed execution path and nearby tests.
   For GitHub use `gh`; do not assume the current checkout matches a supplied PR.
3. Identify the smallest meaningful set of cases:
   - The primary behavior or original bug reproduction.
   - Relevant boundaries and failure/permission paths.
   - Existing behavior or data contracts most likely to regress.
   For an uncertain feature, prioritize the cheapest check of the most costly
   wrong assumption. For state/rule changes, name relevant guards, transitions
   and invariants; do not impose a fixed property count or new formal tooling.
4. Map cases to existing test files/runners and required checks. Distinguish
   proposed tests from existing coverage, and manual verification from automation.
   Prefer verified repository-native affected selection and input-aware caching.
   Group cases covered by the same check; consider startup/setup cost rather than
   maximizing selector precision. Plan relevant checks first and missing required
   checks later, using a native remaining-tests mode when available.
5. Prioritize material gaps. Do not propose tests of constants, trivial accessors
   or framework behavior, or add a new runner for a task the existing tools cover.

Output a compact table when useful:

| Case | Expected outcome | Existing check or proposed verification |
|---|---|---|
| Primary scenario | Observable behavior. | Focused test or safe manual step. |
| Relevant regression | Preserved contract. | Existing targeted test. |

Omit irrelevant rows. Name commands only when found in project evidence; label
any proposed command as unverified. Do not equate "no tests added" with a defect
when meaningful existing coverage already verifies the change.

## Lightweight integration with implement

Before editing, `implement` keeps a brief in-session plan tied to acceptance.
Usually a few cases suffice; a trivial change may need only one. Do not require
a committed plan file, a separate skill session, delegated reviewers, or a fixed
case count. Update the plan only when scope, evidence or risk changes.

After implementation, map actual check results back to those cases. Account for
executed, valid cached and applicable CI results without treating an affected-only
pass as a full-suite pass. Reuse results whose relevant inputs and environment
remain unchanged; a different commit alone does not invalidate them. Rerun missing
or invalidated checks when affected code, tests, configuration, dependencies,
tools, fixtures, environment or relevant base integration changes, or when project
policy requires it. If complete required validation cannot be established, plan
the full-suite fallback rather than guessing that omitted checks would pass.
Use [prove's verification levels](../prove/references/evidence-record.md#verification-levels)
to distinguish inspection, observed scenarios, sampled inputs, bounded searches
and exhaustive finite models. A plan/evidence hash is not an executed result.

## Boundaries

For a Factory-bound process policy, supply the
[invariant/coverage packet](../factory/references/process-contract.md) in the
same original-issue plan. Map each relevant transition to all materially affected
producers/serializers/consumers and shared surfaces, with critical negative event
orders and existing tests/input references. Select early affected-consumer
coverage and one cheap real-entry-point check that could refute the design;
nearby-file passes alone do not prove cross-layer compatibility.
Preflight actual metadata/governance, validation protocol and delivery
dependencies without a full baseline. The coordinator owns the risk-triggered
critic and replanning; this owner does not create a reviewer cast or execute
tests in standalone mode. Simple work keeps the small integrated plan above.

Standalone invocation only returns a plan. It does not execute tests, edit files,
install tools, post comments, approve a PR, or change its state. Within an
authorized implementation, `implement` owns edits and execution.

Testing against live data or services requires the normal authorization for those
actions. Never treat a desired test outcome as permission to provision, delete,
change identities, or bypass an access restriction.

## Acceptance checks

- Planning before a diff exists uses the task/contract, not invented changes.
- A one-line fix receives a focused plan rather than an exhaustive template.
- Existing coverage is reused when it verifies the actual requirement.
- Cases sharing evidence are batched, native selection/cache support is reused,
  and final validation covers remaining requirements rather than duplicate runs.
- Standalone planning produces no test execution or source/GitHub mutations.
- Integrated planning does not add a mandatory file, agent, or duplicate run.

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
