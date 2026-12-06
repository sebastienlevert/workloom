# Automatic task usage reports

Give the developer a useful sense of delivery time and AI Credits (AIC), not
another dashboard or a billing estimate. This contract applies by default to
Implement, Factory and Ship through the same authorized delivery chain.

Uppercase requirement words use BCP 14 meanings from RFC 2119 and RFC 8174.

## Report with existing progress

Include a concise usage line at meaningful milestones, periodically while long
work continues, and in delivery or terminal blocked/stopped reports. No opt-in
flag is required. Choose suitable timing for the host and task; combine the line
with an existing update instead of reporting every tool call or repeating a
stable blocker. Before/after a long check or wait is useful when it adds context.
A selected periodic check-in may report real elapsed/AIC while work is genuinely
waiting, without inventing changed work. It is not every quiet probe or a new
wake; inactive runs and stable terminal blockers do not acquire idle reporting.

Reuse native metering already supplied to the host, or one cheap authorized
read for the bounded task. Do not spawn a reporting-only model/agent, add a
schedule, poll a fleet, relaunch a CLI, install tooling or enable telemetry
exporters/settings just to obtain numbers. Unavailable reporting is not a reason
to interrupt otherwise authorized work.

Illustrative formats, not observed results:

```text
Usage: 12m elapsed | 3.82 AIC | this task + 2 executors | as of 14:20 | complete
Usage: 12m elapsed | AIC unavailable: host exposes no authorized credit meter
Usage: batch 28m elapsed | 2 feature credit meters available, 1 unavailable | partial
```

Round actual values for readability. State scope and material coverage limits;
never fill the example values or missing fields with guessed measurements.

## Establish and retain the task boundary

At the original actual task request, retain a bounded usage binding in existing
session-local task state: task/request identity, original start timestamp,
repository/issue when known, exact session/agent/executor identities and
generations, native source and units, event boundary or cumulative baselines,
last snapshot/as-of time, coverage and reporting watermark. Bind the original
issue when created without restarting the clock. Store no raw messages or
credentials, and do not commit the live ledger.

Elapsed is observed wall-clock time from that original boundary, including
research/preparation, planning, validation, CI and user/executor waits. It is
not active engineering time, summed model/API duration or an ETA. Recover the
same start and baseline on resume or an owner handoff; a skill, process boundary,
candidate change or report must not reset them.
Changing the requested display metric on the same task does not restart it.

A new unrelated task in a reused conversation MUST have a separate boundary.
The same PR/issue alone does not prove continuation. Inherit a usage binding only
from the verified same-task caller; otherwise establish the new operation's
scope. If start/clock evidence is unavailable or inconsistent, label elapsed
unavailable rather than inventing a time or hiding the discontinuity.
Legacy missing usage alone does not invalidate otherwise verified work authority;
recover only supported boundaries or report the observed interval partial/unavailable.

## Use native AI Credits, not estimates

AI Credits MUST come from advertised, authorized native credit metering. Prefer
task-attributed events with verified request/time/agent boundaries. Otherwise
subtract a matching original baseline from the same cumulative source/scope and
counter generation and units, or use a verified task-dedicated session total.
An absolute session total or a baseline captured late is not whole-task usage;
label the observed interval partial. Do not assume that conversation and usage
turn indexes are equivalent.
Use event timestamps with their native meaning: completion time alone may include
earlier in-flight work. Without confirmed task ownership, coverage remains partial.

Report measured AIC with the source's documented native units and conversion.
Keep native units for aggregation/deltas and round only the final display.
Do not estimate AIC from tokens, model prices, dollars, request multipliers,
context-window occupancy or account budgets. Tokens are requested diagnostics
only, not the headline or a silent fallback when credits are unavailable.

Every snapshot needs scope, as-of time and **complete, partial, stale or
unavailable** coverage. Completed-call metering may lag live work: exclude
unreported in-flight/final-response usage explicitly rather than claiming a
future final total. Missing fields, unknown attribution, counter resets or
unreadable sources MUST NOT become zero, negative deltas or estimated counts.
Retain a last-known snapshot as stale with its original as-of time, not current.

Copilot-specific source facts: `10^9 nano-AIU = 1 AIC`; the documented final JSON
field is `totalNanoAiu`. An approved native event source may expose
`total_nano_aiu`; confirm its schema/units before applying that scale.
`/usage` describes the session, including subagents/background work.
`--usage-output-file` is final session JSON, not a live feed; per-agent entries
may sum multiple runs, so names alone do not prove task attribution.
`github.copilot.cost` is premium-request multiplier units, not AIC or money.
`/context` is window occupancy, and account budgets include unrelated work.
If an approved session-store tool is exposed, inspect its schema and use bounded,
numeric-only task events; a time filter on a whole-session aggregate does not
turn it into a task delta. These are source-selection notes, not new CLI commands
or permission to read private database files.

## Factory and owner-chain accounting

Factory keeps batch elapsed separate from each admitted feature's elapsed.
Retain the feature admission/start and pass its usage binding in readiness/start,
Implement, Ship and component handoffs. Each executor reports its own measured
scope, snapshot/as-of and coverage to the parent through the existing route.
The parent owns batch rollups; children never edit another ledger or the cursor.

Aggregate only the parent's disjoint task usage and exactly bound executor
scopes. Verify whether a parent native total already includes descendants:
do not add that inclusive total to its children again. Apply each event/receipt
once, preserve cumulative watermarks across repeat reports/resume/replacement,
and include retired executors' already-consumed usage only with verified
nonoverlapping attribution. Unknown children or receipts remain partial.
Never scan unrelated sessions to fill gaps.
Same-scope cumulative snapshots replace older snapshots; do not sum them together
or lower a watermark from an out-of-order report. A verified task-scoped inclusive
aggregate may cover the total even when its child breakdown is unavailable;
label that breakdown separately. Unattributed parent preparation stays parent
overhead, not a falsely complete per-feature AIC total.

Parallel wall-clock durations MUST NOT be summed. Show batch elapsed and useful
per-feature elapsed separately; AIC rollups need complete compatible sources.
Missing metering does not release a slot, cancel work, reset a correction budget
or justify another executor.

For phase-coordinated Factory runs, retain the original feature start and the
pinned profile alongside each coordinator/worker/attempt generation. Record
the phase's actual model/effort, phase elapsed, native AIC/as-of/coverage and
consumed repairs through existing reports. Keep phase elapsed distinct from
feature/batch elapsed. Model or effort changes do not reset the task counter.
Apply each retired/current attempt once with verified disjoint attribution;
an inclusive coordinator total already containing workers is not added again.
Partial or unknown phase meters remain labelled, not guessed complete totals.

## Privacy and authority

Usage is observational metadata, not proof of completed work, permission,
approval, a spending cap or a gate. It MUST NOT change delivery/merge authority,
native reviews, required checks, budgets, concurrency/cleanup or watcher ownership.
No metric threshold or reporting failure may block implementation by itself.

Keep counts, source references and coverage in the current developer update and
already authorized progress surface. Do not publish account data to a new
destination, send raw prompts/tool results/logs, scrape private stores, expose
credentials, change identities/settings or infer access from a ledger path.
Cross-host adapters use only their actually exposed metering surfaces; an absent
adapter reports unavailable, not an invented API or a synthetic measurement.
