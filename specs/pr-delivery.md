# PR review, proof, approval and delivery

[Coverage index and source revision](README.md) ·
[Related decision: maintainer-gated delivery](../adr/0004-maintainer-gated-delivery.md)

## Observed contracts

- **Review versus writes.** [Review](https://github.com/sebastienlevert/workloom/blob/1379e8c2da44efd3940cfc78b2716c142b1148f5/skills/review/SKILL.md)
  binds findings to the candidate/base and is advisory by default. Explicit
  posting uses [Post](https://github.com/sebastienlevert/workloom/blob/1379e8c2da44efd3940cfc78b2716c142b1148f5/skills/post/SKILL.md)
  at valid PR diff locations; a clean result is neither proof nor approval.
  [Address](https://github.com/sebastienlevert/workloom/blob/1379e8c2da44efd3940cfc78b2716c142b1148f5/skills/address/SKILL.md)
  remedies scoped feedback on the same branch and resolves only fully addressed
  threads. Resolve integrates target movement, not PR merge.
  Watch acts only within its original scope. Ship owns its lifecycle and does
  not start duplicate component watchers.
- **Proof.** [Prove](https://github.com/sebastienlevert/workloom/blob/1379e8c2da44efd3940cfc78b2716c142b1148f5/skills/prove/references/evidence-record.md)
  records concrete acceptance outcomes, methods, limitations, exact input
  hashes and head/base. The checker reports `captured` for matching local
  evidence, `proven` only with matching current PR and verified comment; a
  prototype is not delivery proof. Changed or missing evidence fails the check.
  For UI outcomes use visible experience evidence; hashed files alone do not
  establish correctness. The
  [checker](https://github.com/sebastienlevert/workloom/blob/1379e8c2da44efd3940cfc78b2716c142b1148f5/skills/prove/scripts/check-proof.mjs)
  checks integrity without executing commands named in evidence records.
- **Publish and close.** [PR](https://github.com/sebastienlevert/workloom/blob/1379e8c2da44efd3940cfc78b2716c142b1148f5/skills/pr/SKILL.md)
  separates read-only readiness assessment from authorized publication. New
  publications require Conventional Commit subjects/titles and a real closing
  issue. Reuse a fully completed issue; partial or broader scope stays `Refs`.
  If authorized publication lacks a qualifying issue, the issue owner can
  create one scoped tracker, not one per artifact. Verify draft/head/base and
  `closingIssuesReferences`; a closing clause or queued result is not closure.
- **Approval and merge.** [Approve](https://github.com/sebastienlevert/workloom/blob/1379e8c2da44efd3940cfc78b2716c142b1148f5/skills/approve/SKILL.md)
  requires eligible independent identity and current evidence with trusted
  base Markdown/YAML policy. [Merge](https://github.com/sebastienlevert/workloom/blob/1379e8c2da44efd3940cfc78b2716c142b1148f5/skills/merge/SKILL.md)
  keeps explicit merge authority and every native gate even when no project
  policy is present. On Workloom the
  [trusted policy](https://github.com/sebastienlevert/workloom/blob/1379e8c2da44efd3940cfc78b2716c142b1148f5/APPROVALS.md)
  requires current substantive review, local checks and successful current-head
  `packaging` from Validate marketplace plus native rules. A moderate-risk change
  needs a maintainer decision (or eligible conditional start after current
  proof/review/checks); the automation verdict permits comments, not approval.
  [Ship](https://github.com/sebastienlevert/workloom/blob/1379e8c2da44efd3940cfc78b2716c142b1148f5/skills/ship/SKILL.md)
  retains the original consent and endpoint. Merge uses exact-head guards;
  native queue admission is not merge and cannot substitute for closure.

## Verification and limits

Run `node --test tests/prove.test.mjs tests/approval-policy.test.mjs tests/native-rule-access.test.mjs tests/ship-consent.test.mjs`.
The [proof regressions](https://github.com/sebastienlevert/workloom/blob/1379e8c2da44efd3940cfc78b2716c142b1148f5/tests/prove.test.mjs)
distinguish stale, captured, published and prototype evidence. The
[policy evaluator](https://github.com/sebastienlevert/workloom/blob/1379e8c2da44efd3940cfc78b2716c142b1148f5/skills/approve/scripts/approval-policy.mjs)
evaluates inputs; it cannot verify human intent or native GitHub requirements.
Do not infer live permission, current checks, or approval from these tests.
