# Consolidate and report one review

## Compare the evidence before assigning a finding

- Establish a credible trigger and trace it through the changed behavior to a
  consequential impact or violated agreed contract. Check for an existing
  guard, intentional behavior or other counterevidence. Name the smallest
  correction that addresses the cause, not a preferred rewrite.
- Reconcile reports from the same lens and across lenses by violated contract,
  trigger and causal location. Give each supported cause one responsible owner
  and one stable finding ID. Keep distinct causes separate even if their
  symptoms match. Note independent corroboration once; one demonstrated
  defect is enough, and agreement or model count is not evidence.
- A consequential disagreement or material uncertainty belongs in the report
  with the evidence that supports or limits each interpretation. Do not name
  individual models. Keep preferences, open decisions and speculative nits
  separate from verified defects; do not turn an unavailable check into a
  defect or a passing result.
- Use project priority conventions. If absent, use P0 for demonstrated
  critical impact, P1 for consequential defects to fix before merge, and P2 for
  concrete lower-impact defects. Use P3 for a supported minor defect, not style
  advice, speculation or an open decision. Keep optional improvements separate
  from the retained findings. Reuse earlier IDs in [re-review](re-review.md).

## Return one grouped standalone report

Use the following order for a completed standalone review and for its authorized
Post body. A bound Factory panel uses its own pinned format, not this report.

1. Start with `Reviewed at <full head SHA>`. State the actual comparison, scope
   and material coverage limits. For a PR include the actual base and its full
   SHA. For an uncommitted local review label the full HEAD as the baseline and
   identify the staged, unstaged and relevant untracked scope. Do not imply those
   bytes are committed. If HEAD is unborn or unavailable, say so without
   inventing a SHA. A moved head or base, or changed material checks on the same
   head, requires [affected reassessment](re-review.md), not a relabeled report.
2. Use `Merge confidence: 🔎 ~N%` only when the reviewed evidence supports an
   estimate. Label it an **uncalibrated reviewer heuristic**, not a measured
   probability, threshold, pass or merge decision. Give one or two sentences
   citing the strongest verified evidence and the material objection,
   uncertainty or outstanding gate. State the recommendation and the strongest
   objection tested with its disposition, or the real coverage limit. If there
   is not enough evidence, use `Merge confidence: ⚪ Not assessed`, explain what
   is missing and omit the number. Do not reuse example numbers or infer a
   percentage from a clean comparison alone. When gates are not cleared, say
   `COMMENT, not approval`. Authorized standalone posting defaults to
   `COMMENT` even with passing checks; approval and merge have separate
   authority and native gates.
