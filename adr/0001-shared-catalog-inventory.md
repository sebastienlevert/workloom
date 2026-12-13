# 0001 — Generate discovery from one skill inventory

Status: Recovered — architectural approval unverified

## Implemented choice and scope

The [inventory parser](https://github.com/sebastienlevert/workloom/blob/1379e8c2da44efd3940cfc78b2716c142b1148f5/scripts/skill-inventory.mjs)
reads `skills/*/SKILL.md` for both marketplace validation and
[Pages generation](https://github.com/sebastienlevert/workloom/blob/1379e8c2da44efd3940cfc78b2716c142b1148f5/scripts/pages.mjs).
The build generates revisioned source links, and the
[deploy workflow](https://github.com/sebastienlevert/workloom/blob/1379e8c2da44efd3940cfc78b2716c142b1148f5/.github/workflows/pages.yml)
limits publication to current `main`. See the [discovery spec](../specs/discovery-and-pages.md).

## Documented rationale and alternatives

[Issue #88](https://github.com/sebastienlevert/workloom/issues/88) records the
onboarding goal: browse every shipped skill without an install or separate
documentation release. It explicitly rules out a second hand-curated inventory.
README plus dispersed skill files was the documented prior state; the issue did
not record a comparison of site frameworks or deployment providers.

## Consequences

Added or renamed skills update catalog routes without a second list. A stale
deploy cannot replace a newer revision. The README remains a separate checked
entry point; one inventory does not ensure a skill's prose or examples are
correct. Existing external links to removed generated routes may need updates.

## Approval evidence

[PR #89](https://github.com/sebastienlevert/workloom/pull/89) records delivery
and checks of the design. No distinct architecture acceptance record was
identified in the inspected issue, PR or source.
