# Deterministic Feedback Loop v1

The runner owns sequencing, not implementation authority. A positive
observation can describe a blocker-free gate or a demonstrated, correctable
defect. It is not permission for a worker to select another owner or issue.
Return `blocked` for a material decision, unavailable permission, stale input,
or external check. A missing or unknown write outcome is reconciled read-only.
Do not treat an advisory or ordinary hold message as a repair instruction.

- **Plan Issue:** draft and revise the complete plan privately. No publication
  until independent critique accepts the exact bytes when the risk policy
  triggers critique. A changed draft responding to actionable critique always
  requires fresh critique, even if it now reports no risk signals. The
  publication owner posts only the accepted full plan with the stable original
  marker, then verifies author, issue, exact bytes and comment ID. Never
  automatically patch an existing plan without a verified server-side guard.
- **Review, Validate and Prove:** when supported by the phase receipt, report
  a verified in-scope defect as `feedback` with the exact bound revision and
  five one-line fields: `cause` (stable lower-case invariant ID), `observation`,
  `expected`, `correction`, and `source` (bounded evidence reference). A
  failed validation receipt requires the verified repository gate and exact
  candidate; Prove returns a defect only for an observed acceptance failure,
  not an upload, access or environment problem. No source edits by those owners.
  Where supported, `advisory` is an optional one-line note. It does not stop
  a passing gate or trigger a source write.
- **Address:** only the bound corrective finding and existing accepted plan.
  Recheck the latest candidate, exact branch, checkout, target and PR before
  writing. Preserve the PR and complete required validation; a separate
  repository gate must pass on the corrected revision before re-review.
  A changed head invalidates earlier validation, review and proof. Check
  applicability of a finding before any effect; return blocked if a material
  plan revision, new authorization or external decision is needed.

All private plan revisions and candidate repair attempts spend the same
pinned correction budget (excluding the initial plan and implementation).
Repeated unchanged feedback, exhaustion or the configured same-invariant
replan threshold stops new writes. A published plan that needs reworking
holds in this version rather than risking an unguarded comment update.
Reconciliation only observes a reserved attempt; it never publishes,
recreates a PR, pushes another commit, reruns an uncertain validation write
or replays Ship. Guarded delivery consumes only current, verified evidence.

Existing runs retain their recorded phase sequence. Shared proof-hold
checkpoints retain their legacy contract: the exact original published plan,
one uncorrected draft and a verified proof hold. A checkpoint must not drop
recorded candidate repairs or represent a completed draft. A completed eligible
draft can still be promoted locally under fresh explicit merge authority.

<!-- workloom:base-movement:v1 -->
For bindings that pin [private base movement v1](draft-runner.md#private-base-movement-v1),
the limit on verified advances is separate from the shared correction spend.
Every new noninitial plan revision spends one shared unit, including an
unchanged revision caused solely by movement. If a critique already reserved
that unit and the revision did not finish, carry its charge to the replacement.
A finished revision's charge cannot be reused. Keep existing findings,
invariant limits and spend when replaying a transition or admitting explicit
recovery. No remaining movement allowance can override exhausted shared spend.

<!-- workloom:agentic-coordination:v1 -->

For the [agentic protocol](agentic-coordination-v1.md), the panel supplies all
required invariant groups. Reconstruct correction counts and retain unresolved
siblings; only an explicit disposition from each reporting required lens on
the exact reviewed candidate can clear a panel finding. Evaluate
the whole unresolved set before offering or dispatching an Address action.
No independently verified server-side CAS exists for published plans here:
a required published-plan replan holds without another source charge, Plan
Issue dispatch, comment write, or replan watermark.
