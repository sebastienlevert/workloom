# Bounded Review sweeps and exact-PR watch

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
5. For explicitly authorized recurrence, use only a scheduler the host
   supports and verify its receipt. Reconcile an unknown start before
   retrying, and stop the matching run on request or at its endpoint. Do not
   launch a separate CLI or shell loop as a substitute.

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
