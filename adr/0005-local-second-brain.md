# 0005 — Share one opt-in local Markdown capability

Status: Recovered — architectural approval unverified

## Implemented choice and scope

The [library](https://github.com/sebastienlevert/workloom/blob/1379e8c2da44efd3940cfc78b2716c142b1148f5/scripts/second-brain.mjs)
and [CLI](https://github.com/sebastienlevert/workloom/blob/1379e8c2da44efd3940cfc78b2716c142b1148f5/scripts/second-brain-cli.mjs)
use a user-configured collection and a scoped write directory. Host-selected
operation bounds apply outside request data. Factory callers can opt in but
do not own access or require it. See the [second-brain spec](../specs/second-brain.md).

## Documented rationale and alternatives

[Issue #231](https://github.com/sebastienlevert/workloom/issues/231) asks for
the same operations across local scripts, eligible hosts and Factory without a
Factory or agent-session prerequisite. It explicitly excludes mandatory
hooks and automatic mirroring, and defers hosted connectors. No reviewed
choice among remote storage technologies was recovered.

## Consequences

Callers can share bounded references without embedding collections in prompts.
An unavailable store does not stop the ordinary route. Local paths alone
cannot support hosted agents; an authorized connector would need to enforce
the same scope rather than copy the collection. This is a boundary, not an
implemented hosted design.

## Approval evidence

[PR #259](https://github.com/sebastienlevert/workloom/pull/259) reports the
shared discovery interface and isolated tests. No independent architecture
acceptance is established by the merge or regression results.
