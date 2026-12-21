# Consolidate and report one review

## Compare the evidence before assigning a finding

- Establish a credible trigger and trace it through the changed behavior to a
  consequential impact or violated agreed contract. Check for an existing
  guard, intentional behavior or other counterevidence. Name the smallest
  correction that addresses the cause, not a preferred rewrite.
- Reconcile reports from the same lens and across lenses by violated contract,
  trigger and causal location. Give each supported cause one responsible owner
  and one stable finding ID. Keep distinct causes separate even if their
  symptoms match. Note independent corroboration once; one demonstrated
  defect is enough, and agreement or model count is not evidence.
- A consequential disagreement or material uncertainty belongs in the report
  with the evidence that supports or limits each interpretation. Do not name
  individual models. Keep preferences, open decisions and speculative nits
  separate from verified defects; do not turn an unavailable check into a
  defect or a passing result.
- Use project priority conventions. If absent, use P0 for demonstrated
  critical impact, P1 for consequential defects to fix before merge, and P2 for
  concrete lower-impact defects. Keep optional improvements out of the main
  findings unless requested. Reuse earlier IDs in [re-review](re-review.md).

## Return the decision and what supports it

```text
Reviewed: <exact PR/head/base or local baseline and reviewed change set>.
Recommendation: <ready / changes recommended / insufficient evidence> — <why>.
Scope: <actual comparison and relevant authored surfaces>.
Lens coverage: <lenses actually applied, inspected contracts and consumers>.
Strongest objection: <objection tested and disposition, or a real coverage limit>.
Findings: <deduplicated findings, or No actionable findings>.
Checks and remaining uncertainty: <observed results, failures, unavailable evidence or untested behavior>.
Open decisions: <material decisions, if any>.
```

For each actionable finding include **ID, severity, title, exact file and lines
when verified, trigger, impact, supporting evidence and smallest correction**.
Lead with the most consequential finding. If no actionable finding remains,
explain why the observed behavior supports the decision and what the review did
not establish. Do not invent an objection, finding or confidence percentage to
fill the format, and do not start a second pass for missing template fields.

For example, a clean comparison can show that a fallback retains the caller's
retry limit and that a timeout check passed, while noting that recovery under
load was not tested. If the fallback instead recurses before decrementing the
limit, that is one actionable cause even if both Architecture and
Implementation found it. Formatting preferences do not strengthen that evidence.

When explicitly authorized, hand [Post](../../post/SKILL.md) this completed result
with its exact candidate, decision, scope, coverage, stable IDs, any material
corroboration or disagreement, limits and authorized event. State a clean
result explicitly; do not invent inline comments or imply independent proof.
Return the verified review/thread links or the precise publication blocker.
