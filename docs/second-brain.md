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
  different create target; `busy` for an active or interrupted writer.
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
to any hosted service. Callers decide what to read or write. Memory, notes,
message-board schemas, and other caller integrations belong to their own
features.
