# Factory execution and recovery

[Coverage index and source revision](README.md) ·
[Related decision: controller and worker separation](../adr/0003-factory-controller-and-workers.md)

## Observed contracts

- **Select before admission.** `/workloom:factory` accepts a verified issue or
  bounded issue selection and normalizes the delivery endpoint independently of
  execution mode. The default is one issue and draft; ready stops at ready;
  `--merge` and merge-selecting `--ship` require the original actor and
  conditional consent. Fresh requests use the regular subagent intake,
  including sequential lists and explicit capped parallel modes. A denied,
  unsupported or uncertain capability holds, never selects native workflow
  execution. Existing native admissions keep their original engine and
  recovery. See [shared intake](../skills/factory/scripts/intake.mjs) and the
  [subagent run contract](../skills/factory/references/subagent-runs.md).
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
  previews native jobs only after verifying no active, pending or unknown
  regular subagent owners. Confirmed reset fences fresh claims during native
  abandonment and preserves issues, PRs, worktrees and history. Uncertain
  effects remain held. A native batch advances on verified attributable merge, closure and settlement, not
  draft, green CI, or queue admission. See
  [reset implementation](https://github.com/sebastienlevert/workloom/blob/1379e8c2da44efd3940cfc78b2716c142b1148f5/com.github.copilot/extensions/factory-draft-runner/v2/reset.mjs).
  For a subagent-only stop, the stock preview is read-only and reports the
  missing inventory rather than an empty native roster. With verified
  inventory but no request-correlated human confirmation, the owning
  dispatcher reports a separate hold. Both leave the original item and tail
  unchanged. The accepted limitation grants no consent; a capable-host SDK
  fixture does not establish stock support.
- **Project observability separately.** Regular subagent control records live
  in the original session and bind each reservation, launch/start and effect
  to the exact run/item/attempt. Live, status, terminal and durable JSONL use
  the same sanitized projection. Missing optional telemetry remains
  unavailable; missing ownership or evidence for a required effect holds.
  Logs do not grant authority or reconstruct damaged control state.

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
