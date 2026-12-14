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

1. **Use current evidence.** Use the Council write-up and independently verified
   checks for the exact head/base and policy. Preserve each distinct finding and
   disagreement: location, stable invariant, trigger, expected and observed
   behavior, reliable evidence, impact justifying severity, and untested inputs.
   Deduplicate equivalent reports and group symptoms by stable root cause
   without collapsing different obligations. P0 is a
   critical failure (for example unauthorized effects); P1 is a material
   correctness, acceptance or required-gate failure. Prioritize P0 before P1.
   Verified non-blocking improvements are P2; unsupported suspicions are
   inspection gaps, not defects or repair authority.
2. **Explain the failure before editing.** Record the observed trigger, expected
   invariant, causal evidence, smallest complete fix and checks that can refute
   it. Reuse existing reproduction/results. If the cause is still a guess, do
   one bounded targeted diagnosis through the existing owner rather than another
   speculative patch. Missing input/access or a stable owner decision is a
   blocker, not a reason to spend more cycles.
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

Before each source dispatch, including on resume, run the shared read-only
admission helper:

```text
node <toolkit>\skills\factory\scripts\correction-admission.mjs <packet.json>
```

Supply `findings`, `attempts`, and `options` from the exact current receipts.
Use one finding row with `id`, stable kebab-case `invariant`, `text`, and
`classification` per distinct finding. `options` binds `candidate` (headSha,
baseSha, and policy/review input identity `inputs`) and `remaining`. For each
prior actual dispatch preserve its admission `receipt` and observed `status`;
an interrupted write is `unknown` until read-only reconciliation proves its
effect. Do not clear the attempt because the head, model, phase or plan changed.
Use this decision with the existing convergence, authority and budget gates,
not instead of them.

| Classification | Evidence and routing |
| --- | --- |
| `source` | Verified P0/P1. Supply `location`, `impact`, `untested`, `evidenceKind` (`observed` or `live`), stable evidence `source`, concrete `observation`, smallest `correction` and decisive `check`. Dispatch only on `repair`. Give the same worker the ordered groups and all distinct IDs. Reproduce the failure before editing; verify both rejection and intended success at the real affected entry point on the resulting commit before the next required panel. Persist candidate-bound check commands/results. |
| `receipt` | A stale or missing read-only receipt. Supply the same evidence and rationale fields, with `missing`, `owner` (or `unknown`), and `reopen` instead of `correction`/`check`. On `refresh`, use only that owner, not Address. |
| `external` | A policy, authority or other outside prerequisite. Use the same fields as `receipt`. On `hold`, name exactly what is missing and who can provide it. Reopen only on new eligible live proof; a supported path, fixture or declaration is not that proof. |
| `improvement` | Verified P2 only. Include a stable `findingKey` and the source evidence, impact and verification. It does not schedule repair, review or block any delivery gate. |

After the read-only owner verifies materially new live evidence, supply it as
`options.refresh` with the exact `candidate` and `receipts` (each finding `id`
and new `classification`). Supply already-used evidence identities in
`options.used`. `reassess` permits one current independent review, not Address,
proof or delivery. Persist the consumed evidence identities.

On `stalled`, use one bounded causal diagnosis, not another speculative edit or
full panel. To repeat a correction, bind a material new source and observation
to the prior attempt's evidence identity (`classification.previous`); they must
make a specific safe correction testable. A new commit, reworded finding,
model or valid replan alone does not count. Always
diagnose after the second unsuccessful same-cause attempt even when prior
repairs had different evidence. The pinned replan threshold and Ship's
same-cause stall guard still apply. On `inspect` or `reconcile`, refresh only the missing review or effect
evidence; do not treat an unknown effect as a no-effect retry.
In native Factory v2, a current sealed mixed review can route the verified
source subset through the same admission checks without first classifying
every other finding. Keep the remaining findings open and give Address only
diagnostic context for them. This does not waive bound receipt/external holds,
causal repeat checks, or independent review of the full outstanding ledger.

For each deferred verified P2, delegate to the existing issue-creation owner
under repository policy. Create or reuse one same-repository issue keyed to
the underlying finding, with public evidence, impact, verification and the
canonical source review/PR link. Record the issue link in the Council write-up
or delivery handoff. Reconcile uncertain creation read-only before another
write. Report an unavailable owner, policy or unresolved receipt as a separate
tracking gap, not a gate failure. Never implement those follow-ups implicitly.

An exhausted correction budget can still allow read-only review, proof of an
already-working candidate and eligible closure under existing gates; it does
not authorize another fix. One evidenced transient CI rerun retains the
existing separate allowance, never an endless test-until-green loop.

Report correction cycles, full panels and dispatches by disposition separately
from observed time to hold/delivery and measured native AIC. Mark missing
measurements unavailable. Synthetic fixture counts are not active phase time,
credits, or proof that future runs will be faster.
