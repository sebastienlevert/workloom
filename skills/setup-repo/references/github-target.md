# Resolve and use one GitHub target

Select the repository's canonical host and `owner/repo` from the explicit
repository URL or repository remote, not an ambient GitHub CLI setting.
Confirm the intended fetch and push remotes; hold on ambiguity or disagreement
unless the user selects the exact target. For a fork, bind the actual base
and writable head separately and verify both. Bare issue and PR numbers apply
only to that selected repository and resource type. Do not guess that an
unknown Git host is GitHub: verify the provider, repository identity and actor
using its authenticated API before acting.

The [target helper](../scripts/github-target.mjs) parses HTTPS and SSH remotes
without regional or tenant allowlists. It and the Factory runner accept
underscores in Enterprise Managed User repository owners, such as
`owner_emu/project`, without changing the owner when binding the target.
Verify the helper's result through
`gh repo view HOST/OWNER/REPO` and `gh api --hostname HOST user`; verify the
authenticated actor's actual scoped access and Git destination independently.
Use `--repo HOST/OWNER/REPO` for repository-aware subcommands. Always specify
`gh api --hostname HOST`, including `user`, REST and GraphQL. The endpoint is
relative to that host's API, not a hardcoded public API origin. Verify a
provided permalink's HTTPS origin and exact repository and resource, and
reconstruct API endpoints from the verified identity rather than sending
credentials to unverified URLs. Do not change global settings, switch hosts,
or silently fall back to public GitHub.

Factory kickoff passes the verified hostname in `scope.host`; status, resume
and checkpoint lookups pass top-level `host`. Batches require the same host
and repository across items. The exact host is part of new Enterprise
reservations, links and receipt checks. Public GitHub's explicit hostname and
the historical omitted hostname share one lookup and existing record shape.
Enterprise proof-hold checkpoints carry version 3 and their hostname; public
v1/v2 checkpoints remain public-only. Continue, retry and promote preserve
original host, actor and other scope.

Capabilities vary with Enterprise deployments. Use the normal trusted-base
policy, review, check and guarded native merge gates. If a required check,
review transition, proof upload, or head-bound queue/merge operation cannot
be verified, hold with that exact capability gap. An unavailable rules
endpoint does not imply that rules are absent or permit a direct substitute.
