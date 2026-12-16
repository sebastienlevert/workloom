# Run Workloom Factory

Factory turns an issue or a finite set of issues into verified PR outcomes. A
**Factory batch** coordinates the work. Each admitted issue gets one **feature
executor** (also called a feature coordinator), its own task worktree and plan
comment, and one PR. The coordinator uses bounded **phase workers** for
implementation, review, and other delivery steps.

These examples are requests to the installed Workloom skill, not shell commands.
Replace `owner/repo`, issue numbers, and batch IDs with yours. In GitHub Copilot
CLI, select `/workloom:factory` to invoke the bundled skill. See the [Factory
reference](../skills/factory/SKILL.md) for its complete option contract. This
guide covers the bundled Factory entry point at the source revision below; a
proposed workflow or unavailable backend is not supported execution.

## Start with one issue

```text
/workloom:factory owner/repo#123
```

Use an open issue in a repository you can access. Factory verifies the target
and eligibility, then coordinates planning, implementation, review and proof.
With no delivery flags, it stops at a verified **draft PR**. Fresh runs
use regular subagents on hosts with the required model, nested agent and
messaging capabilities. `--dry-run` previews that selection and does not
deliver. Missing capability or uncertain ownership holds the run rather
than falling back to native workflow execution. Check the returned
batch ID, issue, plan comment, draft PR and validation evidence. A running
executor or a pushed branch alone is not a completed item.

On GitHub Enterprise, select the repository using its real host or verified
Git remote. Factory binds all [issue, PR and API operations](../skills/setup-repo/references/github-target.md)
to that host. GitHub.com and Enterprise runs can coexist without sharing
reservations, including when their repository names and issue IDs match.

## Observe and resume the same run

```text
/workloom:factory --status
/workloom:factory status <run-id>
/workloom:factory owner/repo#123 --resume
```

