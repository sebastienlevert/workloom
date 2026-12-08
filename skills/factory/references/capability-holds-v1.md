# Factory capability prerequisites and holds

The capability assessment is about what a phase needs to execute or verify
the original issue. A feature deliverable and its post-implementation check
are not a prerequisite merely because they involve the same capability.
Use only `decision-only-execution` or `native-phase-access` when they apply;
if a material prerequisite cannot be classified or verified, hold rather than
returning a known-empty inventory. No extra probe agent or permission change.

## Pin the capability protocol

New model-coordinated admissions pin `capabilityProtocol: 1` in the original
parent record before executor launch. Carry it unchanged in the admitted item
and its executor and phase readiness/start bindings. Include it in new binding
fingerprints. Verify it against the original admission before dispatch, effect
or receipt acceptance, including recovery. A missing child pin under a pinned
parent, an unknown version, or a mismatch holds the item; no write or successor
starts. Only verified absence in an original legacy admission selects legacy
planning. Do not add a field, reinterpret receipts, or change fingerprints on
legacy resume. If the original pin or legacy provenance cannot be verified,
hold rather than guessing.

## Assess and verify prerequisites

- **Triage and base revalidation:** independently read the exact original issue
  and hash its complete unchanged UTF-8 body as `acceptanceSha256`. Report
  `capabilityAssessment: {acceptanceSha256, prerequisites}` with one
  `{capability, phase}` per requirement, or `[]` only if known none. Use the
  consuming phase's ID. If a prerequisite is already known unsatisfied, stop.
  Use `revalidate-base` for private base movement; it is distinct from
  `revalidate`, which validates a corrected candidate. A known `revalidate-base`
  prerequisite gates dispatch. If the refreshed assessment in `receipt.triage`
  first identifies that prerequisite, gate the transition before adopting the
  new base, including when reading a saved result. Without independent
  verification, do not reserve a transition or start a successor. An inventory
  records requirements, not proof that the host enforces them.
- **Draft Plan:** read the original acceptance and report the same assessment
  format, adding `path` to each prerequisite (`native-read-only` for a declared
  read-only path or `unavailable`). The declaration does not establish
  provider support or runtime enforcement. In the assessment add `deliverables: []` or
  `{capability, check: "post-implementation"}` entries. Explain in the exact
  private plan what the path can establish, when it must be used, and what
  remains unverified. Do not assert enforcement from SDK declaration acceptance.
- **Critique and Plan publication:** independently compare the live original
  acceptance, both inventories, and the exact full draft bytes. If a requirement
  is omitted, recast as a deliverable, newly introduced by the text but not
  assessed, or lacks an independently verified path, hold. The runner does not
  have an independently verified native observer for either prerequisite; even
  `native-read-only` stays held when independent evidence is missing. Neither
  publication nor writer effects are allowed in that case. The publisher repeats this check
  before any POST, not after it; require accepted critique for this exact
  revision and base if either inventory requires a capability, independent of
  the risk signals. A supported later check is not itself proof. For a passed
  receipt return `capabilityCheck`, SHA-256 of the UTF-8 `JSON.stringify` of
  `inputs["draft-plan"].capabilityAssessment` using its original key order.
- **Consuming phase:** verify the required live evidence before taking effects.
  Read-only recovery may observe existing effects, never create them. If proof
  is absent, report a substantive hold instead of treating static declarations,
  a correlated worker reply or an accepted plan as host-enforcement evidence.

An unusable or uncertain private Critique v2 handoff is not a substantive
prerequisite hold. A handoff rejection cannot carry a capability diagnostic or
authorize a retry. Preserve the separate guarded contract for pinned v1 runs.

For model-coordinated runs pinned to `capabilityProtocol: 1`, the independent
Triage assessment and plan comparison belong in the coordinator's readiness
gate before it authorizes a writer. Bind them to the original acceptance, base
and exact full plan. Require independent critique whenever either inventory
names a prerequisite.
An already published proposal does not bypass that gate. New capability-aware
bindings do not rewrite or reinterpret previously pinned Factory contracts.
