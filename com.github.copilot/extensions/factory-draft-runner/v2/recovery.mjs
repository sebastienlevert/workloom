import { digest } from '../journal.mjs';
import { checkoutFingerprint, ownsPr } from './decision.mjs';
import { readBaseIntegrations, settleUnlaunchedIntegration, unlaunchedIntegration, verifyOwnedIntegration } from './base-integration.mjs';
import { deliveryLedger, issueAcceptance, outstandingDelivery, readItemEvidence } from './evidence.mjs';
import { ownerContext, OwnerContextHold } from '../owner-context.mjs';
import { inspectSourceRecovery, interruptedBuildKey, noEffectRepairKey, pendingTestExecution, sourcePlanState } from './source-recovery.mjs';
import { historicalReview, preparedReview, reviewIntentKey, reviewWasLaunched, validateReviewIntent } from './review-publication.mjs';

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

function settleReceipt(journal, key, receipt, message) {
  requireEvidence(journal.claim(key, receipt) || digest(journal.read(key)) === digest(receipt), message, 'unresolved-effect');
}

export async function reconcileCandidatePublication({ journal, item, scope, io, pr, signal, acknowledged, defer }) {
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
    const settle = () => settleReceipt(journal, receiptKey, receipt, 'Candidate publication settlement is competing; do not replay.');
    if (defer) defer.push(settle);
    else settle();
  }
}

async function observeCommentPublications({ journal, item, scope, io, pr, native, evidence, publicReview, signal, observations }) {
  const pattern = /^(plan-publication|review-intent|proof-intent):/;
  for (const key of journal.keysWithPrefix(`${item.key}:`)) {
    const kind = pattern.exec(key.slice(item.key.length + 1))?.[1]?.split('-')[0];
    if (!kind || key.endsWith(':published') || kind === 'review' && !reviewIntentKey.test(key.slice(item.key.length + 1)) ||
        journal.read(`${key}:published`)) continue;
    const intent = journal.read(key);
    const number = kind === 'plan' ? scope.issue : pr?.number;
    const marker = kind === 'plan' ? `<!-- workloom:v2-plan:${number} -->` : intent?.marker;
    const bodyHash = kind === 'review' ? intent?.bodyHash : intent?.hash;
    const unresolved = `Discover: ${kind} publication has no verified readback. Reconcile the original publication; do not replay.`;
    requireEvidence(number && /^[a-f0-9]{64}$/.test(bodyHash ?? '') &&
      (kind === 'plan' || new RegExp(`^<!-- workloom:v2-${kind}:[a-f0-9]{64} -->$`).test(marker ?? '')),
    unresolved, 'unresolved-effect');
    if (kind === 'review' && historicalReview(journal, key, intent)) continue;
    const panel = kind === 'review' && validateReviewIntent(key.slice(item.key.length + 1), intent, evidence.panels);
    if (panel) requireEvidence(panel.publicReview === publicReview, unresolved, 'unresolved-effect');
    const index = panel && evidence.candidatePanels.get(panel.sequence);
    const bound = panel && panel.pr === pr.number && pr.headSha === panel.headSha && ownsPr(scope, pr) &&
      pr.state === 'open' && pr.isDraft === true && index?.coverage && !index.corrupt;
    if (kind === 'review' && intent.prepared) requireEvidence(bound && preparedReview(journal, item.key, intent, panel, index),
      unresolved, 'unresolved-effect');
    const ref = kind === 'review' ? await io.findPublishedReview?.({ pr: number, headSha: pr.headSha, marker, bodyHash,
      strict: Boolean(bound), signal }) :
      await io.findPublishedProof?.({ number, marker, bodyHash, signal });
    if (kind === 'review' && ref === null && bound && native.status === 'halted' && native.liveAgentCount === 0 &&
        !native.failureMismatch && providerDisconnected(native.failure, native.runId)) {
      const target = await io.readRemoteRef(scope.base, signal);
      if (target !== panel.baseSha && /^[a-f0-9]{40}$/.test(target ?? '') &&
          await io.isAncestor({ worktree: scope.worktree, fromSha: panel.baseSha, toSha: target, signal }) &&
          await io.readRemoteRef(scope.base, signal) === target) {
        const receipt = { intent: digest(intent), panel: digest(panel), target };
        observations.push(() => settleReceipt(journal, `${key}:historical`, receipt, unresolved));
        continue;
      }
      if (target === panel.baseSha && intent.prepared && !reviewWasLaunched(journal, key, intent)) continue;
    }
    requireEvidence(ref && (kind === 'review' || ref.hash === bodyHash) &&
      await io.verifyPublication({ kind, number, headSha: pr?.headSha, ref, signal }), unresolved, 'unresolved-effect');
    observations.push(() => settleReceipt(journal, `${key}:published`, ref, unresolved));
  }
}

