---
name: spec
description: >
  Research and author or update a focused specification in any project, following
  its contracts, document conventions, and acceptance criteria. Use for "new spec",
  "write a spec", "specify this feature", or "update this specification". Use
  --reverse-engineer to recover observed contracts across a repository or for
  one capability. Draft-only work stays in chat. Authorized standalone writes
  use a fresh-base worktree and one draft PR.
---

# Specification

Write an implementable behavioral contract, not an implementation diary.
Use project-native formats and preserve established requirements. Do not require
a specific framework, document generator, diagramming tool, or spec per issue.

## Reverse-engineer existing behavior

Use `/workloom:spec --reverse-engineer [--scope <capability>] [--draft | --write]`.
Without `--scope`, inventory the entire authorized repository. With a scope,
cover that capability and only the dependencies needed to explain its boundaries.
Use the [shared recovery workflow](references/reverse-engineering.md) to bind the
source revision, trace evidence, reuse governing documents, and report coverage.

- Keep the repository's governing specs, IDs, status, templates and navigation.
  Update the owning spec for the same contract. If no convention applies, use
  one `specs/` Markdown location with `specs/README.md` as its coverage index.
  Split distinct capabilities into focused contracts rather than one file per
  source file or issue.
- For each capability, describe **observed behavior at the source revision**:
  entry points, inputs/defaults, outputs, state/lifecycle, boundaries, permissions
  and material failure behavior. Cite the implementation and verification
  evidence and include actionable positive and negative checks. Label checks
  actually run separately from checks a future implementer can run.
- Keep **approved requirements** separate. Cite the governing record and keep
  its force and status. Label interpretation, conflicting evidence, unknowns
  and proposed or future work separately. If the implementation differs from
  the governing contract, show both with evidence; do not rewrite the requirement
  to fit the code. Issue intent is not proof of shipped behavior.
- Report intended document updates and coverage gaps in a read-only draft.
  An explicit `--draft` or chat-only request takes precedence; reverse
  engineering defaults to a read-only draft without explicit write authority.
  Discovery is not publication authority.

For authorized in-task writes, reuse the bound issue, worktree and PR and
return the document changes to the caller; do not create or publish a separate
delivery. For authorized standalone writes (`--write` or an explicit request
to persist), use sections 1, 2 and 4 below, rechecking evidence at the refreshed
base as described in the shared workflow. Deliver the entire scoped set in one
draft PR against one qualifying closing issue. Do not create an issue or PR per
spec or change application code.

