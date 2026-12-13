# Document and media workflows

[Coverage index and source revision](README.md) ·
[Related decision: original-source editing](../adr/0006-original-source-video.md)

## Observed contracts

- **Interactive papers.** Paper selects an outcome, creates or updates a
  standalone HTML document from the installed components, and returns the exact
  file and review state. [Authoring guidance](https://github.com/sebastienlevert/workloom/blob/1379e8c2da44efd3940cfc78b2716c142b1148f5/skills/paper/references/authoring.md)
  defines editable slots and browser behavior. The
  [Python implementation](https://github.com/sebastienlevert/workloom/blob/1379e8c2da44efd3940cfc78b2716c142b1148f5/skills/paper/scripts/paper.py)
  distinguishes structural validation from integrated light review. Draft
  placeholders, missing content or stale exact-file hashes cannot pass as a
  reviewed document. Browser claims need observed browser evidence.
- **Research brief.** The [brief owner](https://github.com/sebastienlevert/workloom/blob/1379e8c2da44efd3940cfc78b2716c142b1148f5/skills/research-brief/SKILL.md)
  takes a bounded decision/question and delivers source-grounded alternatives,
  evidence and limitations. Facts, inference and recommendations remain distinct.
  Drafting does not authorize publication or implementation. The
  [writing guide](https://github.com/sebastienlevert/workloom/blob/1379e8c2da44efd3940cfc78b2716c142b1148f5/WRITING.md)
  uses a conversational profile for papers/research and technical profiles for
  specs, plans and ADRs; it does not claim formal certification.
- **Demo video.** The [renderer](https://github.com/sebastienlevert/workloom/blob/1379e8c2da44efd3940cfc78b2716c142b1148f5/skills/video/scripts/video.py)
  accepts local originals pinned by SHA-256, a frame-based
  [plan schema](https://github.com/sebastienlevert/workloom/blob/1379e8c2da44efd3940cfc78b2716c142b1148f5/skills/video/references/plan.schema.json)
  and a locked toolchain. It uses lossless motion intermediates and one final
  lossy encode per shot after holds, then joins shots without re-encoding.
  It rejects edited exports for rendering, stale source/toolchain evidence and
  unsupported modes. Local MP4 and optional caption sidecars are deliverables;
  host acquisition, synced-folder verification and publication are separate
  authorized steps, not implicit uploads.

## Verification and limits

Run `node --test tests/paper-reader.test.mjs tests/writing.test.mjs` for draft,
review and source-output contracts; use `npm run test:paper:browser` with the
repository browser prerequisites for observed rendering. Use the
[video platform contract](https://github.com/sebastienlevert/workloom/blob/1379e8c2da44efd3940cfc78b2716c142b1148f5/skills/video/references/contract.md)
for doctor and `npm run test:video`. [PR #63](https://github.com/sebastienlevert/workloom/pull/63)
reports Windows rendering; macOS/Linux targets require their own toolchain and
verification. Do not infer other hosts, arbitrary input, or publication support.
