# Authoring and planning

[Coverage index and source revision](README.md) ·
[Related decision: plans on the source issue](../adr/0002-plan-comment-ownership.md)

## Observed contracts

- **Issue, epic and triage.** With an exact repository and requested outcome,
  [`/workloom:issue`](../skills/issue/SKILL.md) researches duplicates and returns
  a draft or creates one authorized issue. Drafts and reused issues cause no
  priority writes. Creation triage prepares impact before publication; apply
  requires the verified new issue and native field/options or existing labels.
  Unavailable mapping stays `priority pending`, not an invented label or a
  replacement issue. `new-epic` hands off authorized parent and child creation
  to the same issue owner, not bulk creation by default. See snapshot
  [issue owner](https://github.com/sebastienlevert/workloom/blob/1379e8c2da44efd3940cfc78b2716c142b1148f5/skills/new-issue/SKILL.md)
  and [triage tests](https://github.com/sebastienlevert/workloom/blob/1379e8c2da44efd3940cfc78b2716c142b1148f5/tests/issue-creation-triage.test.mjs).
- **Clarify and document.** [`clarify`](https://github.com/sebastienlevert/workloom/blob/1379e8c2da44efd3940cfc78b2716c142b1148f5/skills/clarify/SKILL.md)
  researches facts and returns a confirmed brief only when material gaps are
  answered; silence does not confirm or authorize publication. The snapshot
  [spec](https://github.com/sebastienlevert/workloom/blob/1379e8c2da44efd3940cfc78b2716c142b1148f5/skills/new-spec/SKILL.md)
  and [ADR](https://github.com/sebastienlevert/workloom/blob/1379e8c2da44efd3940cfc78b2716c142b1148f5/skills/new-adr/SKILL.md)
  distinguish chat drafts from authorized fresh-base, document-only draft PRs.
  A spec owns behavior; an ADR owns significant choices and tradeoffs. Neither
  implicitly implements the documented work.
- **Bind the plan to the original issue.** [`plan-issue`](https://github.com/sebastienlevert/workloom/blob/1379e8c2da44efd3940cfc78b2716c142b1148f5/skills/plan-issue/SKILL.md)
  accepts an exact original issue and plan-comment authority. It never creates
  a planning issue or overwrites the issue body. For authorized implementation,
  the owner writes the full plan and verifies a readback of the issue, author,
  marker, comment ID and content fingerprint before source edits. A material
  change updates that same comment. An incomplete readback, unexpected edit or
  uncertain write blocks the affected edits until reconciled; a chat draft or old
  issue-body plan is not a receipt.
- **Implementation handoff.** [`implement`](https://github.com/sebastienlevert/workloom/blob/1379e8c2da44efd3940cfc78b2716c142b1148f5/skills/implement/SKILL.md)
  resolves the original issue first (one real issue if truly missing), verifies
  the plan receipt, isolates edits, and validates and delivers a draft PR.
  Native Factory v2 owns a different, private-by-default Plan record with
  controller-owned review/binding; see [Factory](factory-execution.md). Do not
  substitute one route's receipt for the other's gate.

## Verification and limits

Use `node --test tests/plan-issue.test.mjs tests/issue-creation-triage.test.mjs tests/marketplace.test.mjs`
for static authority, same-comment recovery and handoff checks. The original
[plan-comment proposal #53](https://github.com/sebastienlevert/workloom/issues/53)
and [implementation PR #54](https://github.com/sebastienlevert/workloom/pull/54)
provide intent and historical readback evidence, not new write permission.
Issue-paired Specs and Plans ([#247](https://github.com/sebastienlevert/workloom/issues/247))
and additional Factory specification prerequisites
([#180](https://github.com/sebastienlevert/workloom/issues/180)) remain separate
open initiatives at the time of recovery. Do not infer them from this index.
