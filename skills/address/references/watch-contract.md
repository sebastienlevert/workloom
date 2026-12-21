# Opt-in PR-operation watch

Shared by [address](../SKILL.md), [resolve](../../resolve/SKILL.md) and
[review](../../review/SKILL.md). These are skill-request options, not executable CLI
flags. An ordinary invocation without `--watch` makes one bounded pass.
Installation, an internal owner call, preview or plan/dry-run never starts jobs.
This contract does not apply to [Review's explicit single-PR recurrence](../../review/references/sweep.md#explicit-single-pr-recurrence)
or change Ship's separate watch lifecycle.

## Cadence and authority

Run the selected operation once immediately. After that pass finishes, schedule
the first repeat in **1h**. While no new actionable GitHub activity is detected,
use the next wait after each repeated pass:

| Consecutive quiet repeat | Wait before the next repeat |
|---|---|
| 1 | 2h |
| 2 | 4h |
| 3 | 12h |
| 4 and later | 24h |

These are successive waits, not offsets from startup. **Newly detected GitHub
activity requiring action within the recorded operation/scope resets the next
wait to 1h (stage 0)**, whether the resulting pass repairs, remains pending or
reports a blocker. Subsequent quiet checks back off again through 2h, 4h, 12h
and 24h. At the daily stage, continue every 24h while enabled.
There is no implicit 24h expiry or clean-PR handoff. Honor an explicit user stop
or lifetime; native session lifetime, permissions and terminal guards still apply.
Do not silently accelerate polling or apply ship's 5m/15m defaults.

Classify activity at the scheduled check, not through an unrequested real-time
subscription or extra polling job:

| Operation | New activity that can require action |
|---|---|
| Address | New/edited in-scope feedback or replies, or a revision/check change that makes a scoped concern newly actionable. |
| Resolve | A target advance not yet incorporated, or new/edited integration/conflict feedback requiring assessment or a reply. |
| Review | A new head/authored delta, affected base/integration change, or feedback/check evidence that requires reassessing the recorded review scope. |

Use native event/concern IDs plus meaningful input fingerprints to distinguish a
new actionable change from reobserving one. An unrelated push, generic PR
`updatedAt`, duplicate feedback, this run's own push/reply/review, an equivalent
already-reviewed candidate, an unchanged pending check or stable blocker does not reset the timer.
Continuing the same pending repair alone does not reset it either. An incomplete
or failed read is unknown, not proof of actionable activity or an idle PR.
Do not consume unobserved changes; a later complete read may identify them.

Recurrence grants only repeated execution of the selected operation on one exact
PR, under its original constraints. It does not add fixes or publication to an
advisory review, comments to conflict-only resolve/address, or approval, readying,
merge or account-switching authority. Review publishes only with recorded
`--post` or other explicit publication authority, through the
[post](../../post/SKILL.md) owner after reviewing. Post itself has no watch.
A selected finding/comment scope does not become all PR feedback.
Keep ordinary native tool approvals; never enable unattended permissions.
If another orchestrator already owns recurrence for this operation/PR, reuse its
owner context and report that lifecycle; do not start an overlapping child watch.
Do not silently adopt or cancel another operation's, session's or user's jobs.

## Recoverable session state

Before the immediate pass, recover any matching run and list native schedules.
Keep one JSON record per session/host/repository/PR/operation in the persistent
session artifact directory, outside source worktrees. Retain:

- Unique run ID, session binding, absolute state/contract paths and actual skill
  invocation; exact canonical PR URL/host, identity, head repository/ref, base
  branch, task worktree and permitted effects/concern selection. Record review's
  publication choice (off or explicit `COMMENT`/other authorized event), `--post`
  and other non-scheduling owner options; do not infer them from recurrence.
- Starting/active/rescheduling/stopped/blocked/closed/merged status, explicit
  lifetime if any, current stage (0 through 4), completed-pass timestamp and
  next-due timestamp. Stages select waits `[1h, 2h, 4h, 12h, 24h]`, capped at 4.
- Current scheduler ID and verified creation/cancellation receipts, unique
  generation token, and any pending transition's next stage/token/interval.
- Last observed revisions, relevant feedback/check/finding fingerprints,
  dispositions, repair-attempt budget and verified commit/reply/thread receipts.
  Retain the last classified activity fingerprint, whether it requires a reset,
  and any pending reset event until its scheduler transition is verified.
  Review retains reviewed head/base/scope, finding IDs, result/evidence references
  and any post owner's verified publication receipts.

Do not store secrets, full API pages, raw comments/logs or copies of source in
this ledger. Persist intent before scheduler writes and receipts after readback.
Local state proves neither remote effects nor authority. Reconcile uncertain
scheduler/publication outcomes before retrying. Repeated `--watch` for the same
operation/target returns the existing status/next due; it does not rerun kickoff,
reset the stage or create a second job. Changed scope needs explicit renewal and
reconciliation of the existing run before replacement.

## Native scheduling, not a polling loop

Use the host's supported scheduler. For Copilot, fetch this build's `/every`
documentation first. With `manage_schedule`, use `list`, `create` with `interval`
and `prompt`, and `stop` with an actual recorded ID. Never execute slash commands
through a shell. No shell sleep loops, background daemons, cron, extra CLI
sessions, GitHub Actions watchers or schedules created merely to test the skill.

Create one interval job at `1h` after the immediate pass, read back its exact
ID/prompt/interval and persist them before reporting watching. Bind each prompt
to the absolute state path, run ID, generation and exact operation/PR:

```text
For PR-operation run <run-id> at <absolute-state-path>, generation <token>,
follow <absolute-contract-path>. Preflight the recorded session, identity,
authority, schedule and exact <host>/<owner>/<repo>#<number>. Run at most one
due bounded <operation> pass without --watch, preserving recorded non-scheduling
options including review's --post, only for changed or pending scoped
work. New actionable GitHub activity resets the next wait to 1h; otherwise
advance the recorded backoff even on a no-op. Persist activity/effect receipts.
Reconcile/replace only this run's scheduler job for the next interval.
No new scope, approval, readying, merge, other sessions or child schedules.
```

After each tick, select stage **0** for newly detected actionable GitHub activity;
otherwise select **min(current stage + 1, 4)**. Persist `rescheduling` with that
stage, the classified activity/reset reason and a new generation token. Stop the
old job and verify its absence **before** creating the replacement at the
selected wait (`1h` on reset; otherwise `2h`, `4h`, `12h`, then `24h`). Schedule
each new wait from completion, not the old timer's origin. Advance/activate the
stage only after verified creation. This replacement is owned lifecycle work,
not an additional watcher. Do not retain an hourly timer that skips intervening
hours, invent an unsupported update action, or use self-paced `wakeup` for these
long waits: it is only for an already-running self-paced loop and is capped at
one hour in the current host tool.

On failed/uncertain stop or create, reconcile by recorded ID and exact
run/generation/prompt before retrying; do not guess an ID or issue a blind second
create. If cancellation cannot be verified, create no replacement. A recovered
`rescheduling` run completes only its pending transition, not the owner pass
again. Missing capability or unrecoverable receipts/state leaves watching
blocked, with known owned jobs cancelled where possible. Report uncertainty,
not an active watch or a shell fallback.

## Tick, status and stop

1. Read the record before GitHub access. Require matching session/run/generation,
   verified current scheduler ID, active status, unexpired explicit lifetime and
   due timestamp. Stale generations, early/duplicate ticks or stopped runs do
   no owner work and cannot recreate jobs. Recover `rescheduling` as above.
2. Verify identity, open PR, actual head repository/ref, base branch and worktree
   ownership before mutation. Closed/merged PR, changed identity/target, lost
   authority or unusable state deactivates the run and cancels its owned job.
   Head/base SHA movement alone is normal: refresh evidence and classify whether
   it requires scoped action; do not reset solely because a SHA changed.
3. Read the smallest complete relevant delta. Unknown/truncated evidence is not
   unchanged. Run the owner without `--watch` for one bounded scoped pass only
   when work is new or still due; otherwise quietly advance the interval.
   For review, preserve its recorded publication choice: review first, then invoke
   post only when authorized; never start a second publication timer. Reconcile
   pending/uncertain publication through post using current review evidence,
   without rerunning an unchanged review just to retry its delivery.
   Persist the new activity fingerprint and reset decision so a repeated snapshot
   cannot reset the timer again; retain any pending reset through recovery.
   Reuse current checks and verified receipts, refresh guards before writes,
   and preserve unrelated dirty work and concurrent pushes.
4. Verify effects, persist the completed pass and perform the scheduler
   transition above. Never catch up missed ticks, poll checks inside a pass or
   repeat equivalent comments/commits/reviews. After three unsuccessful repairs
   for the same root cause, block that repair until new evidence or an owner
   decision; resetting the watch timer never resets this repair budget. Idle observation
   may continue, without repeating a stable blocker report or decision ask.

`/<operation> status <PR>` verifies the matching record, native ID/interval and
PR state, returning active/blocked/stopped, current wait and next due; it creates
no job or GitHub mutation. `/<operation> stop <PR>` marks that run inactive
**before** cancelling and verifying only its recorded/pending owned jobs.
Re-read active state before every mutation and replacement creation so an
already-dispatched tick cannot restart a stopped watch. Never claim uncertain
cancellation succeeded. User stop prevents any later pass or rearm.

Report startup IDs/next due, actual changes, changed blockers and terminal
states; idle ticks are quiet. Watches are session-scoped, not a durable service:
session shutdown does not promise future daily execution. Resume only on an
explicit request after state/receipts, authority and capabilities are recovered.

## Contract scenarios

| Observed at a scheduled check | Next wait/result |
|---|---|
| Quiet checks after kickoff | 1h, then 2h, 4h, 12h, 24h, 24h. |
| New actionable feedback at the daily stage | One scoped pass, then 1h; the next quiet check uses 2h. |
| Target advance during a resolve watch | Integrate once under existing authority, then 1h; its own push does not reset the following check. |
| New candidate during `/review --watch` | One scoped re-review, then 1h; findings stay in chat without publication authority. |
| New candidate during `/review --watch --post` | Review first, then post that completed result once through post; one shared timer and a 1h reset. |
| Review inputs and publication receipts are unchanged | No review or post; advance the stage, capped at 24h. |
| Duplicate feedback, unrelated push or unchanged pending/blocked work | Advance one stage, capped at 24h; no repeated reset or mutation. |
| New activity is actionable but a material decision prevents repair | Record the new blocker and reset once to 1h, without resetting the repair budget. |
| A stopped run observes actionable activity or a reset creation times out | No restart after stop; uncertain creation recovers only the recorded transition, not another owner pass/reset. |
