# Bounded Review sweeps and recurrence

## One-off or recurring repository sweep

A sweep needs an explicitly selected repository and a bounded selection. An
explicit recurring sweep additionally needs a cadence and retained action
scope. A queue request alone creates no schedule. Publication remains advisory
unless explicitly authorized for the exact scope and event.

1. Enumerate the selected repository's open PRs with explicit pagination.
   Prioritize review-requested items, then follow-ups, then other selected
   work. Stay within the user's selection and host budget. A failed later
   page leaves the sweep incomplete with an unknown remainder; it is not an
   empty queue or evidence that all items were reviewed.
2. Skip self-authored and draft PRs in automatic sweeps unless explicitly
   requested for advisory review. Confirm the item is open and the current
   head/base before reviewing or handing off to Post.
3. Recover review state from existing evidence or authorized task state. Key
   it by host, repository, PR, head, base and reviewed scope; include finding
   IDs, relevant feedback and checks. Skip unchanged work only after successful
   reads establish the same evidence. For changed input, use
   [re-review](re-review.md). Do not store credentials or private traces.
4. Report **reviewed**, **skipped** with reasons, **blocked** with the missing
   evidence, and **remaining** (or **unknown** if enumeration failed). State
   applied limits; do not claim a partial sweep is complete.
5. For explicitly authorized recurrence, run one bounded sweep now under the
   same scope and report its result before scheduling repeats. Use only a
   scheduler the host supports and verify its receipt. Reconcile an unknown
   start before retrying, and stop the matching run on request or at its
   endpoint. Do not launch a separate CLI or shell loop as a substitute.

## Explicit single-PR recurrence

For a request such as “review `owner/repo#123` every 6 hours,” bind one verified
PR and an explicitly requested, host-supported cadence. Retain the requested
cadence and any endpoint; do not substitute `--watch` backoff or expand to a queue.
If the target or cadence is unclear, the cadence is unsupported or conflicts
with `--watch`, or a caller already owns recurrence, create no schedule.

At setup, reconcile any matching job before repeating work. For a new run,
verify the current candidate and complete one bounded review or re-review now,
under the same scope and publication authority. Reuse an existing review receipt
only on verified unchanged evidence. Preview, plan and dry run create no schedule
or post. If the initial pass is blocked, report the blocker; do not defer that
pass by scheduling it.

After the initial pass, use only the host's supported scheduler to schedule
repeats. Bind its ticks to the same exact PR, review scope and publication
authority. Verify the schedule receipt; reconcile an uncertain start rather
than creating a duplicate. Stop only the matching run on request or at its
endpoint, including when the PR closes or merges.

On each tick, verify the recorded authority, target and current candidate. Run
at most one bounded review or [re-review](re-review.md) on changed evidence;
reuse the receipt on verified unchanged input. Do not publish unless
the user explicitly authorizes publication for the recurring scope and event.
Keep authorized publication with Post; a tick starts no new schedule. Preview,
plan and dry run create no schedule or post.

## Exact-PR watch

`--watch` applies to one exact PR, never a repository. Review now, then wait
**1h, 2h, 4h, 12h, then daily**, following the [shared backoff
contract](../../address/references/watch-contract.md). A newly actionable event
inside the recorded scope resets the next interval to **1h**. Unchanged
evidence does not trigger a new review or post. Use [re-review](re-review.md)
when input changes and retain whether `--post` was expressly selected.

`status` and `stop` affect only this skill's matching owned run. Local or
ordinary one-PR review starts no schedule, and previews start no posts or
schedules. When Ship or another caller owns recurrence, make one bounded
pass under its recorded authority and do not create a child schedule.
