# Regular subagent runs

The Factory parent and feature coordinator use native agent tools. They do
not need the Copilot workflow engine, the runner extension, Flight Deck or a
second CLI session. The [ledger helper](../scripts/subagents.mjs) checks
correlation and records bounded receipts. It does not launch agents, post to
GitHub, grant authority or attest that a caller's evidence is true.

## Admit and run

Run `node <installed subagents.mjs> <operation>` with one JSON object on
stdin. Use the actual host-assigned `workspace` (the current native session's
artifact directory **root**, outside the checkout) and `sessionId` for all
operations. Never guess a workspace, use another session's credentials or
read raw session history. Only the original parent applies roster and
coordinator receipts. Only the bound coordinator applies its phase receipts.

1. **`preflight`:** Send the exact `original` arguments, verified `checkout`
   `{host, repository}` for bare selectors, and native `capabilities`
   `{launch, message, observe, maxDepth, maxConcurrent, models}` with the
   phase resolver's selectable model and effort catalog. Never infer support
   from the helper's input schema. For a repository selection supply
   `selected: [issue]`, `selectionSource` and `selectionReceipt` (SHA-256 of
   the original Triage binding and exact selection receipt, respectively).
   Confirm the same scope in GitHub and reconcile prior session ownership.
   The helper reads the existing v1/v2 journal bytes without the native engine.
   Supply verified prior skill-led receipts as `historicalOwners`
   (`{host, repository, issue, runId?}`); flag `ownershipIncomplete: true` if
   original ownership cannot be checked. A missing native extension is not
   evidence that a known old admission did not happen. Dry runs stop here.
2. **`claim`:** For an actual authorized start only, send the same input and
   `intakeFingerprint`. Persist the returned run ID and authority together
   with the original scoped invocation. The roster claim is atomic within this
   session; verify no competing worktree, branch or PR before first effects.
   For `--auto`, use `selectNext` only after a fresh Triage receipt from the
   same `selectionSource` and confirmed capacity, with the original
   `runId`, `sessionId`, `protocol`, `owner` (root session ID), selected
   `issue` and a fresh `selectionReceipt` from that exact issue's verified
   decision. A receipt already consumed by this run cannot select another
   issue. Do not cache a future automatic queue.
   Record verified exhaustion with `closeSelection` using the same owner,
   session, run, protocol and source, the exact new `selectionReceipt`, and
   `outcome: "empty"`, `coverage: "complete"`. This closes selection, not
   admitted work or its original recovery authority.
3. **`record`:** Every call carries `runId`, `sessionId`, `protocol` (the
   original capability pin), numeric `issue`, `slot`, `generation`, and
   `owner` (parent session ID for item/coordinator records; exact coordinator
   agent ID for worker records). Before the first checkout preparation
   effect, use `prepare` with the same item binding and the intended
   `worktree`, `branch`, `checkout` fingerprint, `headSha` and `baseSha`.
   Prepare only that reserved checkout using the existing ownership checks.
   Record `kind: "admit"` with `worktree`, `branch`, `checkout` (verified
   destination fingerprint), `headSha`, `baseSha`, and the returned
   `preparation` receipt. `settlePreparation` may record an exact verified
   `outcome: "verified-no-effect"` for an unadmitted reservation only with
   its owner binding, `preparation`, and independently verified `evidence`.
   Unknown preparation remains held. Do not launch an agent
   before the admission is recorded.
4. Record `reserved` with `attempt`, `phaseGeneration`, `role`, exact
   `headSha` and `baseSha`, and (for workers) `executor` (coordinator ID).
   A granted review lens also carries `lens`. Use the returned `handoff`
   and pinned model/effort to launch exactly once through the native host.
   Subsequent records include `attempt`, `phaseGeneration` and `handoff`.
   Record `launched` with `agentId` and the native launch `receipt` digest;
   include the same `agentId` thereafter. Record `ready` only with the
   exact native readiness `receipt` and observed `native` selection
   `{agentId, model, acceptedEffort?, effectiveEffort?}`. If effective effort
   is absent, independently verify accepted effort and report it as accepted,
   not observed. Substituted models or efforts hold.
5. After current owner gates pass, record `starting` with a unique `start`
   and the digest of the gate `evidence`. Send that bound start exactly
   once; record `running` only after confirming native delivery (`receipt`).
   Further records carry the original `start`. The worker verifies its
   binding before writing; a local receipt alone cannot establish
   authorization, process convergence, a full plan, review, proof or checks.
