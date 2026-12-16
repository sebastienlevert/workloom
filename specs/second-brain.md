# Local second brain

[Coverage index and source revision](README.md) ·
[Related decision: one local capability](../adr/0005-local-second-brain.md)

## Observed contracts

- **Connect and discover.** The user's `~/.workloom/config.json` selects one
  existing absolute collection root and one relative write directory. No config
  means disabled; no repository or request override exists. Use the
  [CLI](https://github.com/sebastienlevert/workloom/blob/1379e8c2da44efd3940cfc78b2716c142b1148f5/scripts/second-brain-cli.mjs)
  with one JSON request/response, or import the
  [local client](https://github.com/sebastienlevert/workloom/blob/1379e8c2da44efd3940cfc78b2716c142b1148f5/scripts/second-brain.mjs).
  `discover` checks availability and permitted operations without opening
  documents or creating paths. The host decides read-only and optional operation
  access outside the request. This is not authentication or a shell sandbox.
- **Read and write.** Paths are relative Markdown references; a scoped search
  returns bounded matches and explicit completeness, not a global ranking.
  Writes are below the configured write directory. Create does not overwrite;
  update checks the expected revision and an exact retry can report unchanged.
  Links, path escapes, stale updates and replaced roots fail closed. Staging
  is not a published record.
- **Specialized records.** Durable memory edits named entries in `memory.md`
  without replacing unrelated prose. Issue/session notes carry scoped metadata
  and links; issue identities remain host-qualified. Board threads retain
  recipients, replies and parent links. Opening a thread or replying persists
  data, not message dispatch or participant/session control. The
  [guide](https://github.com/sebastienlevert/workloom/blob/1379e8c2da44efd3940cfc78b2716c142b1148f5/docs/second-brain.md)
  owns request fields, status codes and examples.
- **Optional context.** All bundled skills reference
  [Workloom Communicate](../skills/communicate/SKILL.md) for consulting records
  and leaving deliberate handoffs. Eligible callers opt in and share bounded
  references. Read-only workers can propose writes, not acquire permission to
  execute them. Store absence does not block ordinary skill work. Collection
  content and producer metadata do not establish delivery or tool authority.

## Verification and limits

Run `node --test tests/second-brain.test.mjs` with isolated collections. The
[regressions](https://github.com/sebastienlevert/workloom/blob/1379e8c2da44efd3940cfc78b2716c142b1148f5/tests/second-brain.test.mjs)
trace cross-caller persistence, disabled and read-only discovery, path escapes,
competing writers and interrupted stages. [Issue #231](https://github.com/sebastienlevert/workloom/issues/231)
and [PR #259](https://github.com/sebastienlevert/workloom/pull/259) describe the
local integration boundary. A hosted connector and automatic mirroring are not
established by that evidence; no real collection is needed for this verification.
