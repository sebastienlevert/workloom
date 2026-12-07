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
/factory owner/repo#123
```

Use an open issue in a repository you can access. Factory verifies the target
and eligibility, then coordinates planning, implementation, review and proof.
With no delivery flags, it stops at a verified **draft PR**. Check the returned
batch ID, issue, plan comment, draft PR and validation evidence. A running
executor or a pushed branch alone is not a completed item.

On GitHub Enterprise, select the repository using its real host or verified
Git remote. Factory binds all [issue, PR and API operations](../skills/setup-repo/references/github-target.md)
to that host. GitHub.com and Enterprise runs can coexist without sharing
reservations, including when their repository names and issue IDs match.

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

New deterministic runs [loop back on actionable feedback](../skills/factory/references/feedback-loop.md).
The planning owner corrects private drafts before publication. After draft PR
publication, a demonstrated defect goes back to the same authoring owner and
the corrected head gets fresh verification. Ambiguous writes, external
blockers, or exhausted budgets remain holds.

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

## Replay draft runner scenarios offline

From the repository root with Node 22 or newer:

```text
node scripts/factory-scenarios.mjs clean-draft
node scripts/factory-scenarios.mjs --all
```

The [Factory draft runner](../GLOSSARY.md#factory-draft-runner) uses its real
controller, workflow and journal. The test harness supplies a fake host and
worker outcomes. Each invocation uses a disposable journal; a simulated
restart reopens the same journal and keeps the same simulated publications.
The runner makes no GitHub or model requests and needs no credentials.

To add a scenario, copy [clean-draft.json](../tests/fixtures/factory-scenarios/clean-draft.json)
to a new JSON file in the same catalog. Match `name` to the filename without
`.json`. Keep the scope synthetic and draft-only. Pin the three protocols and
set finite correction, dispatch and resume limits.

A response row such as `["triage"]` supplies the ordinary passing receipt.
`["review:lens:architecture", "lens-finding", "current-evidence"]` supplies
a finding for that exact lens. Other variants are `risky-plan`, `revised-plan`,
`revise` (with a cause), `separate-validation`, `proof-finding` (with a cause),
and `recover` for an `@reconcile` attempt. An event such as
`{"after":"implement","action":"lose-reply-and-restart"}` loses the reply
after a simulated write. Add a separate `["implement@reconcile", "recover"]`
response. The runner returns the observation from that write without replaying it.

Declare the terminal result, effect counts and ordered trace separately from the
responses. A trace row is `attempt identity effect`: for example,
`publish-review H1 review-comment`. `H1` names an exact head, `P1` an exact
plan fingerprint, and `H1>H2` marks a draft update. `-` means no identity or
effect in that column. The printed trace includes the full candidate or plan
identity and the lens binding. A mismatch exits nonzero and names the first
expected and actual dispatch. Replay just that scenario by name to diagnose it.

These scenarios check orchestration and journal behavior. A simulated write or
`verified-draft` is not evidence of model quality, worker file access, or a live
GitHub result.
