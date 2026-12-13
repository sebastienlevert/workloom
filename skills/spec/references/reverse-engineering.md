# Recover repository contracts from evidence

This workflow supplies discovery for `/workloom:spec --reverse-engineer` and
`/workloom:adr --reverse-engineer`. The calling skill owns document contents and
delivery. Recover what the evidence supports, not what the project should build.

## Bind the source and write boundary

1. Resolve the authorized repository, host, requested capability and source
   revision. Use the caller's pinned revision when supplied; otherwise resolve
   the authorized checkout's committed `HEAD` to a full SHA. Without a checkout,
   resolve the authorized remote ref and inspect that tree through the host
   without creating a checkout. Read repository instructions and consult its
   glossary. Do not silently mix local dirty files, another branch, or a newer
   remote revision into claims about that snapshot. If the caller explicitly
   includes uncommitted evidence, identify it separately.
2. Apply the mode before acting. `--draft`, a chat-only request, or no explicit
   write authority means read-only: no edits (including indexes), worktrees,
   branches, commits, issue/PR creation, comments, or publication. Avoid commands
   that write, including tests that generate outputs. Return proposed documents,
   source revision, links, coverage and gaps in chat.
3. In-task persistence uses only the caller's authorized issue, worktree and PR.
   Do not create parallel delivery records or publish on the caller's behalf.
   Keep the caller's existing planning and validation gates.
   Standalone persistence still follows the calling skill's fresh-base,
   single-draft-PR and qualifying-issue contract. Track source and delivery
   revisions separately if they differ. Recheck governing records and affected
   claims against the refreshed delivery base before editing. If a historical
   snapshot was explicitly requested, retain its evidence and label differences
   from current behavior. If evidence cannot be reconciled safely, report the
   gap without replacing the current contract or changing decision status.

## Locate owners and trace the evidence

1. Read project instructions, root navigation, existing indexes and templates,
   then search for governing specs or ADRs by capability, decision, identifier and
   aliases. Check linked records and direct consumers. Reuse governing records
   and update their existing navigation. If placement conventions exist but no
   index does, use existing discoverable navigation; add navigation in the native
   location only if needed. Use the calling skill's fallback location and index
   only when no applicable convention exists. Do not migrate unrelated documents.
2. Inventory documented **and** runnable surfaces: entry points and commands,
   public APIs or workflows, manifests and configuration, published docs and
   release or packaging paths. Group by capability. By default account for the
   repository-wide inventory before prioritizing depth. For a scoped request,
   trace the selected capability and its material boundaries; mark other
   capabilities out of scope even when found during discovery.
3. Trace each selected surface from entry point through implementations and
   consumers to schemas, defaults, representative tests, and failure/permission
   paths. Read existing decisions, linked issues and PRs, design docs, and
   focused history when available. Verify GitHub targets and use `gh` for
   GitHub reads. Link to immutable file revisions (and lines when useful); cite
   issue/PR records separately and identify which claims they support. Do not
   treat issue intent as implementation or a merge as architectural approval.
4. Record a navigation and coverage map with each selected capability, owner or
   proposed document, source SHA and evidence, and coverage (traced, partial,
   unavailable, or out of scope). Call out inaccessible or uncertain sources,
   contradictions and uncovered areas. Distinguish code and tests inspected
   from checks executed and live behavior observed; one reviewed path does not
   establish coverage of all hosts or cases. Return the map with a draft, or
   maintain it in the authorized index/navigation with persisted documents.

Prefer specific, reviewable claims over a list of files. Keep evidence next to
the claim and put actionable verification under the relevant capability. Do not
implement missing behavior, settle unresolved decisions, or acquire write
authority while collecting evidence.

## Bounded draft walkthrough

Use a read-only fixture or equivalent case. Give it a native index and an
Accepted spec `EX-1` that requires CSV export. Give ADR 0011 status Accepted,
an explicit choice of CSV for spreadsheet consumers, a recorded rejected option,
and a link to superseded ADR 0007. At the selected source revision, the export
code and a test instead show JSON. A merged PR shows that JSON shipped but
does not explain why or approve a replacement. An open issue proposes XML.
Include an unrelated import capability with its own documents.

1. Trace both commands with `--scope "export" --draft`. For Spec, propose an
   observation in the governing spec without changing `EX-1`; name the
   CSV/JSON conflict and mark XML as proposed. For ADR, propose an evidence
   note at ADR 0011, retaining its Accepted status and the 0007 supersession
   link. Distinguish its recorded CSV rationale/alternatives from unknown JSON
   rationale and approval. Neither draft recovers import, edits the native
   index, or creates files, issues or PRs.
2. For a separate no-convention case, remove the governing records and native
   placement from the hypothetical evidence. With no scope, account for both
   capabilities and propose only one index per document type in the caller's
   fallback locations. With no explicit write authority, those are proposals,
   not directories created in the checkout.

This walkthrough tests reasoning against a bounded evidence set. Report it
separately from static contract checks and from a live host invocation.
