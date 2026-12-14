import { digest } from '../journal.mjs';
import { checkoutFingerprint } from './decision.mjs';

const sha = (value) => /^[a-f0-9]{40}$/.test(value ?? '');
const clean = (wt) => !wt.dirtyFiles.length && !wt.conflictFiles.length && !wt.mergeHead;
const same = (a, b) => a != null && b != null && digest(a) === digest(b);
export const sourceCheckpointKey = (ordinal) => `source-checkpoint:v1:${ordinal}`;
export const noEffectRepairKey = (ordinal) => `source-no-effect:v1:${ordinal}`;
export const interruptedBuildKey = 'interrupted-build-partial:v1';
export const ownerSourceAdoptionKey = 'owner-source-adoption:v1';
export const inlineRescueKey = 'inline-source-rescue:v1';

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

export function validOwnerSourceOutcome(write, outcome, adoption) {
  return adoption?.version === 1 && adoption.status === 'owner-adopted' && adoption.confirmation === 'native-owner-consent' &&
    adoption.write === digest(write) && outcome.adoption === digest(adoption) &&
    adoption.snapshot?.headSha === outcome.headSha && adoption.snapshot.headTree === outcome.headTree &&
    adoption.snapshot.checkout === outcome.checkout && adoption.snapshot.baseTree === outcome.baseTree;
}

function uncertainSourceWrites(evidence, adoption) {
  return evidence.writes.filter((write) => {
    const outcome = evidence.outcomes.get(write.ordinal);
    if (outcome?.status === 'owner-adopted') return !validOwnerSourceOutcome(write, outcome, adoption);
    return !outcome || outcome.status === 'reconciled' ||
      !['done', 'partial'].includes(outcome.status) && outcome.checkout !== write.checkout;
  });
}

export function needsSourceRecovery(evidence, adoption) {
  return uncertainSourceWrites(evidence, adoption).length > 0 ||
    evidence.outcomes.get(evidence.writes.at(-1)?.ordinal)?.status === 'partial';
}

export function sourceWorker(detail, write) {
  return readSourceWorker(detail, write, ['completed']);
}

function readSourceWorker(detail, write, settled) {
  if (detail?.runId !== write.runId || !Array.isArray(detail.agents) || detail.liveAgentCount !== 0) return;
  const workers = detail.agents.filter(({ label }) => label === write.label);
  if (workers.length !== 1) return;
  const { runId, agentId, toolCallId, status, startedAt, completedAt } = workers[0];
  if (runId !== write.runId || !settled.includes(status) || !agentId && !toolCallId ||
      !Number.isSafeInteger(startedAt) || startedAt < write.claimedAt ||
      !Number.isSafeInteger(completedAt) || completedAt < startedAt) return;
  return { agentId: agentId ?? null, toolCallId: toolCallId ?? null, startedAt, completedAt };
}

