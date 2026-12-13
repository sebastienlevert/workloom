# 0004 — Gate Workloom delivery by trusted base policy and native rules

Status: Recovered — policy adoption documented

## Implemented choice and scope

Workloom combines the actual-base [Markdown policy](https://github.com/sebastienlevert/workloom/blob/1379e8c2da44efd3940cfc78b2716c142b1148f5/APPROVALS.md)
and [deterministic sidecar](https://github.com/sebastienlevert/workloom/blob/1379e8c2da44efd3940cfc78b2716c142b1148f5/APPROVALS.yml)
with native GitHub checks and verified consent. Low-risk changes can be
eligible for automation; consequential changes need maintainer sign-off.
This record describes Workloom's repository policy, not a default permission
for other repositories. See [PR assurance and delivery](../specs/pr-delivery.md).

## Documented rationale and alternatives

The [adoption commit](https://github.com/sebastienlevert/workloom/commit/d82f07591010358d594dcf6763e1856820915560)
records allowing automation for reviewed, bounded text changes while retaining
human control for consequential changes and native gates. The policy also
defines manual-only scope. [PR #65](https://github.com/sebastienlevert/workloom/pull/65)
documents retaining the original eligible conditional consent rather than asking
again after current proof, review and checks. No broader comparison of policy
models was identified.

## Consequences

A PR cannot approve its own proposed policy. Policy evaluation is reproducible
for pinned inputs, not a substitute for provenance, native reviews or proof.
Stale or incomplete evidence and uncertain effects can stop delivery. Conditional
sign-off does not produce a new human reply or allow self-approval.

## Approval evidence

The trusted revision's policy explicitly records the owner's adoption; that
supports the policy status. No separate vote or approval for this recovered ADR
is asserted.
