import { digest } from '../journal.mjs';
import { createSubagentFactory } from '../../../../skills/factory/scripts/subagents.mjs';
import { createResetFormHost } from '../../../../skills/factory/scripts/reset-host.mjs';
import { BatchHold, batchForMember, readBatchPosition } from './batch.mjs';
import { readBaseIntegrations } from './base-integration.mjs';
import { v2IssueKey, readDecision } from './decision.mjs';
import { deliveryLedger, outstandingDelivery, readItemEvidence } from './evidence.mjs';
import { claimResetCancellation, commitResetAbandonment, resetAbandonments, resetAttemptAbandoned,
  resetBatchRetired, resetReceipt, resetRestartAbandoned, resetRunRetired } from './reset-fence.mjs';

const v2 = 'workloom-factory-v2';
const v1 = 'workloom-factory-draft-v1';
const settled = new Set(['completed', 'cancelled', 'halted', 'error', 'paused']);
const active = new Set(['pending', 'running', 'waiting', 'waiting-for-input', 'awaiting-approval']);
const hold = (condition, reason) => { if (!condition) throw new BatchHold(reason); };
const batchKey = (id) => `v2:batch:${id}`;
const resultKey = (fingerprint) => `v2:reset:result:${fingerprint}`;
const reservationKey = /^(v2:kickoff:[^:#]+#[1-9]\d*):attempt-([1-9]\d*):reserve$/;
const nativeKey = /^v2:kickoff:[^:#]+#[1-9]\d*(?::attempt-[1-9]\d*:native)?$/;
const restartKey = /^v2:kickoff:[^:#]+#[1-9]\d*:start-over:[a-f0-9]{64}$/;
const isV2Batch = (key) => /^v2:batch:[a-f0-9]{64}$/.test(key);
const unknownSubagents = () => ({ status: 'blocked',
  reason: 'Regular subagent ownership cannot be verified. Inspect the original session workspace before resetting; no native jobs were changed.' });
const subagentHold = ({ reason, owners, ownerCount, fence }) => ({ status: 'blocked', reason, retired: [], dropped: [],
  held: [{ reason, ...(owners && { owners, ownerCount }), ...(fence && { fence }) }] });

async function nativeInventory(workflow, signal) {
  const runs = new Map();
  let beforeSeq;
  for (let index = 0; index < 10; index++) {
    signal?.throwIfAborted();
    const page = await workflow.listRuns({ limit: 100, ...(beforeSeq !== undefined && { beforeSeq }) });
    hold(Array.isArray(page?.runs) && Number.isSafeInteger(page.omittedOlder) && page.omittedOlder >= 0,
      'The host did not return a complete Factory workflow inventory.');
    for (const run of page.runs) {
      if (![v2, v1].includes(run?.workflowName)) continue;
      hold(typeof run.runId === 'string' && run.runId &&
        (!runs.has(run.runId) || digest(runs.get(run.runId)) === digest(run)), 'The native Factory roster changed during inspection.');
      runs.set(run.runId, run);
    }
    if (page.omittedOlder === 0) return runs;
    hold(Number.isSafeInteger(page.oldestSeq) && (beforeSeq === undefined || page.oldestSeq < beforeSeq),
      'The Factory workflow inventory cannot be paginated.');
    beforeSeq = page.oldestSeq;
  }
  throw new BatchHold('Factory workflow inventory exceeds the bounded reset scan.');
}

function groupedJournal(journal) {
  const scan = journal.scanEntries((key) => nativeKey.test(key) || reservationKey.test(key) || restartKey.test(key) || isV2Batch(key) ||
    /^(?:batch:)?kickoff:.*:native$/.test(key));
  hold(!scan.incomplete, 'Factory ownership records are incomplete. Reset has not released any reservations.');
  return new Map(scan.entries.sort((a, b) => a.key.localeCompare(b.key)).map(({ key, value }) => [key, value]));
}

async function observeRun(workflow, runId) {
  const envelope = await workflow.getRun(runId);
  const detail = await workflow.getRunDetail(runId);
  hold(envelope?.runId === runId && detail?.runId === runId &&
    (!envelope.workflowName || envelope.workflowName === v2) && (!detail.workflowName || detail.workflowName === v2) &&
    envelope.status === detail.status && Number.isSafeInteger(envelope.attempt) &&
    (detail.attempt === undefined || detail.attempt === envelope.attempt) &&
    Number.isSafeInteger(detail.liveAgentCount) && detail.liveAgentCount >= 0,
  `Exact native state or worker count is unavailable for Factory run ${runId}.`);
  return { ...envelope, workers: detail.liveAgentCount, resumable: detail.canResume ?? envelope.canResume };
}

const quiescent = (native) => settled.has(native.status) && native.workers === 0;

export async function checkAbandonedAdmission({ session, journal, attempt, scope, signal, reality, branches }) {
  const { record, reservation } = attempt;
  const prior = record?.scope ?? reservation.scope;
  const abandoned = resetAttemptAbandoned(journal, `${v2IssueKey(prior)}:attempt-${attempt.attempt}:reserve`);
  if (abandoned && !abandoned.quiescent) {
    const runId = record?.runId ?? abandoned.runId;
    if (runId) {
      const native = await observeRun(session.workflow, runId);
      hold(quiescent(native), `Issue #${scope.issue} still has a possible writer in Factory run ${runId}; stop that run before starting again.`);
    } else {
      const inventory = await nativeInventory(session.workflow, signal);
      const owners = groupedJournal(journal);
      const known = new Set([...owners].filter(([key]) => nativeKey.test(key)).map(([, row]) => row?.runId));
      for (const row of inventory.values()) {
        if (row.workflowName !== v2 || known.has(row.runId)) continue;
        const native = await observeRun(session.workflow, row.runId);
        const args = native.args ?? row.args;
        if (args?.scope && digest(args.scope) !== digest(prior)) continue;
        hold(quiescent(native), `Issue #${scope.issue} may still have a writer from an unacknowledged start (${row.runId}); inspect or stop that run before starting again.`);
      }
    }
  }
  if (branches.has(prior.branch)) return;
  let pr;
  try { pr = await reality.findPrByBranch(prior.branch, signal); }
  catch (error) {
    signal?.throwIfAborted();
    throw new BatchHold(`Could not verify the preserved branch ${prior.branch} for issue #${scope.issue}; inspect its GitHub PR before starting again.`);
  }
  hold(pr?.state !== 'open', `Reset preserved existing PR #${pr?.number}; close or finish that PR explicitly before starting issue #${scope.issue} again.`);
  hold(pr?.state !== 'merged', `Preserved PR #${pr?.number} already merged; reconcile delivery for issue #${scope.issue} before starting again.`);
  branches.add(prior.branch);
}

function unresolvedEffect(journal, run) {
  const item = run.record?.repairItem?.key;
  if (!item) return 'Prior publication or source evidence is incomplete.';
  if (readDecision(journal, run.runId)) return 'An old decision was abandoned.';
  const evidence = readItemEvidence(journal, item);
  if (readBaseIntegrations(journal, item).pending || evidence.writes.some((write) => {
    const outcome = evidence.outcomes.get(write.ordinal);
    return !outcome || outcome.status === 'reconciled' || outcome.status !== 'done' && outcome.checkout !== write.checkout;
  })) return 'A source write or base integration is unresolved.';
  const ledger = deliveryLedger(journal, run.scope).read();
  if (outstandingDelivery(ledger) || ledger.some(({ intent, outcome, settlement }) => intent.operation === 'enqueue' &&
      outcome?.status === 'queued' && !(settlement?.intent === digest(intent) && ['merged', 'ejected'].includes(settlement.status)))) {
    return 'A delivery or queue effect is unresolved.';
  }
  if (journal.read(`${item}:batch-publication-intent`) && !journal.read(`${item}:batch-published-pr`)) {
    return 'A draft publication has no verified outcome.';
  }
}

export function createFactoryReset({ session, journal, confirm }) {
  const workflow = session.workflow;
  const sessionId = session.sessionId;

  async function inspect(signal, subagentRevision) {
    const inventory = await nativeInventory(workflow, signal);
    const entries = groupedJournal(journal);
    const runs = [], batches = [], restarts = [], held = [], effects = [];
    const attributed = new Set();
    const ordinal = [...resetAbandonments(journal)].length + 1;
    for (const [key, pin] of entries) {
      const match = reservationKey.exec(key);
      if (!match) continue;
      const [, issueKey, attempt] = match;
      const record = entries.get(key.replace(/:reserve$/, ':native'));
      const { scope, admission } = pin ?? {};
      const runId = record?.runId;
      const batchId = admission?.request?.batchId;
      const issue = scope?.issue ?? null;
      const native = inventory.get(runId);
      if (runId) attributed.add(runId);
      if (resetAttemptAbandoned(journal, key) || resetRunRetired(journal, runId)) continue;
      if (!scope || !scope.repository || v2IssueKey(scope) !== issueKey ||
          pin.version !== 2 || pin.attempt !== Number(attempt) || admission?.request?.sessionId !== sessionId ||
          (record && (!runId || record.attempt !== pin.attempt || digest(record.scope) !== digest(scope) ||
            digest(record.admission ?? null) !== digest(admission ?? null) ||
            digest(record.repairItem ?? null) !== digest(pin.repairItem ?? null))) ||
          (native && native.workflowName !== v2)) {
        held.push({ issue, runId: runId ?? null, batchId: batchId ?? null,
          reason: 'Native admission or original owning session could not be verified.' });
        continue;
      }
      if (native?.status === 'completed' && native.result?.status === 'merged') continue;
      const run = { key, runId: runId ?? null, scope, record, batchId: batchId ?? null, status: native?.status ?? 'unknown' };
      runs.push(run);
      let reason;
      try { reason = unresolvedEffect(journal, run); }
      catch { reason = 'Prior effect evidence could not be read.'; }
      const pr = native?.result?.pr ?? (record?.repairItem && journal.read(`${record.repairItem.key}:batch-published-pr`)?.pr);
      if (reason || pr || !native || !settled.has(native.status)) effects.push({ issue, runId: run.runId,
        ...(pr && { pr }), reason: reason ?? (pr ? 'The existing PR is preserved.' : 'Native cancellation or settlement is not yet verified.') });
    }
    for (const [key, record] of entries) {
      if (!isV2Batch(key) || resetBatchRetired(journal, record?.id)) continue;
      const id = key.slice('v2:batch:'.length);
      try {
        hold(record?.version === 1 && record.id === id && record.request?.sessionId === sessionId &&
          record.request.batchId === id && digest([sessionId, record.request.id]) === id &&
          record.issues.every((target) => batchForMember(journal, target) === id), 'Batch ownership or membership is incomplete.');
        const position = readBatchPosition(journal, record);
        const members = runs.filter((run) => run.batchId === id);
        if (!position.order.length && !members.some((run) => active.has(run.status))) continue;
        const missingActive = position.active?.scope && ![...entries.values()].some((row) =>
          row?.runId && row.admission?.request?.batchId === id &&
          digest(row.scope) === digest(position.active.scope));
        batches.push({ id, pending: position.order.filter((issue) => issue !== position.active?.issue),
          activeIssue: position.active?.issue ?? null });
        if (missingActive) effects.push({ batchId: id, issue: position.active.issue, reason: 'The active slot has an uncertain native admission.' });
      } catch (error) {
        held.push({ batchId: id, reason: error instanceof BatchHold ? error.message : 'Batch cursor could not be verified.' });
      }
    }
    for (const [id, row] of inventory) {
      if (attributed.has(id) || resetRunRetired(journal, id)) continue;
      if (active.has(row.status) || settled.has(row.status) && row.canResume === true) {
        held.push({ runId: id, reason: row.workflowName === v1
          ? 'Legacy Factory run lacks the scoped reset receipts; use its owning workflow to stop it.'
          : 'Native Factory run has no verified reset owner in this session.' });
      }
    }
    const owned = new Map([...entries].filter(([key, row]) => nativeKey.test(key) && row?.runId &&
      row.admission?.request?.sessionId === sessionId).map(([, row]) => [row.runId, row]));
    for (const [key, operation] of entries) {
      if (!restartKey.test(key) || resetRestartAbandoned(journal, key) || journal.read(`${key}:done`)) continue;
      const owners = operation.previous?.owners;
      if (!Number.isSafeInteger(operation.target?.issue) || !owners?.length || !owners.every(({ runId }) => owned.has(runId) &&
          (runs.some((row) => row.runId === runId) || resetRunRetired(journal, runId)))) continue;
      restarts.push({ key, issue: operation.target.issue, batchId: operation.batch?.id ?? null });
      effects.push({ issue: operation.target.issue, reason: 'An interrupted force or restart operation is abandoned without replaying its effects.' });
    }
    const refs = runs.map(({ scope, runId, batchId, status }) => ({
      repository: scope.repository, issue: scope.issue, runId, batchId, status,
    }));
    const fingerprint = digest([sessionId, ordinal, runs.map(({ key }) => key), refs.map(({ status: _status, ...ref }) => ref),
      batches, restarts, held, subagentRevision]);
    return { fingerprint, ordinal, runs, refs, batches, restarts, held, effects, subagentRevision };
  }

  async function dispatch(preview, signal) {
    const natives = new Map();
    for (const run of preview.runs) {
      if (run.runId) {
        try { natives.set(run.runId, await observeRun(workflow, run.runId)); }
        catch { signal?.throwIfAborted(); }
      }
    }
    const current = await inspect(signal, preview.subagentRevision);
    hold(current.fingerprint === preview.fingerprint, 'The reset roster changed before abandonment. No jobs were changed.');
    const attempts = Object.fromEntries(current.runs.map(({ key, runId, status }) => {
      const native = natives.get(runId);
      return [digest(key), { runId, quiescent: native?.status === status && quiescent(native) }];
    }));
    const runs = Object.fromEntries(current.runs.filter(({ runId }) => runId).map(({ runId, scope }) => [digest(runId),
      { sessionId, scope: digest(scope) }]));
    const batches = Object.fromEntries(current.batches.map(({ id, pending }) => [digest(id), { sessionId, pending }]));
    const restarts = Object.fromEntries(current.restarts.map(({ key }) => [digest(key), true]));
    const retired = current.runs.map(({ runId, scope, batchId }) => ({ runId, issue: scope.issue, batchId }));
    const dropped = current.batches.map(({ id, pending }) => ({ batchId: id, pending }));
    const result = { status: current.held.length ? 'partial' : 'reset', retired, dropped, held: current.held,
      effects: current.effects, abandonedRestarts: current.restarts.map(({ issue, batchId }) => ({ issue, batchId })) };
    signal?.throwIfAborted();
    hold(commitResetAbandonment(journal, current.ordinal, {
      sessionId, fingerprint: current.fingerprint, attempts, runs, batches, restarts, result,
    }), 'Another reset changed active ownership; inspect the session before retrying.');
    const cancellation = [];
    for (const { runId, scope } of current.runs) {
      if (!runId) continue;
      let status = 'uncertain';
      try {
        signal?.throwIfAborted();
        let native = await observeRun(workflow, runId);
        if (active.has(native.status) || native.resumable === true || native.workers > 0) {
          hold(typeof workflow.cancel === 'function', 'The host cannot cancel an exact Factory run.');
          if (claimResetCancellation(journal, runId, native.attempt)) {
            try { await workflow.cancel(runId); } catch { /* An unverified result is not a retry. */ }
          }
          native = await observeRun(workflow, runId);
        }
        if (quiescent(native) && (['completed', 'cancelled'].includes(native.status) || native.resumable === false)) {
          status = native.status === 'cancelled' ? 'cancelled' : 'settled';
        }
      } catch { /* Active tracking is already abandoned. */ }
      cancellation.push({ runId, issue: scope.issue, status });
    }
    journal.claimAtomic(resultKey(current.fingerprint), cancellation);
    return { ...result, cancellation };
  }

  return async ({ signal, fingerprint, dryRun = false }) => {
    let gate, subagents;
    try {
      async function nativeStopPreview() {
        const preview = await inspect(signal, 0);
        if (preview.held.length || preview.restarts.length) return;
        const jobs = preview.runs.map(({ scope, runId }) => ({
          host: scope.host, repository: scope.repository, issue: scope.issue, runId,
        }));
        const batches = preview.batches.map(({ id: batchId, pending }) => ({ batchId, pending }));
        if (!jobs.length && !batches.length) return;
        const effects = preview.effects.map(({ issue, runId, batchId, pr, reason }) => ({
          issue, runId, batchId, pr, state: reason === 'The existing PR is preserved.' ? 'preserved' : 'unresolved',
        }));
        const receipt = digest([preview.fingerprint, preview.refs, preview.effects]);
        return { preview, inventory: { sessionId, complete: true, owner: 'native-compatibility', receipt, jobs, batches, effects } };
      }
      gate = createSubagentFactory({ workspace: session.workspacePath, sessionId, resetHost: {
        readNativeOwnership: async () => (await nativeStopPreview())?.inventory,
        ...createResetFormHost(session),
        async retireNative({ fingerprint: id, preview, stopReceipt }) {
          const retained = gate.stopReceipt(id);
          hold(retained?.fence === id && retained.native === 'unsettled' && digest(retained.receipt) === digest(stopReceipt),
            'Retire native jobs only under the verified combined stop and its exact fence.');
          const current = await nativeStopPreview();
          hold(current?.inventory.receipt === preview.receipt, 'Native ownership changed; inspect the committed stop without retrying.');
          const result = await dispatch(current.preview, signal);
          return { ...result, receipt: digest(result),
            status: result.cancellation.some(({ status }) => status === 'uncertain') ? 'partial' : result.status };
        },
      } });
      if (!dryRun && fingerprint) {
        const stopped = gate.stopReceipt(fingerprint);
        if (stopped) return stopped;
      }
      subagents = gate.inspectNativeReset();
      if (subagents.status !== 'clear' && gate.inspectStopSelection().tail?.length) {
        return gate.reset({ action: fingerprint === undefined ? 'preflight' : 'dispatch',
          request: dryRun ? '--reset --dry-run' : '--reset', ...(fingerprint !== undefined && { intakeFingerprint: fingerprint }) });
      }
    } catch { return subagentHold(unknownSubagents()); }
    if (subagents.status !== 'clear') return subagentHold(subagents);
    if (!dryRun && fingerprint) {
      const committed = resetReceipt(journal, sessionId, fingerprint);
      if (committed) {
        const cancellation = journal.read(resultKey(fingerprint)) ?? committed.retired
          .filter(({ runId }) => runId).map(({ runId, issue }) => ({ runId, issue, status: 'uncertain' }));
        return { ...committed, cancellation };
      }
    }
    const preview = await inspect(signal, subagents.revision);
    try { subagents = gate.inspectNativeReset(); }
    catch { return subagentHold(unknownSubagents()); }
    if (subagents.status !== 'clear') return subagentHold(subagents);
    if (subagents.revision !== preview.subagentRevision) {
      return subagentHold({ reason: 'Subagent ownership changed during preview. Inspect the original session before resetting.' });
    }
    const result = { status: 'preview', intakeFingerprint: preview.fingerprint, jobs: preview.refs, batches: preview.batches,
      held: preview.held, effects: preview.effects,
      scope: 'Owned native Factory tracking in this session; regular subagent history and project artifacts are preserved.' };
    if (fingerprint === undefined) return result;
    hold(!dryRun && fingerprint === preview.fingerprint, 'The reset roster changed after preview. No jobs were changed.');
    if (!preview.refs.length && !preview.batches.length && !preview.restarts.length) {
      return { status: preview.held.length ? 'blocked' : 'empty', retired: [], dropped: [], held: preview.held };
    }
    const names = [...preview.refs.map(({ repository, issue, runId }) => `${repository}#${issue} (${runId ?? 'unacknowledged start'})`),
      ...preview.batches.map(({ id, pending }) => `batch ${id}, pending: ${pending.map((issue) => `#${issue}`).join(', ') || 'none'}`),
      ...preview.restarts.map(({ issue }) => `interrupted restart for #${issue}`)];
    hold(names.length <= 16, 'Reset roster is too large for an exact native confirmation.');
    const answer = await confirm(session, `Reset only these Factory jobs in this session: ${names.join('; ')}? ` +
      'Abandon tracking and pending queues even if cancellation or past effects are uncertain. Keep PRs, branches, worktrees, and history.', [
      { id: 'reset', title: 'Stop and reset these Factory jobs' }, { id: 'hold', title: 'Keep the current jobs' },
    ]);
    hold(answer.state === 'answered' && answer.selection === 'reset', 'Factory reset was not confirmed. No jobs were changed.');
    signal?.throwIfAborted();
    let reservation;
    try { reservation = gate.reserveNativeReset(preview.subagentRevision, preview.fingerprint); }
    catch { return subagentHold(unknownSubagents()); }
    if (reservation.status !== 'reserved') return subagentHold(reservation);
    try { return await dispatch(preview, signal); }
    finally {
      let released;
      try { released = reservation.release(); } catch { /* Do not release or repeat uncertain work. */ }
      hold(released, 'Native reset may have changed jobs, but its original roster fence could not be released. Reconcile this reset in the original session without replaying it.');
    }
  };
}
