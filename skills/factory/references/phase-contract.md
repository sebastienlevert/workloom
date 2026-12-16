# Factory phase workers

One persistent feature coordinator owns the item lifecycle. Fresh **phase
workers** execute bounded owning-skill work; they do not become another feature
coordinator, Factory batch, Ship scheduler or CLI session.

This is a dispatch adapter for existing owners, not a copied delivery pipeline.
Only a new actual Factory start with a verified phase binding selects it.
Standalone owners and legacy no-profile runs keep their direct execution.

## One editable model profile

[config.json](../config.json) provides all six role defaults and the bundled
process, continuation and budget settings. A new kickoff merges the routing
sources: `.workloom/factory.json` at the verified target's exact trusted
base, then `~/.workloom/<host>/<owner>/<repo>/factory.json`, then
`~/.workloom/factory.json`, then bundled defaults. Higher-priority sources
override only supplied fields. Invalid, unsafe or unreadable input blocks;
only verified absence allows fallback. The global file is seeded from bundled
defaults on the first actual Factory start, never by status or dry runs.

```text
node <toolkit>\skills\factory\scripts\phase-config.mjs --target <host> <owner/repo> <trusted-base-sha> <capabilities.json>
```

Add `--initialize` only for an actual new Factory start, not inspection or
resume. A phase model can be an exact ID or a reserved family (`claude`,
`gemini`, `openai`, `microsoft`, `xai`) in string or `{ "family": "claude" }`
form. Other families resolve deterministically: highest version, known tier, then
lexicographic ID, filtered by all configured efforts. The resolved exact ID
and family provenance are pinned; unavailable or ambiguous families hold.
The Microsoft family is restricted to `mai-code-2-flash`, `mai-code-2`, and
`avocet` (MAI Code 2.1). The fallback order is Flash, MAI Code 2, `avocet` for
coordinator/delivery; MAI Code 2, `avocet`, Flash for implementation/proof;
and `avocet`, MAI Code 2, Flash for planning/review. Factory filters all
configured efforts before applying that order and never crosses providers. It
does not infer `mai-code-2.1` from the display name.

