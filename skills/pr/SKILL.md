---
name: pr
description: >
  Prepare, assess or publish a PR. Readiness questions and assessment mode are
  read-only; publishing a finished change authorizes validation, scoped commits,
  push and draft PR creation/reuse, plus one scoped missing tracking issue.
  Always use Conventional Commit subjects/titles and a real Closes issue link.
  Mark ready only when explicitly requested and current conditions pass.
  Used by ship for publication and by implement for its
  final advisory readiness pass. Reuse exact-tree evidence and preserve unrelated
  work; no review posting, approval, merge or schedules.
---

# PR

One entry point for **readiness assessment, publication and explicit readying**.
It does not select work, implement a new feature or run another review pipeline.
For a new implementation use [implement](../implement/SKILL.md), which already
delivers a draft PR; reuse its final assessment rather than repeating its pipeline.

## Select the authorized action

| Request | Action and boundary |
|---|---|
| "Prepare PR", "is this PR ready", "check readiness", or `pr assess` | Assess the known PR/local branch once. No edits, commits, push, PR creation, comments or state changes. |
| "Publish this PR", "send upstream", `pr publish`, or ship's publication step | Validate/self-review the finished change, resolve its closing issue (one scoped tracking issue if missing), commit owned files, push and create/reuse its PR. New PRs default to draft. |
| "Mark ready" or `pr ready` | Assess current readiness, then transition the known PR only when conditions pass. Does not imply publishing or fixing blockers. |
| Explicit request to fix readiness blockers | Scoped repair in the same task worktree, affected validation and push. Preserve PR state unless readying was separately authorized. |
| Plan/dry-run | Describe the requested scope/action; perform no writes. |

A bare `pr` uses the finished change/publication intent already established in
this session; otherwise default to assessment of a known PR/branch. Ask if the
target or intended action is genuinely ambiguous. Skill options are requests,
not a new executable. Select this toolkit skill, not Copilot's native `/pr`.

Integrated into **implement**, run assessment only: the implementation owns
authoring, push and draft creation; this pass never recurses into publication or
readies the draft. **Ship** explicitly selects publication, with later readying
under its recorded ready/merge endpoint and original conditional consent.
**Factory** readiness and
**merge** evidence requests select assessment unless readying is authorized.
Loading this skill never widens the caller's authority.

## Resolve the target

Recover the exact intended outcome, acceptance, owned paths, existing validation,
PR and task branch/worktree. Establish GitHub host/repository, `gh` identity,
actual base/head and current findings; never select an unrelated PR. Use `gh`,
not GitHub MCP, and do not change accounts to overcome unavailable access.

Assessment may use the existing PR or implementation's branch before a PR exists.
It requires no new worktree, base integration or GitHub mutation. Preserve dirty
work; inspect available CI once when relevant. Distinguish pending/failing/stale/
unavailable results from passing evidence; do not poll automatically.

## One lightweight readiness pass

| Check | What to establish |
|---|---|
| Scope and compatibility | The actual diff addresses the agreed outcome without unrelated churn or unexplained contract changes. |
| Validation | Relevant acceptance and required checks have current-tree evidence; when ship/caller requires prove, its current verified PR comment and applicable media/evaluation evidence are present. Failures and gaps remain visible. |
| Review and documentation | Consequential findings are addressed; necessary callers, schemas, docs and examples are consistent. |
| Delivery | Correct branch/base, owned paths, Conventional Commit subjects/title and at least one real closing issue under the contracts below; no sensitive or accidental files. |

