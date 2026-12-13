import { digest } from '../journal.mjs';
import { BatchHold, batchForMember, pendingBatchForce, readBatchPosition } from './batch.mjs';
import { readBaseIntegrations } from './base-integration.mjs';
import { v2IssueKey, ownsPr, readDecision } from './decision.mjs';
import { deliveryLedger, outstandingDelivery, readItemEvidence } from './evidence.mjs';
import { claimResetCancellation, fenceResetBatch, fenceResetRun, resetBatchFence, resetBatchRetired,
  resetRunFence, resetRunRetired, retireResetBatch, retireResetRun } from './reset-fence.mjs';

const v2 = 'workloom-factory-v2';
const v1 = 'workloom-factory-draft-v1';
const settled = new Set(['completed', 'cancelled', 'halted', 'error', 'paused']);
const active = new Set(['pending', 'running', 'waiting', 'waiting-for-input', 'awaiting-approval']);
const hold = (condition, reason) => { if (!condition) throw new BatchHold(reason); };
const batchKey = (id) => `v2:batch:${id}`;
const reservationKey = /^(v2:kickoff:[^:#]+#[1-9]\d*):attempt-([1-9]\d*):reserve$/;
const nativeKey = /^v2:kickoff:[^:#]+#[1-9]\d*(?::attempt-[1-9]\d*:native)?$/;
const isV2Batch = (key) => /^v2:batch:[a-f0-9]{64}$/.test(key);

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
  const scan = journal.scanEntries((key) => nativeKey.test(key) || reservationKey.test(key) || isV2Batch(key) ||
    /^(?:batch:)?kickoff:.*:native$/.test(key));
  hold(!scan.incomplete, 'Factory ownership records are incomplete. Reset has not released any reservations.');
  return new Map(scan.entries.sort((a, b) => a.key.localeCompare(b.key)).map(({ key, value }) => [key, value]));
}

export function createFactoryReset({ session, journal, realityFactory, confirm }) {
  const workflow = session.workflow;
  const sessionId = session.sessionId;

  async function inspect(signal) {
    const inventory = await nativeInventory(workflow, signal);
    const entries = groupedJournal(journal);
    const runs = [], batches = [], held = [];
    const replacing = new Set();
    const attributed = new Set();
    for (const [key, pin] of entries) {
      const match = reservationKey.exec(key);
      if (!match) continue;
      const [, issueKey, ordinal] = match;
      const record = entries.get(key.replace(/:reserve$/, ':native'));
      const { scope, admission } = pin ?? {};
      const runId = record?.runId;
      const batchId = admission?.request?.batchId;
      const issue = scope?.issue ?? null;
      const native = inventory.get(runId);
      if (runId) attributed.add(runId);
      if (runId && resetRunRetired(journal, runId)) continue;
      if (!scope || !scope.repository || v2IssueKey(scope) !== issueKey ||
          pin.version !== 2 || pin.attempt !== Number(ordinal) || record?.attempt !== pin.attempt ||
          !runId || digest(record.scope) !== digest(scope) || digest(record.admission) !== digest(admission) ||
          digest(record.repairItem ?? null) !== digest(pin.repairItem ?? null) ||
          admission?.request?.sessionId !== sessionId || native?.workflowName !== v2 ||
          ![...settled, ...active].includes(native.status)) {
        held.push({ issue, runId: runId ?? null, batchId: batchId ?? null,
          reason: 'Native admission or original owning session could not be verified.' });
        continue;
      }
      if (native.status === 'completed' && native.result?.status === 'merged') continue;
      runs.push({ key, runId, scope, record, batchId: batchId ?? null, status: native.status });
    }
    for (const [key, record] of entries) {
      if (!isV2Batch(key) || resetBatchRetired(journal, record?.id)) continue;
      const id = key.slice('v2:batch:'.length);
      try {
        hold(record?.version === 1 && record.id === id && record.request?.sessionId === sessionId &&
          record.request.batchId === id && digest([sessionId, record.request.id]) === id &&
          record.issues.every((target) => batchForMember(journal, target) === id), 'Batch ownership or membership is incomplete.');
        const position = readBatchPosition(journal, record);
        if (pendingBatchForce(journal, record, position.active)) {
          replacing.add(id);
          held.push({ batchId: id, issue: position.active.issue,
            reason: 'A force replacement is unresolved; reset will not retire this batch or drop its queue.' });
          continue;
        }
        const members = runs.filter((run) => run.batchId === id);
        if (!position.order.length && !members.some((run) => active.has(run.status))) continue;
        const missingActive = position.active?.scope && ![...entries.values()].some((row) =>
          row?.runId && row.admission?.request?.batchId === id &&
          digest(row.scope) === digest(position.active.scope));
        batches.push({ id, pending: position.order.filter((issue) => issue !== position.active?.issue),
          activeIssue: position.active?.issue ?? null });
        if (missingActive) held.push({ batchId: id, reason: 'The active batch slot has an uncertain native admission.' });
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
    const eligible = runs.filter(({ batchId }) => !replacing.has(batchId));
    const refs = eligible.map(({ scope, runId, batchId, status }) => ({
      repository: scope.repository, issue: scope.issue, runId, batchId, status,
    }));
    const fingerprint = digest([sessionId, refs.map(({ status: _status, ...ref }) => ref), batches, held]);
    return { fingerprint, runs: eligible, refs, batches, held };
  }

  async function observeRun(run) {
    const envelope = await workflow.getRun(run.runId);
    const detail = await workflow.getRunDetail(run.runId);
    hold(envelope?.runId === run.runId && detail?.runId === run.runId &&
      (!envelope.workflowName || envelope.workflowName === v2) && (!detail.workflowName || detail.workflowName === v2) &&
      envelope.status === detail.status && Number.isSafeInteger(envelope.attempt) &&
      (detail.attempt === undefined || detail.attempt === envelope.attempt) &&
      Number.isSafeInteger(detail.liveAgentCount) && detail.liveAgentCount >= 0,
    'Exact native run state or worker count is unavailable.');
    return { ...envelope, workers: detail.liveAgentCount, resumable: detail.canResume ?? envelope.canResume };
  }

  async function verifyEffects(run, native, signal) {
    const { scope, record } = run;
    const item = record.repairItem?.key;
    hold(item && !readDecision(journal, run.runId) && !native.result?.decision && native.result?.status !== 'queued',
      'The job has legacy, decision, or pending delivery evidence that cannot be released.');
    const evidence = readItemEvidence(journal, item);
    hold(!readBaseIntegrations(journal, item).pending && evidence.writes.every((write) => {
      const outcome = evidence.outcomes.get(write.ordinal);
      return outcome && outcome.status !== 'reconciled' &&
        (outcome.status === 'done' || outcome.checkout === write.checkout);
    }), 'A source write or base integration is unresolved.');
    const ledger = deliveryLedger(journal, scope).read();
    hold(!outstandingDelivery(ledger) && ledger.every(({ intent, outcome, settlement }) => intent.operation !== 'enqueue' ||
      outcome?.status !== 'queued' || settlement?.intent === digest(intent) && ['merged', 'ejected'].includes(settlement.status)),
    'An exact delivery or queue effect is unresolved.');
    const io = realityFactory({ ...scope, repoDir: record.workflowArgs?.repoDir });
    const found = await io.findPrByBranch(scope.branch, signal);
    const publication = journal.read(`${item}:batch-published-pr`);
    const pendingPublication = journal.read(`${item}:batch-publication-intent`);
    hold(!pendingPublication || publication, 'A draft publication has no verified outcome.');
    const push = await io.readResetPublishedBranch({ worktree: scope.worktree, branch: scope.branch, signal });
    if (!found) {
      hold(!push && !publication && !native.result?.pr, 'The old branch or PR publication outcome is uncertain.');
      hold(!evidence.writes.length || native.result || run.batchId,
        'A standalone source attempt has no terminal publication result; reconcile possible remote writes.');
      return;
    }
    const live = await io.readPr(found.number, signal);
    hold(ownsPr(scope, live) && live.nodeId === found.nodeId &&
      (publication?.pr === live.number && publication.nodeId === live.nodeId ||
        native.result?.pr === live.number && native.result.headSha === live.headSha) &&
      (push === live.headSha || push === null && live.state !== 'open'), 'A retained PR or published branch could not be attributed.');
    const delivery = await io.readDeliveryIntent({ pr: live.number, nodeId: live.nodeId,
      headSha: live.headSha, baseSha: live.baseSha, signal });
    hold(delivery && !delivery.autoMerge && !delivery.entry, 'An existing GitHub delivery effect is still pending.');
  }

  async function dispatch(preview, signal) {
    const barrier = { sessionId };
    for (const { id } of preview.batches) {
      fenceResetBatch(journal, id, barrier);
      hold(resetBatchFence(journal, id)?.sessionId === sessionId, 'Batch stop fence changed ownership.');
    }
    for (const { runId, scope } of preview.runs) {
      fenceResetRun(journal, runId, { ...barrier, scope: digest(scope) });
      const fence = resetRunFence(journal, runId);
      hold(fence?.sessionId === sessionId && fence.scope === digest(scope), 'Run stop fence changed ownership.');
    }
    const retired = [], dropped = [], held = [...preview.held];
    for (const run of preview.runs) {
      signal?.throwIfAborted();
      try {
        if (resetRunRetired(journal, run.runId)) continue;
        let native = await observeRun(run);
        if (active.has(native.status) || native.resumable === true || native.workers > 0) {
          hold(typeof workflow.cancel === 'function', 'The host cannot cancel an exact Factory run.');
          if (claimResetCancellation(journal, run.runId, native.attempt)) {
            try { await workflow.cancel(run.runId); } catch { /* Verify the actual native outcome below. */ }
          }
          native = await observeRun(run);
        }
        hold(settled.has(native.status) && native.workers === 0 &&
          (['completed', 'cancelled'].includes(native.status) || native.resumable === false),
        'Cancellation has not been verified; the attempt remains held and will not be replayed.');
        await verifyEffects(run, native, signal);
        const current = await observeRun(run);
        hold(current.attempt === native.attempt && current.status === native.status && !current.workers &&
          current.resumable === native.resumable, 'Native run changed during reset verification.');
        retireResetRun(journal, run.runId, { sessionId, scope: digest(run.scope), status: current.status, attempt: current.attempt });
        hold(resetRunRetired(journal, run.runId)?.sessionId === sessionId, 'Run retirement could not be verified.');
        retired.push({ runId: run.runId, issue: run.scope.issue, batchId: run.batchId });
      } catch (error) {
        signal?.throwIfAborted();
        held.push({ runId: run.runId, issue: run.scope.issue, batchId: run.batchId,
          reason: error instanceof BatchHold ? error.message : 'Native run or outstanding effects could not be verified.' });
      }
    }
    for (const batch of preview.batches) {
      if (held.some(({ batchId }) => batchId === batch.id)) continue;
      const snapshot = journal.read(batchKey(batch.id));
      const position = readBatchPosition(journal, snapshot);
      const pending = position.order.filter((issue) => issue !== position.active?.issue);
      if ((position.active?.issue ?? null) !== batch.activeIssue || digest(pending) !== digest(batch.pending)) {
        held.push({ batchId: batch.id, reason: 'Batch position changed during reset; preview its remaining entries again.' });
        continue;
      }
      retireResetBatch(journal, batch.id, { sessionId, pending });
      hold(resetBatchRetired(journal, batch.id)?.sessionId === sessionId, 'Batch retirement could not be verified.');
      dropped.push({ batchId: batch.id, pending });
    }
    return { status: held.length ? retired.length || dropped.length ? 'partial' : 'blocked' : 'reset', retired, dropped, held };
  }

  return async ({ signal, fingerprint, dryRun = false }) => {
    const preview = await inspect(signal);
    const result = { status: 'preview', intakeFingerprint: preview.fingerprint, jobs: preview.refs, batches: preview.batches,
      held: preview.held, scope: 'Owned native Factory jobs in this session; no project artifacts are changed.' };
    if (fingerprint === undefined) return result;
    hold(!dryRun && fingerprint === preview.fingerprint, 'The reset roster changed after preview. No jobs were changed.');
    if (!preview.refs.length && !preview.batches.length) {
      return { status: preview.held.length ? 'blocked' : 'empty', retired: [], dropped: [], held: preview.held };
    }
    const names = [...preview.refs.map(({ repository, issue, runId }) => `${repository}#${issue} (${runId})`),
      ...preview.batches.map(({ id, pending }) => `batch ${id}, pending: ${pending.map((issue) => `#${issue}`).join(', ') || 'none'}`)];
    hold(names.length <= 16, 'Reset roster is too large for an exact native confirmation.');
    const answer = await confirm(session, `Reset only these Factory jobs in this session: ${names.join('; ')}? ` +
      'Stop owned runs and release verified reservations. Keep PRs, branches, worktrees, and history.', [
      { id: 'reset', title: 'Stop and reset these Factory jobs' }, { id: 'hold', title: 'Keep the current jobs' },
    ]);
    hold(answer.state === 'answered' && answer.selection === 'reset', 'Factory reset was not confirmed. No jobs were changed.');
    signal?.throwIfAborted();
    const current = await inspect(signal);
    hold(current.fingerprint === preview.fingerprint, 'The reset roster changed during confirmation. No jobs were changed.');
    return dispatch(current, signal);
  };
}
