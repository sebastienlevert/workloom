# Risk-adaptive planning and convergence

Use this contract for new actual Factory runs with pinned `config.json` process
policy. It extends the existing owners, phase protocol and correction budget;
it is not another implementation/review pipeline or authority to launch a batch.

## Pin policy and classify the work

`process.planCritiqueSignals` selects the supported risk signals that require a
pre-code plan critique. `process.replanAfterRelatedCorrections` is the related
invariant correction threshold, independent of the total correction ceiling and
Ship's same-cause failure guard. Both live in the editable config, not duplicated
numeric defaults or model names in prose.

Classify from actual changed behavior and requirements, not extensions or a
title such as "small UI fix". Concurrency, lifecycle and process-boundary changes
can have several producers/consumers. Record known absence as an empty signal
list; missing/unknown risk evidence is not a simple-work classification.
Pin the validated policy/fingerprint with the original run. Resume never adopts
edited policy or resets counts. A missing policy is a legacy marker, not a
successful new-start gate; verify recorded legacy execution or hold the item.

## Critique the model before implementation

The planning worker prepares the original issue's complete plan and a small
invariant/coverage packet. For model-coordinated bindings pinned to
`capabilityProtocol: 1`, prepare the plan privately and follow the
[phase contract](phase-contract.md#phase-ownership)
before publishing it. The process helper does not replace the capability
assessment or the publication gate. For triggered work, dispatch one bounded,
separate reviewer through the existing `review` model/effort profile after
planning quiescence. This is a plan critique, not a PR approval or GitHub review.
Use the host's capable read-only critique agent/operation; an unavailable required
capability holds the item without another CLI or fabricated pass.

The packet maps each material invariant to:

| Content | Required evidence |
|---|---|
| State and transition | Expected valid and invalid outcomes, including ordering/freshness. |
| Producers and consumers | Every materially affected entry point, serializer, reducer and shared presentation. |
| Counterexamples | Critical stale/equal/foreign/queued/failed-acknowledgement or other relevant negative orders. |
| Checks | Existing affected tests/runner or a proposed meaningful regression, with expected observations and source/input references. |
| Delivery prerequisites | Metadata, validation protocol, dependencies and real capability gaps. |

Select rows relevant to the task; do not impose a fixed test count, formal tool
or giant strategy document. Test the cheapest expensive-to-be-wrong assumption
through the real affected entry point early, using safe fixtures. Synthetic
producer/IPC evidence must remain labelled, not installed-provider proof.

The reviewer challenges the entire relevant model in one pass and returns a
consolidated consequential counterexample set, stable finding/invariant IDs,
evidence and an accepted/changes-needed/blocked outcome. It does not fix source,
ask again for merge consent or expand the issue. The coordinator verifies the
distinct planner/reviewer identities and exact plan/source receipt.

If the critique changes a capability-aware private draft, revise it privately
and renew affected critique before publication. For existing published-plan
bindings, follow the pinned contract; verify the same owned full comment before
affected code. Reuse a valid
critique while its plan/model inputs are unchanged; no repeated ritual review or
new worker merely because time passed, a model changed or a probe ran.
Simple work without configured risk signals skips this extra critic unless the
pinned capability protocol requires critique. A current blocking critique
cannot be ignored by relabelling the work simple.
Known non-accepted critique also needs current resolution after a plan changes;
a new fingerprint alone is not evidence that its findings were addressed.

## Detect related-finding non-convergence

Each coherent corrective source batch increments the total consumed budget and
each touched stable invariant group once, not once per comment/file/test. Keep
groups and counters monotonic across workers, models, commits and resume.
Track unresolved state, current plan, source findings and any verified replan
watermark. Do not create a new invariant ID to avoid the threshold.

Before another correction, evaluate the configured threshold across unresolved
groups even when their individual tests passed. Reaching it pauses only that
item's source writes: return to planning and reassess all related entry paths,
not another nearby patch. Other authorized independent features may continue
within the existing capacity/admission rules.

After verified whole-path replanning and accepted independent critique, record
a group-bound receipt with current plan fingerprint, critique source and total
corrections covered. Only this receipt advances the replan watermark. It does
not erase history, clear a failure streak or reset the global budget. Future,
foreign, stale, missing or unconfirmed receipts cannot suppress the gate.
New related corrections may trigger another bounded replan; resolved groups
retain history without forcing unnecessary source work.

## Read-only decision helper

```text
node <toolkit>\skills\factory\scripts\process-gates.mjs <config.json> <facts.json>
```

For current Council-backed repairs, set `correctionEvidence` to the exact
`candidate` (`headSha`, `baseSha`, `inputs` policy/acceptance digest), `findings`
(distinct IDs with `behavioral.invariant`, observed behavior, and `correction`
classification), `observations` issued by the current check/provider owner, and
durable `attempts` keyed by invariant with their causal evidence digests and
effect state. The helper uses the paired budget's remaining count and existing
critique/replan logic. `reproduce`, `refresh`, `hold`, `stalled`, `inspect`,
`reassess` and `reconcile` are not permission for a source write. `proceed`
in this packet requires a selected unresolved group and a new reproduction;
verify native evidence and authority separately. The [correction contract]
(correction-contract.md) owns dispatch, decisive checks and P2 follow-up behavior.

Facts contain `stage` (`plan` or `correction`), current `planFingerprint`,
`plannerId`, explicit `riskSignals` and optional `critique`:
`{planFingerprint, reviewerId, source, outcome}`. For corrections, additionally
provide the original paired `budget` and complete `invariants`:
`{id, corrections, unresolved, replan?}`. Replan receipts contain
`{invariantId, throughCorrections, planFingerprint, source, critiqueSource}`.
Use bounded metadata, not transcripts, credentials or a private store.

`critique`, `replan`, `stop`, `blocked` and `legacy` are not source-edit readiness.
`proceed` checks correlation/structure only, not the truth of observations,
native permissions, independent approval or task completion. Successful CLI
exit means a decision was read; it does not mean the action is proceed.
The coordinator must verify original bindings and real evidence before supplying
facts or dispatching a worker. No decision resets budget or authorizes a retry.

## Preflight delivery early and report useful progress

Before first source edits, planning/coordinator inspect the actual project's
metadata/governance form, validation entry point/protocol and delivery dependencies.
Use existing cheap checks when they expose a material gap; do not run a full
baseline or heavy suite for ceremony. Record pending prerequisites and any
explicitly permitted limited work, never a pretend completed gate.

When a prerequisite delivers, reconcile the target at a safe owned checkpoint
through Resolve and renew affected evidence. Preserve dirty/shared work; do not
stash, discard, force-push or mutate a queued candidate. Keep the final required
full gate on the stable candidate; run early affected-consumer coverage and
reuse valid unchanged checks instead of repeating everything after each patch.

The coordinator reports unresolved invariant groups and verified changes, not
only "tests passed". Classify source repairs, test-compatibility corrections,
metadata fixes, dependency integration and waiting alongside existing model/
effort, elapsed/AIC and consumed-cycle receipts. Labels do not exempt actual
corrective source batches from the budget or weaken native gates.
