# Workloom specifications

These contracts describe Workloom at source revision
[`1379e8c2da44efd3940cfc78b2716c142b1148f5`](https://github.com/sebastienlevert/workloom/commit/1379e8c2da44efd3940cfc78b2716c142b1148f5).
They are recovered observations, not new approvals or an implementation plan.
Current command names link to their owners; historical evidence links keep the
original paths. For the authoring change after that snapshot, see
[#279](https://github.com/sebastienlevert/workloom/issues/279) and the current
[spec](../skills/spec/SKILL.md), [ADR](../skills/adr/SKILL.md) and
[issue](../skills/issue/SKILL.md) contracts.

| Surface | Governing capability spec | Coverage |
| --- | --- | --- |
| Shared skills, host manifests, marketplace validation, Pages generation/deploy | [Discovery and publishing](discovery-and-pages.md) | Traced from host registration through static build and deploy guards; no claim of live host installation or production Pages observation. |
| Issue, creation triage, epic, clarify, spec, ADR, plan-issue, implement | [Authoring and planning](authoring-and-planning.md) | Traced skill contracts, issue receipts and implementation handoff; no GitHub writes performed for recovery. |
| Proposed portable Factory core, CLI, skills, workflows and harness adapters | [Portable Factory control plane](factory-portability.md) | Draft migration architecture and conformance plan at source revision `b8f4c7c29a663aabf84054488af51dfd21e3c264`; not an observed or accepted implementation. |
| Factory shared intake, native runner, skill-led route, scenarios and recovery | [Factory execution and recovery](factory-execution.md) | Traced representative native paths and skill-led contract; host-specific recovery and untested native rules remain bounded by the owning references. |
| Review, post, address, resolve, watch, prove, PR, approve, merge, ship | [PR assurance and delivery](pr-delivery.md) | Traced evidence invalidation, authority and merge gates; no approval, live queue, comment or merge verified for recovery. |
| Local storage library, CLI, discovery, notes, memory and board | [Local second brain](second-brain.md) | Traced local operations and fail-closed boundaries; hosted access not shipped in this scope. |
| Paper, research brief, video and writing profile | [Document and media workflows](document-and-media.md) | Traced structural, receipt and render boundaries; not a cross-platform codec or browser certification. |
| Init, setup-repo, glossary, investigate, test-plan, prototype, skill-eval and advisory triage | [Supporting workflows](supporting-workflows.md) | Representative contract coverage; not an exhaustive host/environment matrix. |

See [architectural decisions](../adr/README.md) for rationale and approval
evidence; see the [Factory guide](../docs/factory-guide.md) for how to run Factory
and the [glossary](../GLOSSARY.md) for vocabulary. Those documents remain in
place. The verification commands named in these specs identify regression
surfaces; inspection of their code does not mean every case was exercised live.
When maintaining these records, update the affected capability's links and
coverage against a new source revision. Keep open issues, conflicts and areas
not covered distinct from shipped behavior.

The portable Factory record is a Draft proposal linked from
[#380](https://github.com/sebastienlevert/workloom/issues/380). Keep its proposed
requirements separate from the recovered behavior in
[Factory execution and recovery](factory-execution.md).