6. Reserve each due write with `intent` (`effect`, unique `effectId`, and
   current merge `turn` when applicable). Apply `effect-settled` only with
   positive matching evidence (`effectId`, `outcome`, `receipt`); retain
   verified candidate changes (`headSha`, `baseSha`), original `pr` and
   current verified `links`. Use `repair: true` for a coherent corrective
   source batch under the original budget. For merge the original parent
   records `grant-merge` and `release-merge` with exact `turn`, `executor`,
   `pr`, candidate and `evidence`; release requires `quiescent: true` and
   verified disposition of any queue entry. Ship and GitHub still enforce
   current review, validation, proof, permissions and merge-policy gates.
7. Record `settled` with verified `quiescent: true` and `receipt` after
   native work, validation commands, delivery and pending effects settle.
   For a verified pre-start abort, `aborted` requires the exact known
   agent/start (if any), quiescence and positive no-effect `receipt`.
   The parent verifies the selected outcome separately; record `terminal`
   with the digest of that evidence and `code: "draft"`, `"ready_pr"`,
   `"merged"` or `"blocked"`. A queue entry or idle agent is not a terminal
   merge. Unknown outcome or cleanup retains the slot. A verified blocked
   result records quiescence, not delivery; it keeps the original item and
   does not advance the batch.

## Status, recovery and reporting

`status` without a target lists the current session's runs and pending members.
Use `target` for an exact run ID, a canonical issue reference or a bare issue
with its verified `checkout`. A native selection returns the compatibility
owner; follow that owner's existing status/resume contract, not `claim`.
Use `resume` with the same target and an `agents` array of observations from
the exact native handles (`agentId`, `handoff`, `model`, `status`, and
`effectiveEffort` if genuinely observed). A read identifies existing attempts;
it never launches or sends. Compare the candidate and Git/GitHub state before
following the same attempt. Hold if the host lost a native handle or cannot
verify an earlier launch, start, comment, push, PR or merge. Positive evidence
can settle the original effect; a timeout, missing reply or idle turn cannot.
Durable control state does not guarantee the host's in-memory agents survive
a restart. A corrupt control record is not repaired from a log.

For a quiescent blocker, `resume` returns the exact item and `blocker`
receipt instead of treating it as missing. After independently resolving the
blocker and verifying live candidate and ownership, the original parent
records `reopen` with the returned `blocker`, exact `headSha`/`baseSha`, fresh
`evidence` digest and, if already launched, `native` observation of the
same idle coordinator (`agentId`, `handoff`, `model`, `status`, and effective
effort where observed). A known missing handle is a hold, not permission to
replace its owner. Reopening retains budget, PR, previous effects and slot.
For an existing coordinator, record a new `starting` and `running` using a
fresh `start` and the reopening evidence. Do not send an old start or replay
an earlier effect. Where no coordinator ever launched, use the normal first
launch after verifying the original no-effect disposition.

### Stop a never-admitted explicit tail

The original parent derives the stop preview from the exact selected order,
admitted blocker/candidate receipts, and current roster and run revisions.
It can offer to stop a nonempty explicit tail behind a quiescent blocker,
not work that is active, preparing, or uncertain. Old runs without tracked
preparation cannot prove that their missing item records mean no effects;
they hold. Auto selection still uses its separate verified exhaustion
operation. A terminal blocker is not delivery.

An in-process SDK host that already owns the original session can call
`createOriginalParentReset(session, readNativeOwnership, workspace?)`. It
must supply its own complete read-only inventory for that exact session and
its actual session workspace. The adapter opens an SDK form only in
Interactive mode. It uses live `elicitation.requested` and
`human_response.recorded` events to match the original form, native request
ID and human response event ID. A returned answer without that native
evidence, a predicted answer, or a reply from host automation cannot authorize
a stop. The same proof adapter is wired into the existing native compatibility
handler for mixed scope. Native-only reset keeps its original owner.

