import { digest } from '../journal.mjs';
import { checkoutFingerprint } from './decision.mjs';

const sha = (value) => /^[a-f0-9]{40}$/.test(value ?? '');
const clean = (wt) => !wt.dirtyFiles.length && !wt.conflictFiles.length && !wt.mergeHead;
const same = (a, b) => a != null && b != null && digest(a) === digest(b);
export const sourceCheckpointKey = (ordinal) => `source-checkpoint:v1:${ordinal}`;

export function sourcePlanState(journal, item, write, baseSha) {
  const root = `${item.key}:plan-v3`;
  const snapshots = journal.keysWithPrefix(root).filter((key) => /:snapshot:\d+$/.test(key))
    .sort((a, b) => Number(b.split(':').at(-1)) - Number(a.split(':').at(-1)));
  for (const key of snapshots) {
    const snapshot = journal.read(key);
    if (!snapshot?.revision) continue;
    const prefix = key.replace(/:snapshot:\d+$/, '');
    const input = journal.read(`${prefix}:inputs:${snapshot.binding}`);
    const consolidation = journal.read(`${prefix}:consolidation:result`);
    const verifiedConsolidation = consolidation?.revision &&
      consolidation.input === journal.read(`${prefix}:consolidation:intent`)?.input;
    const consolidated = verifiedConsolidation && write?.planRevision === consolidation.revision;
    if (write?.planRevision && snapshot.revision !== write.planRevision && !consolidated) continue;
    if (!input || digest(input) !== snapshot.binding || input.baseSha !== baseSha) return 'Plan retained; current inputs not verified';
    const assessment = journal.read(key.replace(':snapshot:', ':assessment:'));
    const handoff = journal.read(`${prefix}:handoff:${snapshot.binding}`);
    if (consolidated || !write && verifiedConsolidation) return 'consolidated Plan handoff recorded (not independent acceptance)';
    if (assessment?.revision === snapshot.revision && assessment.accepted === true) return 'independent Plan acceptance recorded';
    if (assessment?.revision === snapshot.revision && handoff?.revision === snapshot.revision && handoff.assessment === digest(assessment)) {
      return 'bounded Plan handoff recorded (not independent acceptance)';
    }
    return 'Plan retained; no matching acceptance or handoff recorded';
  }
  return write?.planRevision ? 'referenced Plan or gate unverified' : 'no retained Plan snapshot';
}

export function pendingTestExecution(journal, item) {
  const keys = journal.keysWithPrefix(`${item.key}:test-execution:v1:`);
  return keys.some((key) => key.endsWith(':intent') ? journal.read(`${key.slice(0, -7)}:result`)?.executionSettled !== true :
    key.endsWith(':result') && !journal.read(`${key.slice(0, -7)}:intent`));
}

function uncertainSourceWrites(evidence) {
  return evidence.writes.filter((write) => {
    const outcome = evidence.outcomes.get(write.ordinal);
    return !outcome || outcome.status === 'reconciled' ||
      !['done', 'partial'].includes(outcome.status) && outcome.checkout !== write.checkout;
  });
}

export function needsSourceRecovery(evidence) {
  return uncertainSourceWrites(evidence).length > 0 ||
    evidence.outcomes.get(evidence.writes.at(-1)?.ordinal)?.status === 'partial';
}

export function sourceWorker(detail, write) {
  if (detail?.runId !== write.runId || !Array.isArray(detail.agents) || detail.liveAgentCount !== 0) return;
  const workers = detail.agents.filter(({ label }) => label === write.label);
  if (workers.length !== 1) return;
  const { runId, agentId, toolCallId, status, startedAt, completedAt } = workers[0];
  if (runId !== write.runId || status !== 'completed' || !agentId && !toolCallId ||
      !Number.isSafeInteger(startedAt) || startedAt < write.claimedAt ||
      !Number.isSafeInteger(completedAt) || completedAt < startedAt) return;
  return { agentId: agentId ?? null, toolCallId: toolCallId ?? null, startedAt, completedAt };
}

export function sourceSnapshot(wt) {
  return { identity: wt.identity, checkout: checkoutFingerprint(wt), headSha: wt.headSha,
    headTree: wt.headTree, baseTree: wt.baseTree };
}