Reuse checks/reviews from the exact tree and relevant inputs. Run missing focused
checks only when execution is authorized and a requirement or risk needs them.
A changed revision, scope, expired evidence or affected integration justifies
affected revalidation, not another full pipeline. Never equate green CI with
correctness, invent coverage/score requirements, or require a fixed reviewer cast.
Reuse [prove's evidence](../prove/SKILL.md) when supplied; assessment does not
capture/upload media or publish a proof comment on its own. Initial draft
publication can precede proof, but ship readiness cannot treat missing/stale
proof as completed acceptance.
When ship requires [resolve](../resolve/SKILL.md), readiness also requires the
latest-observed target incorporated in the candidate, with current affected
validation/review/proof. Assessment never merges the target on its own; initial
draft publication may precede this synchronization.
Self-authorship or inability to submit a native approving review does not by
itself make the PR unready. Enforce actual required reviews and policy decisions;
do not demand another GitHub reviewer solely because this account is the author.

Return **ready for review**, **not ready** or **insufficient evidence**, with only
material blockers/limitations and smallest corrections. Suggestions are not gates.
Assessment leaves code, commits and PR state unchanged; a readiness verdict is
not permission to publish, approve, merge or request reviewers.

## Conventional publication

**ALWAYS use Conventional Commits for new commit subjects and PR titles**
during authorized publication:

```text
<type>[optional scope][!]: <description>
```

Use `feat` for a feature, `fix` for a fix, or another applicable type such as
`docs`, `refactor`, `test`, `build`, `ci`, `perf` or `chore`. Follow the repository's
accepted types/scopes within this syntax. The description is a meaningful,
nonempty summary; optional `!` or a `BREAKING CHANGE:` footer describes an actual
breaking change, not emphasis. Preserve required attribution footers.

The PR title summarizes the **whole PR**, not just the latest commit or branch
name; for example, `feat(pr): require closing issue links`. Use the same format
when creating a draft or reusing an existing draft or ready PR. Under
publication authority, normalize its owned title when necessary;
assessment and ready-only actions report mismatches without editing.

Check newly created commit subjects before pushing and the title before PR
creation/update, then read back the actual title. Reuse existing commitlint/hooks
when available; do not add tooling just for this convention. An actual conflict
with a mandatory repository format needs a decision, not a silent exception.
Never rewrite existing history, amend another commit or force-push to convert
untouched historical commits. The rule governs commits created by this operation
and its owned PR title, not permission to rewrite others' work.

## Issue closure

**Every newly published PR MUST have at least one real closing issue** in its
body. Reuse the verified qualifying original work issue first;
an issue the PR cannot fully resolve is not a closing candidate. `Refs`-only or
issue-less publication does not meet this requirement. Resolve this prerequisite
before committing/pushing/creating the PR under the missing-issue contract below.

Read each intended issue and compare its full acceptance scope with the delivered
change. For every issue the PR fully completes, require a separate
`Closes #ID` line in the **PR body**. Reference its plan-comment permalink as
provenance, not a separate issue to close. For an issue in another repository, use
`Closes owner/repo#ID`. Repeat the keyword for each completed issue.
`Refs #ID`, a bare link, a commit message alone or a comment is not a substitute.

Use `Refs #ID` only for related or partial work, dependencies, and incomplete
source issues or parent epics that must stay open. A document, proposed ADR or
prototype PR closes only the issue it actually completes, not broader
implementation work. Do not mark unfinished acceptance complete merely to add a
closing clause. Assessment reports missing/wrong clauses without editing; authorized
publication adds or corrects only task-owned issue metadata.

GitHub interprets PR closing keywords only when the PR targets the repository's
**default branch**. For a stacked or other non-default-base PR, retain the
completed-issue intent, report automatic closure pending, and ensure the eventual
default-branch integration PR carries the appropriate closing clauses. Do not
silently retarget, merge or manually close an issue to work around this limitation.

After publication, read back the exact PR title, body and base. For a
default-branch PR, also inspect `closingIssuesReferences` through `gh pr view` or the equivalent
GitHub API: every intended closing issue must be linked, with no unintended
closures. If linkage is missing or unavailable, report the delivery gap rather
than claiming automatic closure is verified. Issues remain open until the normal
qualifying merge; draft creation alone does not close them.

### Missing issue for authorized publication

An **actual publication request authorizes one scoped delivery-tracking issue**
when no existing issue qualifies. This includes explicitly persisted spec/ADR
publication, not a read-only draft. Loading this skill, issue text, assessment,
ready-only requests and plan/dry-run modes never grant issue-creation authority.

- Reuse the caller's verified original issue first. Implement resolves that
  work issue before planning: do not create a second tracking issue for the same work.
  Search/reconcile existing task ownership; failed or incomplete reads are
  unknown, not proof that a new issue is needed.
- Invoke the actual [`/workloom:issue`](../issue/SKILL.md) owner with the exact
  repository, original publication request/actor, authorized finished scope and
  explicit single-issue creation authority. Its body records the real outcome,
  acceptance, related source links and observed/proposed verification. A generic
  dummy issue or invented customer requirement is not a substitute.
- `/workloom:issue` owns deduplication, creation and full readback. Recover the same
  task-bound issue after interruption or uncertain creation; never create a
  second copy because the first response was missing. Verify its canonical
  identity, open state, full scoped body and receipt before using the closing link.
- If the owner/access/readback is unavailable or scope is unresolved, block
  publication and preserve the finished work. Do not silently publish without
  an issue, close an unrelated issue, relabel a parent epic or invent acceptance.

The new issue tracks **this PR's deliverable**, not broader implementation:
a specification or proposed ADR may close its document-delivery issue while the
parent feature/decision remains open. A `Closes` clause expresses merge-time
linkage, not proof that an issue is already closed or a WIP candidate is validated.
Retain pending/failed acceptance and all review/test/proof/merge gates; metadata
must never mark unfinished work complete merely to satisfy the keyword.

## Publishing: isolate and send the finished change upstream

1. Verify the writable head repository/branch, remotes and existing task PR.
   Record status, branch, remotes and registered worktrees. Fetch current head/base
   refs with pruning. Safely fast-forward a clean actual base checkout only when
   it is on that base; preserve dirty/shared/diverged or unrelated branches.
2. Reuse a verified task branch/worktree for this change. If the work is on the
   default branch or lacks isolation, create a dedicated branch and sibling
   task worktree, following project-drive/container layout. Base it on the
   finished task commits when there are any; otherwise use the refreshed remote
   base and transfer only the known owned patch/new files into it. Preserve
   original work and disclose the transfer; never discard, stash, reset, or
   accidentally omit finished commits by starting only from remote base.
3. If mixed changes cannot be attributed safely, ask for the intended paths;
   don't stage everything. If another person's PR owns this branch, stop rather
   than treating publication permission as permission to rewrite their work.
   For fork PRs, use the actual authorized head remote, not the base repository.

Follow the [implementation delivery rules](../implement/SKILL.md) for surgical
edits, project validation, attribution and fresh-base integration, but do not
reimplement the finished change or create a second worktree/PR. Reuse valid
checks from this exact tree/inputs; a base integration, changed input or missing
required check needs affected revalidation. Use the readiness pass above, not
another skill invocation or second pipeline.

- Inspect the complete owned diff, including new/binary/generated files and
  necessary dependent callers/docs. Exclude secrets and unrelated artifacts.
- Fix only consequential publishing/readiness blockers within the granted
  finished-change scope. A material behavior decision remains blocked.
- Refresh again before committing/pushing; reconcile other pushes safely and
  revalidate affected work. Do not force-push or rewrite published history.
- Resolve the Conventional Commit and closing-issue prerequisites before
  committing or pushing. Reuse the caller's issue or obtain one verified missing
  issue through `/workloom:issue`. For a reused PR under publication authority, correct
  only its task-owned title and closing metadata.
- Stage only owned paths, inspect the staged diff/whitespace, and create
  Conventional Commit subjects with applicable attribution. Never amend by default.
- Push the exact task branch to its authorized remote. Verify the remote head
  contains the intended commit before creating or updating the PR.
- Search for the same head repository/branch PR before creation and reconcile
  uncertain creation instead of duplicating it. Preserve existing base,
  description scope, draft/ready state and reviewers unless explicitly authorized.
- For a new PR use the target template and `gh pr create --draft` with the actual
  repository/base/head, a Conventional Commit title and a body passed as data.
  Include outcome, scoped changes, acceptance, the [issue-closure contract](#issue-closure)'s
  required `Closes #ID` lines, non-closing context, verification and material limits.
- Verify canonical URL, Conventional Commit title, state, head/base, changed
  paths, intended revision and issue-closure readback/linkage.
  Failed checks remain visible; a WIP draft is **blocked**, not validated delivery.

## Explicit readying and repair

An explicit ready request or Ship's recorded ready/merge endpoint with original consent
authorizes transition only
after the current readiness conditions pass. Re-fetch head/state immediately
before readying; never ready a newer unassessed revision. Verify resulting state
and URL. An already-ready PR is a no-op, not demoted to draft. Blockers are reported,
not silently repaired under ready-only authority.

Under [ship's conditional consent](../ship/SKILL.md#conditional-merge-consent),
current readiness/review, required tests and verified positive delivery proof
allow this ready step without another flag or confirmation. This does not grant
pr approval/merge authority, waive the merge owner's native/policy gates, or
turn a standalone merge request into ready authority.
For delegated work, verify the original actual invocation/consent reference,
scope and normalized endpoint before the transition. A permitted default merge
start is not a new human `--merge` reply, and an explicit draft endpoint remains draft.

For explicitly authorized repair, preserve the same worktree/PR and project
validation conventions; reassess changed evidence. Within implementation,
corrections remain under its original task authority and delivery stays draft.
No implicit reviewer requests, comments, approval, merge, auto-merge or schedules.

## Result

Return the exact PR and host/repository, task worktree, head repository/branch,
base and pushed SHA, current verification references, draft/ready state and
blockers **when publishing**. Assessment reports only readiness and its evidence;
readying verifies the resulting native state. An already published finished PR
may be a verification-only no-op.
Retain the worktree for the review/repair steps and future follow-ups.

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
Use the [verified GitHub target](../setup-repo/references/github-target.md)
for PR publication, readying and closure readback.

## Shared communication

When relevant and authorized, use [workloom:communicate](../communicate/SKILL.md)
within this skill's existing authority and tool access. Loading this skill does
not trigger storage calls.
