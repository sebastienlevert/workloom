import { digest } from '../journal.mjs';
import { checkoutFingerprint, ownsPr } from './decision.mjs';
import { issueAcceptance } from './evidence.mjs';

const sha = /^[a-f0-9]{40}$/;
const hash = /^[a-f0-9]{64}$/;
export const integrationRefreshLimit = 3;
export const integrationRefreshHold = 'Target or PR base projection did not settle within the integration refresh limit; no write was replayed.';
export const conflictUnexpectedFiles = 'merge has no unmerged paths or has unexpected worktree files';
export const conflictObservationHold = `Base integration write is uncertain; do not replay. Unattributable checkout: ${conflictUnexpectedFiles}.`;
export class IntegrationTargetChanged extends Error {}
export const unlaunchedIntegration = (effect) =>
  effect?.intent?.launchProtocol === 1 && !Object.hasOwn(effect, 'launched') && !Object.hasOwn(effect, 'result');
export function settleUnlaunchedIntegration(journal, itemKey, effect) {
  const pending = readBaseIntegrations(journal, itemKey).pending;
  const result = { status: 'not-started', intent: digest(effect.intent) };
  if (digest(journal.read(`${effect.key}:result`) ?? null) === digest(result)) return;
  if (pending?.key !== effect.key || !unlaunchedIntegration(pending) || digest(pending.intent) !== result.intent ||
      !(journal.claim(`${effect.key}:result`, result) ||
        digest(journal.read(`${effect.key}:result`) ?? null) === digest(result))) {
    throw new Error('Base integration pre-launch outcome is uncertain or competing; do not replay.');
  }
}
export const integrationScope = (scope) => digest([
  scope.host, scope.repository, scope.issue, scope.actor, scope.authorityRef, scope.backend,
  scope.endpoint, scope.mergeConsent, scope.worktree, scope.branch, scope.base,
]);

export function readBaseIntegrations(journal, itemKey) {
  const prefix = `${itemKey}:base-integration:`;
  try {
    const records = new Map();
    for (const key of journal.keysWithPrefix(prefix)) {
      const [, sequence, name] = /^([1-9]\d*):(intent|launched|result|unstable|resolved)$/.exec(key.slice(prefix.length)) ?? [];
      if (!sequence || !Number.isSafeInteger(Number(sequence))) throw new Error();
      const effect = records.get(Number(sequence)) ?? { key: `${prefix}${sequence}` };
      effect[name] = journal.read(key);
      records.set(Number(sequence), effect);
    }
    let pending;
    for (let sequence = 1; sequence <= records.size; sequence++) {
      const row = records.get(sequence);
      const intent = row?.intent;
      if (!intent || pending || intent.item !== itemKey || !hash.test(intent.scope) || !hash.test(intent.identity) ||
          !hash.test(intent.checkout) || ![intent.headSha, intent.headTree, intent.baseSha, intent.prHead].every((oid) => sha.test(oid)) ||
          !Number.isSafeInteger(intent.pr) || !intent.nodeId || !intent.runId || !Number.isSafeInteger(intent.attempt) ||
          !(intent.after === 'admission' || Number.isSafeInteger(intent.after))) throw new Error();
      const binding = digest(intent);
      const { launched, result, unstable, resolved } = row;
      if (intent.launchProtocol !== undefined && intent.launchProtocol !== 1 ||
          Object.hasOwn(row, 'launched') && (intent.launchProtocol !== 1 || launched?.intent !== binding) ||
          Object.hasOwn(row, 'result') && !result) throw new Error();
      if (result) {
        if (result.intent !== binding) throw new Error();
        if (result.status === 'not-started') {
          if (intent.launchProtocol !== 1 || launched) throw new Error();
        } else if (intent.launchProtocol === 1 && !launched) throw new Error();
        else if (result.status === 'conflicts') {
          if (!hash.test(result.witness)) throw new Error();
        } else {
          if (result.status !== 'merged' || !sha.test(result.headSha) || !result.receiptKey?.startsWith(`sync:${intent.after}:`)) throw new Error();
          const receipt = journal.read(`${itemKey}:${result.receiptKey}`);
          if (receipt?.headSha !== result.headSha || receipt.previousHead !== intent.headSha ||
              receipt.previousTree !== intent.headTree || receipt.baseSha !== intent.baseSha) throw new Error();
        }
      }
      if (unstable && (result?.status !== 'conflicts' || unstable.intent !== binding)) throw new Error();
      if (resolved) {
        const write = journal.read(`${itemKey}:write:${resolved.ordinal}`);
        const outcome = journal.read(`${itemKey}:outcome:${resolved.ordinal}`);
        if (result?.status !== 'conflicts' || !Number.isSafeInteger(resolved.ordinal) || resolved.ordinal <= 0 ||
            resolved.intent !== binding || write?.integration !== binding || write.headSha !== intent.headSha ||
            write.baseSha !== intent.baseSha ||
            outcome?.status !== 'done' || outcome.headSha !== resolved.headSha || !sha.test(resolved.headSha)) throw new Error();
      }
      if (!result || result.status === 'conflicts' && !resolved) pending = row;
    }
    return { pending, last: records.get(records.size), records: [...records.values()], nextKey: `${prefix}${records.size + 1}` };
  } catch {
    throw new Error('Base integration write is uncertain: incomplete or competing integration records; do not replay.');
  }
}

