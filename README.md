<p align="center">
  <img src="assets/workloom-logo.svg" alt="Workloom" width="320">
</p>

Workloom weaves focused skills into workflows for building, reviewing, researching,
and writing with **GitHub Copilot CLI**, **Claude Code**, and **Codex**.

Browse the [Workloom documentation site](https://sebastienlevert.github.io/workloom/)
for the full skill catalog and Factory walkthrough. You don't need to install
Workloom to read the site.

For repository work, start with the [specification index](specs/README.md) for
observed capability contracts or the [ADR index](adr/README.md) for significant
choices and their evidence. The guide and [glossary](GLOSSARY.md) still own
workflow guidance and vocabulary, respectively.

## Which command should I use?

| Starting point | Command and expected result |
|---|---|
| One change to implement | [`/implement`](skills/implement/SKILL.md) delivers a draft PR. |
| An ordered list of issues | [`/workloom:factory`](skills/factory/SKILL.md) selects a supported route and works through the list in order by default. Without delivery flags it stops at a draft PR per issue. |
| An existing PR | [`/ship`](skills/ship/SKILL.md) targets merge by default, but only after the required gates pass. Use `--mode draft` to stop at draft delivery instead. |
| A tracker for a piece of work | [`/workloom:issue`](skills/issue/SKILL.md) researches, drafts, or creates a scoped issue. |
| A capability contract | [`/workloom:spec`](skills/spec/SKILL.md) authors a spec or recovers observed behavior. |
| A significant architectural choice | [`/workloom:adr`](skills/adr/SKILL.md) records the decision and its tradeoffs or recovers existing decision evidence. |

Every skill can opt in to [Workloom Communicate](skills/communicate/SKILL.md)
for scoped context and deliberate handoffs through the configured
[shared Markdown store](docs/second-brain.md).

## Skills

| Skill | What it does |
|---|---|
| [init](skills/init/SKILL.md) | Initialize a workspace, or append engineering-only repository guidance with `--repo`. |
| [setup-repo](skills/setup-repo/SKILL.md) | Set up a repository and sibling worktrees. |
| [glossary](skills/glossary/SKILL.md) | Create, consult, maintain, or reverse-engineer connected project vocabulary in root GLOSSARY.md. |
| [communicate](skills/communicate/SKILL.md) | Consult authorized shared context or leave a scoped handoff or reply. |
| [clarify](skills/clarify/SKILL.md) | Interview for missing ADR, epic, or issue context and confirm an artifact-ready brief. |
| [issue](skills/issue/SKILL.md) | Research, draft, or create an issue with automatic impact triage and project-native priority. |
| [plan-issue](skills/plan-issue/SKILL.md) | Post and maintain the full implementation plan in a comment on the original issue. |
| [new-epic](skills/new-epic/SKILL.md) | Break an outcome into a scoped epic. |
| [spec](skills/spec/SKILL.md) | Author or reverse-engineer project-native behavioral specs. |
| [adr](skills/adr/SKILL.md) | Author or reverse-engineer significant architectural decisions. |
| [investigate](skills/investigate/SKILL.md) | Trace a failure and establish its root cause. |
| [test-plan](skills/test-plan/SKILL.md) | Plan focused, risk-based verification. |
| [implement](skills/implement/SKILL.md) | Verify a full-plan comment on the work issue first, then deliver validated code and a draft PR. |
| [prototype](skills/prototype/SKILL.md) | Test one product assumption with a clearly labeled, app-faithful offline HTML prototype: static, click-through or fixture-backed. |
| [factory](skills/factory/SKILL.md) | Coordinate sequential or explicitly capped parallel feature executors; use Flight Deck when selected/in use with one bounded parent checkpoint, regular subagents and native notifications otherwise. |
| [pr](skills/pr/SKILL.md) | Assess readiness or publish with Conventional Commit subjects/titles and real closing issues. |
| [review](skills/review/SKILL.md) | Review local changes, PRs, or an explicitly scoped queue; group findings and evidence by lens and assess confidence only when supported. Recur on one PR only when requested. |
| [prove](skills/prove/SKILL.md) | Demonstrate acceptance with real experience evidence and PR-hosted proof. |
| [skill-eval](skills/skill-eval/SKILL.md) | Compare an explicitly selected workflow with a baseline using outcomes and effort. |
| [triage](skills/triage/SKILL.md) | Assess a new issue's impact/priority, rank or publish a backlog, recommend next X work, and assess review feedback. |
| [post](skills/post/SKILL.md) | Publish the authorized completed review as a single body with verified inline findings by default. |
| [address](skills/address/SKILL.md) | Fix feedback and conflicts on one PR or your own open PRs in one repository. |
| [resolve](skills/resolve/SKILL.md) | Merge target advances into the PR branch, reconcile conflicts, and reply with evidence. |
| [watch](skills/watch/SKILL.md) | Keep a PR's feedback, conflicts, and CI moving. |
| [approve](skills/approve/SKILL.md) | Approve eligible PRs under repository policy. |
| [merge](skills/merge/SKILL.md) | Merge when risk, confidence, and repository rules permit. |
| [ship](skills/ship/SKILL.md) | Coordinate publication, review, fixes, proof, and approval. |
| [paper](skills/paper/SKILL.md) | Create interactive HTML papers with an integrated light review. |
| [video](skills/video/SKILL.md) | Edit and re-edit from immutable original recordings, with lossless motion caches, one high-quality final encode, tracked highlights, reading holds and optional CC speaker scripts. |
| [research-brief](skills/research-brief/SKILL.md) | Produce source-grounded research for a decision. |

Use [Review](skills/review/SKILL.md) to find defects and regressions in a change.
Its findings are advisory by default; a clean review is neither proof nor approval.
Use [Prove](skills/prove/SKILL.md) to demonstrate the requested outcome with observed
evidence and publish and verify a PR comment for the tested revision. For example,
for an export fix, Review checks whether the change could drop the last row.
Prove exports a known two-row sample, checks that both rows appear, and records
the result in the verified PR comment.

Workloom uses one shared [writing guide](WRITING.md). Technical content combines
STE-informed clarity with IETF-style requirement levels for skills, issues,
ADRs, plans, specs and other technical records. Replies, papers and research
use a clear conversational profile, including when the subject is technical.
Choose the profile for each output; do not turn every paragraph into a requirement.
Keep identifiers, source text, facts, uncertainty and authority unchanged.
The guide references ASD-STE100 Issue 9 and RFC 2119/8174; it does not bundle the
standard or claim formal compliance.

`/workloom:issue` automatically invokes creation triage: assess impact against the
authorized board/backlog, then apply the project's existing priority field/options
or labels only to the verified new issue. Missing or inaccessible priority policy
is reported as **priority pending**, not invented metadata or a reason to create
the issue again. Drafts and duplicates cause no priority writes. Approved epic
parents/children use the same creation owner; ordinary backlog/review triage stays
advisory unless its own publication was explicitly authorized.

Use `/workloom:spec --reverse-engineer` or `/workloom:adr --reverse-engineer`
to recover contracts or decisions from the authorized repository and revision.
Both default to a read-only, repository-wide draft. Add `--scope <capability>`
to focus the recovery or `--draft` to explicitly prohibit writes. Use `--write`
to request persistence. In-task writes reuse the assigned issue, worktree and
PR; standalone writes use one fresh-base draft PR and a qualifying closing
issue. A spec describes behavior; an ADR separates what shipped from why it
was chosen and whether it was approved.

`/glossary` creates or maintains the authorized repository's root `GLOSSARY.md`;
`/glossary reverse-engineer <scope>` derives terms, aliases, relationships and
code mappings from inspected sources, labeling inference and proposals.
`/glossary consult <terms>` and `check`/`draft` remain read-only.
All current skills consult shared vocabulary for repository-backed work and
reuse it in questions, artifacts and handoffs. Missing terms do not grant writes:
authorized updates stay in the task's existing plan/worktree/PR.
Workloom's own [GLOSSARY.md](GLOSSARY.md) demonstrates the connected format.

Example handoff (illustrative):

- [Source issue](GLOSSARY.md#source-issue): Add a link in the setup guide so
  readers can jump straight to the Configuration heading.
- [Plan comment](GLOSSARY.md#plan-comment) on that issue: Add the link to the
  setup guide, then click it in the rendered guide to check where it lands.
- [Verification evidence](GLOSSARY.md#verification-evidence): On example revision
  `a1b2c3d`, I clicked the link in the rendered guide. It landed on Configuration.

That result shows what passed on the tested revision. It does not grant
permission to expand scope or merge.

`/clarify adr <decision>`, `/clarify epic <outcome>`, or
`/clarify issue <problem>` asks small, dependency-aware question rounds, challenges
vague answers, and confirms a brief before drafting. It researches facts rather
than asking you to look them up. Material gaps must be answered or explicitly
deferred for exploratory work; it does not invent missing context.
ADR, epic, and issue authoring reuse this interview only when needed.
Standalone `/clarify` stops at the brief and publishes nothing.

`/implement` always invokes `/plan-issue` before code changes. The original work
issue owns the outcome; one owned comment holds its complete current plan.
`/plan-issue` never creates an issue or overwrites the issue body. Updates and
resume verify/edit that same comment by exact ID, not the last comment or a new
linked tracker. If implementation has no work issue, `/workloom:issue` creates one
real feature issue before planning; no additional planning issue is created.
Read-only planning publishes nothing. Historical issue-body plans are preserved,
not silently deleted or treated as the new comment receipt.

Implement, Factory and Ship automatically include
[task usage check-ins](skills/implement/references/task-usage.md) with existing
progress: elapsed wall-clock time and measured AI Credits (AIC), including native
units/conversion, source, as-of and coverage. Same-task handoffs/resume retain the
original boundary; unrelated work in a reused session is excluded. Factory keeps
batch/per-feature elapsed separate and avoids inclusive parent/child double
counting. Missing metering stays unavailable/partial, not a guess or zero.
Credits are never estimated from tokens/prices or replaced by account-wide totals.
Reports add no worker, timer, telemetry setup, spending limit or delivery gate.

PR publication always uses Conventional Commit subjects/titles and at least one
real `Closes #ID` line in the body. Reuse the qualifying original work issue first;
when none exists, explicit publication creates one scoped delivery-tracking issue
through `/workloom:issue`. Partial issues and epics remain non-closing references.
Assessment/ready-only modes create no issues or edit metadata, and publication
does not rewrite existing history. Closing linkage is verified, not assumed.

`/workloom:factory owner/repo#123 owner/repo#124 --merge` delivers those issues **one after
another**, refreshing the base between items. `--merge` implies `--ship --merge`;
legacy `--mode merge` is equivalent. Actual `--ship` also defaults to Ship merge.
Use `--ship --mode draft` or `--ship --mode ready` for an explicit non-merge
endpoint, or no Ship flags for Factory's existing draft workflow.
Default selection remains one issue; an explicit list is finite and ordered.
The default correction budget comes from `limits.correctionCycles` in
[Factory config](skills/factory/config.json), including review-driven
fixes; stop earlier when complete and preserve consumed counts across Ship/resume.
Sequential is the default; `--sequential` selects it explicitly. Each item reaches
its selected endpoint before the next starts. A pending/blocked child pauses that
mode, preserving receipts for resume; queue admission is not a completed merge.

Use `/workloom:factory owner/repo#123 owner/repo#124 --parallel --max-agents 2 --ship`
to overlap independent features within a configurable positive cap. Parallel
requires `--max-agents N`; it does not imply ready/merge authority. Starting,
waiting and cleanup-unknown executors count, not just visibly running processes.
Each feature keeps its own worktree/plan/PR. Verified free slots can refill
without waiting for a whole wave; dependencies and supplied admission order
still apply. Real blockers pause new admissions while admitted work may settle.
Shared-branch merge/queue submission uses one parent-granted exclusive turn,
with refreshed target and normal Ship/policy/native gates.

On the skill-led route, Factory stays the orchestrator; **one feature coordinator per issue**
retains the lifecycle while separate phase agents perform planning,
implementation, review, proof and delivery. It uses one Flight Deck coordinator
session per worktree when selected or verified in use, otherwise a host coordinator subagent;
phase workers run inside it, not in competing CLI sessions. Parent and coordinator exchange
scoped progress, context requests, replies and terminal evidence. Their IDs and
budgets survive resume; uncertain launch/cleanup or an unusable advertised
Flight Deck route never triggers a silent fallback or duplicate worker.
The parent alone verifies completion and advances the batch. Without supported
parent continuation, the batch pauses for resume rather than promising unattended
progress. Flight Deck runs arm [one bounded parent checkpoint](skills/factory/references/continuation-contract.md)
before child launch; its default two-minute checks stop at 240 checks/eight hours,
completion, stop or stable blockers. These are periodic reconciliation signals,
not real-time callbacks or endpoint proof. Regular subagent runs use native
completion notifications and no extra schedule, even with an unused Flight Deck
plugin installed. Child sessions are not automatically closed. The parent periodically
summarizes all occupied executor slots for the developer, choosing suitable
timing and delivery without a fixed mechanism or cadence.

[Confirmed status return](skills/factory/references/status-contract.md) separates
native capture, parent receipt and applied ledger acknowledgement. Flight Deck
children correlate event IDs/sequences and exact identities; only the original
parent reconciles candidate/budget metadata and confirms the persisted result.
Confirmation piggybacks on existing reads/replies, not another approval prompt,
heartbeat loop or worker. An unavailable old-session adapter is reported, not
silently fixed by reinstalling the plugin or restarting a session.

**One entry point:** `/workloom:factory` uses native delivery for supported
explicit issue starts. Use `--dry-run` to see the chosen route and endpoint
without launching work. Factory can select skill-led delivery for a known
capability gap before admission, but never after a denial or uncertain start.
An existing run keeps its original owner. Legacy `--runner` flags and the
`/workloom-factory` shortcut remain compatibility inputs.

For a [native sequential merge batch](skills/factory/references/autonomous-runner-v2.md#sequential-merge-batches),
Factory checks prerequisites and waits for verified merge and issue closure
before advancing. Use `status <batch-id>` or `--continue` with an original member
in the owning session rather than entering the list again.
Explicit [`--runner --merge`](skills/factory/references/merge-runner.md) adds
an independent readiness check, existing guarded Ship gates, and final merge
verification. It works in Autopilot without turning that mode into merge consent.
To continue an already verified draft in its original session, use
[`--runner --promote --merge`](skills/factory/references/merge-runner.md#promote-a-verified-draft).
This selects guarded merge for the same PR without rerunning implementation or
republishing proof. If interrupted before Ship is reserved, `--resume` checks
merge readiness again before dispatching Ship. After reservation, recovery
checks the existing Ship outcome without resubmitting. Queue admission alone
does not verify a merge.
Each workflow update links the issue and the PR with short Markdown labels
(or says no PR is published),
explains the phase's purpose or outcome, and links to the verified plan, draft
PR, and proof as they arrive. Use the same `--runner`
invocation with `--status` for an ordered recap, including skipped or blocked
phases and any attempt still awaiting evidence.
At finish, Factory posts a plain-language summary in the session: outcome,
issue link, and the verified PR link. Batches include
one entry per issue and distinguish holds and items that did not start.
The finish report and `--status` show native worker start/end times in runner
host local time and
reported AI Credits for each step, with recovery attempts listed separately.
Live updates start with a whole-second local log timestamp such as
`[2026-12-06T14:45:51]` and report AI Credits without repeating worker times.
Worker launches show the requested model and reasoning effort; outcomes show
what the runtime actually used, or say when it wasn't reported.
Live phase statuses are capitalized and use catalog model names and readable
thinking labels. Structured status retains the original IDs and values.
Structured status retains precision and the local offset for machines. Missing
measurements are marked unavailable, not zero.
The finish report links the issue and any verified PR and shows each applicable
phase's outcome, elapsed time, AIC and model in a Markdown table. Live updates
and the table use the same attempt evidence. They distinguish worker handoffs,
pending checks and verified outcomes, and link to published evidence when
available. Secondary review lens rows show their own measurements without
repeating the finding. Reports omit arbitrary receipt prose, including worker
summaries, findings and hold reasons, and use a fixed fallback when there is no
safe detail to display.
The final row
reports run wall-clock time and combined measured worker AIC, including recovery
attempts and labeling partial coverage. Parallel phases are not added into elapsed time.
For guarded merge, [merge-dependent acceptance](skills/factory/references/split-proof.md)
can be planned for after merge when trusted policy permits. Pre-merge proof
and all other merge gates still apply. Factory does not report delivery complete
until it verifies the deferred checks against the actual merge commit.
Structured status lists those checks and their verified sources in plan order.
A `null` check or source means the field was withheld from display, not that
verification was skipped. To locate the evidence, find the check at the same
position in the linked plan and follow its read-only verification steps for the
linked merge commit.
The deterministic runner distinguishes required gates from advisory signals.
Repositories can tailor phase evidence with a root `FACTORY.md` on the trusted
base. See [required gates and project overrides](skills/factory/references/required-checks.md).
If its trusted-base `FACTORY.md` declares a separate visible validator,
its invocation and terminal evidence, and allows a draft before the full gate, Factory delegates
[repository-owned validation](skills/factory/references/candidate-validation.md)
before review, and repeats it on a corrected head.
New runs can [reconcile a rejected receipt read-only or route an actionable
review finding back to Address](skills/factory/references/runner-feedback.md).
One bounded correction is followed by fresh review and proof on the new head.
An explicit runner invocation starts without a second confirmation in
Interactive or Autopilot mode. Plan mode cannot execute. On a hold, the original
session shows native **Input Required** with
the affected issue, phase, reason and next step. Unknown effects can only be
reconciled read-only; the form does not grant approvals or clear required gates.
After resolving a terminal Triage or Plan Critique hold, use `--runner --retry`
for one successor in the same session. Keep `--merge` if originally selected.
A [Plan Critique retry](skills/factory/references/draft-runner.md#retry-a-settled-pre-write-hold)
uses the corrected original plan comment without reposting it and requires a
fresh critique before Implement. Factory refuses the retry if a later phase
was dispatched or the original outcome is uncertain.

The bundled [Factory config](skills/factory/config.json) supplies phase routing,
correction-budget and Flight Deck continuation defaults. Teams can override
routing from the target's exact trusted base, and developers can configure
global defaults or a personal fallback for one repository. Exact models and
model families are supported. See the
[configuration examples](docs/factory-guide.md#configure-phase-routing) and
[phase contract](skills/factory/references/phase-contract.md). The shared
resolver validates advertised model/effort pairs and pins the source and
effective selections before launch. Active or legacy runs do not silently
adopt edited configuration.

`--max-agents` remains a feature cap: N coordinators reserve at most N sequential
phase workers, for a total child-agent bound of 2N intersected with host limits.
One worker owns a feature phase at a time; verified quiescence precedes handoff.
Every phase retains the original plan/PR, consent, repair budget and usage start.
Reports include actual phase model/effort, elapsed/AIC and coverage; new models
do not justify rerunning valid tests or replace native approval/merge gates.

[Quality-first corrections](skills/factory/references/correction-contract.md)
consolidate related findings, require evidence for the cause before editing,
fix it in one batch and reuse unchanged validation. The larger configured total
does not weaken Ship's separate three-failed-attempt stall guard. Existing runs
retain their recorded caps; automatic issue admission has its own unchanged limit.

[Risk-adaptive process gates](skills/factory/references/process-contract.md)
extend that baseline. `process` in the same config selects plan-critique risk
signals and the related-invariant replan threshold. Risky plans map state/event
invariants to producers, consumers and critical counterexamples before a separate
plan critique; simple changes do not acquire a mandatory extra review.
Repeated related corrections can trigger whole-path replanning even if their
individual tests pass. Verified plan/critic/group receipts advance watermarks
without resetting budgets or silently updating active/legacy policy.
The [read-only helper](skills/factory/scripts/process-gates.mjs) checks bounded
metadata correlation, not observation truth or native permission.
Early lightweight delivery/dependency preflight and affected-consumer coverage
avoid postponing those gaps to the final gate; the required full suite remains.

`/triage owner/repo --next 5` answers "what should I work on next?" without writes,
using current priorities and readiness and explaining blocked higher priorities.
`/triage owner/repo --publish` saves one reprioritization to the configured
GitHub Project, otherwise the same maintained backlog-triage issue. The fallback
does not reorder GitHub's default repository issue list. Periodic/weekly use
updates that source; it does not automatically start a schedule.

Use `--project <project-or-view-url>` for an explicit Project, for example
`https://github.com/users/sebastienlevert/projects/4/views/1`. A vanilla Project
works for recommendations; `--publish --setup` can idempotently add missing
Priority and Triage rank fields. Publishing may enroll missing scoped issues,
but preserves unrelated items, labels, statuses and views. Missing Project
access blocks that source instead of silently replacing it.

`/factory owner/repo --auto --limit 3` uses Ship through merge and then fetches
the **current** triaged next issue, strictly one at a time. The default limit is
five issue admissions, distinct from the per-issue correction budget. It freezes
the repository/selection scope and source, not tomorrow's issue list, and never
publishes triage or sets up a Project. The default sequential run waits for its
current item; only actual merge, completion evidence and verified child cleanup
allow reselection. Add `--parallel --max-agents N` to fill verified
available slots with fresh next-one selections; each replacement slot still
requires its preceding item's verified merge/cleanup, and the finite total
admission limit never resets. Manual lists and default draft behavior remain unchanged.

Normal `/ship` and Factory `--ship` select merge by default. `--merge` remains an
explicit alias; `--mode draft|ready` selects an explicit non-merge endpoint.
Standalone Ship `--ready` is ready-only unless merge is selected.
The actual merge-selecting invocation is scoped conditional consent to ready and merge when current
review, required tests and verified delivery proof pass: no second `--ready`,
merge confirmation or caller sign-off prompt. It also supplies that caller's
maintainer sign-off where the trusted base policy permits it. Native required
reviews, CODEOWNERS and hard policy gates remain; session consent is not a
GitHub approving review. The original invocation/consent reference, verified
actor/scope, normalized endpoint and current evidence follow every executor and
component handoff; no child asks for the same ready/merge approval again.
Generated flags do not fabricate a human request. Explicit non-merge endpoints
return their verified result without asking to merge; legacy active non-merge
runs keep their original authority.

Ship watches each PR with **one sequential checkpoint**, not separate review,
watch, approval and merge timers. It reads a shared status snapshot, runs only
due owners in order, reuses unchanged evidence, and stops on completion or a
stable blocker unless continued watching was explicitly requested. Legacy owned
timers must be verified retired before their replacement is activated.

`/address`, `/resolve` and `/review` support exact-PR `--watch`: run once immediately,
then repeat after **1h, 2h, 4h, 12h, then every 24h** while enabled. Newly detected
GitHub activity requiring action within that skill's scope resets the next wait
to **1h**; unchanged or irrelevant activity keeps backing off. Activity is
detected at scheduled checks, not through a real-time subscription.
Use `/<skill> status <PR>` or
`/<skill> stop <PR>` to inspect or stop that session's operation-specific watch.
Each watch retains the skill's original scope and permissions. `/review --post`
reviews first, then invokes `/post` to publish the result; combine it with
`--watch` for recurring review and publication. Without explicit posting authority,
review stays advisory. `/post` itself is one-shot and has no watch.

`/address --repo owner/repo` makes one pass over your open, ready PRs in that
repository. Use `--repo host/owner/repo` for an explicit Enterprise host and
`--draft` to include drafts alongside ready PRs without changing readiness.
Address handles existing actionable feedback and confirmed conflicts only.
Repeat the same one-shot request in the same session to resume an exact owned
checkpoint or continue scanning other PRs if that checkpoint is still blocked.
Add `--watch` for one session-scoped schedule that rediscovers eligible PRs,
including when there are none yet. Its quiet waits are **1h, 2h, 4h, 8h, then
every 24h**; new actionable work resets the next wait to **1h**, and an
incomplete scan without such work keeps the current wait.
Use `/address status --repo owner/repo` or `/address stop --repo owner/repo`
for the matching run. A watch is not an unattended service: daily execution
requires the host session to remain available. Other skills' scheduling is unchanged.

## Install

| Host | Register the marketplace | Install Workloom |
|---|---|---|
| GitHub Copilot CLI | `copilot plugin marketplace add sebastienlevert/skills` | `copilot plugin install workloom@skills` |
| Claude Code | `claude plugin marketplace add sebastienlevert/skills` | `claude plugin install workloom@skills` |
| Codex | `codex plugin marketplace add sebastienlevert/skills` | `codex plugin add workloom@skills` |

Restart your session after installing.

## Repository opt-in

Explicitly say **"this repo will be using Workloom"**, or invoke
`/workloom:init --repo <repository-directory>`. This resolves a verified
Git checkout root and appends opinionated software-engineering guidance to its
`AGENTS.md`: issue-first planning, scoped implementation/validation, worktrees,
draft-PR delivery, closing links, review and explicit Ship/Factory merge gates.
Ordinary coding, review or cloning never implies initialization.
Use the qualified plugin command; Copilot's built-in `/init` is a different
initializer.

Repository mode preserves every existing byte, BOM and line ending. It adds one
separate block and leaves an existing repository block untouched on repeat runs,
including owner edits or older guidance. Malformed markers fail instead of
overwriting. Use `--dry-run` to preview; refresh requires a separately authorized
edit. No plugin installation, child-repository changes or workflow starts occur.
Without `--repo`, existing workspace initialization/managed-block refresh remains
unchanged.

## HTML papers

`workloom:paper` bundles enriched and optional Product story layouts, seven
outcome-driven starters and an author atlas with 85 component patterns.
All twelve themes keep a wide, left-aligned reading frame, native linked
subsections and light/dark switching. Finished papers have no persona/theme
dropdowns, collapsibles or footer. The shared runtime handles saved copies,
embedded-preview anchors and responsive diagrams without external assets.

## Local validation

From the repository root, use Node.js 22 or later and keep Python available
for Node tests that invoke it. Before opening a PR:

| Command | What it does |
|---|---|
| `npm ci` | Installs dependencies from the lockfile. This is setup, not a check. |
| `npm run validate` | Checks Agent Plugins 1.0.0 root manifest and Agent Skills frontmatter offline, plus host catalog parity, skill discovery, and README catalog links. |
| `npm run pages:build` | Generates the documentation site in `.pages/workloom/`. |
| `npm run pages:validate` | Checks generated inventory coverage, revision, internal links, fragments and assets at `/workloom/`. |
| `npm test` | Runs quick Markdown contracts and representative Factory smoke checks. Use this for everyday feedback. |
| `npm run test:full` | Runs the complete Node regression suite, including the historical Factory Git and lifecycle cases. Use it when changing or investigating those paths. |
| `git diff --check` | Checks the unstaged patch for whitespace errors. Use `git diff --cached --check` after staging. |

The [Validate marketplace workflow](.github/workflows/validate-marketplace.yml)
runs the lean Factory checks and the other repository tests in parallel with
Chromium setup and paper browser checks. Both must pass for `packaging` to
succeed. Windows video checks run independently. A manual workflow run adds the
complete Node regression suite. Neither the browser nor the video checks are
part of the default local command.

For a local site preview, run `npm run pages:build` and `npm run pages:validate`,
then run `python -m http.server 8000 --bind 127.0.0.1 --directory .pages` and open
`http://127.0.0.1:8000/workloom/`. Use a committed checkout to preview the exact
revision shown on the pages.

The [Workloom Pages workflow](.github/workflows/pages.yml) validates PRs without
publishing. It builds every push to `main`, publishes only a validated artifact
for the current tip, and links each page to its source revision. When behavior
changes, update the authoritative `SKILL.md` or [Factory guide](docs/factory-guide.md)
in the same PR, even when the behavior changed outside `skills/`.
