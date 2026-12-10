# Controller-verified phase starts

New Factory work pins phase-start protocol 1. The controller verifies the
reserved intent, exact attempt, mode and current producing receipts before
calling the phase owner. The native call carries a checked packet, not a
journal path. The worker checks it against the bound input and echoes its
`phaseStartFingerprint`. The controller validates the response from that
call, checks durable evidence again, and stores the binding with the result.
Status and resume recheck the same evidence before consuming it.

Leave the journal to the controller. A packet conveys no new authority or
native permissions. Execute still requires every live owner gate before
effects; reconcile reads only to verify the original effect. An uncertain
dispatch or outcome never authorizes another write. Private Plan Critique,
panel lenses, and separately reserved checkpoint and promotion operations
keep their own bindings. A fresh promotion's read-only revalidation uses a
checked observe packet. Checkpoint seeds remain bound to the independent
recovery result, not to a fictitious owner invocation. An absent phase-start
version means the original protocol, not version 1.

Fixed diagnostics distinguish an invalid controller start, a worker start
failure, unavailable native access, an ordinary owner hold, and unverified
result evidence. Never publish raw payloads, paths, native events or commands.

## Explicit retry of an Implement preflight hold

In the original session, use `--runner --retry` (and `--merge` only when
retaining an originally selected merge endpoint) after an eligible Implement
preflight hold settles. Never retry a partially implemented or uncertain
attempt. Before calling `retry`, the parent checks:

- Original issue still open with unchanged acceptance. Use the native issue
  creation and last-edit observations and hash the complete UTF-8 issue body.
- Authenticated original actor still has write access; live base, policy and
  canonical push remote still match the original destination.
- Exact published plan ID, unique original marker, original author and full
  UTF-8 body hash still match the accepted plan. Verify the original marker
  stands alone and no new plan or competing publication claims the task.
- No local or remote task branch, no worktree at the reserved path or registered
  for that branch, and no matching branch PR (any state) or competing issue-linked
  PR. Read refs, worktree registrations and GitHub linkage positively; a failed
  query is not an empty result.

Pass the same scope with fresh explicit `authorityRef`. Attach `retryEvidence`
with `issueBodySha256`, `issueCreatedAt`, `issueLastEditedAt` (null only for a
verified unedited issue), and `implement`: canonical `issueUrl`, `actor`,
`baseSha`, `pushRepository` (canonical URL of the normalized push destination),
`planUrl`, `planFingerprint`, `planMarker` (the original plan attempt
ID), `destinationFingerprint` (SHA-256 of JSON.stringify([branch, worktree])),
and the observed `localBranchAbsent`, `remoteBranchAbsent`, `worktreeAbsent`,
`branchPullsAbsent`, `issuePullsAbsent`, `issueOpen` and `actorCanWrite` flags.
Do not send raw issue bodies,
commands or native events.

The controller also requires the original journal frontier and the complete
settled native history of the exact attempt. The supported no-effect cases
are a narrow non-permission failure opening the original intent or an unusable
checked start reported before work. Extra tool activity, uncertainty, a pending
hold, a new candidate or a substantive/permission blocker is not eligible.
The controller rechecks before reserving and at successor admission. The
Implement owner re-reads the live evidence before effects and keeps the original
plan, critique, endpoint and remaining budget. No re-triage, new plan,
duplicate worktree, or second successor. Use status/resume for uncertain
admission rather than treating the absence of a reply as a new start.

<!-- workloom:native-assessment:v1 -->
## Native-call identity for new draft assessments

Only the packaged native adapter opts freshly admitted single-issue draft
runs into this contract. The pin is part of the kickoff and final
`assess` attempt bindings. Legacy runs, other endpoints/phases, and read-only
recovery keep the exact echo contract. If a pinned adapter loses support,
it holds; it never reinterprets a reply under a different contract.

The checked reservation identifies the intended call. The native Workflow SDK
specifies that `ctx.agent(prompt, options)` awaits the result of that call.
Its joined-session implementation sends the prompt and options with the exact
workflow run ID and current execution token in `session.workflow.agent` and
returns that RPC's result. The scheduler preserves that return value. Exact
invocation options include the controller's attempt/mode label; a matching
label, a model echo, or historical text alone cannot attribute a result.
Native observations can veto missing, non-completed or ambiguous settlement;
they cannot supply an echo-free reply. Without the supported direct call,
use the strict path (unpinned) or hold (pinned).

The host and controller supply identity, observations establish facts, and
prose explains reasoning. Return all existing substantive assessment facts;
do not echo controller identity. A supplied identity must agree exactly.
Optional explanatory text outside the receipt is not evidence and is not
journaled. Missing facts, stale or foreign output, and ambiguous settlement
cannot verify a draft. Reuse a verified durable result on resume or use only
the existing bounded strict read-only recovery. The PR owner still verifies
the exact live candidate and every existing assessment gate, and effect
owners recheck authority and candidate immediately before each effect.