export async function matchesPrTarget({ io, scope, live, target, signal }) {
  if (!sha.test(target ?? '') || !sha.test(live?.baseSha ?? '')) return false;
  if (live.baseSha === target) return true;
  if (!ownsPr(scope, live) || !scope.worktree) return false;
  try {
    const behind = await io.isAncestor({ worktree: scope.worktree, fromSha: live.baseSha, toSha: target, signal });
    return behind && await io.readRemoteRef(scope.base, signal) === target;
  } catch (error) {
    if (error.code !== 1 || signal?.aborted) throw error;
    return false;
  }
}

export async function assertLiveIntegration({ io, scope, intent, live, signal, allowAdvance }) {
  for (let i = 0; i < integrationRefreshLimit; i++) {
    if (!ownsPr(scope, live) || live.state !== 'open' || live.number !== intent.pr ||
        live.nodeId !== intent.nodeId || live.headSha !== intent.prHead) {
      throw new Error('Unattributable checkout: the original published PR or its exact head changed.');
    }
    const target = await io.readRemoteRef(scope.base, signal);
    const matches = () => intent.launchProtocol === 1 || allowAdvance
      ? matchesPrTarget({ io, scope, live, target, signal }) : live.baseSha === target;
    if (target === intent.baseSha && await matches()) return live;
    if (allowAdvance && sha.test(target) && target !== intent.baseSha) {
      await io.fetchIntegrationTarget?.({ worktree: scope.worktree, branch: scope.branch, base: scope.base, signal });
      if (await matches() && await io.isAncestor({ worktree: scope.worktree,
        fromSha: intent.baseSha, toSha: target, signal }) &&
        await io.readRemoteRef(scope.base, signal) === target) return live;
    }
    if (!intent.launchProtocol && !allowAdvance) break;
    if (!allowAdvance && target !== intent.baseSha) {
      throw new IntegrationTargetChanged('Target moved before the Git integration launch.');
    }
    if (i + 1 < integrationRefreshLimit) live = await io.readPr(intent.pr, signal);
  }
  if (!allowAdvance && intent.launchProtocol === 1) {
    throw new IntegrationTargetChanged('The PR base projection has not caught up to the verified target.');
  }
  throw new Error('Unattributable checkout: the live target no longer matches the owned base integration.');
}

async function observeIntegrationWitness({ intent, io, scope, signal }) {
  let state;
  try {
    state = await io.conflictWitness({ worktree: scope.worktree, branch: scope.branch, intent, signal });
  } catch (error) {
    signal?.throwIfAborted();
    if (/changed while reading/.test(error.message)) {
      throw new Error('Unstable base integration observation: reobserve read-only after the checkout settles.');
    }
    if (error.message.startsWith('Unattributable checkout:')) throw error;
    throw new Error('Unattributable checkout: the worktree, branch, origin or exact Git conflict evidence could not be verified.');
  }
  return state;
}

export async function assertIntegrationWitness({ effect, io, scope, signal }) {
  const state = await observeIntegrationWitness({ intent: effect.intent, io, scope, signal });
  if (state.hash !== effect.result.witness) {
    throw new Error('Unattributable checkout: index, merge state or worktree content differs from the original conflict witness.');
  }
  return state.conflictFiles;
}

export function settleObservedConflict(journal, itemKey, observed) {
  const pending = readBaseIntegrations(journal, itemKey).pending;
  const { key, intent, witness } = observed;
  const result = { status: 'conflicts', intent, witness };
  if (pending?.key !== key || pending.launched?.intent !== intent || digest(pending.intent) !== intent ||
      !hash.test(witness) || !(journal.claim(`${key}:result`, result) ||
        digest(journal.read(`${key}:result`) ?? null) === digest(result))) {
    throw new Error('Observed base conflict no longer matches its owned launch; do not replay.');
  }
}

