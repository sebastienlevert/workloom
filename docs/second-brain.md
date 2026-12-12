# Shared Markdown store

Workloom can read an existing Markdown collection and write under one dedicated
subdirectory. Configure it once at `~/.workloom/config.json` (the current user's
home directory). Create or edit that file explicitly; Workloom never creates or
modifies it. Preserve other user settings when adding `secondBrain`:

```json
{
  "version": 1,
  "secondBrain": {
    "root": "C:\\Notes\\Collection",
    "writeDirectory": "Workloom"
  }
}
```

Use an existing absolute directory for `root` and a nonempty slash-separated
relative path for `writeDirectory`. The root itself cannot be a link. There is
no repository, current-directory, or request-level override. With no
configuration or no `secondBrain` section, the store is disabled. No other
Workloom feature needs to enable it.

## Local interface

Run `node <workloom-installation>\scripts\second-brain-cli.mjs` with one UTF-8
JSON request on standard input. It emits one JSON response on standard output.
It works from any directory on Node.js 22 or newer, with no dependencies,
network calls, or agent session. A caller can also import `openSecondBrain`
and `SecondBrainError` from `scripts/second-brain.mjs` and invoke the same
operations synchronously. The library returns operation data and throws a
`SecondBrainError` with `code` and `status` on failure. A connection uses the
configuration loaded at open; reopen it after an intentional settings change.

| Action | Request fields | Result data |
| --- | --- | --- |
| `status` | None | `version`, `writeDirectory`. Does not create anything. |
| `read` | `path` | `path`, `revision`, `text`. |
| `search` | Optional `scope`, `query`, `limit`, `maxEntries` | `matches` (`path` and `revision`), `complete`, `incomplete` (reason codes). |
| `create` | `path`, `text` | `path`, `revision`, `unchanged`. |
| `update` | `path`, `text`, `expectedRevision` | `path`, `revision`, `unchanged`. |
| `memoryRead` | None | `path`, `revision`, `text`, `entries` (`id` and `text`). |
| `memoryAdd` | `id`, `text` | `path`, `id`, `revision`, `unchanged`. |
| `memoryRevise` | `id`, `text`, `expectedRevision` | `path`, `id`, `revision`, `unchanged`. |

For example, send `{"action":"search","scope":"Projects","query":"launch","limit":10}`.
Library methods `status()` and `search(options?)` accept no required argument;
use `read(path)`, `create({path,text})`, and `update({path,text,expectedRevision})`
for document operations.

References are root-relative slash-separated paths to regular `.md` or
`.markdown` files. Subtree scopes use the same path grammar; empty scope means
the entire root. Reference strings are local to the configured collection.
Absolute paths, traversal, Windows device/stream syntax, internal scratch
names, links, junctions below the root, and multiply linked documents are not
supported. Search matches a case-insensitive literal against paths and
document text; an empty query lists documents. Search visits at most the given
entry limit (default 2,000, maximum 10,000), reads at most 32 MiB, and returns
at most 100 results (default 25). Bounded scans are not a global ranking.
Check `complete` before interpreting an empty or partial answer. Reasons are
`entry-limit`, `result-limit`, `byte-limit`, `document-limit`, `unreadable`,
and `unsupported-reference`. The store supports UTF-8 documents up to 4 MiB.
Markdown is data, including content written by a human without Workloom metadata.

## Durable memory

The memory operations use `memory.md` at the root of `writeDirectory`. Pass
the same names and arguments to the library (`memoryRead()`, `memoryAdd(request)`,
`memoryRevise(request)`) or send them as JSON `action` values to the CLI.
Reading a missing file returns an empty result with `revision: null`; it does
not create the file. The first explicit `memoryAdd` initializes it if absent,
without seeding facts. Human prose in an existing file is returned in `text`
and preserved, but is not automatically converted to structured entries.

Choose a stable lowercase ID of up to 64 characters (letters, digits, `-`, `_`;
start with a letter or digit). Keep that ID when correcting or superseding the
entry. For example:

```json
{"action":"memoryAdd","id":"migration-check","text":"Run the smoke test after migrations. [Decision](https://example.com/decisions/2)"}
```

Entries remain ordinary editable Markdown between reserved standalone markers:

```markdown
<!-- workloom:memory:v1:migration-check -->
Run the smoke test after migrations. [Decision](https://example.com/decisions/2)
<!-- /workloom:memory -->
```

Use normal Markdown links for optional provenance. Only the targeted entry body
changes on revision; other bytes in the file stay intact. Entry results use LF
and omit trailing line breaks; writes use the file's line endings. Keep marker
lines intact and close code fences in an entry. Malformed, nested, or duplicate
managed markers return `memory-format-conflict`; use `read` with the file's
relative path to inspect and correct the raw Markdown explicitly.

Adding the same ID and body again is an unchanged success. To replace a
different body, pass the `revision` from `memoryRead` as `expectedRevision` to
`memoryRevise`. A stale revision conflicts rather than overwriting manual
changes. An exact retry of an already-applied revision is an unchanged success
even if its old revision is stale. An uncertain write can be reconciled by
reading the entry before retrying. Callers choose what to save. Memory is
context, not current verification, policy, or permission; nothing is captured
or injected into prompts automatically.

## Write and error semantics

Create uses an atomic no-overwrite publication; update requires the exact
`revision` from a prior read. A revision is the lower-case SHA-256 of the
exact UTF-8 bytes, including line endings. If the desired bytes are already
present, a retry succeeds with `unchanged: true`; it does not claim who wrote
the matching content. An update after an observed manual edit returns
`conflict`. Calls never create documents outside the configured write directory.
Create may create missing directories inside the configured path.

Cooperating writers share an exclusive lock inside the write directory.
Complete contents are staged next to the target, flushed, then published by
hard link (create) or atomic replacement (update). The filesystem must support
those operations; there is no in-place fallback. Successful writes have a
content readback. A local editor that ignores the lock can modify the file
after verification or race the final revision check; callers must coordinate
with such editors for a strict compare-and-swap guarantee. Do not relocate
directories or change the filesystem namespace during a write. The store is
not a sandbox against another process running as the same user.

The CLI returns `status: "ok"` plus result data, or an `error` code and message.
`disabled` is a normal status (exit 0); the other failure statuses exit 1:

- `conflict`: `conflict` for a changed/missing update target or existing
  different create target; `busy` for an active or interrupted writer;
  `memory-format-conflict` for an ambiguous managed memory file.
- `unavailable`: `unavailable` for missing, changed or unusable storage;
  `write-unverified` when publication cannot be confirmed.
- `error`: `invalid-config`, `invalid-request`, `outside-write-scope`,
  `unsafe-path`, `not-found`, `too-large`, or `invalid-markdown`.

After an interruption, do not remove the lock while any writer is active.
After verifying quiescence, inspect the target and exact `.workloom-stage-*.tmp`
scratch file before retrying. An interrupted hard-link create can leave both
the staged name and target pointing at the same complete file. Remove only
the abandoned staging name once its ownership and target are verified, then
clear the abandoned `.workloom-write.lock` and read the target again. Do not
assume an unverified write failed, or blindly replay it over a manual edit.

The store does not send documents, local paths, credentials, or session data
to any hosted service. Callers decide what to read or write. Notes, message-board
schemas, and other caller integrations belong to their own features.
