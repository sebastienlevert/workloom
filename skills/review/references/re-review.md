# Re-review authored changes

## Bind the two reviews

Recover the relevant review and stable finding IDs. Record the previous and
current host, repository, PR, head, actual target branch and base revision,
merge-base, reviewed scope, material checks and relevant feedback. Resolve the
actual target for each revision; never substitute a default branch. Do not mix
unrelated reviews or decide equivalence from a matching head alone.

## Compare the two PR-side patches

Use verified local objects or a host comparison with complete, paginated
evidence. For Git, run these as separate commands (fill in verified values):

```text
git merge-base --all <old-base> <old-head>
git merge-base --all <new-base> <new-head>
git diff <old-merge-base> <old-head> --
git diff <new-merge-base> <new-head> --
```

With a unique merge-base for each pair, compare the actual hunks and resulting
trees, including renames, deletions, reversions and dependent behavior. If
there are multiple possible merge-bases, do not pick one arbitrarily; use
the host's verified comparison or disclose that attribution is incomplete.

| History | How to attribute changes |
|---|---|
| Linear author-only push | First establish ancestry (`git merge-base --is-ancestor <old-head> <new-head>`), the same reviewed merge-base, and no integration or foreign commits in the segment (inspect `git log` and the commits). Only then is a head-to-head diff sufficient. |
| Rewrite or rebase | If available, `git range-diff <old-merge-base>..<old-head> <new-merge-base>..<new-head>` is a comparison hint. Check the actual hunks and trees even if the commits appear equivalent. |
| Merge or base advance | Identify both parents and the resulting tree. Compare the result against each parent with `git diff <parent> <merge> --` and against the two PR-side patches. Use `git show --remerge-diff <merge>` if supported as an aid for a two-parent merge. Look for an authored resolution even when it takes one parent's hunk and drops prior author behavior. Use the parent/tree/hunk evidence if the optional command is unavailable or inconclusive. |
| Revert or removal | Compare both patches to detect behavior that disappeared or was restored. The new patch may be empty even though author work changed. |

An unchanged authored patch does not make the integration risk or check state
unchanged. Report target-only changes and check-status movement separately;
verify affected integration without attributing the target's work to the author.
Patch IDs, filenames, commit lists and range-diff alone do not prove equivalence.

If old objects are missing, ancestry is ambiguous, a required comparison fails
or evidence is truncated, do a **fresh review of the verifiable current scope**
and state what could not be attributed. An unavailable delta is not an empty
delta; incomplete current coverage cannot support a clean verdict.

## Recheck findings and reuse only identical input

- Verify each prior finding as **fixed**, **partially fixed**, **still present**,
  or **unable to verify**, with current evidence. Keep unresolved IDs even if
  the authored delta is empty or the old line disappeared. A changed line is
  not proof of a fix.
- For the same surface, investigate consequential new defects only in authored
  changes and their interactions with the fixes. Do not reopen unrelated old
  nits. If scope expands, add only the [lenses](evidence.md#route-by-directly-affected-behavior)
  needed for the newly affected behavior.
- After successful reads show identical candidate, scope, findings, feedback
  and material check evidence, reuse the existing receipt or link; do not
  repeat review or publication. A moved head or base, changed checks on the
  same head, new feedback or changed scope requires affected reassessment.
  If posting was uncertain, let [Post](../../post/SKILL.md) reconcile its
  receipt before retrying instead of rerunning Review.
- Fold the authored delta, prior finding dispositions, any new findings and
  separately assessed integration/check changes into the [report](report.md).