export async function measureSourceCheckpoint({ io, checkout, write, worker, result, hasPr }) {
  if (write.protocol !== 1 || !worker || !io.inspectSourceCheckout || write.integration ||
      ![write.baseSha, write.headSha, write.baseTree, write.headTree, result.sourceHead].every(sha)) return;
  const wt = await io.inspectSourceCheckout({ ...checkout, baseSha: write.baseSha });
  if (wt.branch !== checkout.branch || wt.identity !== write.identity ||
      wt.baseTree !== write.baseTree || wt.headSha !== result.sourceHead || !sha(wt.headTree)) return;
  const snapshot = sourceSnapshot(wt);
  let status;
  if (clean(wt)) {
    if (snapshot.checkout === write.checkout && wt.headTree === write.headTree) {
      if (!result.partial && !hasPr && write.label.startsWith('v2:build:')) status = 'no-effect';
    } else if (result.done && !result.partial && wt.headSha !== write.headSha && wt.headTree !== write.headTree &&
        await io.isAncestor({ ...checkout, fromSha: write.headSha, toSha: wt.headSha })) {
      status = 'done';
    }
  } else if (result.partial === true && !result.done && !wt.mergeHead && !wt.conflictFiles.length &&
      wt.headSha === write.headSha && wt.headTree === write.headTree && snapshot.checkout !== write.checkout) {
    status = 'partial';
  }
  if (status) return { version: 1, write: digest(write), status, snapshot, worker };
}

export async function inspectSourceRecovery({ journal, item, io, scope, signal, evidence, local, native, replayRunIds, pr }) {
  const uncertain = uncertainSourceWrites(evidence);
  const last = evidence.writes.at(-1);
  const write = uncertain[0] ?? last;
  if (!write) return {};
  const outcome = evidence.outcomes.get(write.ordinal);
  if (!uncertain.length && outcome.status !== 'partial') return {};
  const phase = write.label?.startsWith('v2:build:') ? write.ordinal === 0 ? 'initial Build' : 'Build' : 'Address';
  const checkout = { worktree: scope.worktree, branch: scope.branch, signal };
  const target = await io.readRemoteRef(scope.base, signal);
  const plan = sourcePlanState(journal, item, write, target);
  const state = local.branch !== scope.branch ? 'checkout ownership differs' :
    local.mergeHead || local.conflictFiles.length ? 'Git conflict or merge state retained' :
    local.dirtyFiles.length ? `local changes retained (${local.dirtyFiles.length} paths; HEAD ${local.headSha === write.headSha ? 'unchanged' : 'advanced'})` :
    local.headSha === write.headSha ? 'clean starting HEAD retained' : 'local commit retained';
  const hold = (reason) => ({ reason: `Discover: interrupted ${phase}, source batch ${write.ordinal}; ${plan}; ${state}. ${reason}` });
  const checkpoint = journal.read(`${item.key}:${sourceCheckpointKey(write.ordinal)}`);
  if (write !== last || uncertain.length > 1 || checkpoint?.version !== 1 || checkpoint.write !== digest(write) ||
      !same(journal.read(`${item.key}:source-intent:v1:${write.ordinal}:${checkpoint.write}`), write) ||
      !['done', 'partial', 'no-effect'].includes(checkpoint.status) || outcome && outcome.status !== checkpoint.status ||
      !(replayRunIds ? replayRunIds.includes(write.runId) :
        write.runId === native?.runId && same(sourceWorker(native, write), checkpoint.worker))) {
    return hold('No attributable settled source checkpoint. Inspect the original worker and checkout; preserve the work and do not replay.');
  }
  if (write.prHead !== (pr?.headSha ?? null)) return hold('The published candidate changed; reconcile without replay.');
  if (checkpoint.status !== 'done' && target !== write.baseSha) {
    return hold('Target base changed; reconcile the retained source before any sync or continuation.');
  }
  const verified = await measureSourceCheckpoint({ io, checkout, write, worker: checkpoint.worker,
    result: { sourceHead: checkpoint.snapshot?.headSha, partial: checkpoint.status === 'partial', done: checkpoint.status === 'done' },
    hasPr: Boolean(pr) }).catch((error) => {
    signal?.throwIfAborted();
    if (error?.name === 'AbortError') throw error;
  });
  if (!same(verified, checkpoint) || !same(sourceSnapshot({ ...local, identity: write.identity }), checkpoint.snapshot)) {
    return hold('The exact checkout or Git operation state differs from its checkpoint; preserve it without replay.');
  }
  return { write, checkpoint, local,
    next: checkpoint.status === 'done' ? 'recheck Test and downstream gates' :
      checkpoint.status === 'partial' ? 'continue partial source in Address' : 'return to Build with the retained budget' };
}
