# Workloom repository workflow

For every new feature in this repository, use Workloom end to end:

1. Use `new-issue` to create or reuse one detailed work issue. Record the
   outcome, scope, acceptance criteria, and how to verify them.
2. Hand that issue to Factory for implementation and delivery. Do not implement
   the feature in the parent session or create a second plan, branch, or PR.
3. Use `/workloom:factory #<issue> --merge` by default. Workloom is an
   automation-friendly repository: do not default to a draft-only stop or
   ask again for the same ready/merge decision. Honor an explicit draft or
   ready endpoint. Keep the original request and verified actor bound to the run.

Factory still follows the current `APPROVALS.md`, `APPROVALS.yml`, and GitHub
rules. Do not bypass failed or missing required checks, proof, independent
reviews, permissions, or an uncertain prior write. This file is not merge
authorization for unrelated work. Read-only work does not need a delivery run.
