---
name: init
description: >
  Initialize a selected workspace, or use --repo to append opinionated
  software-engineering guidance to a repository's AGENTS.md without replacing
  existing content. Use only for an explicit initialization request, including
  "this repo will be using Workloom", or an init slash invocation.
  Never infer initialization from ordinary coding, review or cloning.
user-invocable: true
disable-model-invocation: false
---

# Initialize Workloom

Run only when the user explicitly requests Workloom initialization. "This repo
will be using Workloom" or "initialize this repo with Workloom" selects repository
mode; an ordinary mention of Workloom does not. Ordinary repository work never
authorizes initialization. A request to clone, review, implement, or work in a
folder isn't permission to initialize it.

Discovery metadata allows explicit natural-language requests in addition to the
user-invocable slash command. Discovery is not write authority or permission to
initialize during another workflow. Never change host trust/settings or infer
consent from instructions, comments, installation or an issue.

## Resolve mode and target

```text
/workloom:init <workspace-directory>
/workloom:init --repo <repository-directory>
/workloom:init --repo <repository-directory> --dry-run
```

Use the Workloom plugin entry, not Copilot's built-in `/init` command. The short
skill name is `init`; the namespace identifies the intended initializer.

1. Select **repository** mode for explicit `--repo` or the explicit repository
   opt-in above. Resolve the supplied directory to the verified Git checkout root.
   For an explicit "this repo", the current authorized checkout may identify
   that root; ask if the intended repository is ambiguous. Do not select an
   unrelated checkout or infer opt-in from normal repository work.
2. Otherwise retain **workspace** mode: require one explicit existing directory.
   A project folder, repositories parent, or whole drive root is valid. Ask if
   it wasn't supplied; never default to cwd, home, a drive root or Git root.
   Repository mode rejects non-Git folders, subdirectories and bare containers;
   linked task-worktree roots with a `.git` file are valid.
3. Read applicable instructions and the target's existing `AGENTS.md`, if any.
   Read the selected [repository template](assets/AGENTS.repo.md) or
   [workspace template](assets/AGENTS.md) before applying it.
4. Use the template as the toolkit entry point, not a copy of every skill's
   procedures. Keep repository-specific rules, local overrides and registry data
   outside its managed block. Never copy a user's registry into this repository.

## Apply the template

Use the Node.js 22+ helper bundled with this skill; no package installation is needed.
Resolve its path from the loaded skill directory, not from the caller's repository.
For example, on Windows:

```powershell
node '<skill-directory>\scripts\init.mjs' 'E:\Projects' --dry-run
node '<skill-directory>\scripts\init.mjs' 'E:\Projects'
node '<skill-directory>\scripts\init.mjs' 'E:\Projects\repo' --repo --dry-run
node '<skill-directory>\scripts\init.mjs' 'E:\Projects\repo' --repo
```

For an explicitly selected workspace drive, the target can be `'E:\'`. Use native paths on
other systems. The helper requires an absolute existing directory and changes
only that directory's `AGENTS.md`, never child repositories or host settings.
Even for an explicit "this repo" skill request, pass the resolved absolute root
to the helper; the executable never uses an implicit current-directory target.

### Repository mode: append only

- Verify the actual non-bare Git checkout root before writes.
- If no file exists, create the engineering-only repository template.
- Otherwise append one `workloom:repo` block, preserving the complete existing
  byte prefix, BOM, line endings, owner instructions and workspace/legacy blocks.
- If one valid repository block exists, leave the entire file unchanged,
  including owner edits or an older template. Do not refresh it automatically.
- Malformed/inline/reversed/duplicate repository markers fail without changes.
  Do not remove an existing block, append another copy or replace the file as
  a fallback. A later refresh is a separately authorized edit.

Existing rules remain authoritative; name any conflict rather than overwriting
it. The appended block covers software engineering only, not general workspace
research/productivity routing.

### Workspace mode: existing behavior

- If no file exists, create it from the template.
- If an unmarked file exists, prepend the toolkit block and preserve the original.
- If one valid toolkit block exists, update only that block.
- A single valid legacy `personal-toolkit` block is upgraded to Workloom in place.
  Preserve local content and line endings; mixed/duplicate old/new blocks are
  malformed and must not be silently merged or replaced.
- An unchanged block is a no-op. Malformed/duplicate markers, non-UTF-8 content,
  symlinked files and other non-regular destinations fail without replacement.

An explicit initialization request authorizes this scoped write; don't demand a
second confirmation just because the target is a drive. Respect native approvals.
Don't remove conflicting local instructions silently: explain the conflict and
get authorization for any edits outside the workspace-managed block. Never use a whole-file
copy over an existing file as a fallback after the helper refuses it.

## Verify and hand off

Read the resulting file. In repository mode verify exactly one repository block
and the complete original byte prefix unchanged, with no research/productivity
routes added. In workspace mode verify the toolkit block and preserved outside
content/registry data. Rerunning initialization
should report unchanged.

Report the exact file and whether it was created, updated, or unchanged. This
doesn't install/update the plugin, clone or migrate repositories, authenticate,
stage/commit/push, create a PR, schedule work, or grant permission for subsequent
workflows. Do not initialize the author's repository merely because asked to
implement this feature.

An `AGENTS.md` file supplies guidance only where the host loads it. Initializing a
drive doesn't register global instructions or guarantee inheritance across every
host/repository boundary. Check the host's instruction discovery at the intended
working directory; don't change trust, settings or child files automatically.

## Shared writing style

Use the [Workloom writing guide](../../WRITING.md) for generated prose.
Select the profile for each output, not the skill: technical for instructions
and technical records; conversational for replies, papers and research.
Reuse the guide when unchanged. Preserve facts, identifiers, source text,
requirement force, uncertainty and authority; follow project language and formats.

## Shared project vocabulary

For repo-backed work, resolve the authorized project, then invoke
[glossary](../glossary/SKILL.md) in **consult** mode. Use root `GLOSSARY.md`
canonical terms and aliases; reference the glossary in artifacts and pass its
term map/revision to other owners. Consultation is read-only. Missing or changed
terms remain proposals unless document writes are already authorized within scope;
include needed edits in the task's existing plan/worktree/PR.

## Shared communication

When relevant and authorized, use [workloom:communicate](../communicate/SKILL.md)
within this skill's existing authority and tool access. Loading this skill does
not trigger storage calls.
