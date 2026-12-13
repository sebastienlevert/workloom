import { digest } from '../journal.mjs';
import { checkoutFingerprint, ownsPr } from './decision.mjs';
import { readBaseIntegrations, settleUnlaunchedIntegration, unlaunchedIntegration, verifyOwnedIntegration } from './base-integration.mjs';
import { deliveryLedger, issueAcceptance, outstandingDelivery, readItemEvidence } from './evidence.mjs';

export class RecoveryHold extends Error {
  constructor(message, kind = 'held') {
    super(message);
    this.kind = kind;
  }
}

export const resumableStatus = (status) => ['paused', 'halted', 'error'].includes(status);
export const activeStatus = (status) =>
  ['pending', 'running', 'waiting', 'waiting-for-input', 'awaiting-approval'].includes(status);
export const providerDisconnected = (failure, id) =>
  failure?.type === 'workflow_provider_disconnected' && failure.runId === id;

export async function readRecoveryAttempt(workflow, runId, workflowName) {
  const detail = await workflow.getRunDetail(runId);
  const native = await workflow.getRun(runId);
  if (detail?.runId !== runId || native?.runId !== runId || detail.workflowName !== workflowName ||
      native.workflowName && native.workflowName !== workflowName || detail.status !== native.status ||
      !Number.isSafeInteger(native.attempt) || native.attempt < 1 || !Number.isSafeInteger(detail.revision) ||
      detail.attempt !== undefined && detail.attempt !== native.attempt) {
    throw new RecoveryHold('Exact native Factory attempt could not be verified.');
  }
  return { ...native, ...detail, attempt: native.attempt, failure: native.failure ?? detail.terminal?.failure,
    failureMismatch: native.failure && detail.terminal?.failure &&
      digest(native.failure) !== digest(detail.terminal.failure) };
}

const resumeKey = (native) => `v2:resume:${digest([native.runId, native.attempt])}`;
const preExecutionRejection = new Set(['not_found', 'non_resumable', 'workflow_run_not_resumable',
  'workflow_limits_invalid', 'workflow_session_disposed', 'workflow_storage_unavailable',
  'workflow_storage_corrupt', 'workflow_role_definition_mismatch']);

export function resumeReceipt(journal, native) {
  if (!Number.isSafeInteger(native.attempt)) return;
  const key = resumeKey(native);
  const claim = journal.read(`${key}:manual`) ? `${key}:manual` : key;
  if (journal.read(claim)) return journal.read(`${claim}:result`) ??
    { status: 'uncertain', reason: 'Native resume is reserved or its reply is unknown. Inspect this run; do not dispatch it again.' };
}