See [Workloom's recovered specification index](../../specs/README.md) for an
example of a repository-wide coverage map.

## 1. Establish scope and the existing contract

1. Resolve the original request, intended repository, related issue/epic, audience
   and requested deliverable. A chat-only draft does not authorize file changes,
   commits, or publication. In ordinary authoring, `/workloom:spec <request>` or
   an explicit request to persist a spec in the resolved repo authorizes the
   scoped branch and draft PR,
   including one missing scoped delivery issue under
   [pr's closing contract](../pr/SKILL.md#issue-closure). Reuse a qualifying
   existing issue first; a chat-only draft creates none.
2. Verify repository/host and read applicable instructions, spec indexes,
   templates, relevant contracts and decisions. Use `gh` for GitHub operations;
   never use GitHub MCP or silently switch accounts.
3. Search for the existing owning spec before creating another one. Update it
   when the capability is the same; create a new spec for a genuinely distinct
   contract. Use an issue/proposal first when product scope is still exploratory.
4. Distinguish accepted requirements, proposed options, POC evidence, current
   implementation and missing functionality. Code is evidence, not permission
   to weaken a commitment. Resolve material contradictions or mark them open.

## 2. Refresh the base and isolate file changes

For a persisted spec, use a dedicated branch and worktree:

- Record worktree status and resolve the selected remote and actual target branch;
  never assume `origin/main`.
- Always fetch latest remote refs before starting. If the clean base checkout is
  on that target branch, pull it with `git pull --ff-only <remote> <base>`.
  Never pull a different branch into an unrelated checked-out branch.
- If the base checkout is dirty, shared, or diverged, do not stash, reset,
  overwrite, or move it. Use the freshly fetched remote base for the new worktree
  and disclose that the base checkout itself was not pulled. If fetch fails, stop
  rather than claim the work starts from latest.
- Create a uniquely named task worktree with a dedicated branch from that
  refreshed base. In a bare container it belongs beside the main/default checkout
  inside the container; in an ordinary layout use a sibling beside the checkout.
  Respect user-selected drive/location rules; never nest inside a source worktree.
- Reuse the same task's existing worktree/PR for follow-ups. Inspect remote changes
  first and integrate them only without overwriting local work; never create a
  second PR for the same task or force-push by default.

## 3. Define a small, testable specification

Follow the repository's template and path convention; use `specs/` only when
that is the project's convention. When no format exists, use:

```markdown
# Capability
Status: Draft
Related issue: <canonical link when one exists>

## Problem and outcome
Audience, need and observable result.

## Scope and responsibilities
Ownership, dependencies, initial scope and non-goals.

## Behavioral requirements
Inputs, outputs, defaults, permissions, errors, lifecycle and compatibility.

## Acceptance criteria
Stable IDs and verifiable positive, negative and failure cases.

## Open decisions
Material unresolved choices and their consequences.

## Deferred work
Only explicitly deferred scope; not a speculative roadmap.
```

Keep priorities and requirement IDs aligned with the parent issue when present.
Describe guarantees before choosing internals. Include a short design overview
only where it explains a necessary boundary or tradeoff.

Check existing commands/APIs, environment precedence, saved-data formats,
serialization, exit/status semantics, and migration implications as applicable.
Define unknown evidence and failure behavior rather than inferring success.
Use diagrams only when they clarify nontrivial control flow; do not generate a
second representation that duplicates the contract.

Do not silently mark the spec Accepted, remove unresolved questions, or convert
future work into mandatory implementation. Do not rewrite unrelated specs or
invent ADRs for routine local design choices.

## 4. Validate and deliver a draft PR

1. Review the complete touched contract and its direct references for consistency.
   Preserve existing obligations, stable IDs and consumers; avoid format-only
   migrations outside scope.
2. Run existing relevant documentation/link/schema checks and whitespace checks.
   No application build is needed for prose alone unless the project requires
   it. Distinguish document validation from implementation verification.
3. Resolve the closing issue before committing/publishing: reuse a qualifying
   issue, or obtain the one missing document-delivery issue through [`/workloom:issue`](../issue/SKILL.md)
   under [pr's closing contract](../pr/SKILL.md#issue-closure).
   Stage only owned files, inspect the exact diff, and commit using project
   types/scopes within the [Conventional Commit contract](../pr/SKILL.md#conventional-publication)
   for subjects/PR titles, with applicable attribution trailers.
4. Refresh remote refs before publishing; inspect any base/branch movement.
   Integrate only safely and revalidate affected changes; do not claim an old
   validation run covers a modified tree.
5. Push only the dedicated branch. Reconcile any existing PR, otherwise create
   with `gh pr create --draft --base <base> --head <branch> --title <title>`, following the
   project's PR template and a Conventional Commit title. Include scope, issue
   links, open decisions and checks.
   Apply the [issue-closure contract](../pr/SKILL.md#issue-closure): use
   `Closes #ID` for a fully completed specification issue, not a broader feature
   whose implementation remains open. Partial/related issues use non-closing references.
   Use the verified closing issue from step 3, without claiming the broader
   feature is done.
6. Verify the PR is a draft with the intended repository, title, base, head,
   commit and files, and verify closing clauses/linkage under that contract. Return its
   canonical URL and blockers. Do not ready, merge, or implement
   the spec as an automatic follow-on.

If publication is blocked, retain the work and explain the precise blocker;
do not claim a draft PR exists without a verified URL.

## Acceptance checks

- A chat-only draft creates no files, commits, or PRs.
- A dirty/shared base checkout is preserved while fresh remote evidence is used.
- An existing governing spec is updated rather than duplicated.
- Unsettled choices remain visible; requirements are not rewritten to fit code.
- Persisted spec work is validated and delivered through one draft PR.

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

## Shared communication

When relevant and authorized, use [workloom:communicate](../communicate/SKILL.md)
within this skill's existing authority and tool access. Loading this skill does
not trigger storage calls.
