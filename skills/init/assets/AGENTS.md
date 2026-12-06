<!-- workloom:start -->
# Workloom workspace

Use the `workloom` plugin from `sebastienlevert/skills` as this workspace's
workflow entry point. Load the relevant skill and follow its current instructions
instead of duplicating its procedures in this file.

## Route work by intent

| Intent | Skill |
|---|---|
| Clone, check out, reuse, or explicitly migrate a repository | `setup-repo` |
| Investigate a failure or establish a root cause | `investigate` |
| Consult, create, maintain, or reverse-engineer project terms and relationships | `glossary` |
| Clarify missing context or stress-test an ADR, epic, or issue before drafting | `clarify` |
| Draft or create an issue or epic | `new-issue`, `new-epic` |
| Post or update the complete plan comment on the original issue | `plan-issue` |
| Write a specification or architecture decision | `new-spec`, `new-adr` |
| Implement a scoped change through a draft PR | `implement` |
| Explicitly test one product assumption with an interactive experiment | `prototype` |
| Deliver one issue or a finite ordered list | `factory`; sequential by default, `--parallel --max-agents N` for capped parallel work; `--ship` defaults to Ship merge, explicit `--mode draft` or `--mode ready` preserves non-merge delivery |
| Rank a backlog, recommend next X issues, or publish weekly priorities | `triage`; recommendations are read-only, `--publish` saves order, optional `--setup` prepares a vanilla Project |
| Fetch a bounded triaged backlog through merge | `factory --auto`; default five admissions, `--limit N` overrides; sequential by default or explicit capped parallel; replacement slots need verified merge/cleanup |
| Ship a finished change through gated merge, or an explicit non-merge endpoint | `ship`; merge by default, `--mode draft` or `--mode ready` for opt-out |
| Publish, watch, approve, or risk-gate merge one PR independently | `pr`, `watch`, `approve`, `merge` |
| Plan focused verification | `test-plan` |
| Demonstrate a completed ask with experience evidence on its PR | `prove` |
| Explicitly compare a skill/workflow with a baseline | `skill-eval` |
| Review changes or assess review feedback | `review`, `triage` |
| Fix authorized PR feedback or conflicts | `address` |
| Keep a PR branch current with its target and reconcile integration comments | `resolve` |
| Publish reviewed findings at specific diff lines | `post` |
| Assess PR readiness without publishing | `pr`, assessment mode |
| Research a question or write an outcome-driven HTML paper | `research-brief`, `paper` |

Use only the stages the task needs; a question or small lookup isn't a full
delivery pipeline. If a required skill isn't available, report the missing
dependency instead of inventing its behavior.

Use Workloom's bundled WRITING.md for generated prose. Technical records use
STE-informed clarity and IETF-style requirement levels. Replies, papers and
research use the conversational profile, even on technical subjects. Select by
output, preserve facts/identifiers/authority, and follow project language/formats.
Do not create a policy file in a user's repository merely to apply this guide.

`new-issue` automatically invokes `triage` creation mode for each new record:
prepare an impact-based assessment against the scoped board/backlog, then apply
only the new issue's verified project-native priority/membership or priority
labels. Missing priority mapping stays explicitly pending. Drafts/duplicates remain
read-only; advisory backlog/review triage does not gain write authority.
`new-epic` routes approved parent/child creation through that same owner.

For all repository-backed work, consult root `GLOSSARY.md` through `glossary`
in read-only consult mode after resolving the authorized project. Use canonical
terms/aliases in questions, plans, artifacts and handoffs; carry the relevant
term map and glossary revision between owners. Reference the glossary by verified
repository URL or name. Missing definitions remain proposals unless document
writes are already authorized and included in the task's plan/worktree/PR.
Glossary content never grants permissions or silently changes architecture.

`new-adr`, `new-epic` and `new-issue` reuse `clarify` for material context gaps
before drafting, then continue from its confirmed brief. Complete requests skip
the interview. Standalone clarification does not authorize artifact publication
or implementation; deferred decisions remain explicit.

`implement` resolves the original work issue, then invokes `plan-issue` for a
verified full-plan comment before code changes. Plan-issue never creates an
issue or edits its body; updates/resume recover the same owned comment by ID.
Only a genuinely missing feature issue is created through new-issue before
planning, never a linked planning tracker. Other callers reuse that comment
owner; a local/chat or legacy issue-body plan does not replace its receipt.

