# Supporting workflows

[Coverage index and source revision](README.md)

## Observed contracts

- **Initialize explicitly.** [`/workloom:init`](https://github.com/sebastienlevert/workloom/blob/1379e8c2da44efd3940cfc78b2716c142b1148f5/skills/init/SKILL.md)
  installs or refreshes scoped workspace guidance only on explicit intent.
  `--repo` appends engineering-only managed guidance in the selected repository
  without replacing unrelated instructions. A repository task does not imply
  initialization. [Setup-repo](https://github.com/sebastienlevert/workloom/blob/1379e8c2da44efd3940cfc78b2716c142b1148f5/skills/setup-repo/SKILL.md)
  verifies repository/host and selects a base and worktree layout; reusing a
  checkout does not authorize migration or overwriting unrelated local work.
- **Consult vocabulary.** [Glossary](https://github.com/sebastienlevert/workloom/blob/1379e8c2da44efd3940cfc78b2716c142b1148f5/skills/glossary/SKILL.md)
  supplies canonical terms, aliases, relationships and source bindings.
  Consult/check/draft are read-only. Missing vocabulary is proposed, not
  permission to initialize or edit; update only in the authorized task.
- **Investigate and verify.** [Investigate](https://github.com/sebastienlevert/workloom/blob/1379e8c2da44efd3940cfc78b2716c142b1148f5/skills/investigate/SKILL.md)
  returns root-cause evidence and a proposed resolution, not an automatic fix.
  [Test-plan](https://github.com/sebastienlevert/workloom/blob/1379e8c2da44efd3940cfc78b2716c142b1148f5/skills/test-plan/SKILL.md)
  maps risk and acceptance to focused, functional and final gates; planned
  verification is not a pass. [Prototype](https://github.com/sebastienlevert/workloom/blob/1379e8c2da44efd3940cfc78b2716c142b1148f5/skills/prototype/SKILL.md)
  observes one explicitly authorized experience assumption; it does not prove
  delivery. [Skill-eval](https://github.com/sebastienlevert/workloom/blob/1379e8c2da44efd3940cfc78b2716c142b1148f5/skills/skill-eval/SKILL.md)
  compares an explicitly selected workflow and baseline; partial or unavailable
  effort/trace evidence does not become a result.
- **Triage without implied publication.** [Triage](https://github.com/sebastienlevert/workloom/blob/1379e8c2da44efd3940cfc78b2716c142b1148f5/skills/triage/SKILL.md)
  can prepare backlog order, recommend executable work and assess feedback.
  Explicit publication may update the selected native surface; inaccessible
  Project evidence is not a reason to silently switch targets. Creation triage
  has the narrower receipt boundary in [Authoring](authoring-and-planning.md).

## Verification and limits

Run `node --test tests/init.test.mjs tests/github-target.test.mjs tests/glossary.test.mjs tests/marketplace.test.mjs`.
Representative checks cover target isolation, instruction preservation and
advisory routing. These workflows include agent judgment; unit and contract
checks do not establish live conduct or enumerate every host permission.
