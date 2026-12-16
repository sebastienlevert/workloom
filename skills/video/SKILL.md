---
name: video
description: Create and revise product-demo MP4s only from immutable original recordings using the deterministic Python/FFmpeg CLI. Never edit compressed exports or masters. Use lossless motion caches and one high-quality final encode; crop to the full app screen, add reversible zooms, tracked mint rectangles, reading holds and optional CC speaker scripts. Requires a strict frame-based plan and locked toolchain; never substitute ad-hoc rendering scripts.
---

# Video: deterministic demo editing

Produce the actual video, its replayable plan and verification evidence. Do not stop
at a storyboard or proposed commands. Do not change a video when the request is only
to maintain this skill.

## What this skill does

- Edits finite local recordings into a truthful, demos-only end-to-end story.
- Keeps the complete application screen visible by default; removes stage layouts,
  speakers, slides, waiting and unrelated footage.
- Uses restrained detail zooms that return to full view before each cut.
- Adds precise mint rectangles using static, explicit keyframe or CPU template tracking.
  Boxes follow the same camera transform and stay inside their declared viewport.
- Inserts frame-exact still holds, normally 1-3 seconds, before motion resumes. Prefer
  two seconds; give dense results more time and do not pause on a spinner.
- Delivers silent H.264 MP4, review sheets, a verification receipt and an artifact manifest.
- Exports optional SRT/WebVTT caption sidecars and a timed Markdown speaker script
  beside an existing verified video, without modifying the MP4 or adding audio.
- Revises only changed shots, preserving valid cached clips and the prior delivery
  until the replacement passes verification and visual review.
  Changed shots are always rebuilt from the original recording. Editable motion
  caches are lossless; cached final shots are reused only for packet-copy assembly.

## Original-source-only editing: mandatory

**Always start and re-edit from the original recording.** Never use a delivered
MP4, edited master, copied export, or lossy rendered clip as an editing input.
Recover the original source ranges and treatment from the saved plan instead.
Do not relabel an export as an original to satisfy a check.

Record the acquired originals' SHA-256 values in `original_sources`, keyed by
the rendered input IDs. The renderer rejects missing/mismatched identities and
legacy `preserve_existing` export-editing modes. Keep originals immutable and
retain them throughout revisions.

Only source/recipe/toolchain-bound **lossless** motion caches may feed further
processing. The CLI uses libx264 CRF 0 for these intermediates, inserts reading
holds, then encodes each final shot once at CRF 16. Final assembly copies packets
without another encode. Reuse unchanged final-shot caches only when their source
and single-generation provenance match; never decode them to make another edit.

Reference-first editing judgment is described in `references/editing-workflow.md`.
The machine contract, supported platforms and exact field semantics are in
`references/contract.md`. Read both before preparing the first edit.

## Mandatory tools and supported surface

Use **only `scripts/video.py` for the production pipeline**. `scripts/test_video.py`
is the executable contract test, not a model benchmark. The schema is
`references/plan.schema.json`; `examples/plan.json` is a template, not real footage.

- Runtime: CPython 3.12 and the exact packages in `requirements.txt`, preferably in a
  dedicated virtual environment. Do not silently upgrade global packages.
- FFmpeg: CPU build with libx264 and libass plus the filters checked by `doctor`.
  The pinned `imageio-ffmpeg` package supplies the default binary. An explicit,
  absolute `VIDEO_FFMPEG` path selects another build, which requires a new lock.
- FFprobe, GUI editors, system fonts, GPUs, cloud rendering, Copilot, WorkIQ and
  Flight Deck are **not runtime dependencies** of the renderer.
- Implemented OS targets: Windows x64, macOS x64/Apple Silicon, Linux glibc
  x64/ARM64. Windows ARM64 and musl/Alpine are unsupported. Run the tests on each
  target host; Windows testing does not certify macOS or Linux.
- Inputs: local, finite, fixed-resolution SDR video. MP4/MOV/MKV/WebM are the intended
  containers when decodable by the locked FFmpeg build. HDR/wide-gamut is rejected.
- Output: even dimensions, integer CFR 24/25/30/50/60, H.264/YUV420P, MP4 fast-start,
  one video stream, no audio. The normal demo target is 1920x1080 at 30 fps.

Audio, embedded/burned-in captions, title cards, arbitrary transitions, HDR tone mapping, GUI-editor
project files and direct cloud downloads/uploads are not implemented in v1.
If needed, explicitly extend the schema, scripts and tests before using them.
Never silently fall back to another pipeline.

## Determinism is a requirement

1. The agent may research the source and choose the story, but it must materialize
   every cut, crop, frame count, zoom, highlight, viewport and pause in the JSON plan.
   The renderer does not make editorial choices or call an LLM.
2. Times are integer frames. Source ranges are half-open on an explicitly normalized
   CFR timeline. Motion frames, pause frames and camera-envelope frames are separate.
   Do not derive cuts from floating-point seconds during rendering.
3. `prepare` resolves tracking once and locks the canonical plan, source SHA-256s,
   resolved geometry, renderer/schema/requirements hashes, exact package versions,
   Python/OS/CPU and the FFmpeg binary.
   `render`, `verify` and `publish` reject stale or changed inputs instead of relocking.
4. CPU decode/filter/encode and OpenCV threading are fixed. OpenCL is disabled.
   Tracking anchors, search windows, thresholds and allowed lost-frame counts are explicit.
   Rendering consumes locked coordinates, not a fresh tracking guess.
5. Same locked host/toolchain and inputs must pass the test's byte-identical uncached
   rerender check. Do not promise identical MP4 bytes across OSes, CPU runtimes or builds.
   A changed host requires explicit preparation and tests.
