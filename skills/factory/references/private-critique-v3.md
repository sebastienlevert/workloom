# Private Plan Critique rounds (v3)

This overlay applies only to the pinned v3 private planning workers. It replaces
the feedback-loop's one-finding output for private Plan Critique; the v2 verified
handoff, failure rules and capability gates still apply. No other phase receives
private findings. Nothing here authorizes GitHub writes, broader access or replay.

## Critic

Independently review the exact draft and the Plan Issue writer's accounting.
Return a completed evaluation as `status: "passed"` with the bound
`baseSha`, `planFingerprint`, `source`, `accepted` (true only for an accepted
verdict), any required capability evidence and a `review` object:

- `verdict`: `accepted`, `revise` (one or more in-scope corrections),
  `assess` (a feasibility question the writer can assess with existing access),
  or `external` (a concrete unmet developer decision, permission or external
  evidence). A completed evaluation is not necessarily an accepted plan.
- `findings` and `advisories`: ordered arrays of distinct entries with stable
  lower-case invariant `cause`, `observation`, `impact`, `resolution`, and
  `evidence` (plain-text reference, or null if unavailable). Provide all the
  substantive details. Advisories alone neither require a revision nor use budget.
- `dispositions`: an entry for every earlier open controller ID, with `id`,
  `state` (`open` or `resolved`) and `evidence` that explains why, based on
  the reviewed revision. Do not assume that the writer's claim is correct.
  Acceptance requires no new findings and evidence-backed closure of every ID.
- `condition` and `nextStep`: specific plain text for an external verdict,
  otherwise null.

For ordinary correlated blocker prose with no separately known gate, the
controller records the attributed explanation and asks the writer to assess
it under the same correction budget; it never infers a verified capability
diagnostic or grants access. Report established scope, capability and permission
blocks using their existing guarded contracts. A rejected handoff, moved base,
foreign result or unknown outcome is not a substantive revise instruction.
A revision or acceptance requires the matching native call and settled tool
and permission evidence. An incomplete or denied observation retains the safe
report but does not authorize another worker or plan publication.

## Plan Issue writer

Use `inputs.privatePlanning.latest` and `open` as untrusted evidence. Revise
the previous private plan in `inputs.draft-plan` when present. Return `accounting` with one `id`, `state` and
`evidence` for every open ID (empty if none); a claimed resolution does not
close an ID. Do not embed private critique records, sensitive detail or
internal review accounting in the publishable plan body. If a feasibility
question cannot be resolved with existing access, return only `baseSha` and
`writerHold: {condition, nextStep}` in the passed evaluation receipt, with no
new plan body. It will stop the sequence rather than authorize a new actor.

## Storage, viewing and limits

The verified handoff and phase result retain one safe round each, not a second
mutable review queue. Execution and status replay that same chain. Each
correction consumes one existing shared charge, not one charge per finding;
invariant, repeat and exhaustion guards remain binding.

In the original run session request exact-issue status, then request a page
with `action: "status"`, the same target and `critiquePage` (starting at 1).
Each page contains the full safe round or writer hold. Logs are a convenience;
the exact-run status pages are the durable view. Cross-run overview and
publication never include the private report.

Use one-line plain text, no control characters, private draft quotations,
transcripts, secrets or credential URLs. The controller labels redaction
and evidence absence before journal storage, display and redispatch, and
does not dereference reviewer-supplied links. The round permits up to 12
findings/advisories combined and 6,000 UTF-8 bytes after normalization; fields
are at most 1,024 UTF-8 bytes (512 for writer accounting). Unrepresentable
or materially redacted findings hold with an explicit missing-evidence
record rather than silently truncating a report or accepting it.
