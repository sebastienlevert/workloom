# Evidence-led review correction

Pin the review-repair protocol at admission; never upgrade a recorded worker
attempt in place. Native v2 and compatibility runners retain their original
candidate, policy, budgets, source-effect ledger, and independent gates.
Model-coordinated Factory pins this contract in the feature's process packet
and carries it to the same Ship coordinator and Address owner.

## Council and correction dispatch

For the exact verified head, base and applicable policy, retain one entry per
distinct finding. Give each a stable `findingKey` and an `invariant` shared by
related findings. Include location, trigger, expectation, observation,
evidence, impact, severity rationale, untested limits, smallest safe change and
decisive check. Record disagreement separately; grouping does not dispose of
any finding. P0 blocks unsafe release or critical effects; P1 blocks material
correctness, compatibility, acceptance or a required gate. P2 is only for a
verified improvement that does not fail any required gate. A suspicion or
advisory alone is not source authority.

Before a model-coordinated review-triggered Address start, pass `findingEvidence`
to [process-gates.mjs](../scripts/process-gates.mjs) with `stage: correction`,
the existing pinned process facts and:

- `version: 1`, `candidate`: fingerprint of exact head/base, policy and
  acceptance inputs;
- `findings`: `{ text, candidate, required, assessment }` entries. Each
  assessment contains `findingKey`, `invariant`, `severity`, `disposition`,
  `location`, `trigger`, `expected`, `observed`, `impact`, `rationale`, `limits`,
  `nextCheck`, optional `owner`, and `evidence: { kind, source, version? }`.
  Source requires a verified behavior, contract or live observation with a
  material fingerprint. Never substitute the candidate SHA, plan revision,
  wording, reviewer, unrelated check, fixture or verification-path declaration.
  For an exact-head GitHub check prerequisite, `recheck` may bind the known
  `kind: github-check`, context name and verified `appId`. The native owner
  checks the exact provider and successful conclusion read-only. Neither a
  different App nor an unsupported provider grants a new panel.
- `attempts`: retained `{ invariant, candidate, evidence, state }` for source
  starts, where evidence is the prior decision's `group.evidence` and state is
  `settled` or `unknown`. Reconcile unknown effects read-only; do not erase a
  claim, refund its cost, or retry without the original owner.

Dispatch only the returned source groups after the existing risk, replan,
same-cause and authority guards. Record one coherent batch (P0 before P1), even
with multiple related reports. Keep other unresolved findings visible. For
`receipt` do a bounded read-only refresh; for `external` wait for the named
evidence, owner/provider (or unknown), and next read-only check; for
`inspection` diagnose, not Address. Do not spend a full panel on an unchanged
missing prerequisite. A supported verification path is not a live host
attestation. Only the appropriate evidence owner can supply the new observation.

The correction worker records the failed behavior on the starting head and
both rejection and success at the corrected entry point. Bind those results to
the exact candidate; incomplete or stale results hold the next panel. Case-
specific receipts do not count as independent review or required validation.
Reuse only candidate/input/policy-matched receipts, then complete fresh required
review, validation, proof, and the original exact-head delivery gates.

## Deferred issues and reporting

Do not spend a correction round or panel solely on P2. Submit each distinct
verified deferred finding through the existing [Issue owner](../../issue/SKILL.md),
subject to repository policy, with public-safe evidence, impact, verification,
and a canonical source review. Deduplicate by repository, invariant and
finding key rather than candidate or round, and verify the canonical issue URL.
If a write outcome is unknown, look up the stable identity read-only before
considering any new write; no blind retry. Preserve issue links or the exact
tracking gap in the Council or delivery handoff. Tracking alone does not change
validation, proof, ready or merge eligibility.

Report source correction rounds, full panel rounds and dispositions using
the run's effect history. Compare identical offline fixtures, not live issue
replays. Separate synthetic counts, measured elapsed time and native AI
Credits; mark unavailable metrics rather than estimating them.

The offline acceptance fixtures compare correction batches and panel dispatches
with the previous protocol on the same evidence:

| Fixture | Previous | Evidence-led |
| --- | --- | --- |
| Missing native attestation, native v2 | 1 source batch, 2 panels, held | 0 source batches, 1 panel, held; unchanged resume adds neither |
| Missing native attestation, compatibility runner | 1 source batch, 2 full panels, held | 0 source batches, 1 full panel, held |
| Related fixable findings, native v2 | 1 source batch, 2 panels, draft verified | 1 grouped batch, 2 panels, focused receipts then draft verified |

These are synthetic counts, not measurements of production elapsed time or
AI Credits. Neither metric is available from these fixtures. Native progress
continues to report wall-clock duration and measured AIC separately when present.