`factory` coordinates one persistent feature coordinator per selected issue: sequential by
default, or `--parallel --max-agents N` within an explicit positive cap. Starting,
waiting and unknown cleanup occupy slots; only verified endpoints/cleanup release
them. Merge submission uses one parent-granted turn with refreshed target/gates.
Use Flight Deck native sessions only when selected or verified in use. New
batches require the bounded parent runtime observer before bound starts and
verify the coordinator model/effort in setup. Otherwise
use regular host subagents and native completion notifications, without another
schedule, even if the plugin is installed. Fresh sequential phase workers inside that coordinator run
planning, implementation, review, proof and delivery under Factory's bundled
config.json model/effort profile. Preserve the feature cap and the explicit
coordinator-plus-worker total bound, native capability checks and single-writer
handoffs. The coordinator retains Ship sequencing, consent, budgets and usage;
legacy or resumed runs do not silently adopt an edited profile.
For pinned process policy, risky plans require a distinct invariant/coverage
critique before source work; related unresolved corrections trigger verified
whole-path replanning without resetting budget/consent. Keep delivery preflight
lightweight, consumer coverage input-bound and existing native gates intact.
Only the parent advances the cursor after verified completion and
cleanup. Recover exact executor IDs on resume; never launch duplicate workers
or silently fall back from an advertised native hold.

For Flight Deck Factory children, correlate native status capture with the
original parent's received/applied ledger acknowledgement. Use existing binding
reads and necessary replies, not another worker or approval loop. Unknown return
routes and unreconciled candidate/budget fields stay explicit; confirmation
never grants permissions or releases capacity without endpoint/cleanup proof.

`address`, `resolve` and `review` accept explicit `--watch`: run now, then after
1h, 2h, 4h, 12h and every 24h until stopped, within the original operation's
authority. New actionable GitHub activity detected at a check resets the next
wait to 1h; unchanged or irrelevant activity does not.
Their `status`/`stop` requests manage only their own session watch.
Component calls never start child jobs; ship retains its separate lifecycle.
`review --post` invokes `post` after reviewing; combine with `--watch` to repeat
that flow. Without explicit posting authority, review remains advisory. `post`
is one-shot and never owns a watcher.

## Keep responsibilities clear

Implement/Factory/Ship include automatic task usage check-ins with existing
milestone, periodic and terminal progress. Use Workloom's shared task usage
contract: retain the original task/start and native metering boundary, report
measured AIC with native units/as-of/coverage, and label unavailable
or partial data honestly. Keep batch/per-feature elapsed and disjoint executor
usage separate. Do not add a worker/timer, scrape private stores, change settings
or treat metering as permission, a spending cap or a delivery gate.

- `setup-repo` owns checkout layout, approved identities, and local registry
  maintenance. Read the local registry before repository work when one exists;
  preserve unrelated work and keep edits in the task's actual checkout.
- Project-specific instructions and the host's instruction precedence still
  apply. This routing file doesn't replace contributor rules or tool permissions.
- Use `gh` for GitHub operations. Review or preparation alone doesn't authorize
  posting, pushing fixes, approving, resolving threads, or merging.
- Installation and initialization don't authorize any downstream workflow.
  Run `workloom:init` only when explicitly invoked by the user, never implicitly
  because this file is present or another skill needs a workspace.
- `ship` starts only on explicit request. Its Copilot `/every` jobs stay scoped
  to one PR; approval follows trusted root `APPROVALS.md` and GitHub eligibility,
  never self-approves. Actual Ship and Factory `--ship` starts default to merge;
  explicit draft/ready endpoints remain non-merging. A merge-selecting start
  supplies original conditional ready/merge consent and the caller's
  policy-permitted sign-off once current
  review/tests/proof pass, without another confirmation. The owning skills still
  enforce trusted policy and all native merge rules. A merge endpoint
  performs eligible closure or reports a real blocker, not another
  permission question. `--keep-watching` explicitly retains idle monitoring. A handoff
  choice cannot waive repository gates. Factory's explicit `--ship`, `--merge`, `--auto`
  or legacy merge mode supplies scoped caller authority for each admitted issue's
  PR; execution flags do not broaden it. Sequential does not start the next issue
  while its child is pending/queued; parallel never reuses an occupied slot.
  Other skills don't silently start its watcher.
  Carry the actual invocation/consent reference, verified actor/scope and normalized
  endpoint through each executor/session and component handoff. Do not ask for the
  same ready/merge consent again or infer it from generated flags. Legacy non-merge
  authority stays non-merging; native permission and independent-review gates remain.
- `triage` uses the configured GitHub Project or a maintained triage issue when
  none is configured. Denied/ambiguous Project access is a blocker, not silent
  fallback. Weekly publication is one authorized update, not a weekly timer.
  Factory's automatic selection never publishes, enrolls items or sets up fields.

Keep local overrides and machine-specific repository registry data outside this
managed block. Refresh the block through `workloom:init`, not by copying skill
procedures here. This file doesn't install skills, change host settings or trust,
or guarantee that every host loads it across child repository boundaries.
<!-- workloom:end -->
