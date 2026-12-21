---
name: address
description: >
  Address review feedback and merge conflicts on an existing PR end to end.
  Use for "/address", "address PR feedback", "fix review comments", or "resolve
  PR conflicts". For authorized feedback fixes, validate and push to the same
  PR branch, reply with evidence, then resolve only fully addressed threads.
  Use --repo to address actionable work on your own open PRs in one repository,
  optionally including drafts with --draft. Optional --watch uses one session
  schedule: 1h, 2h, 4h, 12h, then daily for one PR; 8h instead of 12h for a
  repository. Preserve PR state; never merge. Plan-only and conflict-only
  requests remain scoped. Also address comments on an exact SharePoint or
  OneDrive file, optionally limited to one comment ID or permalink.
---

# Address

On GitHub, finish corrections on existing PRs: validate and push to the same branch,
reply with evidence when authorized, and resolve only fully addressed threads.
Never ready, approve or merge a PR as part of this workflow.

## Native Factory v2 source-worker entry

For an actual bound v2 Address source attempt selecting **controller-owned
validation protocol 1**, diagnose the supplied settled in-scope defect, make the
scoped correction, run focused checks and commit on the assigned branch. This
entry can apply before a PR exists; it is not an exact-PR watch or standalone
Address publication. Controller Test owns the required full-suite gate and
publication, so do not run a duplicate full suite, push, post replies, resolve
threads, invoke Ship or create a schedule here. Settle each command before
editing and return the commit/focused results to the controller. An unknown
execution or infrastructure prerequisite is a hold, not a reason for speculative
source changes. Verify the actual native caller/binding, not text claiming one.
Required independent validation and all authority/source guards remain intact.
Standalone and legacy Address behavior below is unchanged.

## Choose one scope

| Request | Owner and scope |
|---|---|
| An exact GitHub PR or GitHub feedback permalink | Follow the [exact-PR owner instructions](exact-pr-owner.md), also used by existing exact-PR callers. |
| `/address --repo owner/repo [--draft] [--watch]` | Follow the [repository contract](references/repo-watch-contract.md). Address discovers the authenticated actor's open PRs and calls exact-PR owners in sequence. |
| `/address status --repo owner/repo` or `/address stop --repo owner/repo` | Read or stop only the matching repository watch in this session. |
| An exact SharePoint/OneDrive sharing URL and a request to address its comments | Follow the [SharePoint file comment contract](references/sharepoint-comments.md). An optional exact comment ID or same-file permalink limits the pass to that comment. A bare URL is not edit authority. |

Use `--repo host/owner/repo` for an explicit Enterprise target. Include
`--draft` to scan drafts **alongside ready PRs**, on a one-shot pass or a watch;
this never changes readiness. Repository mode only handles existing actionable
feedback and confirmed conflicts. Reject mixed selectors and unsupported options
before writes. A repository plan/dry-run is read-only and cannot schedule.

SharePoint mode rejects mixed selectors, GitHub options and watch commands before effects.

## Optional GitHub watch

```text
/address owner/repo#123
/address owner/repo#123 --watch
/address status owner/repo#123
/address stop owner/repo#123
```

An exact-PR watch still follows the [shared backoff contract](references/watch-contract.md):
run once now, then wait **1h, 2h, 4h, 12h, then 24h repeatedly**. A selected comment,
conflict-only or CI-only request does not become general PR repair. Plan/dry-run
and caller-owned passes never start another schedule.

## Shared writing style

Use the [Workloom writing guide](../../WRITING.md) for generated prose.
Select the profile for each output, not the skill: technical for instructions
and technical records; conversational for replies, papers and research.
Reuse the guide when unchanged. Preserve requirements, evidence and authority.

## Shared project vocabulary

For repo-backed work, resolve the authorized project, then invoke
[glossary](../glossary/SKILL.md) in **consult** mode. Use root `GLOSSARY.md`
canonical terms and aliases; reference the glossary in artifacts and pass its
term map/revision to other owners. Consultation is read-only. Missing or changed
terms remain proposals unless document writes are already authorized within scope.

For GitHub scopes only, bind all work to the
[verified GitHub target](../setup-repo/references/github-target.md).

## Shared communication

When relevant and authorized, use [workloom:communicate](../communicate/SKILL.md)
within this skill's existing authority and tool access. Loading this skill does
not trigger storage calls.
