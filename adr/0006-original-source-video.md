# 0006 — Render revisions from original recordings

Status: Recovered — original-source requirement documented

## Implemented choice and scope

The [video contract](https://github.com/sebastienlevert/workloom/blob/1379e8c2da44efd3940cfc78b2716c142b1148f5/skills/video/references/contract.md)
and [renderer](https://github.com/sebastienlevert/workloom/blob/1379e8c2da44efd3940cfc78b2716c142b1148f5/skills/video/scripts/video.py)
lock original recording identity, cache lossless motion and encode a final
lossy version after holds. Encoded exports are not edit sources. This applies
to Workloom's demo video pipeline, not arbitrary media tools. See
[document and media workflows](../specs/document-and-media.md).

## Documented rationale and alternatives

[Issue #60](https://github.com/sebastienlevert/workloom/issues/60) records the
reason: earlier compressed motion intermediates and edited-export reuse could
compound generation loss. It explicitly rejects retaining export copy/re-encode
modes for editing. No documented evaluation of other codec families or GPU
encoders was recovered.

## Consequences

Changed shots require the original recording and matching toolchain. Matching
recipes can reuse lossless intermediates; keeping those files consumes more
space than relying on an edited export (inferred, not benchmarked here).
Archived plans can remain readable without making their exports renderable.

## Approval evidence

Issue #60 records the original request for original-only editing. That supports
the stated requirement, not acceptance of every rendering or platform choice.
[PR #63](https://github.com/sebastienlevert/workloom/pull/63) reports delivery,
Windows checks and platform limits; no separate architectural approval was
recovered.
