# Factory execution and recovery

[Coverage index and source revision](README.md) ·
[Related decision: controller and worker separation](../adr/0003-factory-controller-and-workers.md)

## Observed contracts

- **Select before admission.** `/workloom:factory` accepts a verified issue or
  bounded issue selection and normalizes the delivery endpoint independently of
  execution mode. The default is one issue and draft; ready stops at ready;
  `--merge` and merge-selecting `--ship` require the original actor and
  conditional consent. The installed native runner handles supported fresh
  single issues and sequential merge lists. Explicit capped parallel and
  unsupported modes can use eligible skill-led routes. A known pre-admission
  limitation is not the same as denied or uncertain admission: no fallback
  may launch a competing run. See [shared intake](https://github.com/sebastienlevert/workloom/blob/1379e8c2da44efd3940cfc78b2716c142b1148f5/skills/factory/scripts/intake.mjs)
  and [PR #261](https://github.com/sebastienlevert/workloom/pull/261).
- **Isolate each issue.** Skill-led Factory retains one feature coordinator per
  assigned worktree; it uses Flight Deck when explicitly selected or verified
  in use and a supported host subagent route otherwise. Fresh workers perform
  specific phases. Starting, waiting and cleanup-unknown coordinators occupy
  capacity. Parallel shared-branch submission uses one exclusive turn.
  The native sequential batch validates the finite selection and GitHub
  dependency evidence before admission; a cycle or unavailable evidence
  blocks kickoff, and a pending external prerequisite holds its dependent.
  See the [route contract](https://github.com/sebastienlevert/workloom/blob/1379e8c2da44efd3940cfc78b2716c142b1148f5/skills/factory/SKILL.md)
  and [batch implementation](https://github.com/sebastienlevert/workloom/blob/1379e8c2da44efd3940cfc78b2716c142b1148f5/com.github.copilot/extensions/factory-draft-runner/v2/batch.mjs).
- **Bind each handoff.** The [v2 workflow](https://github.com/sebastienlevert/workloom/blob/1379e8c2da44efd3940cfc78b2716c142b1148f5/com.github.copilot/extensions/factory-draft-runner/v2/workflow.mjs)
  owns Discover, Plan, Review, Build, Test, Address, Prove and Deliver.
  Plan evidence is private by default; optional authorized publication is a
  distinct effect. The skill-led Implement route still requires its verified
  plan comment. In v2, a bounded Plan review may carry unresolved concerns
  into Build; it does not fabricate approval, and candidate review still applies.
  Local validation receipts bind the exact candidate and required commands.
  Head/base, acceptance or policy changes invalidate affected handoffs, not
  every unrelated receipt. Public progress does not disclose private Plan
  material or establish delivery. See
  [v2 handoff and review contract](https://github.com/sebastienlevert/workloom/blob/1379e8c2da44efd3940cfc78b2716c142b1148f5/skills/factory/references/autonomous-runner-v2.md)
  and [PR #270](https://github.com/sebastienlevert/workloom/pull/270).
- **Resume, release and reset.** `status` inspects the existing item/batch;
  `resume` or `--continue` reuses its identity, worktree, budget and endpoint.
  A lost write reply is reconciled, not blindly replayed. An explicit release
  can free a settled member without marking it delivered. `--reset --dry-run`
  previews native jobs; confirmed reset fences only owned runs and preserves
  issues, PRs, worktrees and history. Uncertain effects remain held. A native
  batch advances on verified attributable merge, closure and settlement, not
  draft, green CI, or queue admission. See
  [reset implementation](https://github.com/sebastienlevert/workloom/blob/1379e8c2da44efd3940cfc78b2716c142b1148f5/com.github.copilot/extensions/factory-draft-runner/v2/reset.mjs).

## Verification and limits

Run `node --test tests/factory-v2-autonomous.test.mjs tests/factory-v2-batch.test.mjs tests/factory-scenarios.test.mjs`.
The [native regressions](https://github.com/sebastienlevert/workloom/blob/1379e8c2da44efd3940cfc78b2716c142b1148f5/tests/factory-v2-autonomous.test.mjs)
cover denied/unknown effects, consent, dependency waits, reset and candidate
freshness. Use the [Factory guide](../docs/factory-guide.md) for offline scenario
commands. Harness results do not certify live Flight Deck or GitHub execution.
Unsupported native rules, uncertain ownership, stale policy and inaccessible
host capabilities are holds, not a promise that every route can continue.

After the source snapshot, the authoring rename kept existing v1 owner pins
usable. The [adapter](../com.github.copilot/extensions/factory-draft-runner/adapter.mjs)
reconstructs only the previous issue-owner references for full-digest comparison,
then uses the canonical route in resumed prompts. Unrelated owner drift still
holds. Exercise the legacy resume and pinning cases in
`tests/factory-draft-runner.test.mjs` before changing those handoffs.
