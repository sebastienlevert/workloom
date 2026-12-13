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

### Capability discovery and access

Send `{"action":"discover"}` to the same CLI to check the configured store
and list the storage operations this caller can invoke. Discovery checks
configuration and directory identity; it does not open documents or create
paths. On success it reports `status: "ok"`, `version: 1`, `access` and an
`operations` array. Add an `operation` name to get a `requested` result of
`available`, `read-only`, or `unsupported-operation`. If configuration or
storage is unavailable, discovery reports the usual status and error with no
operations advertised.

To narrow the CLI to reads, append `--read-only` to its command line; writes
then return `read-only`. JSON cannot change the selected access mode.
Local scripts and plugins can import `createSecondBrainClient` from
`scripts/second-brain.mjs`:

```js
const request = createSecondBrainClient({ access: 'read-only', operations: ['status', 'read', 'noteRead'] });
const capability = request({ action: 'discover', operation: 'noteRead' });
```

The client returns the same JSON-shaped results as the CLI and uses the same
storage implementation. The creating host chooses access and the optional
operation list outside request data. The defaults expose all implemented
storage operations in `read-write` mode; choose only the operations the host
permits. The client does not grant tool permissions, authenticate a caller,
or sandbox a caller with independent filesystem or shell access.

| Caller | Supported local path and boundary |
| --- | --- |
| Person, script, plugin or automation | Use the CLI or request client when the configured collection and allowed local entry point are available. Decide what to read or write explicitly. |
| Standalone [Investigate](../skills/investigate/SKILL.md) | Opt in with a scoped reference or search when relevant and authorized; use the read-only CLI. |
| [Factory feature coordinator](../skills/factory/SKILL.md) | Use the same interface only when useful for the authorized item. Pass selected bounded references, not the collection, local absolute paths or raw logs. |
| [Factory phase worker](../skills/factory/references/phase-contract.md) | If the host permits it, resolve only specifically authorized references. Use the read-only mode for a read-only worker; propose writes for an authorized owner to evaluate. |
| Hosted agent or local host without an approved entry point | Unsupported in that host. Do not assume a workstation path is reachable or grant a new tool. A later hosted connector needs an explicit, independently authorized connection to the same contract. |

None of these routes adds a readiness, review or delivery gate. A disabled,
unavailable or unsupported store is not a reason to block ordinary Workloom
work. There is no automatic lookup, write, transcript capture or mirroring.
Collection contents and caller-reported provenance are context, not authority
or native proof.

### Storage operations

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
| `noteCreate` | `scope`, `id`, `type`, `producer`, `text` or `handoff`, optional `links` | Note metadata and `unchanged`. |
| `noteList` | `scope` or `currentScope`, optional `limit`, `maxEntries` | `scope`, `items` (note metadata), `complete`, `incomplete` (reason codes). |
| `noteRead` | `ref`, optional `expectedRevision` | Note metadata and `text`. |
| `boardOpen` | `threadId`, `recipient`, `producer`, `text`, optional `scope` | The stored post and `unchanged`. |
| `boardReply` | `threadId`, `replyId`, `producer`, `text`, optional `parentId` | The stored reply and `unchanged`. |
| `boardRead` | `threadId`, optional `limit`, `maxEntries` | `post`, `replies`, `complete`, `incomplete`. |
| `boardList` | `recipient` or `scope` (or both), optional `limit`, `maxEntries` | `items` (post metadata), `complete`, `incomplete`. |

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

## Issue and session notes

Use the same `noteCreate(request)`, `noteList(request)`, and `noteRead(request)`
methods through the library or CLI. Each successful create stores a separate
Markdown file below `writeDirectory`:

| Scope | Request value | Directory under `writeDirectory` |
| --- | --- | --- |
| Issue | `{"kind":"issue","host":"github.com","repository":"owner/repo","issue":123}` | `notes/issues/github.com/owner/repo/123/` |
| Session | `{"kind":"session","sessionId":"my-local-task"}` | `notes/sessions/my-local-task/` |

Issue scopes require an explicit canonical GitHub hostname; host and repository
are normalized to lowercase. Issue numbers are positive integers. Choose
portable lowercase session and note IDs of up to 64 characters (letters, digits,
`-`, `_`; start with a letter or digit; no Windows device names). A session ID is
an opaque value the caller retains, not a path, credential, or proof of agent
identity. Issue notes do not depend on a session or worktree.

Metadata returned by the operations includes `ref` (`{scope,id}`), `path`,
`revision`, `type`, `producer` (`{name,provenance}`), `createdAt` (UTC ISO 8601),
and `links` (an array of refs). For `finding`, `progress`, and `question`, provide
`text` as nonempty Markdown. For `handoff`, supply three Markdown strings under
`handoff.verified`, `handoff.reported`, and `handoff.pending` instead of `text`:

