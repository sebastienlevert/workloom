# Quality-first correction cycles

The correction maximum is a ceiling, not a target. Stop as soon as current
acceptance and selected-endpoint gates pass; do not spend spare cycles on polish.
This contract applies to Factory-bound repairs through the existing owners.
It does not create another review pipeline, timer, worker fleet or merge authority.

## Preserve one bounded budget

New admissions use `limits.correctionCycles` from the pinned
[config.json](../config.json), or the owner's explicit finite override.
Record that maximum once and share consumed/remaining counts with every phase.
Resume and handoff use the recorded maximum, not an edited file's new default.
Legacy profiles without a configured limit require their verified recorded
maximum; missing evidence is not a guessed cap or fresh allowance.

The dependency-free resolver can inspect bounded budget metadata:

```text
node <toolkit>\skills\factory\scripts\phase-config.mjs <config.json> --budget <budget.json>
```

For a new admission, an empty budget object selects the configured default;
immediately persist its returned maximum and zero consumption. Thereafter
`budget.json` must contain both `maximum` and `consumed`. Missing either field
is an incomplete record, not permission to reset consumption or choose a new cap.
An explicit new-run override also supplies both fields with zero consumption.
`exhausted: true` stops new
corrective source edits even when the command itself successfully reads the
metadata. Counts never become negative or reset on a phase, model, commit or CI run.
This result is not permission, completion proof or an account spending budget.

One cycle remains one coherent correction batch followed by affected
verification, including unsuccessful batches. Initial implementation,
read-only investigation/review, waiting and unchanged probes do not consume
correction cycles. Do not split one causal fix into a separate cycle per file
or reviewer comment. Actual source-writing correction batches still count;
do not relabel retries as investigation to avoid the cap.

## Diagnose, consolidate, correct and verify

1. **Use current evidence.** Collect known consequential findings for the exact
   head/base and required checks, with complete relevant replies. Deduplicate
   equivalent concerns and group symptoms by stable root cause. Preserve each
   finding's disposition; a grouping is not permission to ignore scope or gates.
2. **Explain the failure before editing.** Record the observed trigger, expected
   invariant, causal evidence, smallest complete fix and checks that can refute
   it. Reuse existing reproduction/results. If the cause is still a guess, do
   one bounded targeted diagnosis through the existing owner rather than another
   speculative patch. Missing input/access or a stable owner decision is a
   blocker, not a reason to spend more cycles.
   For reviews that bind [evidence-led correction admission](review-repair.md),
   require its exact-candidate Council packet before dispatch; neither another
   replan nor a review summary substitutes for material progress.
3. **Fix the cause in one batch.** Include necessary dependent callers, state
   paths and regressions together. Address all currently understood related
   findings before validating; do not interleave a commit/test loop per symptom.
   Unrelated improvements remain outside this issue.
4. **Verify only changed inputs.** Batch affected selectors in the existing
   runner, reuse valid unchanged checks and current native CI when permitted,
   and run remaining mandatory gates. A new phase, model or review clock does
   not itself invalidate evidence. Publish/review the stable candidate once;
   missing/stale/failed acceptance is never a passing result.
5. **Decide from observations.** Record resolved/unresolved invariants and
   findings, actual verification, consumed cycles and next necessary work.
   Continue within the recorded maximum when meaningful corrections are still
   making verified progress. Do not declare progress from another commit,
   renamed finding or a green unrelated check. Stop immediately on the endpoint.

## Separate productive work from a stalled cause

The [process contract](process-contract.md) adds a separate related-invariant
convergence gate. Individually passing tests do not prevent replanning when new
neighbouring findings continue in the same unresolved invariant group.
Record one increment per touched group/source batch, then evaluate its pinned
threshold and verified replan watermark before another implementation attempt.
Do not relabel findings, reset counts or treat a new model as a new allowance.

Ship's existing three-consecutive-unsuccessful-repairs guard for the same root
cause remains independent of the total correction maximum. Keep the cause key
stable across model/phase/commit changes; only actual resolution of its failed
invariant clears that cause's failed streak.

After repeated failure, require new causal evidence before another source
attempt. In particular, diagnose after the second unsuccessful same-cause
attempt instead of taking a blind third. Reuse the diagnosis if its inputs and
cause are unchanged; do not repeatedly spawn diagnostic workers. At the existing
stall threshold, pause repair with the concrete blocker rather than using the
larger total budget to bypass it.

An exhausted correction budget can still allow read-only review, proof of an
already-working candidate and eligible closure under existing gates; it does
not authorize another fix. One evidenced transient CI rerun retains the
existing separate allowance, never an endless test-until-green loop.

Report actual cycles, outcomes, elapsed/native AIC and validation reuse through
existing progress. This is a convergence strategy, not measured proof that
future agents will complete every feature in fewer cycles.
