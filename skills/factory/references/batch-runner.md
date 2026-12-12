# Ordered and parallel draft batches

This is the v1 draft-only runner. For explicit, dependency-ordered delivery
through guarded merge, use [native Factory v2 merge batches](autonomous-runner-v2.md#sequential-merge-batches).

Use one explicit ordered list of two to sixteen canonical open issues in the
same repository:

```text
/factory owner/repo#123 owner/repo#124 --runner
/factory owner/repo#123 owner/repo#124 --runner --parallel --max-agents 2
```

The first form is sequential. `--parallel` requires a positive explicit cap
no larger than the list, including `1` when desired. Do not combine `--runner`
batches with `--merge`, `--auto`, or other legacy execution controls. The
[single-issue runner](draft-runner.md) still offers its explicit
[guarded merge endpoint](merge-runner.md).

Follow the single-issue kickoff checks for every issue. Verify the same
repository, actor, authority reference, target branch and base SHA. Deduplicate
references before kickoff by rejecting repeated issues; do not silently change
the list. Reserve a distinct branch and sibling worktree destination for each
item, but do not create them before the owning implementation phase.
Start `workloom_factory_runner` once with `action: "start"` and `scopes`,
the ordered array of normal issue `scope` objects (`endpoint: "draft"` and
`backend: "subagent"` per item). Set `mode: "parallel"` and `maxAgents` only for
explicit parallel execution; sequential needs neither.

The batch uses one native workflow and the same pinned profile, with separate
phase receipts per issue. Each occupied slot belongs to one issue and runs one
skill worker at a time. A verified draft releases that slot immediately; the
next issue starts in original order, without waiting for other slots to finish.
A hold or interruption stops new admissions while already admitted scopes
settle their bounded work. Resume uses the same scopes, order and cap, never
replays an unresolved write, and does not manufacture missing authority.

Use `--runner --status` or `--runner --resume` with any one issue in the batch
from the same root session. That issue resolves the original whole batch and
returns ordered per-issue timelines. Never start individual replacements for
an existing batch. Partial reservation or unknown native admission is a hold.
Parallel logs explicitly name the issue and its current PR; there is no single
global current phase while several slots are active.
