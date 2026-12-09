# Merge-dependent acceptance

The pinned merge runner can separate candidate proof from acceptance that
requires the actual merge. This does not override trusted approval policy.

- **Plan:** Identify a check as post-merge only when its trigger or target
  provably requires the actual merge (for example, a first Pages deployment
  triggered only by the default-branch push). In the verified full plan, record
  why each check cannot run earlier, the read-only observation and expected
  result, and how to correlate it with the merge commit. Return up to five
  distinct check descriptions (each at most 300 characters) in order as
  `postMergeChecks`. Omit the field when no checks qualify. A failed, stale,
  missing or inconvenient pre-merge check does not qualify.
- **Plan critique and Implement:** Verify the exact plan and separation; do
  not implement against a plan that hides pre-merge gaps or lacks an observable
  post-merge result. Normal implementation and review requirements still apply.
- **Prove:** Exercise every pre-merge criterion on the exact candidate and
  publish the proof with its normal checker and media requirements. In that
  record's limitations and on the PR, explicitly disclose the exact planned
  deferred checks as pending, not passed. The positive delivery proof covers
  the pre-merge acceptance only. Return the same `postMergeChecks` array only
  after reading back the verified plan and the checker-verified proof comment.
  In read-only recovery, verify the existing comment and its limitations;
  never republish. No other acceptance gaps are authorized.
- **Draft assessment, merge readiness and Ship:** Recheck the exact plan,
  proof comment, and disclosed deferred checks. Proceed only if the base
  policy permits this scoped proof and all other gates pass. Do not use this
  to substitute for required validation, review, approvals or native checks.
- **Verify merged outcome:** After independently verifying the actual merge
  and original issue closure, verify every deferred check against that exact
  merge commit, not the PR test SHA or an unrelated release. Return an ordered
  `postMergeEvidence` array with each original `check` and a verified evidence
  `source` (at most 512 characters). If a deployment is pending, use an
  available bounded native wait on that exact run. Return a hold if evidence
  is unavailable or unsuccessful. Never re-submit a merge or redeploy as part
  of verification. A hold after merge is not delivery success.