3. Under **Reviewers**, list only selected canonical lens names and their
   emoji from [evidence and lenses](evidence.md#route-by-directly-affected-behavior).
   These headings identify coverage, not people, models or independent approvals.
   Under **Highlights**, name concrete positives traced to this candidate. If
   there are none, say `No substantiated highlights`.
4. Show `Findings: P0: n · P1: n · P2: n · P3: n`, including zero counts. Count
   distinct retained IDs once at their assigned priority. Honor repository
   priority meanings; explain any mapping from repository labels to the display
   buckets without changing a finding's priority. Group findings under their
   owning lens with the same canonical heading and emoji, leading with the
   greatest impact. Each bullet gets a stable ID, severity, title, verified
   `file:line` or range (or a real anchor limitation), trigger, impact, supporting
   evidence and smallest correction. Record corroboration without a second
   finding or count. Give each selected clean lens **No retained findings** and a
   useful coverage boundary. Omit unselected lenses. If no actionable finding
   remains and the reviewed evidence supports a clean result, state
   `No actionable findings` and explain what the review established and what
   remains untested. Missing material coverage is not a clean result.
5. Follow the lens groups with **Quality checklist**: agreed requirements, docs,
   tests, CI at this revision, and scope and authority. Distinguish observed
   success or failure, not run, pending or unavailable, and not applicable with
   reasons. Cite actual receipts for claimed results; a check name, proposed
   command or clean diff is not a pass. Add a generic **Surface checklist**
   only when the changed contract warrants it. End with a brief **AI disclaimer**
   identifying AI assistance and its limits, not certifying the change or
   replacing human judgment or native gates.

Do not invent an objection, finding, positive observation or confidence number
to fill the format. Do not start a second pass for missing fields.

## Hand off the same body

When explicitly authorized, hand [Post](../../post/SKILL.md#publish-a-completed-standalone-review)
the exact grouped body, reviewed candidate, stable finding IDs with their anchor
evidence, and authorized event. Do not ask for a second independently scored
summary. Return the verified review and thread links or the precise publication
blocker. A clean review needs no invented inline comments or independent proof
claim.

## Synthetic examples

These are illustrative receipts and revisions, not real project evidence or
confidence targets.

### Local overlay opening

~~~markdown
Reviewed at eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee (local HEAD baseline; overlays uncommitted)

Comparison: staged src/settings.js against HEAD, unstaged src/reader.js against the index, and untracked tests/settings.test.js.
~~~

### Mixed PR review

~~~markdown
Reviewed at aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa

Comparison: authored PR delta against trunk at bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.
Scope: fallback ownership and error reporting. Recovery under load was not tested.

Merge confidence: 🔎 ~64%

Uncalibrated reviewer heuristic: the timeout test shows the deadline survives the ordinary fallback, but the reconnect branch re-enters it without consuming the retry budget. Changes recommended; reconnect remains the material objection. COMMENT, not approval.

## Reviewers
- 🏛️ Architecture
- 🛠️ Implementation
- 🧪 Testing

## Highlights
- The ordinary fallback retains the caller's deadline; the timeout assertion passed on this head.

## Findings: P0: 0 · P1: 1 · P2: 0 · P3: 1

### 🏛️ Architecture
- **F1 — P1: Reconnect resets the retry budget** (`src/retry.js:42`). A reconnect error re-enters the fallback before decrementing the counter, allowing repeated attempts. Implementation corroborated the shared counter path. Decrement the counter before re-entering.

### 🛠️ Implementation
- **F2 — P3: Exhaustion reports the wrong stop reason** (`src/retry.js:57`). A caller that exhausts its retries gets a timeout reason even though the deadline remains open; the exit branch reuses the timeout message. Return the existing retry-exhaustion reason.

### 🧪 Testing
- **No retained findings** — inspected the existing timeout assertion; no reconnect-under-load coverage was available.

## Quality checklist
- Requirements: Observed failure — the reconnect counter violates the bounded-retry requirement.
- Docs: Not applicable — no documented option or default changed.
- Tests: Observed pass — `node --test --test-name-pattern=retry-timeout tests/retry.test.mjs` on this head (1 passed); load testing was not run.
- CI: Pending — the required regression job has not settled on this head.
- Scope and authority: Authored PR delta only; COMMENT, not approval.

## Surface checklist — Retry behavior
- Ordinary timeout: Observed deadline preserved; reconnect budget failed as described in F1.

## AI disclaimer
AI-assisted review of the stated evidence; not certification or a substitute for human judgment and native gates.
~~~

### Limited PR review

~~~markdown
Reviewed at cccccccccccccccccccccccccccccccccccccccc

Comparison: authored PR delta against trunk at dddddddddddddddddddddddddddddddddddddddd.
Scope: the changed caller and fallback. The generated caller trace was unavailable.

Merge confidence: ⚪ Not assessed

Insufficient evidence: the missing caller trace and pending required CI leave the end-to-end behavior unverified. COMMENT, not approval.

## Reviewers
- 🏛️ Architecture
- 🛠️ Implementation

## Highlights
- No substantiated highlights.

## Findings: P0: 0 · P1: 0 · P2: 0 · P3: 0

### 🏛️ Architecture
- **No retained findings** — inspected the ownership boundary; the downstream generated caller was unavailable.

### 🛠️ Implementation
- **No retained findings** — inspected the visible fallback branch; no end-to-end invocation was available.

## Quality checklist
- Requirements: Unavailable — the caller trace is needed to verify the boundary requirement.
- Docs: Not applicable — no documentation claim changed.
- Tests: Not run — the generated caller fixture was missing.
- CI: Pending — the exact-head regression job has not settled.
- Scope and authority: Verified subset only; COMMENT, not approval.

## AI disclaimer
AI-assisted review limited to the evidence listed; independent verification and native authorizations remain separate.
~~~
