# Workloom architecture decisions

Recovered from Workloom at
[`1379e8c2da44efd3940cfc78b2716c142b1148f5`](https://github.com/sebastienlevert/workloom/commit/1379e8c2da44efd3940cfc78b2716c142b1148f5).
The identifiers are for navigation, not historical dates or sequence. Each
record distinguishes the implemented choice, recorded rationale, actual
alternatives, consequences and approval evidence. Recovery does not accept
or supersede a decision. Related [specifications](../specs/README.md) own
behavior and verification.

| Record | Choice and evidence limits |
| --- | --- |
| [0001 — Shared catalog inventory](0001-shared-catalog-inventory.md) | Shared inventory drives package checks and Pages; separate architecture approval not established. |
| [0002 — Plans on the original issue](0002-plan-comment-ownership.md) | Records the replacement for legacy separate planning issues on the skill-led route; prior intent and alternatives only partly recorded. |
| [0003 — Factory controller and workers](0003-factory-controller-and-workers.md) | Separates deterministic execution from engineering judgment; rationale for every host-specific limitation was not recovered. |
| [0004 — Maintainer-gated delivery](0004-maintainer-gated-delivery.md) | Trusted base contains explicit adopted policy text; no separate architectural vote recovered. |
| [0005 — Local second-brain capability](0005-local-second-brain.md) | Uses one opt-in local storage contract; hosted design and independent architecture approval not established. |
| [0006 — Original-source video editing](0006-original-source-video.md) | Original-only editing avoids generation loss; no approval inferred for unrelated platform or codec choices. |
| [0007 — Portable Factory control plane](0007-portable-factory-control-plane.md) | Proposed one-core architecture shared by CLI, skills, workflows and native adapters; maintainer approval is pending. |

Coverage focuses on durable cross-capability choices with source and history
evidence. Host negotiation edge cases, lower-level file formats, renderer
tuning and every historical intermediate design were not recovered. An open
proposal is not a supersession until the project records one.