The stock shell-facing `resetPreview` command can inspect the ledger; it has
no independently verified inventory and human event channel, so it reports
a hold rather than calling an extension or a workflow for a subagent-only
reset. Both `--reset` and `--reset --dry-run` are read-only through this
entry. `missing: "verified-native-inventory"` means inventory is not proven
empty. An owning host with verified inventory still reports
`missing: "request-correlated-human-confirmation"` when it cannot verify the
exact affirmative response. Follow `nextStep` in the original parent session
and leave the tail pending unless that host can supply both capabilities.
No ownership, cancellation, or reset record is changed on these holds.
The owner's acceptance of this stock limitation is not reset consent.
An offline SDK fixture tests the supported adapter contract, not stock
CLI capability. Do not pass answers, event IDs, or claimed inventory in
ordinary CLI input or substitute a chat reply or tool permission approval.
Mixed scope requires one verified confirmation of both rosters and its
existing native continuation owner. No absent extension or empty local
directory proves native absence.

Reset, explicit stop, preparation, claims, and reopen use the same roster
fence. The stop receipt records exact ordered issues; it does not cancel
workers, advance delivery, return budget, or remove original history. Stop
once and reconcile the same receipt on recovery. Report unverified native
retirement or a stranded fence separately; do not clear it by time or replay
an unknown write. Reopening the admitted blocker never revives its stopped
tail.

Use the returned `report` for live and terminal updates. Record `progress`
with a stable `observation` ID and bounded `code` (`waiting`, `revising`,
`resumed` after same-attempt verification, `queued`, `capability-unavailable`,
`effect-unknown`, `evidence-missing`, `validation-pending`, `validation-failed`
or `review-pending`), and optionally `links` with a verification
`linkEvidence` fingerprint. For a hold, report the exact bounded
`prerequisite` where known (for example `nesting`, `acceptance`, `validation`
or `queue`). Activity, worker starts and settlement retain unresolved
blockers without changing the activity state. The latest applicable blocker
by ledger revision supplies the reason and next step and identifies its
originating attempt. A verified reopen clears the old facts; verified candidate
movement clears candidate-specific facts only, and exact effect settlement
clears uncertainty for that effect only. For same-candidate resolution, the
bound owner verifies the underlying outcome and records `blocker-resolved`
with the projected `blocker.resolution` pair (`blockerRevision` and
`blockerSubject`), code, prerequisite, current candidate, and verified outcome
receipt. The opaque subject identifies the observation without exposing its raw
ID. Candidate-independent blockers can be resolved on the refreshed candidate.
A link or `resumed` report is not verification.
Success never inherits a blocker. If no current actionable blocker was reported,
the terminal report remains generic. Emit final status from the same projection, not
raw prompts, commands, results or private receipts. Meter values are optional:
`usage` may declare `pending`, `unavailable`, `no-model-call`, or `measured`.
Measured usage needs `source: "copilot-native"`, integer `nanoAiu`, Unix
milliseconds `asOf`, `scope: "phase"` or `"feature"`, and `coverage:
"complete"`, `"partial"` or `"stale"`. Retain the latest cumulative reading
per scope, not the sum of overlapping parent/child snapshots; missing
measurements never equal zero. One billion nano-AIU equals one AIC.

Each admitted issue writes one append-only UTF-8 JSONL in `~/.workloom/logs`:
`<issue-admission-UTC>-<issue>-<run-id>.jsonl`, with colons replaced by dashes
and a run suffix to prevent same-millisecond collisions. The same run keeps
the same file after resume. Version 1 entries have `eventId`, `runId`, `host`,
`repository`, `issue`, `timestamp`, `type`, `state`, `detail`, `next`,
`endpoint`, `corrections`, `featureElapsedMs`, and when known phase/attempt,
phase elapsed, model/effort provenance, verified links and usage. Ledger
projection version 3 also exposes the opaque resolution subject. Replay
preserves the original JSONL bytes for versionless and version 1 ledgers and
both historical version 2 encodings. Either version 2 resolution format is
accepted only on replay. The JSONL file never supplies control facts.
For example:

```json
{"version":1,"eventId":"run:6","runId":"run","host":"github.com","repository":"owner/repo","issue":123,"timestamp":"2026-12-11T00:49:22.238Z","type":"progress","state":"waiting","phase":"planning","attempt":"plan-1","phaseElapsedMs":3920,"featureElapsedMs":7210,"usage":{"coverage":"unavailable","asOf":1796950162238}}
```

The log is for local analysis, not an authority or control-state source.
Duplicate observations and an exact torn prefix are reconciled on the next
record. Unknown content or an unavailable log directory produces a warning,
not a failed phase. The helper does not upload logs or promise global
discovery or retention beyond the original session and local Workloom home.
