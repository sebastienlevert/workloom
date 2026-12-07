# Repository-owned candidate validation

For a new runner binding with `validationProtocol: 1`, Triage reads the
repository instructions and optional `FACTORY.md` from the exact trusted
base. Return `validationMode: "separate"` only where the repository requires
a distinct visible worker and permits publishing a draft pending that gate.
Otherwise return `"inline"` for the normal Implement gate. If the requirements
or handoff point cannot be established, hold before edits. Do not infer a
requirement from optional check names or an issue comment.

In separate mode, Plan identifies the trusted validation entry point, exact
inputs and required terminal receipt. Implement and Address perform all
required prepublication checks and can publish or update only the existing
bound draft as a frozen candidate. Return `validationState: "pending"`;
`validation` references prepublication evidence, not a full pass. This split
supersedes the default full-gate-before-draft ordering only when repository
policy permits it. Do not ready or request merge, start the validator yourself,
or edit the frozen candidate while validation runs.

Factory dispatches a separate visible validation-only worker after Implement
and after a correction. The worker verifies the bound PR, exact head/base,
current remote target and clean task checkout. Use the repository's own
trusted attached entry point, not a replacement pipeline. For Flight Deck's
FD-REL-173 this is `npm run validate:pr -- --pr <number>` in the frozen worktree.
Retain its native resource, ownership and cache rules. No detached service,
nested worker, CLI launch, source edit, repair, readying, approval or merge.
Permitted validation effects, such as publishing the repository's gate check,
stay with the repository-owned command.

Wait for the command to finish. Verify its complete terminal result, success
exit code, stage accounting (when applicable), exact PR/head/base, and unchanged
candidate after execution. Return the exact evidence reference as
`terminalReceipt` only when the actual gate passes. A queued job, stale status,
green rollup, missing receipt, or unowned validator is not a pass. In read-only
recovery, locate and verify the completed receipt; never rerun the command.

Review, Proof and delivery consume the exact successful validation evidence
alongside existing required checks and policy. A corrected head requires its
own receipt. Older pinned runs do not gain this route on resume. A stopped
legacy preflight is not permission to replay an uncertain write or migrate an
active run.