export async function verifyOwnedIntegration({ effect, journal, item, predecessor, session,
  io, scope, live, expected, after, signal, reobserve }) {
  const { intent, result } = effect;
  const unsent = unlaunchedIntegration(effect);
  const canObserve = reobserve?.status === 'completed' && reobserve.liveAgentCount === 0 &&
    reobserve.runId === predecessor && reobserve.runId === intent.runId &&
    reobserve.result?.status === 'blocked' && reobserve.result.blocker === conflictObservationHold &&
    reobserve.result.pr === intent.pr && reobserve.result.headSha === intent.headSha &&
    reobserve.result.baseSha === intent.baseSha && intent.launchProtocol === 1 &&
    effect.launched?.intent === digest(intent);
  if (reobserve && !canObserve || result?.status !== 'conflicts' && !unsent && !canObserve) {
    throw new Error('Base integration write is uncertain: the intent has no verified terminal Git outcome; do not replay.');
  }
  const attemptPrefix = item.key.replace(/:item-\d+$/, ':attempt-');
  const receipts = journal.keysWithPrefix(attemptPrefix).filter((key) => key.endsWith(':native'))
    .map((key) => journal.read(key));
  let runId = predecessor;
  let upper = item.attempt + 1;
  let found = false;
  while (runId) {
    const matches = receipts.filter((entry) => entry.runId === runId);
    const record = matches[0];
    const prior = record?.repairItem;
    if (matches.length !== 1 || prior?.key !== item.key || prior.admission !== item.admission ||
        !Number.isSafeInteger(prior.attempt) || !Number.isSafeInteger(prior.maximum) ||
        prior.maximum > item.maximum || prior.attempt >= upper || prior.attempt < intent.attempt ||
        integrationScope(record.scope) !== intent.scope) break;
    const reservation = journal.read(`${attemptPrefix}${prior.attempt}:reserve`);
    if (digest(reservation?.repairItem) !== digest(prior) || digest(reservation?.scope) !== digest(record.scope)) break;
    if (prior.attempt === intent.attempt) {
      found = runId === intent.runId && (prior.predecessor ?? null) === intent.predecessor;
      break;
    }
    upper = prior.attempt;
    runId = prior.predecessor;
  }
  if (!found || integrationScope(scope) !== intent.scope || item.admission !== intent.admission) {
    throw new Error('Unattributable checkout: the integration owner is not in the original item and attempt chain.');
  }
  const detail = await session?.workflow?.getRunDetail(intent.runId);
  if (detail?.runId !== intent.runId || detail.liveAgentCount !== 0 ||
      (!['completed', 'cancelled'].includes(detail.status) && !(unsent && detail.status === 'halted' &&
        detail.terminal?.failure?.type === 'workflow_provider_disconnected' && detail.terminal.failure.runId === intent.runId))) {
    throw new Error('Base integration owner is not verifiably settled; no new writer is allowed.');
  }
  if (intent.after !== after || expected?.checkout !== intent.checkout || expected?.headSha !== intent.headSha ||
      expected?.headTree !== intent.headTree) {
    throw new Error('Unattributable checkout: original clean source or competing corrective effects do not match the integration intent.');
  }
  const issue = await io.readIssue(scope.issue, signal);
  if (issue.state !== 'open' || issueAcceptance(issue, scope.issue) !== intent.acceptance ||
      journal.read(`${item.key}:acceptance`)?.hash !== intent.acceptance) {
    throw new Error('Original issue acceptance changed; no owned conflict resolution is allowed.');
  }
  if (unsent) {
    if (!ownsPr(scope, live) || live.state !== 'open' || live.number !== intent.pr ||
        live.nodeId !== intent.nodeId || live.headSha !== intent.prHead ||
        await io.readPublishedBranch({ worktree: scope.worktree, branch: scope.branch, signal }) !== intent.prHead) {
      throw new Error('Unattributable checkout: the original published PR or its exact head changed.');
    }
    const state = await io.verifyIntegrationStart({ worktree: scope.worktree, branch: scope.branch, intent, signal });
    if (checkoutFingerprint(state) !== intent.checkout) {
      throw new Error('Unattributable checkout: the start state changed before reconciling unsent integration.');
    }
    return null;
  }
  await assertLiveIntegration({ io, scope, intent, live, signal, allowAdvance: true });
  if (canObserve) {
    if (live.isDraft !== true || await io.readPublishedBranch({ worktree: scope.worktree, branch: scope.branch, signal }) !== intent.prHead) {
      throw new Error('Unattributable checkout: the original published draft or branch changed before conflict observation.');
    }
    const state = await observeIntegrationWitness({ intent, io, scope, signal });
    if (!hash.test(state.hash) || !state.conflictFiles?.length || result && result.witness !== state.hash) {
      throw new Error('Unattributable checkout: conflict observation does not match the owned merge evidence.');
    }
    return { key: effect.key, intent: digest(intent), witness: state.hash };
  }
  return assertIntegrationWitness({ effect, io, scope, signal });
}