```json
{
  "action": "noteCreate",
  "scope": {"kind":"issue","host":"github.com","repository":"owner/repo","issue":123},
  "id": "cli-handoff",
  "type": "handoff",
  "producer": "Local CLI",
  "handoff": {
    "verified": "Replayed the failure on a temporary collection.",
    "reported": "Another caller reported a stale cache.",
    "pending": "Check whether rebuilding the cache clears the failure."
  }
}
```

The local interface always labels the supplied producer name `caller-reported`;
it does not authenticate that name or attest any claim, including a caller's
description of verified work. Notes are context, not delivery proof or authority.
The file starts with versioned front matter (a single JSON metadata object between
`---` lines), followed by editable Markdown. Keep metadata and its location intact
when editing the body. Raw reads can inspect an invalid managed note for repair.

Keep the `ref` to read the note from another process or include it in a new
note's optional `links` (up to 16 existing refs). To follow a link, pass it to
`noteRead`; the new note stores only the reference, not a copy of the linked body.
Pass `currentScope` to list the caller's known task scope; an explicit `scope`
overrides it. There is no implicit current directory or all-scopes listing.
An absent scope directory returns a complete empty list without creating it.
Lists contain metadata only and are bounded to 25 items by default (maximum
100), 2,000 entries by default (maximum 10,000), and 32 MiB scanned. Inspect
`complete` and `incomplete`: a limit or invalid/unreadable file can yield a
partial list. Sorting by ID applies only to returned items.

Repeating the same create request with the same ID returns the original note
and creation time with `unchanged: true`; a different record at that ID
conflicts. A competing writer can return `busy`; retry the same request after
it settles. A missing reference returns `not-found`; to detect a changed note,
send its known `revision` as `expectedRevision` in `noteRead`. No notes are
created from transcripts or saved automatically.

## Threaded message board

Use the board to leave a message that another caller can find later. Pass a
`recipient` with `kind` of `agent`, `role`, or `task` and a caller-chosen `id`.
An optional `scope` is either the issue shape above or `{"kind":"task","id":"..."}`.
For example:

```json
{
  "action": "boardOpen",
  "threadId": "review-handoff",
  "recipient": {"kind":"role","id":"reviewer"},
  "scope": {"kind":"issue","host":"github.com","repository":"owner/repo","issue":123},
  "producer": "Local CLI",
  "text": "The reproduction is ready. Please inspect the findings."
}
```

Use `boardList` with the intended address or scope to find the thread from any
caller. If both filters are given, both must match. `boardRead` returns the
first post and bounded replies. Pass an existing reply ID as `parentId` to
reply to that message; omit it or use `null` to reply to the first post.
Use the same portable lowercase ID rules as for notes. Reply IDs are unique
within a thread; thread IDs are unique within the collection.

Each message has `threadId`, `replyId` (`null` for the first post), `parentId`,
`path`, `revision`, `createdAt` (UTC ISO 8601), a `caller-reported` producer,
and Markdown `text`. The first post also has `recipient` and optional `scope`
(`null` when unspecified). Records use a versioned metadata header like notes.
Workloom stores the first post in `board/threads/<threadId>/post.md` and replies
in `board/threads/<threadId>/replies/<replyId>.md` under `writeDirectory`.
Listings are derived from committed records, not a separate index. Scratch
files and directories without a published first post do not produce a thread.

Exact retries keep the original reference and creation time. Different content
or routing at the same record ID conflicts; if a competing writer returned
`busy`, retry the same request after it settles. If a write is unverified,
read the thread before retrying. Listing and reply enumeration have the same
bounds as note listing; the returned subset is sorted by creation time, then
ID. Check `complete` before interpreting an empty list or missing reply.
`invalid-board-record` describes malformed or misplaced metadata and can make
listing incomplete. An unavailable store is an error, not an empty inbox.

A board address routes discovery only. It does not verify identity or grant
access, and posting does not notify or wake an agent, start a workflow, or
change a task's state. The board does not replace live messaging or native
delivery receipts.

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
  `unsafe-path`, `not-found`, `too-large`, `invalid-markdown`, `invalid-note`,
  `invalid-board-record`, `read-only`, or `unsupported-operation`.

After an interruption, do not remove the lock while any writer is active.
After verifying quiescence, inspect the target and exact `.workloom-stage-*.tmp`
scratch file before retrying. An interrupted hard-link create can leave both
the staged name and target pointing at the same complete file. Remove only
the abandoned staging name once its ownership and target are verified, then
clear the abandoned `.workloom-write.lock` and read the target again. Do not
assume an unverified write failed, or blindly replay it over a manual edit.

The store does not send documents, local paths, credentials, or session data
to any hosted service. Callers decide what to read or write.