export async function resumeNativeAttempt({ session, journal, native, batchId, automatic = false, signal, verifyCurrent }) {
  const { workflow } = session;
  const rpc = session.rpc?.workflow;
  const immediate = typeof rpc?.resume === 'function' && native.workflowName;
  if (!immediate && typeof workflow.resume !== 'function') throw new RecoveryHold('This host cannot resume the exact native workflow.');
  if (batchId && journal.keysWithPrefix(`v2:batch:${batchId}:resume:`).some((key) =>
    Number(key.split(':').at(-2)) === native.attempt && journal.read(key)?.runId === native.runId)) {
    throw new RecoveryHold('An earlier native resume is already reserved; inspect its current state without replay.', 'unresolved-effect');
  }
  const key = resumeKey(native);
  const existing = resumeReceipt(journal, native);
  // A typed pre-execution rejection is not an uncertain dispatch. Allow one explicit recovery in that case.
  const manualRetry = !automatic && existing?.status === 'rejected' && existing.automatic;
  const claim = manualRetry ? `${key}:manual` : key;
  if (existing && !manualRetry || journal.read(claim)) {
    const current = await workflow.getRun(native.runId);
    const outcome = resumeReceipt(journal, native);
    return { native: current?.runId === native.runId ? current : native,
      ...(current?.runId === native.runId && (activeStatus(current.status) || current.attempt > native.attempt)
        ? { status: 'attached' } : outcome ?? existing) };
  }
  const current = await verifyCurrent();
  if (current.runId !== native.runId || current.attempt !== native.attempt || current.revision !== native.revision ||
      current.status !== native.status) return { native: current, status: 'attached' };
  signal?.throwIfAborted();
  if (!journal.claim(claim, { runId: native.runId, attempt: native.attempt, revision: native.revision, automatic })) {
    return { native, status: 'uncertain', reason: 'Native resume is already reserved. Inspect this run; do not dispatch again.' };
  }
  let resumed;
  let receipt;
  const options = { notifyOnComplete: true, logPhaseNames: false };
  try {
    if (immediate) {
      // The SDK convenience method waits for terminal settlement; the RPC returns admission.
      const reply = await rpc.resume({ runId: native.runId, ...options });
      if (reply?.workflowName === native.workflowName) resumed = reply.run;
    } else resumed = await workflow.resume(native.runId, options);
    if (resumed?.runId === native.runId && (resumed.attempt > native.attempt ||
        activeStatus(resumed.status) && (resumed.attempt === undefined || resumed.attempt === native.attempt))) {
      receipt = { status: 'resumed' };
    }
  } catch (error) {
    const code = error?.name === 'WorkflowResumeError' ? error.code : error?.data?.code;
    if (preExecutionRejection.has(code)) {
      receipt = { status: 'rejected', automatic, reason: code === 'workflow_limits_invalid'
        ? 'Host declined the retained workflow limits or capacity. Use explicit resume after capacity is available.'
        : `Host rejected resume before execution (${code}).` };
    }
  }
  if (!receipt) {
    try {
      const observed = await workflow.getRun(native.runId);
      if (observed?.runId === native.runId && observed.attempt > native.attempt) {
        resumed = observed;
        receipt = { status: 'resumed' };
      }
    } catch { /* A lost reply is never retried on an unknown attempt. */ }
  }
  receipt ??= { status: 'uncertain', reason: 'Native resume reply is unverified. Inspect this same run; no repeat dispatch is allowed.' };
  journal.claim(`${claim}:result`, receipt);
  return { native: receipt.status === 'resumed' ? resumed : native, ...receipt };
}

const requireEvidence = (ok, message, kind) => {
  if (!ok) throw new RecoveryHold(message, kind);
};

export async function reconcileCandidatePublication({ journal, item, scope, io, pr, signal, acknowledged }) {
  const prefix = `${item.key}:candidate-publication:`;
  for (const key of journal.keysWithPrefix(prefix).filter((key) => key.endsWith(':intent'))) {
    const intent = journal.read(key);
    const receiptKey = key.replace(/:intent$/, ':outcome');
    const outcome = journal.read(receiptKey);
    if (outcome?.intent === digest(intent)) continue;
    const exactNewPr = (pr?.isDraft === true || acknowledged === key && pr?.isDraft === false && scope.endpoint !== 'draft') &&
      new RegExp(`^Closes #${scope.issue}\\b`, 'm').test(pr.body);
    requireEvidence(!outcome && ownsPr(scope, pr) && pr.state === 'open' && pr.nodeId &&
      pr.headSha === intent.headSha && (!intent.pr ? exactNewPr : pr.number === intent.pr && pr.nodeId === intent.nodeId) &&
      await io.readPublishedBranch({ worktree: scope.worktree, branch: scope.branch, signal }) === intent.headSha,
    'A candidate push or draft publication has an uncertain outcome. Reconcile the exact original PR; do not replay.', 'unresolved-effect');
    const receipt = { intent: digest(intent), pr: pr.number, nodeId: pr.nodeId };
    requireEvidence(journal.claim(receiptKey, receipt) || digest(journal.read(receiptKey)) === digest(receipt),
      'Candidate publication settlement is competing; do not replay.', 'unresolved-effect');
  }
}