async function inspectOwnerSource({ journal, item, evidence, io, scope, signal, native, pr, admission,
  replayRunIds, local, target, requestedSourceHead, adoption, prepareRescue }) {
  const fail = (reason) => ({ reason: `Discover: owner source adoption held. ${reason}` });
  const [write] = evidence.writes;
  const start = journal.read(`${item.key}:starting-checkout`);
  const acceptance = journal.read(`${item.key}:acceptance`);
  const authority = admission?.request;
  const created = authority?.batchId && journal.read(`${item.key}:batch-created-checkout`);
  if (pr || evidence.writes.length !== 1 || evidence.outcomes.size || write?.ordinal !== 0 ||
      write.label !== 'v2:build:batch-0:implement' || write.prHead !== null || write.integration || write.authored !== false ||
      ![write.baseSha, write.headSha, write.headTree, write.baseTree].every(sha) ||
      !/^[a-f0-9]{64}$/.test(write.planRevision ?? '') || !acceptance?.hash ||
      !start || start.authored !== false || start.headSha !== write.headSha || start.headTree !== write.headTree || start.checkout !== write.checkout ||
      authority?.batchId && (created?.worktree !== scope.worktree || created.branch !== scope.branch) ||
      journal.read(`${item.key}:${sourceCheckpointKey(0)}`) ||
      journal.keysWithPrefix(`${item.key}:`).some((key) => /^(?:sync:0:|base-integration:|candidate-publication:|batch-publication-intent$|batch-published-pr$|test(?:-execution)?:)/.test(key.slice(item.key.length + 1))) ||
      !authority?.id || !authority.sessionId || !Number.isSafeInteger(admission.actor?.id) || !admission.actor?.login ||
      !io.inspectRescueCommit) return fail('The original unpublished initial Build, Plan, and competing effects could not be reconciled.');
  const plan = sourcePlanState(journal, item, write, write.baseSha);
  if (!/^(?:independent Plan acceptance|consolidated Plan handoff|bounded Plan handoff) recorded/.test(plan)) {
    return fail('The original source Plan gate could not be verified.');
  }
  const worker = replayRunIds ? adoption?.worker : readSourceWorker(native, write, ['cancelled', 'failed', 'completed']);
  if (!worker || (replayRunIds ? !replayRunIds.includes(write.runId) :
    native.runId !== write.runId || !Number.isSafeInteger(native.attempt) || !Number.isSafeInteger(native.revision))) {
    return fail('The original worker and exact native attempt are not verified settled.');
  }
  const checkout = { worktree: scope.worktree, branch: scope.branch, signal };
  const binding = { write: digest(write), scope: digest(scope), authority: digest(authority), actor: admission.actor.id,
    acceptance: acceptance.hash, runId: write.runId, attempt: adoption?.attempt ?? native?.attempt,
    revision: adoption?.revision ?? native?.revision, worker };
  const intent = journal.read(`${item.key}:${inlineRescueKey}`);
  if (!sha(target)) return fail('The current target could not be verified.');
  const readBranch = io.readResetPublishedBranch ?? io.readPublishedBranch;
  if (await readBranch(checkout)) return fail('A remote branch exists; adoption is limited to unpublished source.');
  if (prepareRescue && !intent && !adoption) {
    const preview = local.headSha === write.headSha && await io.inspectDirtyRescue?.({ ...checkout, baseSha: write.baseSha });
    if (!preview || preview.snapshot.checkout !== checkoutFingerprint(local) ||
        preview.snapshot.headTree !== write.headTree || preview.snapshot.baseTree !== write.baseTree ||
        write.identity && preview.snapshot.identity !== write.identity) {
      return fail('Factory could not isolate the unchanged starting checkout and supported local edits.');
    }
    return { write, preview, binding, next: 'keep the local changes and continue' };
  }
  if (intent && !adoption) {
    if (intent.version !== 1 || !same(intent.binding, binding) || !sha(intent.headSha) || !intent.preview?.snapshot ||
        requestedSourceHead && requestedSourceHead !== intent.headSha ||
        !await io.verifyPreparedRescue?.({ ...checkout, intent }).catch((error) => {
          signal?.throwIfAborted();
          if (error?.name === 'AbortError') throw error;
          return false;
        })) {
      return fail('Interrupted local recovery could not be verified. The checkout and preserved files were left intact; no write was replayed.');
    }
  }
  const headSha = requestedSourceHead ?? adoption?.snapshot?.headSha ?? intent?.headSha;
  if (!sha(headSha) || headSha !== local.headSha) return fail('The selected commit is not the exact local HEAD.');
  const observed = await io.inspectRescueCommit({ ...checkout, baseSha: write.baseSha, headSha }).catch((error) => {
    signal?.throwIfAborted();
    if (error?.name === 'AbortError') throw error;
  });
  if (!observed || observed.branch !== scope.branch || observed.parent !== write.headSha ||
      observed.headTree === write.headTree || observed.baseTree !== write.baseTree ||
      write.identity && observed.identity !== write.identity ||
      intent && (intent.tree !== observed.headTree || intent.preview?.snapshot?.identity !== observed.identity) ||
      observed.headTree !== local.headTree || checkoutFingerprint(observed) !== checkoutFingerprint(local)) {
    return fail('The rescue must be an exact clean, one-parent commit on the original checkout starting HEAD.');
  }
  const checkpoint = { version: 1, status: 'owner-adopted', ...binding, snapshot: sourceSnapshot(observed) };
  if (adoption && (adoption.confirmation !== 'native-owner-consent' || !Number.isSafeInteger(checkpoint.attempt) ||
      !Number.isSafeInteger(checkpoint.revision) || !replayRunIds && (native.attempt < checkpoint.attempt ||
        native.attempt === checkpoint.attempt && native.revision !== checkpoint.revision) ||
      !same(adoption, { ...checkpoint, confirmation: 'native-owner-consent' }))) {
    return fail('The previously confirmed rescue does not match this checkout, actor or attempt.');
  }
  return { write, checkpoint, local: observed, next: 'continue the reviewed owner commit at Test or the first stale gate' };
}

