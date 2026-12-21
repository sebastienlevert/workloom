---
name: review
description: >
  Evidence-backed review of pull requests, local changes, and follow-up fixes in
  any repository or technology stack. Use for "review", "review this PR",
  "review my changes", "re-review", or an explicitly requested sweep or recurring
  PR review. Applies
  architecture and implementation lenses plus change-specific checks, prioritizes
  compatibility and proportionate complexity, and consolidates actionable findings.
  Read-only by default. Optional --post invokes post after the review; --watch
  repeats one PR review after 1h, 2h, 4h, 12h, then daily, resetting to 1h for
  newly actionable GitHub activity. Posting, approval and sweeps need explicit
  authority. Does not fix code or merge PRs.
---

# Review

Review the change the author actually made against the project's own contracts.
Find consequential defects, not reasons to redesign working software.

## Select the mode and authority

| Request | Action |
|---|---|
| Bare Review | Review known local changes first, otherwise an already identified PR. If neither exists, report that no target is known. |
| Local changes | Review the staged, unstaged and relevant untracked changes against a recorded baseline. Advisory only; no post or schedule. |
| Exact PR | Review that PR once. Do not schedule it. |
| Follow-up | Use [authored-delta re-review](references/re-review.md) to verify prior findings and review the changed scope. |
| Explicit repository queue | Follow the [bounded sweep procedure](references/sweep.md). A one-off sweep does not schedule another pass. |
| Exact PR with `--watch` | Follow the [exact-PR watch procedure](references/sweep.md#exact-pr-watch). This is not a repository queue. |
| Explicit recurring review of one PR | Follow [explicit single-PR recurrence](references/sweep.md#explicit-single-pr-recurrence) with the requested cadence, not `--watch` backoff. |

Use [evidence and lenses](references/evidence.md) to resolve the target, inspect
the actual change and select coverage. Return one [grouped standalone
report](references/report.md) with the actual comparison, canonical lens groups,
evidence-bound merge confidence or Not assessed, and observed check limits.
Small changes are reviewed directly.
Preview, plan and dry run are read-only and start no schedules. Explicit requests
to find exploitable vulnerabilities use the host's dedicated security-review workflow.

## Hand a completed review to Post only when authorized

`--post` authorizes `COMMENT` for one exact PR, including a completed clean
review. Other publication needs authority for that scope and event. Invoke
[Post](../post/SKILL.md) with the exact grouped body, reviewed candidate and
stable finding IDs. Post owns revalidation, diff anchors, deduplication and
verified readback; it does not score a second summary. If Post is unavailable,
report the completed review and publication blocker. In a watch or explicit
recurrence, keep the recorded publication choice; do not repost unchanged input.

Review does not edit or commit fixes, approve, request changes, resolve threads,
ready a draft, enable auto-merge or merge. Repository instructions may narrow
authority, not grant new authority.

## Respect bound owners

When the Factory runner supplies an inline pinned Review owner, use it and the
inline Factory contracts, not this router's standalone procedures.

For a fresh admission that pins inline private critique, the controller verifies
the trusted Review registration and pinned instructions before supplying the
draft. Missing or changed evidence holds that attempt; it does not switch
paths. A recorded load from a different owner also holds the result, even if
registration matched before dispatch. Older gated or ambiguous admissions keep
their existing gate.

For private critique behind the controller's input gate, invoke this registered
skill as directed so the controller can verify the exact native load. Loading
the router is not permission to follow its links. Do not evaluate the draft until
the controller releases the verified inline procedure and private input. If it
cannot, hold without a verdict. Do not retry the handoff or load another skill.
Provider program metadata does not substitute for a matching native tool call
or Review provenance. Deferred discovery also must be linked by native history
to the exact input request; discovery does not grant access.
Interleaved session records can establish parent links, not reviewer activity.
A matching agent selection or successful hook pair with no output does not
replace the Review load, permission checks or a settled tool result.
The controller also checks the submitted and final prompts against the exact
bootstrap it sent, then rechecks that evidence at settlement. An altered prompt
or a host-added wrapper without independent verification holds the critique.

- A bound [Factory critique](../factory/references/process-contract.md) reads
  the exact original-issue plan, not a PR. Return an accepted critique or a
  concrete hold without writing. A bound [Factory panel](../factory/references/review-panel.md)
  follows its pinned candidate, assigned lens and renderer. The standalone
  lens floor does not add another lens or worker to that panel.
- A [Ship tick](../ship/references/watch-contract.md) reviews only the recorded
  PR, including an authorized self-authored draft, and may hand off the
  authorized `COMMENT`. Use the run's candidate, scope, findings and receipts
  before deciding whether input is unchanged. Record the actual reviewed
  revision and publication result; a concurrent push does not advance that
  receipt. Never create a child schedule or act on approval.

## Shared writing style

Use the [Workloom writing guide](../../WRITING.md) for generated prose.
Select the profile for each output, not the skill: technical for instructions
and technical records; conversational for replies, papers and research.
Reuse the guide when unchanged. Preserve facts, identifiers, source text,
requirement force, uncertainty and authority; follow project language and formats.

## Shared project vocabulary

For repo-backed work, resolve the authorized project, then invoke
[glossary](../glossary/SKILL.md) in **consult** mode. Use root `GLOSSARY.md`
canonical terms and aliases; reference the glossary in artifacts and pass its
term map/revision to other owners. Consultation is read-only. Missing or changed
terms remain proposals unless document writes are already authorized within scope;
include needed edits in the task's existing plan/worktree/PR.

<!-- workloom:github-target:v1 -->
Bind GitHub operations and evidence to the
[verified GitHub target](../setup-repo/references/github-target.md).

## Shared communication

When relevant and authorized, use [workloom:communicate](../communicate/SKILL.md)
within this skill's existing authority and tool access. Loading this skill does
not trigger storage calls.
