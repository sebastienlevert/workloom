# 0002 — Keep a verified plan on its original work issue

Status: Recovered — architectural approval unverified

## Implemented choice and scope

The skill-led [plan contract](https://github.com/sebastienlevert/workloom/blob/1379e8c2da44efd3940cfc78b2716c142b1148f5/skills/plan-issue/SKILL.md)
keeps one owned, verified comment on the original issue as the full current
implementation plan. [Implement](https://github.com/sebastienlevert/workloom/blob/1379e8c2da44efd3940cfc78b2716c142b1148f5/skills/implement/SKILL.md)
checks that receipt before source edits. This is not a claim that native v2
publishes its private Plan by default. See [authoring and planning](../specs/authoring-and-planning.md).

## Documented rationale and alternatives

[Issue #53](https://github.com/sebastienlevert/workloom/issues/53) calls for
planning on the original issue instead of creating a linked execution-planning
issue. It requires preserving original issue bodies and maintaining exact
comment ownership through recovery. Fewer competing authorities is an inference
from that boundary, not a recorded comparison of unrelated storage alternatives.

## Consequences

The issue retains the work outcome while the comment can evolve. Publication
and recovery depend on GitHub access, complete readback and identity checks.
Historical issue-body plans remain evidence; they are not current receipts
without authorized migration. No ADR supersession identifier was recovered.

## Approval evidence

[PR #54](https://github.com/sebastienlevert/workloom/pull/54) records the change
and reports exact-comment verification. It does not establish separate
architecture approval.