Run the resolver under normal tool permissions. It uses host-qualified `gh`
reads and, only when applicable, the authenticated user's home. It never reads
the orchestrator's or candidate's config as the trusted repository file.
Supply the host's current advertised selectable model metadata in bounded
session-local JSON: `{"models":[{"id":"<exact ID>","reasoningEfforts":["<supported level>"]}]}`.
Do not assume model names, aliases or effort support. Missing/ambiguous models
or unsupported default/escalation efforts block before the first launch; never
silently choose another model, provider or effort. The canonical fingerprint
ignores whitespace/key ordering, not changes to effective routing. The source
SHA-256 covers the exact selected bytes. See the [configuration examples](../../../docs/factory-guide.md#configure-phase-routing).

Bind the actual authorized invocation's model/effort requirements, canonical
target/base, source kind, byte digest, effective fingerprint and resolved role
selections before creating either kind of coordinator. Keep the effective
config and binding private. Never retain a personal source path or raw file
in worker prompts, logs, GitHub publications or exported checkpoints.
Use native model/effort parameters only when user/persistent instructions and
host policy authorize those overrides. Otherwise require verified matching
native agent/profile settings; an unsupported override is a hold, not permission
to edit settings or run another CLI. Configuration is routing data, not authority.
Current native receipts must corroborate the requested model/effort; a child
report alone is not proof of native selection.

Use the same resolved pin for the run's whole lifecycle. Resume and
reconciliation do not reread sources, select alternatives or rewrite old
attempts. Verify that the host still supports the original pair before a
worker launch. The deterministic runner checks before reserving the dispatch
for each worker, including each review-panel lens. If the pair is unavailable,
hold without reserving that worker's intent. New, authorized invocations
resolve current sources. No-profile legacy runs stay on their original direct
executor path until an explicit, quiescent migration.

The same file also holds `limits.correctionCycles`. New admissions select that
default; active/caller-bound work retains its recorded maximum and consumption.
Follow the [correction contract](correction-contract.md) before source-writing
repairs. Configuration changes do not enlarge an existing repair allowance.

## Phase ownership

| Profile key | Bounded owning-skill work |
|---|---|
| `coordinator` | Item state, parent communication and Ship sequencing/checkpoint; no feature authoring. |
| `planning` | Selected-issue readiness, optional investigation, verification plan, and bound publication of the original issue's full `plan-issue` comment. No implementation edits. |
| `implementation` | `implement` and its initial validation/draft; later source-writing `resolve` or `address` work under the same issue/PR and repair budget. |
| `review` | `review` and authorized `post`; advisory findings or COMMENT, not source fixes or approval. |
| `proof` | `prove`, reusing valid tests and capturing only missing acceptance evidence. No source fixes or scheduler. |
| `delivery` | `pr` assessment/publication verification/authorized readying, eligible `approve` and guarded `merge`, using current evidence and original endpoint. No integration or source fixes. |

Each due major phase uses a fresh worker and context, not an unrelated work item
sent to an old worker. Same-phase clarification may use its known ID while it
still owns that attempt. No worker delegates further.
The coordinator does metadata bookkeeping and observations itself; it does not
create a worker per API call, probe or tool, or repeat an unchanged completed phase.

For model-coordinated bindings pinned to `capabilityProtocol: 1`, start planning
in private draft mode with no GitHub writes. The coordinator compares
independent Triage and draft assessments against the exact original acceptance,
base and full private plan under the [capability contract](capability-holds-v1.md). Missing/mismatched
assessments, unclassified prerequisites or a path that has not been
independently verified hold publication. `native-read-only` only declares a path.
If either inventory requires a capability or the pinned process
policy requires critique, obtain a distinct read-only critic's accepted receipt
for those exact inputs before authorizing publication.

Only then bind and start the Plan Issue publisher through the planning profile.
Bind the full draft fingerprint, original issue/acceptance and base, both
assessments and the accepted critique when required. Before any POST, the
publisher independently checks the live original acceptance and base, the
exact private draft bytes, the assessments and applicable critique receipt, and
live prerequisites for publication. An unassessed prerequisite in the draft
or changed or uncertain inputs hold publication. Read back an existing
identical comment instead of posting it again. Do not publish a proposal as a
substitute for the gate. Existing runs keep their pinned planning contract.

Implementation invokes plan-issue to recover/verify the exact published receipt
before edits; it does not publish a second planning comment. Contract/ADR
prerequisites retain separate owners and acceptance; their creation alone does
not unblock the item.

For a pinned process policy, the `review` profile also performs the bounded
read-only plan critique from the [process contract](process-contract.md), not
`post` or a premature PR review. Planning and critic attempts remain sequential.
Verify the exact plan/source and distinct worker identities. In capability-aware
planning, critique changes go back to the private draft and require refreshed
acceptance before publication. Reuse valid critique, not repeated review calls
or another pipeline merely because the phase changed.

## Bound launch, handoff and cleanup

The parent still admits only feature coordinators. Each occupied feature slot
reserves one coordinator and at least one worker allowance. The legacy bound
is **N coordinators + N workers = 2N**. For a fresh scheduling pin, use the
[parallel review allocation](review-scheduling.md) within verified host
capacity. The already-running parent is not a newly created child. Reserve
headroom before admission and report the feature cap and total child bound.

Keep one ordinary worker or one bounded read-only panel per feature, including
starting, waiting, blocked and cleanup-unknown attempts. Keep legacy phases
serial. For a pinned panel, hold every reserved slot until native settlement;
do not overlap that panel with authoring, proof, or Post. Distinct admitted
features may overlap within their grants.

With Flight Deck, keep one ordinary native coordinator session per worktree and
use advertised phase subagents inside it, not another Flight Deck/Copilot session
for each phase. When Flight Deck is not selected or verified in use, use the feature coordinator subagent's
advertised nested-agent capability. Verify nested depth, capacity and model
support before launch. Unavailable capabilities hold the item, without replacing
the configured feature backend or inventing native task/callback ancestry.

Only the original Factory parent owns the Flight Deck
[continuation checkpoint](continuation-contract.md). Native phase subagent
notifications return to their coordinator; no phase worker creates a Factory
schedule. Regular-subagent feature coordinators also use native notifications,
even when an unused Flight Deck plugin is installed.

The feature coordinator, not its phase workers, returns Flight Deck
[status confirmations](status-contract.md) to the original parent. Phase workers
use native completion/messages; no acknowledgement agent or scheduler is added.
Confirmation preserves the existing start, scope, budget and native gates.

Retain the coordinator's generation and immutable admitted-item binding. Before
each worker launch, reserve a unique phase attempt/generation and fingerprint a
bounded handoff:

```text
Phase readiness: batch/item/slot <binding>; coordinator <ID/generation>.
Phase/attempt <key/ID/generation>; owning skill/operation <bounded scope>.
Original issue/plan/PR <exact references>; worktree <prepared path>.
Candidate <head/base>; profile <version/effective fingerprint/source kind/source SHA-256>; role/model/effort <pinned selection>.
Capability protocol <capabilityProtocol pinned in the verified admission>.
Original request/consent <reference, actor/access, scope and selected endpoint>.
Remaining/consumed corrections <counts>; usage <original start and native binding>.
Evidence <receipt references/findings/input hashes>; return route <coordinator>.
Load this phase contract and required owners. Report ready; make no writes before start.
```

Load required skills in the worker; parent loading is not inheritance. Verify the
parent and coordinator are active and still own this admitted item. Bind the
original `capabilityProtocol` into the handoff fingerprint, verify the same pin at
start and on recovery, and return it with the phase receipt. Hold on a missing
or mismatched child pin under a current admission or on an unknown version.
Keep verified legacy fingerprints and the original planning order unchanged.
The first turn performs no writes. Record the native worker identity, requested
and effective model/effort, and readiness receipt. Then send one bound start.
Unknown creation or start remains reserved; reconcile the exact ID/receipt
before another launch.
Do not automatically replay, replace or adopt an uncertain attempt.
For a regular subagent run, the coordinator uses the
[session ledger](subagent-runs.md) to record phase intent and observations.
It never uses a log entry, an inferred model setting or an optional display
field as evidence for ownership or action authority.

Only the started worker owns its bounded phase actions; coordinator and siblings
must not simultaneously write the feature. Worker input/parent records are
read-only. Only the coordinator applies verified phase results to its item/Ship
record, and only the Factory parent changes admission/cursor/merge-turn records.
Every worker returns to the coordinator, not another feature or the parent cursor.

If a current, verified handoff includes specifically authorized local
second-brain references and the host offers an approved local entry point,
resolve them through the shared
[second-brain capability](../../../docs/second-brain.md#capability-discovery-and-access).
Use `--read-only` for read-only work. Propose a write to the coordinator
instead of opening a writable client unless the existing started scope
already authorizes that write. A worker without the entry point reports it
unsupported and continues its ordinary role. Do not probe or copy the
collection automatically, grant more tools, or treat store access as a phase
prerequisite or delivery receipt.

Return exact phase/coordinator/worker identities and generations, profile/model/
effort, candidate, action/result receipts, finding dispositions, consumed repairs,
usage/as-of/coverage and artifact/cleanup references. Verify native outcomes and
quiescence of owned commands, jobs and pending writes before releasing the phase
allowance. An idle or completed agent turn alone does not establish cleanup.
Do not close feature tabs, delete worktrees/history or terminate unknown owners.

## Evidence, reasoning and closure

Raise effort only for the configured phase's difficult reasoning, recording the
trigger, supported higher level and new selection before its bounded attempt.
Do not escalate for pending CI, missing access/input, routine metadata or merely
to spend the remaining allowance. Model/effort changes retain the same start,
scope and repair budget; they do not authorize an automatic retry or reset.

A changed candidate returns affected integration/repair to an implementation
worker and affected review/proof to their own phases. Reuse valid unchanged
checks; a new model, phase or effort alone does not invalidate evidence.
Delivery returns target movement or missing/stale proof to the coordinator,
rather than integrating, repairing or inventing proof in a cheap delivery turn.
Before another corrective source batch, apply the process helper to the
recorded budget, current plan/critic and complete invariant groups. A `replan`
decision returns to planning and the whole related coverage model without
resetting counters; source work resumes only after verified current receipts.
Classify source/test compatibility, metadata, dependency and waiting work in
existing reports, and name the unresolved invariant rather than only test counts.

Ship stays in the coordinator and owns its one checkpoint. Invoke its actual
component owners through these workers, with the same existing due-phase order,
not a second Factory review/repair/proof pipeline. Standalone Ship does not opt
into workers. A worker cannot create/rearm a watch or launch another Ship run;
pending checks/queue return to coordinator observation before another due worker.

Original consent is retained and verified through every phase. Fresh models or
review contexts are not independent GitHub approvals. Before parallel closure,
the exact delivery worker must additionally carry the coordinator's live
parent-granted merge turn, admitted item, PR and worker attempt binding.
The coordinator retains that turn while integration/review/proof are renewed;
it neither merges on the worker's behalf nor grants/releases its own turn.
Queued/unknown closure keeps feature capacity and the merge turn reserved even
when the delivery worker is quiescent and coordinator observation takes over.

Apply [task usage](../../implement/references/task-usage.md) per phase: retain
model/effort, elapsed, measured native AIC, scope/as-of/coverage and consumed
repairs in existing reports. Include retired attempts only with verified disjoint
attribution; do not add inclusive coordinator totals to their worker totals.
Usage never supplies authority, completion proof, a spending cap or another timer.