export function sourceSnapshot(wt) {
  return { identity: wt.identity, checkout: checkoutFingerprint(wt), headSha: wt.headSha,
    headTree: wt.headTree, baseTree: wt.baseTree };
}

async function inspectInterruptedBuild({ journal, item, evidence, write, io, scope, checkout, local, native, replayRunIds, admission, target }) {
  const retained = journal.read(`${item.key}:${interruptedBuildKey}`);
  const start = journal.read(`${item.key}:starting-checkout`);
  const created = journal.read(`${item.key}:batch-created-checkout`);
  const acceptance = journal.read(`${item.key}:acceptance`);
  const authority = admission?.request;
  if (!authority?.batchId || !authority.sessionId || !authority.id || !acceptance?.hash ||
      created?.worktree !== scope.worktree || created.branch !== scope.branch ||
      write.ordinal !== 0 || evidence.writes.length !== 1 || write.label !== 'v2:build:batch-0:implement' ||
      write.protocol !== 1 || write.integration || write.prHead !== null || write.authored !== false ||
      ![write.baseSha, write.headSha, write.headTree, write.baseTree].every(sha) ||
      !/^[a-f0-9]{64}$/.test(write.identity ?? '') || !/^[a-f0-9]{64}$/.test(write.planRevision ?? '') ||
      !same(journal.read(`${item.key}:source-intent:v1:0:${digest(write)}`), write) ||
      start?.authored !== false || start.headSha !== write.headSha || start.headTree !== write.headTree ||
      start.checkout !== write.checkout ||
      !local.dirtyFiles.length || local.mergeHead || local.conflictFiles.length ||
      local.headSha !== write.headSha || local.headTree !== write.headTree || local.baseTree !== write.baseTree ||
      local.branch !== scope.branch || !local.dirtyFingerprint || !io.inspectDirtyRescue ||
      journal.read(`${item.key}:${inlineRescueKey}`) ||
      journal.keysWithPrefix(`${item.key}:`).some((key) =>
        /^(?:sync:|base-integration:|candidate-publication:|batch-publication-intent$|batch-published-pr$|test(?:-execution)?:)/.test(key.slice(item.key.length + 1))) ||
      !/^(?:independent Plan acceptance|consolidated Plan handoff|bounded Plan handoff) recorded/.test(
        sourcePlanState(journal, item, write, write.baseSha))) return;
  if (native?.runId !== write.runId || native.liveAgentCount !== 0 ||
      !Number.isSafeInteger(native.attempt) || !Number.isSafeInteger(native.revision)) return;
  const worker = replayRunIds ? retained?.worker : readSourceWorker(native, write, ['cancelled', 'failed']);
  if (!worker || (replayRunIds
    ? !replayRunIds.includes(write.runId) || native.status !== 'running' || native.attempt <= retained.attempt
    : native.status !== 'halted' || native.failureMismatch || native.failure?.type !== 'workflow_provider_disconnected' ||
      native.failure.runId !== write.runId || retained && (native.attempt !== retained.attempt || native.revision !== retained.revision))) return;
  if (!sha(target) || target !== write.baseSha &&
      !await io.isAncestor({ ...checkout, fromSha: write.baseSha, toSha: target })) return;
  const readBranch = io.readResetPublishedBranch ?? io.readPublishedBranch;
  if (await readBranch(checkout)) return;
  const preview = await io.inspectDirtyRescue({ ...checkout, baseSha: write.baseSha }).catch((error) => {
    checkout.signal?.throwIfAborted();
    if (error?.name === 'AbortError') throw error;
  });
  if (!preview?.paths?.length || preview.fixture || preview.snapshot?.identity !== write.identity ||
      !same(preview.snapshot, sourceSnapshot({ ...local, identity: write.identity })) ||
      await io.readRemoteRef(scope.base, checkout.signal) !== target) return;
  const witness = { version: 1, status: 'partial', interruptedBuild: true,
    write: digest(write), scope: digest(scope), authority: digest(authority), acceptance: acceptance.hash,
    attempt: retained?.attempt ?? native.attempt, revision: retained?.revision ?? native.revision,
    worker, snapshot: preview.snapshot, inventory: digest(preview.paths) };
  if (retained && !same(retained, witness)) return;
  return witness;
}

