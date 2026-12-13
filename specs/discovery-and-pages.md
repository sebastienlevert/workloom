# Discovery, catalog and Pages

[Coverage index and source revision](README.md) ·
[Related decision: one catalog source](../adr/0001-shared-catalog-inventory.md)

## Observed contracts

- **Registration.** The Copilot and Claude marketplace entries point at
  the same root plugin; the Codex marketplace points at the local repository
  root and its plugin manifest explicitly selects `./skills/`. All three
  distribute `workloom`. A skill is a child directory with a `SKILL.md`.
  Pin the published set to the directory and parsed frontmatter, not a separate
  per-host name list. See the
  [manifest validator](https://github.com/sebastienlevert/workloom/blob/1379e8c2da44efd3940cfc78b2716c142b1148f5/scripts/validate-marketplace.mjs)
  and [inventory parser](https://github.com/sebastienlevert/workloom/blob/1379e8c2da44efd3940cfc78b2716c142b1148f5/scripts/skill-inventory.mjs).
- **Packaging checks.** Inventory parsing checks YAML names against directory
  names, descriptions and supported metadata. Validation rejects host manifest
  drift, missing entry points and missing README entries; it checks Factory
  configuration and the single Copilot runner tool. `npm run validate` also
  checks the generated installed policy runtime. Those are static checks,
  not a host-level skill invocation.
- **Catalog output.** `npm run pages:build` writes a static catalog, a page
  for each current skill, and a Factory walkthrough to `.pages/workloom`.
  It uses the same inventory as packaging. A renamed or removed skill no
  longer has its old generated route. The catalog names the Workloom owner
  and skill pages show `/workloom:<name>` for Copilot. Other repository
  references link to their source at the build commit. The
  [builder/validator](https://github.com/sebastienlevert/workloom/blob/1379e8c2da44efd3940cfc78b2716c142b1148f5/scripts/pages.mjs)
  checks the project prefix, fragments, assets and revision.
- **Deploy boundary.** The [Pages workflow](https://github.com/sebastienlevert/workloom/blob/1379e8c2da44efd3940cfc78b2716c142b1148f5/.github/workflows/pages.yml)
  builds and validates both PRs and pushes to `main`, but only a successful
  exact-revision `main` build supplies the privileged deploy job. The serialized
  job rechecks the current branch tip; an obsolete build does not publish and
  unavailable or malformed tip evidence fails.

## Verification and limits

Run `npm run validate`, `node --test tests/marketplace.test.mjs tests/pages.test.mjs`,
then `npm run pages:build` and `npm run pages:validate`. The
[Pages regressions](https://github.com/sebastienlevert/workloom/blob/1379e8c2da44efd3940cfc78b2716c142b1148f5/tests/pages.test.mjs)
exercise inventory changes, broken targets and fresh/stale/unreadable deploy
inputs. [Issue #88](https://github.com/sebastienlevert/workloom/issues/88)
records intent; [PR #89](https://github.com/sebastienlevert/workloom/pull/89)
reports checks and distinguishes deploy evidence from PR builds. No live
installed-host invocation or current production Pages state is inferred.