6. Workspace ownership, exclusive job leases, cache checksums, staged validation and
   expected-prior-delivery hashes protect revisions. Never automatically clear a
   running/stale lease or overwrite an externally changed file.

## Exact command sequence

Resolve the script relative to this skill's actual base directory, not the current
repository or a previous session. Resolve plan paths explicitly. Media and delivery
paths inside the plan are relative to the plan file unless absolute.

| Command | Required behavior |
|---|---|
| `python <skill-base>/scripts/video.py doctor` | Check pinned dependencies, platform and FFmpeg capabilities; print the actual toolchain. No installation or network access. |
| `python <skill-base>/scripts/video.py probe <input> --fps 30` | Decode the first video stream, report display dimensions and exact normalized frame count. |
| `python <skill-base>/scripts/video.py validate <plan>` | Reject unknown fields, fractional frames, invalid ranges, source/output aliases and invalid camera/pause geometry. |
| `python <skill-base>/scripts/video.py prepare <plan>` | Verify declared original-source hashes, reject export editing, resolve tracks and write the job lock. |
| `python <skill-base>/scripts/video.py render <plan>` | Render owned cache files and `staged.mp4`; never replace delivery. `--rebuild` bypasses reuse for reproducibility testing. |
| `python <skill-base>/scripts/video.py verify <plan>` | Fully decode, compare motion and holds, check framing/highlight borders, and write encoded review sheets plus `validation.json`. |
| `python <skill-base>/scripts/video.py publish <plan> --reviewed` | After actually inspecting the sheets, declare agent-reported visual review and atomically replace only the expected delivery. |
| `python <skill-base>/scripts/video.py captions <plan>` | Export hash-bound SRT, WebVTT and Markdown sidecars for the existing published video; never alter the MP4. |

Quote real paths containing spaces. The table uses placeholders, not shell variables.
See the contract for PowerShell and POSIX setup examples.

## Required operating workflow

1. Inspect the reference and authorized source; reuse an existing project on follow-ups.
   Download only through an authorized host-side adapter when necessary, then hash the
   local asset. The rendering scripts themselves are offline.
2. Run doctor. For a new host/toolchain, run
   `python <skill-base>/scripts/test_video.py --artifacts <test-output-directory>`.
   Do not claim compatibility or deterministic behavior after skipped/failed tests.
3. Copy the example and author an explicit plan. Replace its placeholder original
   hash with the acquired recording's real SHA-256. Determine actual application crops
   and semantic highlight targets from frames; do not reuse another recording's boxes.
   Choose pause frames with a readable highlight and a complete-screen camera state.
4. Validate and prepare. If tracking fails, fix the declared anchor/search/range or
   crop; do not weaken thresholds merely to get a pass. Anchors must belong to the
   moving content, not a mixture of fixed chrome and scrolling rows.
5. Render and verify. Inspect every encoded shot's start, detail and end; inspect
   zoom-in/out, scrolling, control-to-confirmation changes and all held frames.
   Geometry tests do not establish that the agent selected the correct UI element.
6. Fix only affected shots, then explicitly prepare again and repeat relevant checks.
   Reuse only correctly bound lossless motion or single-generation final-shot
   caches; never use a previous master as source. Verify every final mux.
7. Publish only after technical checks pass and visual review has actually happened.
   `--reviewed` is an agent declaration, not user acceptance or a permission grant.
8. For OneDrive/SharePoint, use the already requested local sync destination and verify
   its real cloud metadata after syncing. Never guess a URL or change sharing permissions.
   Use optional host progress tools when available; they are not render dependencies.

Keep the final handoff short: video link/location, runtime, meaningful changes and any
real limitation. Preserve the plan, source hashes, lock, geometry and receipts. Keep
useful warm caches during iteration; remove only known owned disposable files.

## Caption sidecars and speaker scripts

When requested, add `captions` to a separate copy of the final edit plan. Bind it to
the delivered video's actual SHA-256. Author plain-text cues on the edited integer
frame timeline, not the conference recording's clock. Inspect the actual scenes.
Use at most two lines of 42 characters, at least two seconds per cue and at most
17 characters per second. Keep evaluations, deployment approvals and business
approvals distinct; do not narrate an omitted failure as a success.

Run `validate`, then `captions`. This mode checks the published video hash, geometry
and exact frame count directly; it does not re-prepare or render the video.
Outputs share the MP4's basename with `.srt`, `.vtt` and `.md` extensions. Markdown
contains the identical caption copy plus optional presenter notes. Reference files
by name; only include an already verified HTTPS video link. Existing sidecars must
be unchanged outputs owned by this caption job or already match the desired bytes.

The receipt is `captions.json` in the caption job's workspace. Verify the video hash
is unchanged, review the script and confirm the new files' cloud metadata when using
OneDrive. Sidecars require a compatible player's caption-file loader; this command
does not embed captions, burn text into footage or attach a track to a cloud player.

## Shared writing style

Use the [Workloom writing guide](../../WRITING.md) for generated prose.
Select the profile for each output, not the skill: technical for instructions
and technical records; conversational for replies, papers and research.
Reuse the guide when unchanged. Preserve facts, identifiers, source text,
requirement force, uncertainty and authority; follow project language and formats.

## Shared project vocabulary

For repository-backed media, consult the authorized project's root `GLOSSARY.md`
in **consult** mode through the available glossary skill. Reuse canonical terms
and aliases, reference the glossary in artifacts and retain its term map/revision.
Consultation is read-only; missing terms do not authorize document writes unless
those writes are already authorized. Standalone video editing does not create a
repository, issue, PR or delivery workflow unless requested.

## Shared communication

When relevant and authorized, use [workloom:communicate](../communicate/SKILL.md)
within this skill's existing authority and tool access. Loading this skill does
not trigger storage calls.