Use the original session. Progress and the final handoff identify the issue,
verified PR, phase, next action, elapsed time, model/effort and measured AIC
when the host exposes it. Unavailable usage is not a zero reading. Per-issue
JSONL under `~/.workloom/logs` survives a resumed turn; the
[subagent run contract](../skills/factory/references/subagent-runs.md#status-recovery-and-reporting)
describes the schema and file name. Log failures do not change delivery.
If an agent handle or write result cannot be recovered, stop and inspect the
original effect. Do not start a replacement or assume agents survive a host
restart. Old native runs continue through the compatibility owner.

For a subagent-only batch, the stock `resetPreview` helper is read-only for
both `--reset` and `--reset --dry-run`. It reports a hold when it cannot
verify native inventory; an eligible tail is not a completed stop. A host
with verified inventory still cannot stop the tail without a genuine human
confirmation tied to that request. Inspect the recorded run in its original
parent session and leave the tail pending unless that host can verify both.
This accepted stock limitation is not reset consent. Offline tests of the
[supported SDK adapter](../skills/factory/references/subagent-runs.md#stop-a-never-admitted-explicit-tail)
do not establish stock CLI support.

## Configure phase routing

Fresh runs resolve their phase profile in this order:

1. `.workloom/factory.json` at the exact trusted base commit of the target
   repository. Commit this file to the target base to share it with the team.
2. `~/.workloom/<host>/<owner>/<repo>/factory.json`, for personal repository
   overrides. Use the canonical hostname and repository names,
   for example `~/.workloom/github.com/owner/repo/factory.json`.
3. `~/.workloom/factory.json`, for global Workloom defaults.
4. The [bundled defaults](../skills/factory/config.json).

The first actual Factory run seeds the global file from bundled defaults if it
is absent. Status, dry runs, and canceled configuration do not write it.
Repository and personal files are never created automatically. Sources merge
per setting: a higher-priority file overrides only the fields it supplies.
Unsafe, unreadable or invalid files block rather than falling back. Omit a role
or field to inherit it. This partial example changes only planning's model:

```json
{
  "version": 1,
  "phases": {
    "planning": { "model": "gpt-6.2-sol" }
  }
}
```

Use an exact model ID or a family selector such as `claude`, `gemini`,
`openai`, `microsoft`, or `xai`. The explicit object form is also supported:
`{"model":{"family":"claude"},"reasoningEffort":"high"}`. Factory filters the
current host catalog to that family and to models supporting every configured
effort. Other families select the highest numeric version, then a known tier preference
(for example Opus over Sonnet/Haiku), then the lexicographically first ID.
An unavailable or ambiguous family blocks; Factory never switches providers.

The `microsoft` family is limited to `mai-code-2-flash`, `mai-code-2`, and
`avocet` (MAI Code 2.1). The fallback order is Flash, MAI Code 2, `avocet` for
coordinator/delivery; MAI Code 2, `avocet`, Flash for implementation/proof;
and `avocet`, MAI Code 2, Flash for planning/review. Factory filters out
models that are absent or cannot support all configured efforts, then applies
that order without crossing providers. The configuration schema reports
availability for each member; an unadvertised model is not selected. The exact
internal ID `avocet` is not inferred from the display name or `mai-code-2.1`.

This complete example shows all six roles. Check the native host's advertised
selectable model catalog and supported reasoning levels before using these
example IDs and levels. An unsupported default or escalation blocks launch.

```json
{
  "version": 1,
  "phases": {
    "coordinator":    { "model": "gpt-6.2-sol", "reasoningEffort": "low" },
    "planning":       { "model": "gpt-6.2-astra", "reasoningEffort": "high", "escalationEffort": "xhigh" },
    "implementation": { "model": "gpt-6.2-sol", "reasoningEffort": "high" },
    "review":         { "model": "gpt-6.1-terra", "reasoningEffort": "high", "escalationEffort": "xhigh" },
    "proof":          { "model": "gpt-6-luna", "reasoningEffort": "medium", "escalationEffort": "high" },
    "delivery":       { "model": "gpt-6.2-sol", "reasoningEffort": "low" }
  }
}
```

The [phase-worker contract](../skills/factory/references/phase-contract.md#phase-ownership)
maps operations to roles for regular subagents and Flight Deck; the
[runner mapping](../skills/factory/references/draft-runner.md#repository-phase-routing)
covers its extra validation, review publication and delivery operations. These
are not additional configuration keys. The file configures routing and the
optional native Test deadlines below, never permissions, delivery, process
policy or correction budgets. Factory pins the chosen
profile before launch. Edits affect new runs, not a resumed run's selections.

Use `/workloom:factory --configure` for guided global or repository edits.
It shows current and inherited values, previews the exact destination, and
writes only after confirmation. The helper's `--schema` output is generated
from the same settings and host catalog used by routing. Repository edits
must be committed to the trusted base separately; configuration does not
commit, push, or start a Factory run.
To reset one field to its inherited value, send `null` for that field in the
patch; the helper removes the override rather than writing a null setting.

The helper is also available directly:

```text
node <workloom>\skills\factory\scripts\config-editor.mjs schema
node <workloom>\skills\factory\scripts\config-editor.mjs inspect --scope global
node <workloom>\skills\factory\scripts\config-editor.mjs preview --scope global --input <patch.json>
node <workloom>\skills\factory\scripts\config-editor.mjs apply --scope global --input <patch.json> --expected <revision> --confirm
```

If the deterministic runner cannot launch a worker with its pinned model and
reasoning level, it pauses instead of substituting another pair. Once the pair
is available again, use `--runner --resume` on the original issue in the same
session. The runner keeps its original profile and reuses completed phase and
review lens results. It does not replay an uncertain write.

New single-issue deterministic runs can
[correct a malformed worker reply in the same run](../skills/factory/references/worker-recovery-v1.md)
without restarting upstream phases. A corrected review publication requires
positive native evidence that the original attempt made no write. If a write
may have happened, Factory only verifies the existing effect.

A settled Triage retry can have one separate Implement-only successor under
fresh explicit `--runner --retry` authority. Factory requires the unchanged
accepted plan, current original scope, and exact settled native evidence that
the worker stopped before any implementation effect. It can verify the bounded
historical packet-hash checks without running the captured commands; other
shell activity is not eligible. The new worker receives a checked reply token,
then verifies the original plan and live gates before writing. No Triage or
Plan publication repeats, and the selected delivery endpoint does not change.

## Native Test ownership and deadlines

Existing native v2 admissions can pin controller-owned validation protocol 1. Build and
Address workers perform focused checks and commit scoped source changes; controller
Test owns the required stable-candidate full gate and publication. Loading a source
owner skill does not add another full-suite owner. Standalone Implement/Address and
repositories requiring independent validation retain their own gates.

The admitted runner defaults allow 30 minutes per command, with one minute for
`git diff --check` and five minutes for `npm run validate`. Set exact-label
overrides in `.workloom/factory.json` on the trusted target base:

```json
{
  "version": 1,
  "phases": {},
  "validation": {
    "timeoutMs": 1800000,
    "commandTimeouts": { "npm test": 1200000 }
  }
}
```

Deadlines are positive integer milliseconds, at most one hour. Unknown fields,
malformed/denied inputs and invalid deadlines hold rather than falling back.
This changes deadlines, not required executables/arguments or check coverage.
Native Test reads repository overrides from the exact base being validated;
admitted runner defaults survive continuation. Older admissions without the
protocol retain their earlier deadline/receipt interpretation.
Deadline overrides are repository policy, not personal routing settings:
personal routing files containing `validation` are rejected rather than
silently suggesting that native Test used them. Unsafe/mis-cased parent or
leaf paths hold; they are not treated as verified absence.

Current receipts bind candidate/base trees, check definitions, deadline source,
Node/platform and an opaque environment fingerprint; no raw environment is stored.
Only current controller-bound positive evidence is reused. A timeout, launch
failure or unknown execution holds without speculative Address work or a
source-correction charge. A settled nonzero test failure still routes to scoped
repair. Missing validation never permits publication.

An interrupted intent or unverified process settlement blocks another writer or
Test across continuation. Do not delete the intent or assume that killing a shell
proves its descendants stopped. In-process coordination is not a cross-process
lock; original native ownership and durable receipts still apply.

In Workloom itself, `npm test` is the quick contract and Factory smoke gate;
`npm run test:full` adds the exhaustive repository regression suite. This does
not change any other repository's Test command or trusted gate requirements.
For focused iteration on validation and owned integration:

```text
node --test "--test-name-pattern=#277|#206" tests/factory-v2-autonomous.test.mjs
```

The owned-sync negative matrix retains all 16 cases. `competing intent`, `stale
target`, `stale PR head`, `live predecessor`, and `partial resolution claim` use
the offline workflow harness and fail before Git witness inspection. The other
11 retain real Git coverage for terminal outcomes, bytes, index, line endings,
merge state, origin and branch ownership. Real fixtures observe the immutable
clean published prelude once during setup, then use live Git after target
movement. Each writing case owns an out-of-checkout repository/journal; top-level
group concurrency is two and the negative matrix concurrency is three.

## Choose the endpoint and execution mode separately

| Request | Endpoint |
| --- | --- |
| `/factory owner/repo#123` | Draft without Ship. |
| `/factory owner/repo#123 --ship --mode draft` | Draft after [Ship](../skills/ship/SKILL.md) review and proof; no readying or merge. |
| `/factory owner/repo#123 --ship --mode ready` | Ready for review, not merged. `--mode ready` without Ship also selects ready, through Factory's own path. |
| `/factory owner/repo#123 --ship` | Guarded merge through Ship. `--merge` implies `--ship --merge`; legacy `--mode merge` selects the same endpoint. Native and repository gates still apply. |
| `/factory owner/repo#123 --runner --mode ready` | The deterministic runner verifies the same PR, then marks it ready for review without approving or merging it. |

The deterministic runner also accepts `--mode draft` and explicit `--merge`.
With neither option, it uses the [trusted-base `FACTORY.md` default](../skills/factory/references/ready-runner.md),
or draft when no default is set. A repository default cannot authorize a merge.

New runs use a [review panel](../skills/factory/references/review-panel.md):
Architecture challenges the design, Engineering checks correctness, and
Security reviews trust boundaries defensively. Factory publishes one combined
COMMENT on the exact candidate. The repository can configure lenses; advisory
feedback does not block a passing delivery gate.

On a new run, `--review-lens-concurrency 1` keeps reviews serial; the default
requests up to three simultaneous read-only lenses. This does not change
`--max-agents`, which controls feature admission. A parallel runner batch can
use spare capacity within its existing native worker ceiling only if the host
explicitly approves concurrent workers. A total worker allowance is not a
concurrency limit. Single-issue and sequential runner starts retain their
one-worker ceiling. A model coordinator uses the worker slots its parent
reserves for its admitted feature generation. When a later feature refills
that slot, it inherits the same capacity only after the prior grant settles.
Without verified capacity, stay serial where safe; unresolved worker ownership
holds the item. The [scheduling contract](../skills/factory/references/review-scheduling.md)
also applies after corrections, and resumed runs preserve their original pin.

New deterministic runs [loop back on actionable feedback](../skills/factory/references/feedback-loop.md).
The planning owner corrects private drafts before publication. After draft PR
publication, a demonstrated defect goes back to the same authoring owner and
the corrected head gets fresh verification. Ambiguous writes, external
blockers, or exhausted budgets remain holds.

Before publishing a new runner plan, Factory compares the independent Triage
assessment and private-plan inventory of [execution prerequisites](../skills/factory/references/capability-holds-v1.md).
New model-coordinated admissions pin the same `capabilityProtocol: 1` through
executor and phase starts. Resuming a verified legacy run does not change its
planning order or existing fingerprints.
A required native capability triggers critique even with no recorded risk
signals; a feature that will implement the capability does not need it to
exist today. For example, “Worker reports: Decision-only execution.
Declaration validation is not runtime enforcement” directs the host owner to
provide supported read-only evidence for that phase. The hold, progress and
final report distinguish the worker's observation from verified evidence.
A settled native-access hold can report the missing read-only observation
and the host owner's next action, including when a corrected read returns a
diagnosis bound to its verified correction start. A recovery worker's hold
does not settle a previous write or authorize a replay.
The deterministic runner does not have an independent, attempt-bound native
verifier for these prerequisites. If a checked private plan declares one, the
runner holds before reserving Plan, even if the draft calls its path
`native-read-only`. The consuming-phase guard still covers already published
plans and phases reached before publication, such as private base revalidation.
If refreshed Triage first identifies a prerequisite of base revalidation, Factory holds the
transition, including when it recovers a saved passing receipt. A declared
verification path, a checked plan hash, and a worker attestation are not runtime
proof. A prior dispatch without a settled result remains unresolved and is not
replayed.
Missing detail stays unavailable; neither a diagnostic nor its reference
grants permissions, validates enforcement, or authorizes a retry.

Use an explicit ordered list to run a batch. Sequential is the default; adding
`--sequential` is equivalent. An unfinished item pauses the next admission.

```text
/factory owner/repo#123 owner/repo#124
```

Use explicit parallel execution only for independent work, and provide a
positive finite `--max-agents`:

```text
/factory owner/repo#123 owner/repo#124 --parallel --max-agents 2
```

Parallel does not grant merge authority. Waiting or unverified-cleanup
executors still use a slot. When merge is selected, Factory grants one
exclusive turn for submission to the shared branch.

For dynamic selection, use a bounded triaged backlog in one repository:

```text
/factory owner/repo --auto --limit 3
```

`--auto` is merge-only and accepts no explicit issue list. Without `--limit`,
it admits at most five new issues. That total differs from both the parallel
slot cap and the per-issue correction budget. Factory selects again from
current eligible work only under its admission and verified-release rules.

## Know who is running and who needs input

- **Native subagents:** Factory uses the host's completion notifications and
  the original parent verifies the executor's result. It does not add a
  polling schedule.
- **Flight Deck selected or verified in use:** Factory uses one coordinator
  session per admitted issue and one bounded checkpoint in the original
  Factory parent to reconcile those sessions. The checkpoint is not a
  completion signal and does not automatically close sessions.
- **Selected host path unavailable:** Keep the batch ID and read the exact
  hold. An advertised but unusable Flight Deck backend is not permission to
  silently fall back to subagents. If parent continuation is unavailable, the
  batch pauses for supported resume.

For example, if the status identifies a required repository approval, ask the
eligible reviewer to review the exact PR; don't reply with a new merge flag
or start another batch. If a coordinator requests missing acceptance context,
answer the scoped request in the original Factory parent. Tool permissions
and required independent reviews remain separate from delivery intent.

## Check status, recover, or stop

Use `/workloom:factory --status` with no issue or batch ID to check what is
active in this Copilot CLI session. The read-only snapshot shows one row per
verified native Factory run, including one row for a [Factory batch](../GLOSSARY.md#factory-batch):

| Issue | PR | Current step | Status | AI credits used so far | Elapsed |
| --- | --- | --- | --- | --- | --- |
| #123 | — | Implement | Running | 1.2 (native total) | 1m 30s |
| #124; #125 | #42; — | #124: Review; #125: Plan | Waiting for input | Unavailable | 2m 4s |

The snapshot includes running runs, runs waiting for input or launch approval,
and paused, halted or error runs that the host says can resume. It excludes
completed runs (even those that completed with a blocker), cancelled and
nonresumable runs, superseded attempts, other sessions, and legacy coordinators
without a native run. A batch shows a bounded sample of its active or held
items and a queued count, not one row per issue. If no active or held items
are verified, the Issue column shows up to three queued issue links. If there
are no queued items, it shows up to three verified batch member links instead.
In either case, it counts any additional issues. If the list is incomplete,
the report says so and keeps the rows it could verify.

Elapsed time is measured from the recorded run start to observation. AI
credits use the exact native run total or measured direct-worker usage when
the total is unavailable. Partial coverage and unmeasured values are labeled.
The command never starts, resumes or watches work.

Use the original owner to read one issue's details. The native route uses
the self-healing autonomous runner (`workloom-factory-v2`), which handles base
sync, test/review/CI repair loops, and policy-gated delivery; see the
[autonomous runner v2 reference](../skills/factory/references/autonomous-runner-v2.md).
With `/workloom:factory 227 228-231 --merge`, Factory verifies the
explicit same-repository list and orders it by GitHub blockers and `Depends on`
declarations. Cycles or unverifiable relationship reads stop preflight. An
undelivered external prerequisite holds its dependent without adding another
issue. Only a verified merge, issue closure, and settled native run release
the active slot. Use `/workloom:factory status <batch-id>` or
`/workloom:factory #227 --continue` in the original session; do not resubmit the list.
See [sequential merge batches](../skills/factory/references/autonomous-runner-v2.md#sequential-merge-batches).
The legacy batch controls below are unchanged.

```text
/factory status <batch-id>
/factory resume <batch-id>
/factory stop <batch-id>
```

Status is read-only. Check the exact issue and slot for the executor, PR and
pending gate. For example, if the merge submission response was lost, inspect
that PR and resume the **same** batch from its original authorized session.
Resume reconciles the existing executor and candidate before new work. Queue
admission is not merge; verify the native merged state and merge commit, and
check source-issue closure where applicable. Never submit the merge again just
because the response was missing.

Stop marks that batch inactive and asks its exact executors to stop new writes
and reconcile their owned jobs or queue intent. It preserves delivered work and
worktrees. Silence does not prove cleanup, so do not start a replacement while
the previous state is unknown.

See the [Factory skill](../skills/factory/SKILL.md), [Ship skill](../skills/ship/SKILL.md),
and [Workloom glossary](../GLOSSARY.md) for the precise contracts and terminology.

## Run offline Factory scenarios

From the repository root, using Node 22 or newer:

```sh
node scripts/factory-scenarios.mjs clean-draft
node scripts/factory-scenarios.mjs lost-implement-reply
node scripts/factory-scenarios.mjs --all
```

The scenarios exercise the real [Factory draft runner](../GLOSSARY.md#factory-draft-runner),
workflow adapter, and journal with a simulated host and skill owners. Each run
gets a disposable journal that survives only its own simulated restart. The
runner makes no GitHub or model calls and does not use credentials, permissions,
or the live scheduler. A matching hold is a test pass, not delivery.

To add a case, copy [clean-draft.json](../tests/fixtures/factory-scenarios/clean-draft.json)
to a new lower-case, hyphenated name in `tests/fixtures/factory-scenarios`.
This minimal example defines seven worker outcomes and ten ordered observations:

- `scope` binds a synthetic repository, issue, and base SHA. The driver fixes
  the endpoint to draft and supplies the synthetic actor, branch and checkout.
- `protocol` selects risky-plan critique, review panel, and inline or simulated
  separate validation. Set `"recovery": "current"` to enable both phase-start
  and worker-recovery protocols, as in a fresh Factory run. Omit it or use
  `"legacy"` for fixtures that exercise the earlier path.
  `limits` sets the pinned correction budget and independent dispatch and
  resume ceilings.
- `outcomes` supplies one row per actual call, in order: `["triage", "pass"]`
  is a single reply; `["plan", "write"]` commits a simulated effect before
  replying. A `finding` row adds a cause. Use a numbered attempt for later
  revisions, and `:lens:engineering` for an individual review lens.
- `events` lists write attempts whose reply is lost after the effect. Include
  a matching `["implement@reconcile", "read"]` outcome for each such write.
- `expected` lists the exact ordered trace and the verified candidate or the
  phase and reason for a hold. Compare dispatches and effects separately. Do
  not copy a new trace into expectations before checking it against the case's
  intended behavior.

For example, `lost-implement-reply` commits one simulated draft PR, then the
current recovery protocols reconcile the same attempt within the same
activation, without a second write or a resume (identities abbreviated):

```text
dispatch native-run:implement:execute plan=0de87ad…
write native-run:implement draft-pr pr=12 base=aaaa… head=bbbb… branch=feat/7-scenario plan=0de87ad…
lost-reply native-run:implement
dispatch native-run:implement:reconcile plan=0de87ad…
read native-run:implement pr=12 base=aaaa… head=bbbb… branch=feat/7-scenario plan=0de87ad…
```

The runner checks that the journaled result binds to the reconcile start. This
scenario uses a non-risky plan, so it does not depend on private Critique handoff
changes. The legacy `interrupted-write` scenario exercises a halt and resume
with the same journal before its reconciliation read.

A mismatch stops at the first difference, even if the terminal state would
match. For example: `clean-draft: response #5: expected review-2; actual native-run:review:execute`.
Run the printed replay command to retry only that case. The catalog also
covers a private plan revision, multiple validated repairs, and exhaustion of
the shared correction budget.

These results test orchestration, journal recovery and simulated write ordering.
They do not measure model quality or verify live worker file access, host
permission enforcement, or actual GitHub delivery.
