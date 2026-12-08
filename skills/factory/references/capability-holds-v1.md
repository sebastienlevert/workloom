# Factory capability prerequisites and holds

The capability assessment is about what a phase needs to execute or verify
the original issue. A feature deliverable and its post-implementation check
are not a prerequisite merely because they involve the same capability.
Use only `decision-only-execution` or `native-phase-access` when they apply;
if a material prerequisite cannot be classified or verified, hold rather than
returning a known-empty inventory. No extra probe agent or permission change.

- **Triage and base revalidation:** independently read the exact original issue
  and hash its complete unchanged UTF-8 body as `acceptanceSha256`. Report
  `capabilityAssessment: {acceptanceSha256, prerequisites}` with one
  `{capability, phase}` per requirement, or `[]` only if known none. Use the
  consuming phase's ID. If a prerequisite is already known unsatisfied, stop.
  An inventory records requirements, not proof that the host enforces them.
- **Draft Plan:** read the original acceptance and report the same assessment
  format, adding `path` to each prerequisite (`native-read-only` for a supported
  path or `unavailable`). In the assessment add `deliverables: []` or
  `{capability, check: "post-implementation"}` entries. Explain in the exact
  private plan what the path can establish, when it must be used, and what
  remains unverified. Do not assert enforcement from SDK declaration acceptance.
- **Critique and Plan publication:** independently compare the live original
  acceptance, both inventories, and the exact full draft bytes. If a requirement
  is omitted, recast as a deliverable, newly introduced by the text but not
  assessed, or lacks a supported verification path, hold. No publication or
  writer effect is allowed in that case. The publisher repeats this check
  before any POST, not after it; require accepted critique for this exact
  revision and base if either inventory requires a capability, independent of
  the risk signals. A supported later check is not itself proof. For a passed
  receipt return `capabilityCheck`, SHA-256 of the UTF-8 `JSON.stringify` of
  `inputs["draft-plan"].capabilityAssessment` using its original key order.
- **Consuming phase:** verify the required live evidence before taking effects.
  Read-only recovery may observe existing effects, never create them. If proof
  is absent, report a substantive hold instead of treating static declarations,
  a correlated worker reply or an accepted plan as host-enforcement evidence.

For model-coordinated runs, the same independent Triage assessment and plan
comparison belong in the coordinator's readiness gate before it authorizes a
writer. Bind them to the original acceptance, base and exact full plan, and
require independent critique whenever either inventory names a prerequisite.
An already published proposal does not bypass that gate. New capability-aware
bindings do not rewrite or reinterpret previously pinned Factory contracts.
