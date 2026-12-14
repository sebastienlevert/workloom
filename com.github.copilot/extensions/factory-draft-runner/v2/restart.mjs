import { digest } from '../journal.mjs';
import { BatchHold, batchForceMember, checkBatchPrerequisites, replaceBatchSlot, reserveBatchForce } from './batch.mjs';
import { readBaseIntegrations } from './base-integration.mjs';
import { checkoutFingerprint, ownsPr, readDecision, v2IssueKey } from './decision.mjs';
import { deliveryLedger, issueAcceptance, readItemEvidence } from './evidence.mjs';
import { readRecoveryAttempt } from './recovery.mjs';
import { fenceResetRun, resetRestartAbandoned, resetRunFence, resetRunRetired, retireResetRun } from './reset-fence.mjs';

const check = (ok, reason) => { if (!ok) throw new BatchHold(reason); };
const workflowName = 'workloom-factory-v2';
const keyFor = (target) => `${v2IssueKey(target)}:start-over:`;
const same = (a, b) => digest(a ?? null) === digest(b ?? null);

export function pendingRestart(journal, target) {
  const prefix = keyFor(target);
  return journal.keysWithPrefix(prefix).find((key) => /^[a-f0-9]{64}$/.test(key.slice(prefix.length)) &&
    !journal.read(`${key}:done`) && !resetRestartAbandoned(journal, key));
}

export function readRestartReceipt(journal, target, fingerprint) {
  return journal.read(`${keyFor(target)}${fingerprint}:done`);
}

