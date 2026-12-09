# Deterministic draft and ready endpoints

For a new single-issue `--runner` start, verify and bind the delivery endpoint
before admission:

| Request | Endpoint |
| --- | --- |
| `--runner` | Trusted-base default; draft if not configured. |
| `--runner --mode draft` | Leave the verified PR as a draft. |
| `--runner --mode ready` | Mark the verified PR ready for review; leave it open and unmerged. |
| `--runner --merge` | Use the existing guarded merge endpoint and explicit merge authority. |

Reject conflicting endpoint options before writes. Read root `FACTORY.md` from
the exact verified base commit, never the candidate checkout or PR. To set
the default, put one unindented line in that file:

```text
Default delivery endpoint: ready
```

`draft` is the other supported value. The setting cannot select merge.
Duplicate or malformed declarations, unsafe/unreadable files and unverified
absence are holds, not defaults. Check the exact tree for the root file; a
403 or ambiguous 404 is not proof it is absent. Use the
[`delivery-policy.mjs` parser](../scripts/delivery-policy.mjs) on the unchanged
file bytes at that commit (`node delivery-policy.mjs <base-sha> <file>`), or
use `--absent` only after proving absence. Do not re-encode file bytes before
hashing. Pass its result as `scope.deliveryPolicy`. Leave `scope.endpoint`
out when the default is selected; otherwise pass the requested endpoint.
An explicit merge still requires the existing `mergeConsent` and original
authorization. Older clients' explicit draft/merge bindings without a policy
receipt retain their original semantics. The new ready endpoint always
requires the trusted-base policy observation, including verified absence.
Triage independently verifies the pinned observation before any writer runs.
No later settings change can retarget the run. For a supported retry, preserve
the original endpoint, base-bound policy and selection from status.

The ready path first satisfies the normal verified draft checkpoint. The
read-only eligibility worker checks current required validation, substantive
review, target ancestry, approved policy requirements for **readying** and
published proof on the exact candidate. The PR owner then performs just the
ready transition and rechecks those conditions immediately before writing.
If governing policy requires an explicit ready request, a repository default
does not satisfy that requirement. The worker must hold, not broaden consent.
Never invoke merge, approving review, queue entry, auto-merge, or issue
closure for this endpoint. A reserved ready intent with a missing outcome
permits read-only reconciliation of that attempt, not another ready call.
The final worker independently verifies that the same PR/head/base is open
and non-draft, still linked to the open original issue, with no merge or
pending merge intent. Only that result is `verified-ready`.

Batches remain draft-only; select `--mode draft` explicitly if the repository
default is ready. Shared proof checkpoints continue under their existing
draft/merge contract and cannot convert a ready run. Promotion from a verified
draft remains a separate explicit merge request. If its original scope included
a delivery-policy receipt, pass the same policy observation with the new
explicit merge selection; do not resolve a new default. `--status` and
`--resume` use the saved endpoint and evidence, not kickoff defaults.