export async function verifyRecoveryEffects({ journal, record, native, reality, signal, automatic }) {
  const { scope, repairItem: item, admission } = record;
  const io = reality({ ...scope, repoDir: record.workflowArgs?.repoDir });
  const issue = await io.readIssue(scope.issue, signal);
  requireEvidence(issue?.number === scope.issue, 'The original issue could not be verified.');
  const ledger = deliveryLedger(journal, scope);
  const rows = ledger.read();
  const pending = outstandingDelivery(rows);
  const found = await io.findPrByBranch(scope.branch, signal);
  const pr = found && await io.readPr(found.number, signal);
  const published = item && journal.read(`${item.key}:batch-published-pr`);
  const priorPr = native.result?.pr ?? published?.pr;
  requireEvidence(found ? pr?.number === found.number && pr.nodeId && ownsPr(scope, pr) &&
    (!priorPr || pr.number === priorPr) && (!published || published.nodeId === pr.nodeId) : !priorPr,
  'The exact original PR or its destination could not be verified.');

  if (pr?.state === 'merged') {
    // This is settlement of an attributable Factory effect, not adoption of an external merge.
    const matching = rows.filter(({ intent, outcome }) =>
      (!pending || pending.intent.operation === 'withdraw') &&
      (intent.runId === record.runId || intent.runId === item?.predecessor || intent.runId === record.recoveredFrom) &&
      intent.authority === admission?.request.id && intent.pr === pr.number && intent.nodeId === pr.nodeId &&
      intent.headSha === pr.headSha && outcome?.intent === digest(intent) &&
      (intent.operation === 'merge' && outcome.status === 'merged' && outcome.mergeCommitSha === pr.mergeCommitSha ||
        intent.operation === 'enqueue' && outcome.status === 'queued'));
    const row = matching.length === 1 && matching[0];
    const queued = row && row.intent.operation === 'enqueue';
    requireEvidence(scope.endpoint === 'merge' && row && issue.state === 'closed' && !pr.isDraft &&
      /^[a-f0-9]{40}$/.test(pr.mergeCommitSha ?? '') &&
      (!queued || await io.verifyQueueOutcome({ intent: row.intent, entry: row.outcome.entry, live: pr, signal }) === 'merged') &&
      await io.readHistoricalBatchDelivery({ issue: scope.issue, base: scope.base,
        exact: { pr: pr.number, nodeId: pr.nodeId, headSha: pr.headSha, mergeCommitSha: pr.mergeCommitSha }, signal }),
    'Merged PR has no attributable Factory delivery and closure receipt; do not replay or adopt it.', 'unresolved-effect');
    if (queued && !row.settlement) ledger.settleQueue(row.intent,
      { status: 'merged', entryId: row.outcome.entry.id, mergeCommitSha: pr.mergeCommitSha });
    return { merged: { status: 'merged', runId: native.runId, issue: scope.issue, endpoint: scope.endpoint,
      pr: pr.number, prUrl: pr.url, headSha: pr.headSha, baseSha: pr.baseSha,
      mergeCommit: pr.mergeCommitSha, issueClosed: true } };
  }
  requireEvidence(!pending, `Outstanding native ${pending?.intent.operation} intent has no verified outcome. Do not replay.`, 'unresolved-effect');
  requireEvidence(issue.state === 'open', 'The original issue is no longer open.');
  const originalAcceptance = item && journal.read(`${item.key}:acceptance`);
  requireEvidence(!originalAcceptance || originalAcceptance.hash === issueAcceptance(issue, scope.issue),
    'Original issue acceptance changed; reconcile the authorized scope.');
  if (pr) {
    requireEvidence(pr.state === 'open' && (scope.endpoint !== 'draft' || pr.isDraft === true),
      'The original PR state conflicts with its delivery endpoint.');
    const intent = await io.readDeliveryIntent({
      pr: pr.number, nodeId: pr.nodeId, headSha: pr.headSha, baseSha: pr.baseSha, signal,
    });
    requireEvidence(intent && !intent.autoMerge && !intent.entry, 'A native queue or auto-merge effect is unresolved. Do not replay.', 'unresolved-effect');
  }
  if (item) {
    await reconcileCandidatePublication({ journal, item, scope, io, pr, signal });
    const evidence = readItemEvidence(journal, item.key);
    const last = evidence.writes.at(-1);
    requireEvidence(evidence.writes.every((write) => {
      const outcome = evidence.outcomes.get(write.ordinal);
      return outcome && outcome.status !== 'reconciled' &&
        (outcome.status === 'done' || outcome.checkout === write.checkout);
    }), 'A corrective source write has an uncertain checkout outcome. Do not replay.', 'unresolved-effect');
    if (automatic) {
      const effect = readBaseIntegrations(journal, item.key).pending;
      requireEvidence(!effect || unlaunchedIntegration(effect),
        'A base integration has an unresolved write; explicitly reconcile it.', 'unresolved-effect');
      const comments = journal.keysWithPrefix(`${item.key}:`).filter((key) =>
        /:(?:proof-intent:|review-intent:|plan-publication:)/.test(key) && !key.endsWith(':published'));
      requireEvidence(comments.every((key) => journal.read(`${key}:published`)),
        'A Plan, Review or Proof publication has no verified outcome. Explicitly reconcile it; do not replay.', 'unresolved-effect');
    }
    requireEvidence(published || !journal.read(`${item.key}:batch-publication-intent`),
      'The original draft publication is uncertain. Do not replay.', 'unresolved-effect');
    const starting = journal.read(`${item.key}:starting-checkout`);
    const checkout = { worktree: scope.worktree, branch: scope.branch, signal };
    if (starting || pr || last || journal.read(`${item.key}:batch-created-checkout`)) {
      await io.verifyWorktree(checkout);
      const local = await io.worktreeState({ ...checkout, includeDirtyContent: true });
      const prefix = `${item.key}:sync:${last?.ordinal ?? 'admission'}:`;
      const count = journal.keysWithPrefix(prefix).length;
      const retained = count ? journal.read(`${prefix}${count}`) : last ? evidence.outcomes.get(last.ordinal) : starting;
      const pendingSync = readBaseIntegrations(journal, item.key).pending;
      if (unlaunchedIntegration(pendingSync)) {
        await verifyOwnedIntegration({ effect: pendingSync, journal, item, predecessor: record.runId,
          session: { workflow: { getRunDetail: async (id) => id === native.runId ? native : null } }, io, scope, live: pr,
          expected: retained, after: last?.ordinal ?? 'admission', signal });
        settleUnlaunchedIntegration(journal, item.key, pendingSync);
      }
      requireEvidence(local.branch === scope.branch && (pendingSync && !automatic ||
        !local.mergeHead && !local.conflictFiles.length && !local.dirtyFiles.length &&
        (!retained || retained.checkout === checkoutFingerprint(local))),
      'The original checkout differs from its retained source or integration receipt.');
      if (pr) {
        requireEvidence(await io.readPublishedBranch(checkout) === pr.headSha &&
          (pr.headSha === local.headSha || await io.isAncestor({ ...checkout, fromSha: pr.headSha, toSha: local.headSha })),
        'The PR head cannot be attributed to the original checkout; reconcile without overwriting it.');
      }
    }
    if (!pr && (automatic || starting || last)) {
      const readBranch = io.readResetPublishedBranch ?? io.readPublishedBranch;
      requireEvidence(!await readBranch(checkout),
        'A remote candidate branch exists without a verified original PR. Do not replay its publication.', 'unresolved-effect');
    }
  }
  return {};
}