export function createFactoryRestart({ session, journal, realityFactory, bindScope, confirm, readAttempts, observeRequest, observeBatch, start }) {
  const native = async (record) => {
    const run = await readRecoveryAttempt(session.workflow, record.runId, workflowName);
    check(['completed', 'cancelled', 'halted', 'error'].includes(run.status) &&
      run.liveAgentCount === 0 && !run.failureMismatch, 'The old native attempt or its workers are not verifiably settled.');
    check(!['merged', 'queued'].includes(run.result?.status), 'Delivered or queued work cannot start over.');
    return { runId: run.runId, attempt: run.attempt, revision: run.revision, status: run.status,
      ...(run.result?.pr && { pr: run.result.pr, headSha: run.result.headSha ?? null }) };
  };
  const observeActor = async (io, prepared) => {
    const actor = await io.readBatchActor();
    check(actor?.writeAccess === true && actor.id === prepared.actor.id && actor.login === prepared.actor.login &&
      actor.role === prepared.actor.role, 'The authenticated writer or access changed.');
  };

  async function inspect({ target, prepared, request, operation, operationKey, signal }) {
    const member = batchForceMember(journal, target, session.sessionId);
    const batch = member?.batch;
    const position = member?.position;
    const active = position?.active;
    let batchPin;
    if (batch) {
      check(request.restart === 'force' && request.endpoint === batch.endpoint && prepared.base === batch.base &&
        same(prepared.actor, batch.actor), 'Batch force requires the original endpoint and verified batch actor.');
      check(same(await observeBatch({ batch, original: batch.request }), batch.request),
        'The original batch authority is no longer verifiable.');
      batchPin = { id: batch.id, slot: position.slot, reservation: digest(active), policyPin: active.policyPin };
      if (operation && active.replacement?.operationKey === operationKey) {
        check(operation.batch?.id === batch.id && operation.batch.slot === position.slot,
          'The replacement no longer owns the original batch slot.');
        batchPin = operation.batch;
      }
      check(!operation || same(operation.batch, batchPin), 'The original batch slot changed during force replacement.');
    }
    const history = readAttempts(journal, v2IssueKey(target));
    check(history.every(({ record, reservation }) => record && reservation),
      'The prior admission is incomplete; no replacement was started.');
    const liveHistory = history.filter(({ record }) => !resetRunRetired(journal, record.runId));
    const previous = operation ? history.find(({ record }) => record.runId === operation.previous.runId) : liveHistory.at(-1);
    const record = previous?.record;
    const scope = record?.scope;
    const item = record?.repairItem?.key;
    const ownedDestination = scope && prepared.destination(scope.authorityRef, target.issue);
    check(item && record.runId && record.admission?.request.sessionId === session.sessionId &&
      record.admission.request.batchId === batch?.id && record.admission.actor?.id === prepared.actor.id &&
      scope.actor === prepared.actor.login && scope.base === prepared.base &&
      v2IssueKey(scope) === v2IssueKey(target) && scope.branch === ownedDestination.branch &&
      scope.worktree === ownedDestination.worktree && scope.branch !== prepared.base &&
      (!batch || (same(scope, active.scope) || operation && active.replacement?.operationKey === operationKey) &&
        same(record.admission.request, batch.request) && record.batchPolicyPin === batchPin.policyPin) &&
      same(previous.reservation.scope, scope) && same(previous.reservation.admission, record.admission) &&
      same(previous.reservation.repairItem, record.repairItem), 'No exact prior Factory attempt belongs to this writer, session and slot.');
    const family = history.filter(({ record: other }) => other.repairItem?.key === item);
    check(liveHistory.every(({ record: other }) => other.repairItem?.key === item),
      'A competing Factory admission owns this issue.');
    const owners = [];
    for (const { record: old, reservation } of family) {
      check(old.admission?.request.sessionId === session.sessionId && old.admission.actor?.id === prepared.actor.id &&
        same(old.scope, scope) && same(old.scope, reservation.scope) && same(old.admission, reservation.admission) &&
        same(old.repairItem, reservation.repairItem) && !readDecision(journal, old.runId),
      'The prior attempt family has unknown ownership or a pending decision.');
      owners.push(await native(old));
    }
    const nativeRun = owners.find(({ runId }) => runId === record.runId);
    const io = realityFactory({ ...scope, repoDir: prepared.repoDir });
    await observeActor(io, prepared);
    const issue = await io.readIssue(target.issue, signal);
    check(issue?.number === target.issue && issue.state === 'open', 'Only the exact open source issue can start over.');
    check(!await io.readHistoricalBatchDelivery({ issue: target.issue, base: prepared.base, signal }),
      'The issue already has verified delivered work.');
    const baseSha = await io.readRemoteRef(prepared.base, signal);
    if (batch) {
      check(await io.readBatchPolicy({ base: scope.base, baseSha }, signal) === batchPin.policyPin,
        'Trusted target policy changed from the original batch reservation.');
      await checkBatchPrerequisites(batch, scope, position.completed, realityFactory, signal);
    }
    const evidence = readItemEvidence(journal, item);
    check(!readBaseIntegrations(journal, item).pending && evidence.writes.every((write) => {
      const outcome = evidence.outcomes.get(write.ordinal);
      return outcome && (outcome.status === 'done' || outcome.status !== 'reconciled' && outcome.checkout === write.checkout);
    }), 'A source or integration effect is unresolved; the old candidate was left untouched.');
    check(!deliveryLedger(journal, scope).read().length, 'Native delivery was attempted on this candidate; reconcile it before start-over.');
    const prefix = `${item}:candidate-publication:`;
    for (const key of journal.keysWithPrefix(`${item}:`)) {
      if (key.startsWith(`${item}:test-execution:`) && key.endsWith(':intent')) {
        check(journal.read(`${key.slice(0, -7)}:result`)?.executionSettled === true, 'The old validation command has not verifiably settled.');
      } else if (key.startsWith(prefix) && key.endsWith(':intent')) {
        check(journal.read(`${key.slice(0, -7)}:outcome`)?.intent === digest(journal.read(key)),
          'The prior candidate publication is unresolved.');
      } else if (/:(?:proof-intent:|plan-publication:)/.test(key) && !key.endsWith(':published') ||
          /:review-intent:[a-f0-9]{64}:[a-f0-9]{64}$/.test(key)) {
        check(journal.read(`${key}:published`), 'An old Plan, Review or Proof publication has no verified outcome.');
      }
    }
    check(!journal.read(`${item}:restart-pr-link-intent`) || journal.read(`${item}:restart-pr-link`),
      'The prior historical PR link has no verified outcome.');
    const last = evidence.writes.at(-1);
    const sync = `${item}:sync:${last?.ordinal ?? 'admission'}:`;
    const count = journal.keysWithPrefix(sync).length;
    const retained = count ? journal.read(`${sync}${count}`) : last ? evidence.outcomes.get(last.ordinal)
      : journal.read(`${item}:starting-checkout`);
    const checkout = await io.readRestartCheckout(scope, signal);
    const remote = await io.readResetPublishedBranch({ ...scope, signal });
    check(!checkout.worktree || checkout.state.headSha === retained?.headSha &&
      checkoutFingerprint(checkout.state) === retained.checkout, 'The old task checkout differs from its recorded owned state.');
    check(!checkout.local || checkout.local === (retained?.headSha ?? nativeRun.headSha),
      'The old local branch tip is not attributable.');
    check(checkout.worktree || !checkout.local || operation?.artifacts.local === checkout.local,
      'The local branch has no verified task worktree.');
    const found = await io.findPrByBranch(scope.branch, signal);
    const pr = found && await io.readPr(found.number, signal);
    const published = journal.read(`${item}:batch-published-pr`);
    check(!journal.read(`${item}:batch-publication-intent`) || published, 'The old batch draft publication is unresolved.');
    if (pr) {
      check(ownsPr(scope, pr) && ['open', 'closed'].includes(pr.state) && pr.nodeId === found.nodeId &&
        (nativeRun.pr === pr.number && nativeRun.headSha === pr.headSha ||
          !nativeRun.pr && published?.pr === pr.number && published.nodeId === pr.nodeId && retained?.headSha === pr.headSha) &&
        (!batch || published?.pr === pr.number && published.nodeId === pr.nodeId) &&
        pr.author?.toLowerCase() === scope.actor.toLowerCase() &&
        (remote === pr.headSha || !remote && pr.state === 'closed' &&
          (!operation || operation.artifacts.pr?.number === pr.number)),
      'The prior PR or remote branch cannot be attributed exactly; nothing was discarded.');
      const activity = await io.readDeliveryIntent({ pr: pr.number, nodeId: pr.nodeId, headSha: pr.headSha, baseSha: pr.baseSha, signal });
      check(activity && !activity.autoMerge && !activity.entry, 'A GitHub merge or queue effect is still pending.');
    } else check(!remote && !nativeRun.pr && !published, 'A prior remote branch or PR publication is unresolved.');
    await io.verifyRestartIssuePulls({ issue: target.issue, prior: pr?.number, signal });
    const { state: _state, ...owned } = checkout;
    const artifacts = { ...owned, remote,
      pr: pr ? { number: pr.number, nodeId: pr.nodeId, headSha: pr.headSha, state: pr.state, url: pr.url } : null };
    const previousIdentity = { runId: record.runId, scope: digest(scope), owners };
    return { io, scope, artifacts, previous: previousIdentity, acceptance: issueAcceptance(issue, target.issue), baseSha, member, batchPin };
  }

  return async ({ target, prepared, request, literal, invocation, fingerprint }) => {
    const signal = invocation.signal;
    const prefix = keyFor(target);
    const operationKey = fingerprint && `${prefix}${fingerprint}`;
    const existing = operationKey && journal.read(operationKey);
    const send = fingerprint !== undefined;
    if (send && request.dryRun) return { status: 'blocked', reason: 'A dry run never retires a Factory attempt.' };
    if (resetRestartAbandoned(journal, operationKey)) {
      return { status: 'reset', reason: 'Factory reset abandoned this restart; its effects will not be replayed.' };
    }
    const pending = pendingRestart(journal, target);
    if (pending && pending !== operationKey) {
      const intent = journal.read(pending);
      if (intent.literal === literal) return { ...intent.preview, intakeFingerprint: pending.slice(prefix.length), recovery: true };
      return { status: 'blocked', reason: 'A start-over operation is still reserved. Reconcile it before a different restart.' };
    }
    if (existing && (existing.literal !== literal || existing.endpoint !== request.endpoint)) {
      return { status: 'blocked', reason: 'The retained restart is bound to a different invocation.' };
    }
    const done = operationKey && readRestartReceipt(journal, target, fingerprint);
    if (done) return done;
    if (existing) {
      const admission = readAttempts(journal, v2IssueKey(target)).find(({ reservation }) => reservation?.scope?.authorityRef === fingerprint);
      if (admission) {
        const result = { ...existing.preview, status: admission.record ? 'existing' : 'admission-uncertain',
          ...(admission.record && { runId: admission.record.runId }), reason: 'The replacement was already reserved; no additional run was started.' };
        if (admission.record) journal.claim(`${operationKey}:done`, result);
        return result;
      }
    }
    const read = (operation) => inspect({ target, prepared, request, operation, operationKey, signal });
    const current = await read(existing);
    const pin = { target, previous: current.previous, artifacts: current.artifacts, actor: prepared.actor,
      acceptance: current.acceptance, baseSha: current.baseSha, literal, endpoint: request.endpoint,
      ...(current.batchPin && { batch: current.batchPin }) };
    const hash = digest([session.sessionId, pin]);
    const preview = { status: 'ready', route: 'native-v2', phase: 'restart', target, endpoint: request.endpoint,
      previousRun: pin.previous.runId, artifacts: pin.artifacts, preserves: ['issue and discussion', 'historical journal and run evidence'],
      ...(current.member && { batchId: current.member.batch.id, slot: current.member.position.slot,
        pending: current.member.position.order.slice(1) }),
      intakeFingerprint: hash, dryRun: request.dryRun };
    if (!send) return preview;
    check(existing || hash === fingerprint, 'The prior attempt, authority, acceptance or artifacts changed after preview.');
    const operation = existing ?? { ...pin, preview };
    check(prepared.actor.id === operation.actor.id && same(prepared.actor, operation.actor) &&
      same(current.previous, operation.previous) && current.acceptance === operation.acceptance && current.baseSha === operation.baseSha,
    'Current restart evidence differs from the original operation.');
    const destination = prepared.destination(fingerprint, target.issue);
    const scope = bindScope({ ...target, ...destination, baseSha: current.baseSha, actor: prepared.actor.login, backend: 'subagent',
      authorityRef: fingerprint, endpoint: request.endpoint, ...(request.endpoint === 'merge' && { mergeConsent: '--runner --merge' }) });
    await current.io.verifyBatchDestination(destination, signal);
    // Exact host user evidence is mandatory before destruction; no synthetic arguments can authorize force.
    const readAuthority = (original) => observeRequest({ session, scope, action: 'start', invocation,
      expectedInvocation: literal, ...(original && { original }) });
    const authority = await readAuthority(existing?.authority);
    const verifyBatchAuthority = async () => {
      if (current.member) {
        const { batch } = current.member;
        check(same(await observeBatch({ batch, original: batch.request }), batch.request),
          'The original batch authority is no longer verifiable.');
      }
    };
    await verifyBatchAuthority();
    const replayKey = `${prefix}command:${digest([authority.sessionId, authority.id])}`;
    check(!journal.read(replayKey) || journal.read(replayKey).operation === operationKey,
      'This user command already belongs to a different restart operation.');
    if (!existing) {
      if (request.restart === 'confirm') {
        check(journal.claim(`${operationKey}:prompt`, { request: digest(authority) }),
          'This restart already requested confirmation; inspect the same operation.');
        const a = pin.artifacts;
        const answer = await confirm(session, `Replace Factory run ${pin.previous.runId} for ${target.repository}#${target.issue}? ` +
          `Start fresh in ${request.endpoint} mode. ${a.pr?.state === 'open' ? `Close PR #${a.pr.number}. ` : ''}` +
          `${a.worktree ? `Remove ${a.worktree}. ` : ''}${a.local || a.remote ? `Remove only the verified tips of ${current.scope.branch}. ` : ''}` +
          'Keep the original issue, discussion and audit evidence.', [
          { id: 'restart', title: 'Discard the verified old attempt and start fresh' }, { id: 'hold', title: 'Keep the old attempt' },
        ]);
        check(answer.state === 'answered' && answer.selection === 'restart', 'Start over was not confirmed. Nothing was discarded.');
      }
      await readAuthority(authority);
      const again = await read();
      check(same(again.previous, pin.previous) && same(again.artifacts, pin.artifacts) &&
        same(again.batchPin, pin.batch) &&
        again.acceptance === pin.acceptance && again.baseSha === pin.baseSha, 'The verified restart preview changed before cleanup.');
      signal?.throwIfAborted();
      check(journal.claim(operationKey, { ...operation, authority }), 'A competing operation owns this restart.');
    }
    check(journal.claim(replayKey, { operation: operationKey }) || journal.read(replayKey)?.operation === operationKey,
      'The exact user command already owns another replacement.');
    if (current.member) {
      const member = batchForceMember(journal, target, session.sessionId);
      check(member.batch.id === operation.batch.id && member.position.slot === operation.batch.slot &&
        (digest(member.position.active) === operation.batch.reservation ||
          member.position.active.replacement?.operationKey === operationKey),
      'The original slot changed before force replacement.');
      reserveBatchForce(journal, member, operationKey);
    }
    for (const owner of operation.previous.owners) {
      const fence = { sessionId: session.sessionId, scope: operation.previous.scope, restart: fingerprint };
      check(journal.claim(`${operationKey}:owner:${digest(owner.runId)}`, owner) ||
        same(journal.read(`${operationKey}:owner:${digest(owner.runId)}`), owner), 'Restart ownership changed.');
      fenceResetRun(journal, owner.runId, fence);
      check(same(resetRunFence(journal, owner.runId), fence), 'Another operation fenced the prior attempt.');
    }
    const original = operation.artifacts;
    const inspectCurrent = async () => {
      check(!resetRestartAbandoned(journal, operationKey), 'Factory reset abandoned this restart.');
      await readAuthority(authority);
      await verifyBatchAuthority();
      const next = await read(operation);
      check(same(next.previous, operation.previous) && next.acceptance === operation.acceptance && next.baseSha === operation.baseSha,
        'Target, acceptance or native ownership changed during restart.');
      const a = next.artifacts;
      check((same(a.pr, original.pr) || journal.read(`${operationKey}:prior PR`) && original.pr &&
          same(a.pr, { ...original.pr, state: 'closed' })) &&
        (a.remote === original.remote || a.remote === null && journal.read(`${operationKey}:remote branch`)) &&
        (a.local === original.local || a.local === null && journal.read(`${operationKey}:local branch`)) &&
        (a.worktree === original.worktree && a.identity === original.identity ||
          !a.worktree && journal.read(`${operationKey}:worktree`)), 'Old artifacts changed outside this restart.');
      return next.artifacts;
    };
    async function effect(name, originalValue, isDone, matches, apply) {
      if (!originalValue) return;
      const key = `${operationKey}:${name}`;
      const before = await inspectCurrent();
      if (journal.read(key)) {
        check(isDone(before), `The ${name} outcome is uncertain. It will not be replayed; the replacement was not admitted.`);
      } else {
        check(!resetRestartAbandoned(journal, operationKey), 'Factory reset abandoned this restart.');
        check(matches(before) && journal.claim(key, { original: originalValue }),
          `The ${name} changed or is already reserved; no blind cleanup is allowed.`);
        signal?.throwIfAborted();
        try { await apply(); } catch { /* Read the exact effect below; a lost reply is not a retry. */ }
        check(isDone(await inspectCurrent()), `The ${name} outcome could not be verified; no replacement was admitted.`);
      }
      journal.claim(`${key}:done`, { verified: true });
    }
    const io = current.io;
    await effect('prior PR', original.pr, (a) => a.pr?.state === 'closed' && same(a.pr, { ...original.pr, state: 'closed' }),
      (a) => same(a.pr, original.pr), async () => {
        if (original.pr.state === 'open') await io.closeRestartPr(original.pr, signal);
      });
    await effect('remote branch', original.remote, (a) => a.remote === null, (a) => a.remote === original.remote,
      () => io.deleteRestartRemote(current.scope, original.remote, signal));
    await effect('worktree', original.worktree, (a) => !a.worktree,
      (a) => a.worktree === original.worktree && a.local === original.local,
      () => io.removeRestartWorktree(current.scope, original, signal));
    await effect('local branch', original.local, (a) => !a.local,
      (a) => !a.worktree && a.local === original.local, () => io.deleteRestartLocal(current.scope, original.local, signal));
    const final = await inspectCurrent();
    check(!final.worktree && !final.local && !final.remote && (!final.pr || final.pr.state === 'closed'),
      'Unaccounted prior artifacts remain; no new work was admitted.');
    for (const owner of operation.previous.owners) {
      retireResetRun(journal, owner.runId, { sessionId: session.sessionId, scope: operation.previous.scope, restart: fingerprint });
      check(resetRunRetired(journal, owner.runId)?.restart === fingerprint, 'Old run retirement could not be verified.');
    }
    if (current.member) {
      const member = batchForceMember(journal, target, session.sessionId);
      check(member.batch.id === operation.batch.id && member.position.slot === operation.batch.slot &&
        (digest(member.position.active) === operation.batch.reservation ||
          member.position.active.replacement?.operationKey === operationKey),
      'The original slot changed before admitting its replacement.');
      replaceBatchSlot(journal, member, scope, operationKey);
    }
    const result = await start({ scope, repoDir: prepared.repoDir, authority, literal, invocation,
      operationKey, priorPr: original.pr ?? null, batch: current.member?.batch, policyPin: current.batchPin?.policyPin });
    const receipt = { ...preview, ...result, status: result.status ?? result.nativeStatus ?? 'unknown', phase: 'admission' };
    if (result.runId) journal.claim(`${operationKey}:done`, receipt);
    return receipt;
  };
}