export async function verifyRecoveryEffects({ journal, record, native, reality, signal, automatic, requestedSourceHead, prepareRescue,
  requireSettledEffects }) {
  const { scope, repairItem: item, admission } = record;
  const observations = [];
  const settle = () => {
    signal?.throwIfAborted();
    observations.forEach((recordObservation) => recordObservation());
  };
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
    if (queued && !row.settlement) observations.push(() => ledger.settleQueue(row.intent,
      { status: 'merged', entryId: row.outcome.entry.id, mergeCommitSha: pr.mergeCommitSha }));
    return { settle, merged: { status: 'merged', runId: native.runId, issue: scope.issue, endpoint: scope.endpoint,
      pr: pr.number, prUrl: pr.url, headSha: pr.headSha, baseSha: pr.baseSha,
      mergeCommit: pr.mergeCommitSha, issueClosed: true } };
  }
  requireEvidence(!pending, `Outstanding native ${pending?.intent.operation} intent has no verified outcome. Do not replay.`, 'unresolved-effect');
  requireEvidence(issue.state === 'open', 'The original issue is no longer open.');
  const originalAcceptance = item && journal.read(`${item.key}:acceptance`);
  const acceptance = issueAcceptance(issue, scope.issue);
  const changedAcceptance = originalAcceptance && originalAcceptance.hash !== acceptance;
  if (changedAcceptance) requireEvidence(!automatic && !requestedSourceHead && !prepareRescue &&
    typeof io.readOwnerContext === 'function', 'Original issue acceptance changed; reconcile the authorized scope.');
    if (requestedSourceHead || prepareRescue) requireEvidence(item && !pr && !rows.length,
      'Owner source adoption is limited to an unpublished item with no delivery effects.');
  if (pr) {
    requireEvidence(pr.state === 'open' && (scope.endpoint !== 'draft' || pr.isDraft === true),
      'The original PR state conflicts with its delivery endpoint.');
    const intent = await io.readDeliveryIntent({
      pr: pr.number, nodeId: pr.nodeId, headSha: pr.headSha, baseSha: pr.baseSha, signal,
    });
    requireEvidence(intent && !intent.autoMerge && !intent.entry, 'A native queue or auto-merge effect is unresolved. Do not replay.', 'unresolved-effect');
  }
  if (item) {
    requireEvidence(!pendingTestExecution(journal, item),
      'Discover: Test command settlement is unverified. Reconcile the original command before any writer or replay.', 'unresolved-effect');
    await reconcileCandidatePublication({ journal, item, scope, io, pr, signal, defer: observations });
    const evidence = readItemEvidence(journal, item.key);
    const last = evidence.writes.at(-1);
    if (automatic) {
      const effect = readBaseIntegrations(journal, item.key).pending;
      requireEvidence(!effect || unlaunchedIntegration(effect),
        'A base integration has an unresolved write; explicitly reconcile it.', 'unresolved-effect');
    }
    await observeCommentPublications({ journal, item, scope, io, pr, native, evidence, publicReview: record.publicReview, signal, observations });
    const firstPublication = journal.read(`${item.key}:batch-publication-intent`);
    if (firstPublication && !published) {
      const { headSha, baseSha } = firstPublication;
      const prefix = `${item.key}:candidate-publication:${digest([headSha, baseSha])}`;
      const intent = journal.read(`${prefix}:intent`);
      const outcome = journal.read(`${prefix}:outcome`);
      requireEvidence(pr?.isDraft && pr.headSha === headSha && pr.baseSha === baseSha &&
        new RegExp(`^Closes #${scope.issue}\\b`, 'm').test(pr.body) &&
        admission?.actor?.login && pr.author?.toLowerCase() === admission.actor.login.toLowerCase() &&
        intent && intent.headSha === headSha && intent.baseSha === baseSha && !intent.pr &&
        (!outcome || outcome.intent === digest(intent) && outcome.pr === pr.number && outcome.nodeId === pr.nodeId),
      'The original draft publication is uncertain. Reconcile the exact original PR; do not replay.', 'unresolved-effect');
      observations.push(() => settleReceipt(journal, `${item.key}:batch-published-pr`, { pr: pr.number, nodeId: pr.nodeId },
        'Batch PR publication settlement is competing; do not replay.'));
    }
    const starting = journal.read(`${item.key}:starting-checkout`);
    const checkout = { worktree: scope.worktree, branch: scope.branch, signal };
    let source;
    let checkoutStamp;
    if (requestedSourceHead || prepareRescue || starting || pr || last || journal.read(`${item.key}:batch-created-checkout`)) {
      let local;
      try {
        await io.verifyWorktree(checkout);
        local = await io.worktreeState({ ...checkout, baseSha: last?.protocol === 1 ? last.baseSha : undefined, includeDirtyContent: true });
        checkoutStamp = digest([local.branch, local.headTree, checkoutFingerprint(local)]);
      } catch (error) {
        signal?.throwIfAborted();
        if (error?.name === 'AbortError') throw error;
        throw new RecoveryHold('Discover: original checkout identity or exact contents could not be verified; preserve it without replay.',
          'unresolved-effect');
      }
      source = await inspectSourceRecovery({ journal, item, io, scope, signal, evidence, local, native, pr, admission, requestedSourceHead, prepareRescue });
      requireEvidence(!source.reason, source.reason, source.rescueAvailable ? 'source-rescue-available' : 'unresolved-effect');
      const prefix = `${item.key}:sync:${last?.ordinal ?? 'admission'}:`;
      const count = journal.keysWithPrefix(prefix).length;
      const retained = count ? journal.read(`${prefix}${count}`) : last ? evidence.outcomes.get(last.ordinal) : starting;
      const pendingSync = readBaseIntegrations(journal, item.key).pending;
      requireEvidence(!(source.checkpoint || source.preview) || !count && !pendingSync,
        'Discover: source checkpoint conflicts with retained base integration evidence.', 'unresolved-effect');
      if (source.checkpoint?.status === 'interrupted-no-effect') {
        requireEvidence(!observations.length && !rows.length, 'Discover: competing publication or delivery effects prevent repair recovery.', 'unresolved-effect');
        observations.push(() => settleReceipt(journal, `${item.key}:${noEffectRepairKey(source.write.ordinal)}`, source.checkpoint,
          'The no-source-effect repair witness differs from a competing receipt.'));
      }
      if (source.checkpoint?.interruptedBuild) {
        requireEvidence(!observations.length && !rows.length, 'Discover: competing publication or delivery effects prevent partial Build recovery.', 'unresolved-effect');
        observations.push(() => settleReceipt(journal, `${item.key}:${interruptedBuildKey}`, source.checkpoint,
          'The partial Build witness differs from a competing receipt.'));
      }
      if (!source.checkpoint && !pendingSync && !local.mergeHead && !local.conflictFiles.length && !local.dirtyFiles.length) {
        await io.verifySourceIdle?.(checkout).catch((error) => {
          signal?.throwIfAborted();
          if (error?.name === 'AbortError') throw error;
          throw new RecoveryHold('Discover: Git operation or index quiescence could not be verified; preserve the checkout.',
            'unresolved-effect');
        });
      }
      if (unlaunchedIntegration(pendingSync)) {
        await verifyOwnedIntegration({ effect: pendingSync, journal, item, predecessor: record.runId,
          session: { workflow: { getRunDetail: async (id) => id === native.runId ? native : null } }, io, scope, live: pr,
          expected: retained, after: last?.ordinal ?? 'admission', signal });
        observations.push(() => settleUnlaunchedIntegration(journal, item.key, pendingSync));
      }
      requireEvidence(local.branch === scope.branch && (source.checkpoint || source.preview || pendingSync && !automatic ||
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
    const target = await io.readRemoteRef(scope.base, signal);
    const plan = sourcePlanState(journal, item, last, target);
    const checkpoint = source?.checkpoint && digest(source.checkpoint);
    if (requestedSourceHead || prepareRescue) requireEvidence(
      (source?.checkpoint?.status === 'owner-adopted' || prepareRescue && source?.preview) && !observations.length,
      'The selected rescue or a competing effect requires reconciliation.');
    if (requireSettledEffects) requireEvidence(!observations.length,
      'Competing unsettled effects block automatic recovery.', 'unresolved-effect');
    let contextRevision;
    if (changedAcceptance) {
      try {
        const projection = await ownerContext({ journal, scope, item: item.key, runId: native.runId }).observe(io, signal, {
          initialAcceptance: originalAcceptance.hash, planCommentId: journal.read(`${item.key}:plan-publication:${scope.issue}:published`)?.id,
        });
        requireEvidence(projection.acceptance === acceptance && projection.revision,
          'The exact current issue revision could not be verified.');
        contextRevision = projection.revision;
      } catch (error) {
        if (!(error instanceof OwnerContextHold)) throw error;
        throw new RecoveryHold(error.message);
      }
    }
    return { settle, next: source?.next ?? (pr || evidence.outcomes.get(last?.ordinal)?.authored
      ? 'recheck Test and downstream gates' : 'verify Plan or resume its first missing gate, then Build'),
      plan, target, checkpoint, ...((requestedSourceHead || prepareRescue) && {
        ownerProposal: source.checkpoint, rescuePreview: source.preview, rescueBinding: source.binding,
      }),
      stamp: digest([target, checkoutStamp ?? null, plan, checkpoint ?? null, source?.preview ?? null, source?.binding ?? null, last ?? null,
        evidence.outcomes.get(last?.ordinal) ?? null, pr ? [pr.number, pr.nodeId, pr.headSha, pr.baseSha, pr.isDraft] : null,
        ...(contextRevision ? [contextRevision] : [])]) };
  }
  return { settle };
}
