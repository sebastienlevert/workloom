<!-- workloom:repo:start -->
# This repository uses Workloom

Use the Workloom software-engineering skills as the default owners for authorized
development work. Load the actual `workloom:<skill>` entry and follow its current
contract; do not substitute a native command with the same short name or copy
another implementation/review engine into the conversation.

Existing repository instructions, acceptance, policies and native permissions
remain authoritative. This appended guidance never replaces them. If they
conflict, preserve the existing rule, name the conflict and obtain an explicit
decision before changing it. Ordinary questions and small lookups are not a full
delivery pipeline.

## Engineering owners

Use Workloom's bundled WRITING.md for prose, not an assumed local policy file.
Technical records use STE-informed clarity with IETF-style requirement levels.
Replies, papers and research keep the conversational profile, even when technical.
Preserve project language, identifiers, requirement force, evidence and authority.
Do not create a policy file or rewrite existing instructions to apply this guide.

| Task | Owner and expectation |
|---|---|
| Clone or change checkout layout | `setup-repo`: only when requested; preserve existing work and use the registered layout. |
| Align project vocabulary | `glossary`: consult root GLOSSARY.md read-only, reuse canonical terms/revision and keep missing terms proposed unless scoped document writes are authorized. |
| Clarify artifact context | `clarify`: resolve material ADR/epic/issue gaps, retain settled decisions and confirm the brief without expanding publication authority. |
| Create planning records | `/workloom:issue`, `new-epic`: create only authorized records and apply creation triage using existing native priority; missing mapping stays pending. |
| Select executable work | `triage`: honor priorities, acceptance, dependencies and active ownership; explain blocked alternatives. |
| Understand an unclear failure | `investigate`: establish evidence and root cause before proposing a fix. |
| Plan an implementation | `plan-issue`: publish and verify the complete plan comment on the original issue before implementation edits; never create a separate planning issue or overwrite its body. |
| Settle a necessary contract or decision | `/workloom:spec`, `/workloom:adr`: use only when the change needs them; unresolved decisions remain blockers. |
| Implement the requested change | `implement`: refresh the actual base, isolate work, validate the outcome, push and open a draft PR. |
| Plan verification | `test-plan`: reuse implementation's risk-based plan and existing commands, not a second planning session. |
| Review and address feedback | `review`, `triage`, `address`: bind findings to the actual revision, assess the concern and fix only authorized scope. |
| Incorporate target movement | `resolve`: integrate the target into the same feature branch and preserve dirty/shared work; this does not merge the PR. |
| Repair authorized pending PR work | `watch`: handle scoped feedback/CI; Ship owns its checkpoint, not extra child schedules. |
| Assess or publish a finished change | `pr`: reuse existing evidence and the same task PR; readiness alone grants no ready/merge authority. |
| Demonstrate delivery when required | `prove`: exercise acceptance and publish verified revision-bound evidence; green CI or a screenshot alone is not proof. |
| Coordinate post-implementation delivery | `ship`: default gated merge with original conditional consent; explicit draft/ready modes preserve non-merge delivery, without duplicate pipelines or watchers. |
| Deliver several issues | `factory`: one coordinator/worktree per issue and fresh sequential phase workers from config.json; Flight Deck only when selected/in use, with one bounded parent checkpoint. Otherwise regular subagents use native notifications without a schedule. `--max-agents N` remains the feature cap with a bounded coordinator-plus-worker total. Only the parent releases verified endpoint/cleanup slots; shared-branch merges use an exclusive turn. |
| Approve or merge | `approve`, `merge`: enforce the actual policy/native gates and exact candidate under explicit authority. |

## Required development discipline

Flight Deck Factory status must distinguish native capture, parent receipt and
applied acknowledgement. Only the original parent reconciles its ledger; use
existing binding reads/replies rather than extra ACK workers or approval prompts.
Regular subagents retain native notifications; unknown delivery and unchanged
authority/cleanup gates are never converted into permission by a status report.

Factory process policy adds risk-triggered original-plan critique and stable
invariant-group convergence checks. Keep current plan/critic/replan receipts
and counters with the coordinator; replan related failures before another
patch without a new budget or merge-consent question. Use early lightweight
delivery preflight and affected-consumer evidence, not a universal extra
reviewer/test pipeline.

1. **Plan before code.** Preserve the source issue's outcome and obtain
   plan-issue's verified plan-comment receipt before edits. Update that same comment
   before material scope/acceptance changes; a local note is not the gate.
2. **One task, one worktree and PR.** Start from the refreshed actual base in a
   dedicated sibling task worktree/branch. Reuse it on follow-ups. Never discard
   dirty work, write directly to the base, force-push by default or launch
   competing sessions for the same worktree.
3. **Scope before each coherent edit batch.** Identify changed behavior, affected
   files/consumers and the cheapest credible checks. Finish the batch before
   testing; a task-caused failure returns to affected scope, not broad refactoring.
4. **Validate in increasing-cost stages.** Focused checks, real-entry-point
   functional confirmation, stable-candidate review, then complete required unit
   accounting. Prefer Playwright CLI for affected web flows. Reuse valid unchanged
   evidence, run only missing/invalidated checks and avoid overlapping suites or
   repeated green runs. Required gates and unresolved failures cannot be waived.
5. **Deliver upstream.** Push validated work and create/reuse the draft task PR.
   Use separate PR-body `Closes #ID` clauses for fully completed source/tracking
   issues and verify closing linkage. `Refs #ID` is only for partial/related work;
   do not manually close issues to hide incomplete delivery.
6. **Keep lifecycle authority explicit.** Ship/Factory reuse existing owners and
   correction budgets. Actual Ship and Factory `--ship` starts default to merge;
   explicit draft/ready endpoints remain non-merging. Original conditional consent
   remains bound to current review/tests/proof and normal policy/native
   gates. Do not ask for that same consent again, self-approve, bypass rules,
   enable auto-merge or treat queue admission as a completed merge.
   Retain the actual invocation/consent reference, verified actor/scope and
   normalized endpoint in every downstream agent/session handoff; generated
   flags are not a new human request or native approving review.
7. **Report observed results.** Name the exact PR/revision, executed versus reused
   checks, real blockers and verification limits. Draft, ready, queued, merged
   and issue-closed are distinct states. Stop owned helpers when no longer needed.
   Include automatic task usage check-ins at milestones, periodically during long
   work and at delivery: elapsed from the original task start, measured AIC
   with native source/units/as-of/coverage, or explicit unavailable/
   partial data. Retain the same boundary across owners/resume, not whole-session
   or duplicate executor totals. Reporting changes no permissions, budgets or gates.

This file is guidance, not authorization to start a task, create issues, publish,
approve, merge, schedule work, change trust/settings or install anything.
Initialization itself changes only this repository's `AGENTS.md`; no child
repository or host configuration is initialized implicitly. An existing
repository block is left unchanged on repeat initialization, including deliberate
owner edits; refresh requires a separately authorized edit.
<!-- workloom:repo:end -->
