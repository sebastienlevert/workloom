import { digest } from '../journal.mjs';
import { ownsPr } from './decision.mjs';
import { issueAcceptance } from './evidence.mjs';

const sha = /^[a-f0-9]{40}$/;
const hash = /^[a-f0-9]{64}$/;
export const integrationScope = (scope) => digest([
  scope.host, scope.repository, scope.issue, scope.actor, scope.authorityRef, scope.backend,
  scope.endpoint, scope.mergeConsent, scope.worktree, scope.branch, scope.base,
]);

export function readBaseIntegrations(journal, itemKey) {
  const prefix = `${itemKey}:base-integration:`;
  try {
    const records = new Map();
    for (const key of journal.keysWithPrefix(prefix)) {
      const [, sequence, name] = /^([1-9]\d*):(intent|result|unstable|resolved)$/.exec(key.slice(prefix.length)) ?? [];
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
      const { result, unstable, resolved } = row;
      if (result) {
        if (result.intent !== binding) throw new Error();
        if (result.status === 'conflicts') {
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
    return { pending, nextKey: `${prefix}${records.size + 1}` };
  } catch {
    throw new Error('Base integration write is uncertain: incomplete or competing integration records; do not replay.');
  }
}

export async function assertLiveIntegration({ io, scope, intent, live, signal }) {
  if (!ownsPr(scope, live) || live.state !== 'open' || live.number !== intent.pr ||
      live.nodeId !== intent.nodeId || live.headSha !== intent.prHead) {
    throw new Error('Unattributable checkout: the original published PR or its exact head changed.');
  }
  if (live.baseSha !== intent.baseSha || await io.readRemoteRef(scope.base, signal) !== intent.baseSha) {
    throw new Error('Unattributable checkout: the live target no longer matches the owned base integration.');
  }
}

export async function assertIntegrationWitness({ effect, io, scope, signal }) {
  const { intent, result } = effect;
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
  if (state.hash !== result.witness) {
    throw new Error('Unattributable checkout: index, merge state or worktree content differs from the original conflict witness.');
  }
  return state.conflictFiles;
}

export async function verifyOwnedIntegration({ effect, journal, item, predecessor, session,
  io, scope, live, expected, after, signal }) {
  const { intent, result } = effect;
  if (result?.status !== 'conflicts') {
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
  if (detail?.runId !== intent.runId || detail.liveAgentCount !== 0 || !['completed', 'cancelled'].includes(detail.status)) {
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
  await assertLiveIntegration({ io, scope, intent, live, signal });
  return assertIntegrationWitness({ effect, io, scope, signal });
}