async function inspectNoEffectRepair({ journal, item, evidence, write, io, checkout, local, native, replayRunIds }) {
  if (!/^v2:address:batch-[1-9]\d*:fix-tests$/.test(write.label ?? '') || write.protocol !== 1 ||
      write.ordinal < 1 || write.prHead !== null || write.integration || !write.authored ||
      ![write.headSha, write.headTree, write.baseSha, write.baseTree].every(sha) ||
      !/^[a-f0-9]{64}$/.test(write.identity ?? '') || !io.inspectSourceCheckout ||
      !same(journal.read(`${item.key}:source-intent:v1:${write.ordinal}:${digest(write)}`), write) ||
      !evidence.writes.some(({ ordinal }) => ordinal < write.ordinal && evidence.outcomes.get(ordinal)?.authored === true) ||
      pendingTestExecution(journal, item) || !clean(local)) return;

  const retained = journal.read(`${item.key}:${noEffectRepairKey(write.ordinal)}`);
  if (retained && (retained.version !== 1 || retained.status !== 'interrupted-no-effect' ||
      !Number.isSafeInteger(retained.attempt) || !Number.isSafeInteger(retained.revision))) return;
  if (native?.runId !== write.runId || !Number.isSafeInteger(native.attempt) || !Number.isSafeInteger(native.revision)) return;
  const worker = replayRunIds ? retained?.worker : readSourceWorker(native, write, ['cancelled', 'failed']);
  if (!worker || (replayRunIds
    ? !replayRunIds.includes(write.runId) || native.status !== 'running' || native.attempt <= retained.attempt
    : native.status !== 'halted' || native.failureMismatch || native.failure?.type !== 'workflow_provider_disconnected' ||
      native.failure.runId !== write.runId ||
      retained && (native.attempt < retained.attempt || native.attempt === retained.attempt && native.revision !== retained.revision))) return;

  const prefix = `${item.key}:test-execution:v1:`;
  const failures = journal.keysWithPrefix(prefix).flatMap((key) => {
    const match = /^([a-f0-9]{64}):([1-9]\d*):intent$/.exec(key.slice(prefix.length));
    if (!match) return [];
    const intent = journal.read(key);
    const binding = intent?.binding;
    if (intent?.runId !== write.runId || binding?.item !== item.key || digest(binding) !== match[1] ||
        binding.headSha !== write.headSha || binding.baseSha !== write.baseSha ||
        binding.headTree !== write.headTree || binding.baseTree !== write.baseTree) return [];
    const result = journal.read(`${key.slice(0, -7)}:result`);
    return [{ sequence: Number(match[2]), receipt: digest([key, intent, result]), result }];
  });
  const test = retained ? failures.find(({ receipt }) => receipt === retained.test) :
    failures.sort((a, b) => b.sequence - a.sequence)[0];
  if (test?.result?.ok !== false || test.result.kind !== 'test-failed' || test.result.executionSettled !== true) return;

  const current = await io.inspectSourceCheckout({ ...checkout, baseSha: write.baseSha }).catch((error) => {
    checkout.signal?.throwIfAborted();
    if (error?.name === 'AbortError') throw error;
  });
  const expected = { identity: write.identity, checkout: write.checkout, headSha: write.headSha,
    headTree: write.headTree, baseTree: write.baseTree };
  if (!current || current.branch !== checkout.branch || !clean(current) ||
      !same(sourceSnapshot(current), expected) || !same(sourceSnapshot({ ...local, identity: write.identity }), expected)) return;
  const witness = { version: 1, status: 'interrupted-no-effect', write: digest(write), snapshot: expected,
    attempt: retained?.attempt ?? native.attempt, revision: retained?.revision ?? native.revision, worker, test: test.receipt };
  if (retained && !same(retained, witness)) return;
  return witness;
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

export async function inspectSourceRecovery({ journal, item, io, scope, signal, evidence, local, native, replayRunIds, pr,
  admission, requestedSourceHead, prepareRescue }) {
  const adoption = journal.read(`${item.key}:${ownerSourceAdoptionKey}`);
  const uncertain = uncertainSourceWrites(evidence, adoption);
  const last = evidence.writes.at(-1);
  const write = uncertain[0] ?? last;
  if (requestedSourceHead || prepareRescue || adoption && uncertain.length && write?.ordinal === 0) {
    return inspectOwnerSource({ journal, item, evidence, io, scope, signal, native, pr, admission, replayRunIds, local,
      target: await io.readRemoteRef(scope.base, signal), requestedSourceHead, adoption, prepareRescue });
  }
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
  if (!adoption && write === last && uncertain.length <= 1 && (!outcome || outcome.status === 'partial') && !pr && !checkpoint) {
    const partial = await inspectInterruptedBuild({ journal, item, evidence, write, io, scope, checkout, local,
      native, replayRunIds, admission, target });
    if (partial) return { write, checkpoint: partial, local, next: 'continue the retained partial Build in Address' };
  }
  if (write === last && uncertain.length === 1 && !outcome && !pr && !checkpoint) {
    const witness = await inspectNoEffectRepair({ journal, item, evidence, write, io, checkout, local, native, replayRunIds });
    if (witness) return { write, checkpoint: witness, local, next: 'rerun Test without replaying the interrupted repair' };
  }
  if (write !== last || uncertain.length > 1 || checkpoint?.version !== 1 || checkpoint.write !== digest(write) ||
      !same(journal.read(`${item.key}:source-intent:v1:${write.ordinal}:${checkpoint.write}`), write) ||
      !['done', 'partial', 'no-effect'].includes(checkpoint.status) || outcome && outcome.status !== checkpoint.status ||
      !(replayRunIds ? replayRunIds.includes(write.runId) :
        write.runId === native?.runId && same(sourceWorker(native, write), checkpoint.worker))) {
    const rescueAvailable = write.ordinal === 0 && write === last && !pr && native?.status === 'halted' &&
      io.inspectDirtyRescue && (local.dirtyFiles.length && local.headSha === write.headSha ||
        journal.read(`${item.key}:${inlineRescueKey}`));
    return { ...hold(rescueAvailable
      ? 'No attributable settled source checkpoint. Continue the original job to reconcile the saved changes.'
      : 'No attributable settled source checkpoint. Inspect the original worker and checkout; preserve the work and do not replay.'),
      ...(rescueAvailable && { rescueAvailable: true }) };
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
