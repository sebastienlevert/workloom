import { setTimeout as delay } from 'node:timers/promises';
import { digest, journalRecordFits } from '../journal.mjs';
import { githubHost, githubRoot } from '../../../../skills/setup-repo/scripts/github-target.mjs';
import { issueSelector, normalizeFactoryStart } from '../../../../skills/factory/scripts/intake.mjs';
import { checkoutFingerprint, ownsPr } from './decision.mjs';
import { deliveryLedger, matchesReviewPatch, outstandingDelivery, readItemEvidence, retainedReviewChain,
  verifiedTestExecution } from './evidence.mjs';
import { RecoveryHold, resumeNativeAttempt, resumeReceipt, verifyRecoveryEffects } from './recovery.mjs';
import { interruptedBuildKey, needsSourceRecovery, ownerSourceAdoptionKey, pendingTestExecution, sourceCheckpointKey,
  validOwnerSourceOutcome } from './source-recovery.mjs';
import { conflictObservationHold, integrationRefreshHold, integrationRefreshLimit, integrationScope, readBaseIntegrations,
  settleObservedConflict, verifyOwnedIntegration } from './base-integration.mjs';
import { DependencyReadError, publicationReadExhausted } from './reality.mjs';
import { finalCandidateVerdictHold } from './candidate-review.mjs';
import { focusedControllerKey, focusedRepairHold, focusedRepairKey } from './corrections.mjs';
import { correctionAdmission } from '../../../../skills/factory/scripts/correction-admission.mjs';
import { correctedInspectionKey, inspectionBinding, inspectionHold, inspectionKey, inspectionPages, inspectionProtocolKey,
  inspectionSelection, repairableReviewSubset, retainedInspectionResponse, settledInspectionRecovery } from './correction-inspection.mjs';
import { resetBatchFence, resetBatchRetired, resetRunRetired } from './reset-fence.mjs';

export class BatchHold extends Error {}
const requireEvidence = (ok, reason) => { if (!ok) throw new BatchHold(reason); };
const idPattern = /^[a-f0-9]{64}$/;
const sha = /^[a-f0-9]{40}$/;
export const settledRecoveryKind = (blocker) =>
  blocker?.startsWith(finalCandidateVerdictHold) ? 'review' : blocker === integrationRefreshHold ? 'base' :
    blocker === focusedRepairHold ? 'focused-repair' :
    blocker === conflictObservationHold ? 'conflict' : inspectionHold.test(blocker ?? '') ? 'inspection' :
      blocker === `Could not verify authorized inputs before publication: ${publicationReadExhausted}` ||
      blocker === 'Could not verify authorized inputs before publication: Command timed out after 60000ms: gh' ? 'publication-read' : null;
const automaticRecoveryKey = (item, kind) =>
  `${item}:automatic-${kind === 'review' ? 'final-review' : kind === 'base' ? 'base-refresh' : kind}-recovery:v1`;

export function settledInterruptedBuild(journal, record, evidence, write) {
  if (!record?.repairItem || write.ordinal !== 0 || write.protocol !== 1 || write.prHead !== null ||
      write.label !== 'v2:build:batch-0:implement' || write.authored !== false) return false;
  const { key } = record.repairItem;
  const witness = journal.read(`${key}:${interruptedBuildKey}`);
  const partial = evidence.outcomes.get(0);
  const next = evidence.writes[1];
  if (partial?.status !== 'partial' || partial.authored !== false || witness?.version !== 1 ||
      witness.status !== 'partial' || witness.interruptedBuild !== true || witness.write !== digest(write) ||
      witness.scope !== digest(record.scope) || witness.authority !== digest(record.admission.request) ||
      witness.acceptance !== journal.read(`${key}:acceptance`)?.hash ||
      witness.snapshot?.identity !== write.identity || witness.snapshot.checkout !== partial.checkout ||
      partial.headSha !== write.headSha || partial.headTree !== write.headTree || partial.baseTree !== write.baseTree ||
      witness.snapshot.headSha !== partial.headSha || witness.snapshot.headTree !== partial.headTree ||
      witness.snapshot.baseTree !== partial.baseTree ||
      resumeReceipt(journal, { runId: write.runId, attempt: witness.attempt })?.status !== 'resumed' ||
      digest(journal.read(`${key}:source-intent:v1:0:${witness.write}`) ?? null) !== witness.write ||
      next?.ordinal !== 1 || next.label !== 'v2:address:batch-1:resume-source' || next.protocol !== 1 ||
      next.runId !== write.runId || next.prHead !== null || next.authored !== false || next.integration ||
      next.checkout !== partial.checkout || next.identity !== write.identity || next.headSha !== partial.headSha ||
      next.headTree !== partial.headTree || next.baseTree !== partial.baseTree || next.baseSha !== write.baseSha ||
      next.planRevision !== write.planRevision || !next.planRevision) return false;
  const binding = digest(next);
  const outcome = evidence.outcomes.get(1);
  const checkpoint = journal.read(`${key}:${sourceCheckpointKey(1)}`);
  return outcome?.status === 'done' && outcome.authored === true && outcome.headSha !== next.headSha &&
    digest(journal.read(`${key}:source-intent:v1:1:${binding}`) ?? null) === binding &&
    checkpoint?.version === 1 && checkpoint.status === 'done' && checkpoint.write === binding &&
    Boolean(checkpoint.worker?.agentId || checkpoint.worker?.toolCallId) &&
    checkpoint.snapshot?.identity === next.identity && checkpoint.snapshot.checkout === outcome.checkout &&
    checkpoint.snapshot.headSha === outcome.headSha && checkpoint.snapshot.headTree === outcome.headTree &&
    checkpoint.snapshot.baseTree === next.baseTree && checkpoint.snapshot.baseTree === outcome.baseTree;
}

export const issueIdentity = ({ host, repository, issue }) => `${githubHost(host)}/${repository.toLowerCase()}#${issue}`;
const label = ({ host, repository, issue }) => `${githubRoot({ host, repository })}/issues/${issue}`;
const batchKey = (id) => `v2:batch:${id}`;
const memberKey = (target) => `v2:batch-member:${digest(issueIdentity(target))}`;
function memberReservation(journal, target) {
  let key = memberKey(target);
  const seen = new Set();
  for (let entry; (entry = journal.read(key));) {
    const { batchId } = entry;
    requireEvidence(idPattern.test(batchId) && !seen.has(batchId) && seen.size < 100,
      'Factory batch ownership history is ambiguous.');
    if (!resetBatchRetired(journal, batchId)) return { key, batchId };
    seen.add(batchId);
    key = `${memberKey(target)}:after:${batchId}`;
  }
  return { key };
}
export const batchForMember = (journal, target) => target?.repository && Number.isSafeInteger(target.issue)
  ? memberReservation(journal, target).batchId : undefined;

export { issueSelector };

export function parseBatchInvocation(input, target) {
  requireEvidence(target?.host && target?.repository, 'Factory batch has no unambiguous checkout repository.');
  let request;
  try { request = normalizeFactoryStart(input, target); } catch (error) { throw new BatchHold(error.message); }
  requireEvidence(request.batch && request.selection === 'explicit', 'Use the single-issue Factory v2 route for one issue selector.');
  requireEvidence(request.target.host === target.host && request.target.repository === target.repository,
    'Factory batch repository does not match its verified checkout.');
  requireEvidence(request.issues.length <= 16, 'Factory batch exceeds 16 distinct issues.');
  requireEvidence(['auto', 'native-v2'].includes(request.route) && request.endpoint === 'merge' &&
    request.mode === 'sequential' && !request.reviewLensConcurrency && !request.dryRun,
  'Factory v2 batch admission requires a sequential merge request; dry runs, other routes and --parallel are not supported here.');
  return request.issues;
}

export function declaredPrerequisites(body, target) {
  const result = [];
  let fence;
  for (const line of body.replace(/<!--[\s\S]*?(?:-->|$)|<(pre|code|blockquote)\b[^>]*>[\s\S]*?<\/\1>/gi, '').split(/\r?\n/)) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker?.[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = undefined;
      continue;
    }
    if (marker) { fence = marker[1]; continue; }
    const declaration = /^ {0,3}(?:[-*+] |\d+[.)] )?depends on\b\s*:?\s*(.*)$/i.exec(line);
    if (!declaration) continue;
    const text = declaration[1].trim();
    const match = /^(?:\[([^\]]+)\]\((https:\/\/[^()\s]+)\)|<(https:\/\/[^<>\s]+)>|(\S+?))(?=$|[.,;:!?](?:\s|$)|\s+(?:for|because|to)\s)/i.exec(text);
    const token = match?.[2] ?? match?.[3] ?? match?.[4];
    const ref = token && issueSelector(token, target);
    const linkedLabel = match?.[1] && issueSelector(match[1], target);
    const nextToken = match && /^[,;]\s*(\S+)/.exec(text.slice(match[0].length))?.[1];
    requireEvidence(ref && (!linkedLabel || issueIdentity(linkedLabel) === issueIdentity(ref)) &&
      !(nextToken && /^(?:[[<]|https:\/\/|[\w./-]*#\d|\d)/i.test(nextToken)),
      `Issue #${target.issue} has an unresolved or inconsistent Depends on declaration.`);
    result.push(ref);
  }
  return result;
}

export function stableDependencyOrder(input, edges) {
  const remaining = new Set(input), order = [];
  while (remaining.size) {
    const next = input.find((issue) => remaining.has(issue) && !(edges.get(issue) ?? []).some((dep) => remaining.has(dep)));
    if (next === undefined) break;
    order.push(next);
    remaining.delete(next);
  }
  const reaches = (node, destination, seen) => {
    if (node === destination) return true;
    if (seen.has(node) || !remaining.has(node)) return false;
    seen.add(node);
    return (edges.get(node) ?? []).some((dep) => reaches(dep, destination, seen));
  };
  return { order, cycle: [...remaining].filter((node) =>
    (edges.get(node) ?? []).some((dep) => reaches(dep, node, new Set()))) };
}

async function receipt(io, target, signal) {
  const issue = await io.readBatchIssue(target.issue, signal);
  requireEvidence(issue?.number === target.issue && issue.url?.toLowerCase() === label(target) &&
    ['open', 'closed'].includes(issue.state) && typeof issue.body === 'string', `Could not verify issue ${label(target)}.`);
  return issue;
}

async function readEdges(io, target, issue, signal) {
  const blockedBy = await io.readBatchPrerequisites(target.issue, signal);
  requireEvidence(Array.isArray(blockedBy) && blockedBy.length <= 100, `GitHub blocked-by evidence is incomplete for #${target.issue}.`);
  const declared = declaredPrerequisites(issue.body, target);
  requireEvidence(declared.length <= 100, `Too many explicit prerequisites for #${target.issue}.`);
  const refs = new Map();
  for (const [source, list] of [['github-blocked-by', blockedBy], ['issue-body', declared]]) {
    for (const target of list) {
      const canonical = issueSelector(label(target), target);
      requireEvidence(canonical && issueIdentity(canonical) === issueIdentity(target), 'Unverified prerequisite identity.');
      const key = issueIdentity(canonical);
      const prior = refs.get(key);
      if (prior) { if (!prior.sources.includes(source)) prior.sources.push(source); }
      else refs.set(key, { target: canonical, sources: [source] });
    }
  }
  const current = await receipt(io, target, signal);
  requireEvidence(current.body === issue.body && current.updatedAt === issue.updatedAt && current.state === issue.state,
    `Issue #${target.issue} changed while reading its prerequisites.`);
  return [...refs.values()];
}

async function observed(reason, read, signal) {
  try { return await read(); } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof BatchHold) throw error;
    if (error instanceof DependencyReadError) {
      throw new BatchHold(`${reason.replace(/\.$/, '')}: ${error.message}.`);
    }
    throw new BatchHold(reason);
  }
}

export async function readBatchGraph(batch, completed, realityFactory, signal, completedDeliveries = {}) {
  const nodes = new Map(), deliveries = new Map();
  const io = realityFactory(batch);
  for (const target of batch.issues) {
    const issue = await observed(`Issue evidence is unavailable for #${target.issue}.`, () => receipt(io, target, signal), signal);
    const refs = await observed(`GitHub blocked-by evidence is unavailable for #${target.issue}.`,
      () => readEdges(io, target, issue, signal), signal);
    nodes.set(issueIdentity(target), { issue: target.issue, body: digest(issue.body),
      revision: issue.updatedAt ?? null, state: issue.state, refs });
  }
  async function delivery(target, state) {
    const key = issueIdentity(target);
    if (deliveries.has(key)) return deliveries.get(key);
    const other = realityFactory(target);
    const sameRepo = target.repository === batch.repository && target.host === batch.host;
    const base = sameRepo ? batch.base : undefined;
    const current = state ?? (await observed(`Could not verify prerequisite ${label(target)}.`,
      () => receipt(other, target, signal), signal)).state;
    const result = current === 'closed' ? await observed(`Delivery evidence is unavailable for ${label(target)}.`,
      () => other.readHistoricalBatchDelivery({ issue: target.issue, base,
        exact: sameRepo ? completedDeliveries[target.issue] : undefined, signal }), signal) : null;
    deliveries.set(key, result);
    return result;
  }
  const edges = new Map(), holds = {}, delivered = {};
  const members = batch.issues.map((ref) => ref.issue);
  for (const target of batch.issues) {
    const node = nodes.get(issueIdentity(target));
    if (node.state === 'closed') delivered[target.issue] = await delivery(target, node.state);
    if (completed.includes(target.issue)) requireEvidence(delivered[target.issue],
      `Previously completed issue #${target.issue} is no longer verifiably delivered.`);
    else if (node.state === 'closed' && !delivered[target.issue]) holds[target.issue] =
      `Issue #${target.issue} is closed without a verified merge to ${batch.base}.`;
  }
  for (const target of batch.issues) {
    const node = nodes.get(issueIdentity(target));
    const deps = [];
    for (const { target: dep } of node.refs) {
      const selected = nodes.has(issueIdentity(dep));
      if (selected && (dep.issue === target.issue || !delivered[dep.issue])) {
        deps.push(dep.issue);
        if (delivered[target.issue] && !delivered[dep.issue]) holds[target.issue] ??=
          `Delivered issue #${target.issue} has an unsatisfied selected prerequisite #${dep.issue}.`;
      } else if (!selected && !await delivery(dep)) {
        holds[target.issue] ??= `Issue #${target.issue} requires ${label(dep)}; no verified prerequisite merge.`;
      }
    }
    edges.set(target.issue, deps);
  }
  const { order, cycle } = stableDependencyOrder(members, edges);
  requireEvidence(!cycle.length, `Factory dependency cycle involves ${cycle.map((issue) => `#${issue}`).join(', ')}.`);
  for (const issue of completed) requireEvidence(!holds[issue], holds[issue]);
  return { order: order.filter((issue) => !completed.includes(issue)), holds, delivered,
    nodes: [...nodes.values()], deliveries: [...deliveries] };
}

const forceKey = (id, active) => `${batchKey(id)}:slot:${active.slot}:force:${digest(active)}`;

export function pendingBatchForce(journal, batch, active) {
  if (!active?.scope) return false;
  const next = journal.read(forceKey(batch.id, active));
  return [active.replacement?.operationKey, next?.operationKey].some((key) => key && !journal.read(`${key}:done`));
}

export function reserveBatchForce(journal, { batch, position }, operationKey) {
  const { active } = position;
  if (active.replacement?.operationKey === operationKey) return;
  requireEvidence((active.replacement?.generation ?? 0) < 99, 'Factory batch replacement history reached its bound.');
  const key = forceKey(batch.id, active);
  requireEvidence(journal.claim(key, { operationKey }) || journal.read(key)?.operationKey === operationKey,
    'A competing force replacement owns the slot.');
}

function slotReservation(journal, id, slot) {
  const key = batchKey(id);
  let reservation = journal.read(`${key}:slot:${slot}`);
  const prefix = `${key}:slot:${slot}:replacement:`;
  for (let generation = 1; generation <= 100; generation++) {
    const row = journal.read(`${prefix}${generation}`);
    if (row === undefined) return reservation;
    const operation = row && journal.read(row.operationKey);
    requireEvidence(reservation?.scope && row?.from === digest(reservation) && operation?.batch?.id === id &&
      journal.read(forceKey(id, reservation))?.operationKey === row.operationKey &&
      operation.batch.slot === slot && operation.batch.reservation === row.from && row.policyPin === reservation.policyPin,
    'Factory batch replacement evidence does not match its slot and original reservation.');
    requireEvidence(row.scope?.issue === reservation.issue &&
      row.scope.host === reservation.scope.host && row.scope.repository === reservation.scope.repository &&
      row.scope.base === reservation.scope.base && row.scope.endpoint === reservation.scope.endpoint &&
      row.scope.actor === reservation.scope.actor && row.scope.branch !== reservation.scope.branch &&
      row.scope.worktree !== reservation.scope.worktree,
    'Factory batch replacement scope does not match its original target or fresh destination.');
    requireEvidence(row.operationKey.endsWith(`:${row.scope.authorityRef}`) &&
      operation.authority?.id && operation.endpoint === row.scope.endpoint,
    'Factory batch replacement lacks matching authority.');
    requireEvidence(operation.previous?.owners?.length && operation.previous.owners.every(({ runId }) =>
      resetRunRetired(journal, runId)?.restart === row.scope.authorityRef),
    'Factory batch replacement lacks verified retirement of its original owners.');
    reservation = { ...reservation, scope: row.scope, policyPin: row.policyPin,
      replacement: { generation, operationKey: row.operationKey, authority: operation.authority } };
  }
  throw new BatchHold('Factory batch replacement history exceeds its bounded recovery scan.');
}

export function readBatchPosition(journal, batch) {
  const completed = [];
  const deliveries = {};
  const removed = [];
  let order = batch.order;
  const key = batchKey(batch.id);
  for (let slot = 0; slot < batch.issues.length; slot++) {
    const reservation = slotReservation(journal, batch.id, slot);
    const settled = journal.read(`${key}:settled:${slot}`);
    if (!reservation) {
      requireEvidence(!settled, 'Factory batch settlement has no reservation.');
      return { slot, completed, deliveries, removed, order: order.filter((issue) => !completed.includes(issue) && !removed.includes(issue)) };
    }
    requireEvidence(reservation.slot === slot && reservation.order[0] === reservation.issue &&
      batch.issues.some(({ issue }) => issue === reservation.issue) && !completed.includes(reservation.issue),
    'Factory batch cursor does not match its selected issues.');
    order = reservation.order;
    const release = journal.read(`${key}:release:${reservation.issue}`);
    if (release) {
      requireEvidence(!settled && release.slot === slot && release.reservation === digest(reservation),
        'Batch release does not match its settled member.');
      removed.push(reservation.issue);
      continue;
    }
    if (!settled) return { slot, completed, deliveries, removed, order, active: reservation };
    requireEvidence(settled.reservation === digest(reservation), 'Factory batch settlement differs from its reservation.');
    completed.push(reservation.issue);
    deliveries[reservation.issue] = settled.delivery;
  }
  return { slot: batch.issues.length, completed, deliveries, order: [], removed };
}

function releasedMember(journal, batch, issue) {
  const key = batchKey(batch.id);
  const release = journal.read(`${key}:release:${issue}`);
  if (!release) return;
  const reservation = slotReservation(journal, batch.id, release.slot);
  requireEvidence(reservation?.issue === issue && reservation.scope && release.reservation === digest(reservation) &&
    !journal.read(`${key}:settled:${release.slot}`), 'Released member no longer matches its original reservation.');
  return { reservation, digest: digest(release) };
}

export function verifyBatchMember(journal, scope, request, released, policyPin) {
  requireEvidence(!resetBatchFence(journal, request.batchId), 'Factory reset fenced this batch; it cannot dispatch or continue.');
  const batch = journal.read(batchKey(request.batchId));
  requireEvidence(batch?.version === 1 && batch.id === request.batchId && digest(batch.request) === digest(request) &&
    batchForMember(journal, scope) === batch.id, 'Original Factory batch membership or authority changed.');
  const active = readBatchPosition(journal, batch).active;
  if (released) {
    const record = releasedMember(journal, batch, scope.issue);
    requireEvidence(record?.digest === released && digest(record.reservation.scope) === digest(scope) &&
      (policyPin === undefined || record.reservation.policyPin === policyPin),
      'This attempt does not own the released Factory member.');
    return batch;
  }
  requireEvidence(active?.issue === scope.issue && digest(active.scope) === digest(scope) &&
    (policyPin === undefined || active.policyPin === policyPin),
    'This issue, attempt scope or destination does not own the active Factory batch slot.');
  return batch;
}

export function batchForceMember(journal, target, sessionId) {
  const id = batchForMember(journal, target);
  if (!id) return null;
  const batch = journal.read(batchKey(id));
  requireEvidence(batch?.version === 1 && batch.id === id && batch.request?.batchId === id &&
      batch.request.sessionId === sessionId && digest([sessionId, batch.request.id]) === id && !resetBatchFence(journal, id),
    'The exact native batch is not available in this owning session.');
  const position = readBatchPosition(journal, batch);
  requireEvidence(position.active?.scope && position.active.issue === target.issue,
      'Force can replace only the current undelivered member, not a completed, released or pending slot.');
  return { batch, position };
}

export function replaceBatchSlot(journal, { batch, position }, scope, operationKey) {
  const { active, slot } = position;
  if (active.replacement?.operationKey === operationKey) {
      requireEvidence(digest(active.scope) === digest(scope), 'Replacement scope differs from the retained slot.');
      return;
  }
  const generation = (active.replacement?.generation ?? 0) + 1;
  requireEvidence(generation < 100, 'Factory batch replacement history reached its bound.');
  const row = { from: digest(active), scope, operationKey, policyPin: active.policyPin };
  const key = `${batchKey(batch.id)}:slot:${slot}:replacement:${generation}`;
  requireEvidence(journal.claim(key, row) || digest(journal.read(key)) === digest(row),
      'A competing replacement owns the current batch slot.');
}

export function batchReplacementAuthority(journal, batch, scope, released) {
  const member = released ? releasedMember(journal, batch, scope.issue)?.reservation : readBatchPosition(journal, batch).active;
  if (!member?.replacement) return;
  requireEvidence(digest(member.scope) === digest(scope), 'The replacement no longer owns this batch slot.');
  return member.replacement.authority;
}

export async function checkBatchPrerequisites(batch, scope, completed, realityFactory, signal) {
  const io = realityFactory(batch);
  const target = { host: batch.host, repository: batch.repository, issue: scope.issue };
  const current = await observed(`Issue evidence is unavailable for #${scope.issue}.`,
    () => receipt(io, target, signal), signal);
  const refs = await observed(`GitHub blocked-by evidence is unavailable for #${scope.issue}.`,
    () => readEdges(io, target, current, signal), signal);
  for (const { target: dep } of refs) {
    const sameRepo = dep.host === batch.host && dep.repository === batch.repository;
    requireEvidence(!sameRepo || dep.issue !== scope.issue, `Dependency cycle involves #${scope.issue}.`);
    const other = realityFactory(dep);
    const delivery = await observed(`Could not verify prerequisite ${label(dep)}.`, () =>
      other.readHistoricalBatchDelivery({ issue: dep.issue, base: sameRepo ? batch.base : undefined, signal }), signal);
    requireEvidence(delivery, `Issue #${scope.issue} requires ${label(dep)}; no verified prerequisite merge.`);
    if (sameRepo && !completed.includes(dep.issue) && batch.issues.some(({ issue }) => issue === dep.issue)) {
      // A dependency may have been added mid-run. A historical merge satisfies it without admitting more work.
      requireEvidence(delivery.base === batch.base, `New prerequisite #${dep.issue} was not delivered to the bound target.`);
    }
  }
}

async function settledDelivery({ journal, batch, active, record, native, io, signal }) {
  if (!['completed', 'cancelled', 'error', 'halted', 'paused'].includes(native.status) ||
      native.liveAgentCount !== 0 || !Number.isSafeInteger(native.attempt)) return;
  const rows = deliveryLedger(journal, active.scope).read();
  requireEvidence(!outstandingDelivery(rows), `Issue #${active.issue} has a native effect without verified attribution; do not replay.`);
  const attempts = record.attempts ?? [record];
  const owned = rows.filter(({ intent }) => intent.authority === batch.request.id &&
    attempts.some(({ runId, attempt }) => runId === intent.runId && attempt === intent.attempt) &&
    Number.isSafeInteger(intent.nativeAttempt) && intent.nativeAttempt >= 1 &&
    (intent.runId !== record.runId || intent.nativeAttempt <= native.attempt) && intent.ownerId === batch.actor.id);
  requireEvidence(rows.length === owned.length, `Issue #${active.issue} has foreign or mismatched native delivery evidence.`);
  const submitted = owned.filter(({ intent, settlement, outcome }) => ['merge', 'enqueue'].includes(intent.operation) &&
    !(intent.operation === 'enqueue' && settlement?.status === 'ejected' && settlement.intent === digest(intent) &&
      settlement.entryId === outcome?.entry?.id));
  requireEvidence(submitted.length <= 1, `Issue #${active.issue} has conflicting delivery effects.`);
  if (!submitted.length) return;
  const { intent, outcome, settlement } = submitted[0];
  const live = await io.readPr(intent.pr, signal);
  requireEvidence(live?.number === intent.pr && live.nodeId === intent.nodeId && live.headSha === intent.headSha &&
    live.baseRef === active.scope.base && live.headRef === active.scope.branch &&
    live.baseRepoFullName?.toLowerCase() === batch.repository &&
    live.headRepoFullName?.toLowerCase() === batch.repository, `PR #${intent.pr} no longer matches the owned delivery.`);
  const intentState = await io.readDeliveryIntent({ pr: intent.pr, nodeId: intent.nodeId, headSha: intent.headSha,
    baseSha: live.baseSha, signal });
  requireEvidence(!intentState.autoMerge, `PR #${intent.pr} has external auto-merge intent.`);
  if (intent.operation === 'enqueue' && intentState.entry && intentState.entry.id === outcome.entry?.id) {
    requireEvidence(intentState.entry.nodeId === intent.nodeId && intentState.entry.headSha === intent.headSha &&
      intentState.entry.baseSha === intent.baseSha && intentState.entry.actor === batch.actor.login,
    `Owned queue candidate changed for PR #${intent.pr}.`);
    return;
  }
  requireEvidence(!intentState.entry, `PR #${intent.pr} has an unsettled queue effect.`);
  if (intent.operation === 'enqueue' && !settlement) {
    requireEvidence(live.state === 'merged' && await io.verifyQueueOutcome?.({
      intent, entry: outcome.entry, live, signal,
    }) === 'merged', `Queue outcome for PR #${intent.pr} is not verifiably attributable.`);
  }
  const commit = intent.operation === 'merge' ? outcome.mergeCommitSha : settlement?.mergeCommitSha ?? live.mergeCommitSha;
  requireEvidence((intent.operation === 'merge' ? outcome.status === 'merged' :
    !settlement || settlement.status === 'merged' && settlement.intent === digest(intent) &&
    settlement.entryId === outcome.entry?.id) && sha.test(commit ?? '') &&
    live.state === 'merged' && !live.isDraft && live.mergeCommitSha === commit,
  `PR #${intent.pr} has not verified the attributable merge result.`);
  const delivery = await io.readHistoricalBatchDelivery({ issue: active.issue, base: active.scope.base,
    exact: { pr: intent.pr, nodeId: intent.nodeId, headSha: intent.headSha, mergeCommitSha: commit }, signal });
  requireEvidence(delivery, `PR #${intent.pr} is merged, but target delivery and linked issue #${active.issue} closure are not both verified.`);
  // A resumable native attempt must settle before its successor can be admitted.
  if (!['completed', 'cancelled'].includes(native.status)) return;
  if (intent.operation === 'enqueue' && !settlement) deliveryLedger(journal, active.scope).settleQueue(intent,
    { status: 'merged', entryId: outcome.entry.id, mergeCommitSha: commit });
  return { ...delivery, runId: native.runId, attempt: native.attempt };
}

export function createBatchController({ session, journal, realityFactory, prepare, observe, observeMember = async () => {}, confirm, checkMode,
  readAdmission, bindScope, startItem, foreignOwner, checkFreshAdmission, workflowName, observationSignal, recoverAuthority,
  sleep = (ms, signal) => delay(ms, undefined, { signal, ref: false }) }) {
  const observers = new Map();
  const blocking = new Map(), transitions = new Map();
  const checkActor = async (batch, signal) => {
    const actor = await realityFactory(batch).readBatchActor({ signal });
    requireEvidence(actor?.writeAccess === true && actor.id === batch.actor.id && actor.login === batch.actor.login &&
      actor.role === batch.actor.role, 'GitHub actor or repository access changed from the original Factory batch.');
  };
  const ensureAuthority = async (batch, signal, action, issue) => {
    if (action !== 'release') {
      try { await observe({ batch, original: batch.request }); return; }
      catch (error) {
        if (!action || !recoverAuthority || error.message !== 'Original Factory batch confirmation is no longer verifiable.') throw error;
      }
    }
    requireEvidence(recoverAuthority, 'This host does not support exact batch recovery confirmation.');
    await checkActor(batch, signal);
    await recoverAuthority({ batch, signal, action, issue });
    await checkActor(batch, signal);
    if (action !== 'release') await observe({ batch, original: batch.request });
  };
  const readNative = async (active, record) => {
    requireEvidence(record, `Issue #${active.issue} has no verified native admission receipt; do not start it again.`);
    const detail = await session.workflow.getRunDetail(record.runId);
    const run = await session.workflow.getRun(record.runId);
    requireEvidence(run?.runId === record.runId && detail?.runId === record.runId &&
      Number.isSafeInteger(detail.liveAgentCount) && detail.liveAgentCount >= 0 &&
      Number.isSafeInteger(run.attempt) && (!run.workflowName || run.workflowName === workflowName),
    `Exact native run detail is unavailable for #${active.issue}.`);
    if (detail.status !== run.status || detail.attempt !== undefined && detail.attempt !== run.attempt) return null;
    return { ...run, agents: detail.agents, liveAgentCount: detail.liveAgentCount, canResume: detail.canResume ?? run.canResume,
      revision: detail.revision ?? run.revision, failure: run.failure ?? detail.terminal?.failure,
      failureMismatch: run.failure && detail.terminal?.failure && digest(run.failure) !== digest(detail.terminal.failure) };
  };
  const terminal = (native) => native?.liveAgentCount === 0 && ['completed', 'cancelled'].includes(native.status);
  const claimTransition = (batch, active, record, kind, released) => {
    const key = `${batchKey(batch.id)}:transition:${active.slot}:${record.attempt}${released ? ':released' : ''}`;
    const value = { kind, runId: record.runId, reservation: digest(active) };
    requireEvidence(journal.claim(key, value) || digest(journal.read(key)) === digest(value),
      'A competing transition owns this attempt; reconcile it before recovery.');
  };
  const verifyEffects = async (batch, active, record, signal, { historical, recovery = false, native, reobserveConflict } = {}) => {
    const key = record.repairItem?.key;
    requireEvidence(key, 'Same-item recovery requires the original repair journal.');
    const effect = readBaseIntegrations(journal, key).pending;
    requireEvidence(!effect || recovery, 'Unresolved base integration must be reconciled before release or historical delivery.');
    requireEvidence(!reobserveConflict || effect, 'The original launched conflict effect is no longer pending.');
    const evidence = readItemEvidence(journal, key);
    const adoption = journal.read(`${key}:${ownerSourceAdoptionKey}`);
    if (recovery && native && !effect && needsSourceRecovery(evidence, adoption)) {
      const observed = await verifyRecoveryEffects({ journal, record: { ...record, scope: active.scope }, native,
        reality: realityFactory, signal });
      requireEvidence(!observed.merged && observed.checkpoint, 'No attributable source checkpoint for settled batch recovery.');
      return observed.stamp;
    }
    requireEvidence(evidence.writes.every((write) => {
      const outcome = evidence.outcomes.get(write.ordinal);
      if (outcome?.status === 'owner-adopted') return validOwnerSourceOutcome(write, outcome, adoption);
      if (recovery && outcome?.status === 'partial' && settledInterruptedBuild(journal, record, evidence, write)) return true;
      return outcome && outcome.status !== 'reconciled' &&
        (outcome.status === 'done' || outcome.checkout === write.checkout);
    }), 'A source write has an uncertain outcome; reconcile it before recovery.');
    const io = realityFactory({ ...batch, ...active.scope });
    const published = journal.read(`${key}:batch-published-pr`);
    requireEvidence(published || !journal.read(`${key}:batch-publication-intent`), 'Draft publication outcome is uncertain.');
    const live = await io.findPrByBranch(active.scope.branch, signal);
    if (live) requireEvidence(ownsPr(active.scope, live) && (live.number === published?.pr && live.nodeId === published.nodeId ||
      historical && live.number === historical.pr && live.nodeId === historical.nodeId),
    'Live PR does not match the owned candidate or a verified historical delivery.');
    else requireEvidence(!published, 'The original published PR could not be verified.');
    if (live) {
      const intent = await io.readDeliveryIntent({ pr: live.number, nodeId: live.nodeId,
        headSha: live.headSha, baseSha: live.baseSha, signal });
      requireEvidence(!intent.autoMerge && !intent.entry, 'A live PR delivery effect must settle before recovery.');
    }
    if (historical) return;
    const checkout = journal.read(`${key}:batch-created-checkout`);
    requireEvidence(!effect || checkout, 'Owned base integration has no original batch checkout receipt.');
    if (checkout) {
      requireEvidence(checkout.worktree === active.scope.worktree && checkout.branch === active.scope.branch,
        'Retained checkout does not match the original batch.');
      await io.verifyWorktree({ ...active.scope, signal });
      const last = evidence.writes.at(-1);
      const syncPrefix = `${key}:sync:${last?.ordinal ?? 'admission'}:`;
      const syncKeys = journal.keysWithPrefix(syncPrefix);
      const expected = syncKeys.length ? journal.read(`${syncPrefix}${syncKeys.length}`)
        : last ? evidence.outcomes.get(last.ordinal) : journal.read(`${key}:starting-checkout`);
      if (effect) {
        requireEvidence(!outstandingDelivery(deliveryLedger(journal, active.scope).read()),
          'Competing delivery effects block base integration recovery.');
        return verifyOwnedIntegration({ effect, journal, item: record.repairItem, predecessor: record.runId,
          session, io, scope: active.scope, live: live && await io.readPr(live.number, signal),
          expected, after: last?.ordinal ?? 'admission', signal, reobserve: reobserveConflict ? native : undefined });
      }
      const current = await io.worktreeState({ ...active.scope, includeDirtyContent: true, signal });
      requireEvidence(expected && current.branch === active.scope.branch &&
        checkoutFingerprint(current) === expected.checkout && !current.dirtyFiles.length &&
        !current.conflictFiles.length && !current.mergeHead, 'The original checkout changed; reconcile it before release or recovery.');
    } else await io.verifyBatchDestination(active.scope, signal);
  };
  async function recoverItem(batch, active, record, native, completed, signal, released, automaticKind) {
    requireEvidence(terminal(native) && (native.status === 'cancelled' ||
      ['blocked', 'pending-ci'].includes(native.result?.status) && native.result.runId === record.runId &&
      native.result.issue === active.issue && native.result.endpoint === batch.endpoint),
      `Issue #${active.issue} is not an eligible settled hold.`);
    requireEvidence(native.result?.status !== 'pending-ci' ||
      journal.read(`${record.repairItem.key}:batch-published-pr`)?.pr === native.result.pr,
    'Pending CI has no exact verified PR receipt.');
    const reobserveConflict = automaticKind === 'conflict';
    const verify = (attempt) => verifyEffects(batch, active, record, signal, { recovery: true, native: attempt, reobserveConflict });
    const checkpoint = await verify(native);
    await checkBatchPrerequisites(batch, active.scope, completed, realityFactory, signal);
    const currentBase = await realityFactory(batch).readRemoteRef(batch.base, signal);
    const policy = await realityFactory(batch).readBatchPolicy({ base: batch.base, baseSha: currentBase }, signal);
    requireEvidence(policy === active.policyPin, 'Trusted target policy changed from the original batch admission.');
    const hold = await checkMode();
    requireEvidence(!hold, hold?.reason);
    requireEvidence(!resetBatchFence(journal, batch.id), 'Factory reset fenced this recovery.');
    await ensureAuthority(batch, signal);
    await observeMember(batch, active);
    const current = await readNative(active, record);
    requireEvidence(terminal(current) && current.attempt === native.attempt && current.revision === native.revision,
      'The native attempt changed while verifying recovery.');
    if (checkpoint && !reobserveConflict) requireEvidence(digest(checkpoint) === digest(await verify(current) ?? null),
      'The source checkpoint changed while verifying recovery.');
    if (automaticKind) {
      const item = record.repairItem.key;
      const result = current.result;
      const evidence = readItemEvidence(journal, item);
      const panel = evidence.panels.at(-1);
      const retained = panel && evidence.candidatePanels.get(panel.sequence);
      const published = journal.read(`${item}:batch-published-pr`);
      const integrations = readBaseIntegrations(journal, item);
      requireEvidence(settledRecoveryKind(result?.blocker) === automaticKind && published?.pr === result.pr && published.nodeId &&
        !pendingTestExecution(journal, record.repairItem) && Boolean(integrations.pending) === reobserveConflict &&
        !outstandingDelivery(deliveryLedger(journal, active.scope).read()),
      'The settled hold has competing effects or does not identify the owned candidate.');
      let witness;
      let claimKind = automaticKind;
      if (automaticKind === 'review') {
        requireEvidence(panel?.pr === result.pr && panel.headSha === result.headSha && panel.baseSha === result.baseSha &&
          retained && !retained.corrupt && !retained.coverage && !evidence.reviews.some(({ sequence }) => sequence === panel.sequence),
        'The settled held review is not bound to an incomplete owned candidate.');
        witness = { panel: digest(panel) };
      } else if (automaticKind === 'base') {
        const rows = integrations.records.filter(({ intent }) => intent.runId === record.runId);
        requireEvidence(rows.length === integrationRefreshLimit && integrations.last?.intent.runId === record.runId &&
          integrations.last.intent.baseSha === result.baseSha && rows.every(({ intent, launched, result: outcome }) =>
            !launched && intent.launchProtocol === 1 && outcome?.status === 'not-started' &&
            intent.attempt === record.repairItem.attempt && intent.admission === record.repairItem.admission &&
            intent.scope === integrationScope(active.scope) && intent.pr === result.pr && intent.nodeId === published.nodeId &&
            intent.prHead === result.headSha && intent.headSha === result.headSha),
        'The held base refresh lacks exact settled pre-launch integration evidence.');
        witness = { integrations: digest(rows.map(({ intent, result }) => [intent, result])) };
      } else if (automaticKind === 'inspection') {
        const review = panel && evidence.candidateReviews.get(panel.sequence);
        const candidate = review?.round?.candidate;
        const read = (key) => journal.read(`${item}:${key}`);
        const chain = panel && retainedReviewChain(panel, read, evidence.panels, evidence);
        const dispatches = result.correctionDispatches;
        const attempts = evidence.writes.filter(({ correction }) => correction).map(({ ordinal, correction }) =>
          ({ ...correction, status: evidence.outcomes.get(ordinal)?.status ?? 'unknown' }));
        const gate = review && correctionAdmission(review.outstanding, attempts, { candidate });
        const mixed = result.repairs?.remaining > 0 &&
          ['source', 'receipt', 'external', 'verification', 'issue', 'reconciliation'].every((name) => dispatches?.[name] === 0) &&
          review?.round.lenses.every(({ verdict }) => !['conflict', 'blocked'].includes(verdict)) &&
          repairableReviewSubset(gate, attempts, candidate);
        const selection = mixed ? { ids: gate.missing.map(({ id }) => id),
          source: mixed.repair.groups.flatMap(({ findings }) => findings.map(({ id }) => id)) }
          : gate?.action === 'inspect' && inspectionSelection({ findings: gate.missing, candidate, panel, evidence, read });
        const ids = selection?.ids;
        const held = result.heldCorrections;
        const key = ids && inspectionKey(candidate);
        const binding = ids && inspectionBinding(candidate, panel, review.publication, selection);
        const attempt = key && read(key);
        const onlyInspection = (counts) =>
          ['source', 'receipt', 'external', 'issue', 'reconciliation'].every((name) => counts?.[name] === 0);
        const legacyIntent = attempt && !mixed && result.repairs?.remaining > 0 && onlyInspection(dispatches) &&
          !read(inspectionProtocolKey(key)) && !read(`${key}:verified`) && !read(correctedInspectionKey(key)) &&
          digest(attempt) === digest(binding);
        const pages = legacyIntent ? inspectionPages(key, binding, ids, selection.pageSize) : [];
        const failedPage = pages.findIndex((page) => !retainedInspectionResponse(read, page.key, page.binding, page.ids));
        const coversLegacyAttempt = failedPage !== -1 && pages.every((page, index) =>
          !read(`${page.key}:response`) && !read(`${page.key}:retry`) && !read(`${page.key}:retry:response`) &&
          !read(`${page.key}:retry:verified`) && (index < failedPage ||
            (index === failedPage ? digest(read(page.key) ?? null) === digest(page.binding) && !read(`${page.key}:verified`)
              : !read(page.key) && !read(`${page.key}:verified`))));
        const sameHold = (prior) => prior?.status === 'blocked' && prior.issue === result.issue && prior.endpoint === result.endpoint &&
          ['pr', 'headSha', 'baseSha', 'reviewUrl', 'blocker'].every((field) => prior[field] === result[field]) &&
          digest(prior.repairs ?? null) === digest(result.repairs ?? null) && onlyInspection(prior.correctionDispatches) &&
          prior.heldCorrections?.disposition === 'inspect' &&
          digest(prior.heldCorrections.findings ?? null) === digest(held?.findings ?? null);
        const provesLegacyRejection = (prior) => {
          const count = prior.correctionDispatches.verification;
          const failure = prior.heldCorrections?.inspectionFailure;
          if (!Number.isSafeInteger(count) || count <= 0 || count > failedPage + 1 ||
              !failure || (failure.page ?? 1) !== failedPage + 1) return false;
          return failure.reason === 'incomplete finding coverage' ||
            (pages[failedPage].ids.includes(failure.id) && ['missing or duplicate finding ID',
              'invalid pinned source anchor', 'source anchor did not match pinned Git evidence'].includes(failure.reason));
        };
        let legacyOrigin;
        if (coversLegacyAttempt && dispatches.verification === 0 && held && !held.inspectionFailure) {
          for (const predecessor of (record.attempts ?? []).slice(0, -1).reverse()) {
            const previous = await readNative(active, predecessor);
            if (!terminal(previous) || previous.result?.runId !== previous.runId || !sameHold(previous.result)) break;
            if (previous.result.correctionDispatches.verification !== 0 || previous.result.heldCorrections.inspectionFailure) {
              if (provesLegacyRejection(previous.result)) legacyOrigin = previous.runId;
              break;
            }
          }
        } else if (coversLegacyAttempt && provesLegacyRejection(result)) legacyOrigin = current.runId;
        const settledAttempt = legacyOrigin || legacyIntent && !selection.pageSize && !held?.inspectionFailure && dispatches.verification === 1;
        if (mixed) claimKind = 'mixed-review-repair';
        else if (settledAttempt) claimKind = 'settled-inspection';
        else if (selection?.pageSize) claimKind = 'paged-inspection';
        else if (selection?.carried) claimKind = 'carried-inspection';
        requireEvidence(panel?.pr === result.pr && panel.headSha === result.headSha && panel.baseSha === result.baseSha &&
          retained?.coverage && !retained.corrupt && chain && !chain.some(({ panel }) => evidence.rejectedReviews.has(panel.sequence)) &&
          review?.coverage === retained.coverage && review.publication?.url === result.reviewUrl &&
          candidate?.headSha === panel.headSha && candidate.baseSha === panel.baseSha &&
          candidate.inputs === panel.inputs && candidate.patchHash === panel.patchHash &&
          ids && held?.disposition === 'inspect' && Array.isArray(held.findings) &&
          digest(gate.groups.flatMap(({ findings }) => findings.map(({ id }) => id))) === digest(held.findings.map(({ id }) => id)) &&
          result.blocker === `Correction inspect: ${ids.map((id) => `${id}: missing verified classification.`).join(' ')}` &&
          (!key || !read(inspectionProtocolKey(key))) && (!attempt || settledAttempt) &&
          !journal.read(automaticRecoveryKey(item, claimKind)),
        'The legacy inspection hold does not match a safely recoverable sealed published review.');
        const io = realityFactory({ ...batch, ...active.scope });
        if (legacyOrigin) {
          const local = await io.worktreeState({ ...active.scope, baseSha: candidate.baseSha, includeDirtyContent: true, signal });
          requireEvidence(currentBase === candidate.baseSha && local.branch === active.scope.branch && local.headSha === candidate.headSha &&
            !local.dirtyFiles.length && !local.conflictFiles.length && !local.mergeHead,
          'The exact target or clean checkout changed before settled correction inspection recovery.');
          requireEvidence(await matchesReviewPatch(io, active.scope.worktree, panel, signal),
          'The exact patch changed before settled correction inspection recovery.');
        }
        requireEvidence(await io.verifyPublication({ kind: 'review', number: result.pr, headSha: result.headSha,
          ref: review.publication, signal }), 'The original held review publication could not be verified.');
        witness = { panel: digest(panel), review: digest(review.publication), ...selection,
          ...(settledAttempt && { inspection: digest(binding) }),
          ...(legacyOrigin && { coverage: { candidate, origin: legacyOrigin } }) };
      } else if (['publication-read', 'focused-repair'].includes(automaticKind)) {
        const io = realityFactory({ ...batch, ...active.scope });
        const local = await io.worktreeState({ ...active.scope, baseSha: result.baseSha, includeDirtyContent: true, signal });
        const prefix = `${item}:test:v1:`;
        const receipts = journal.keysWithPrefix(prefix).map((key) => ({ key, receipt: journal.read(key) }))
          .filter(({ key, receipt }) => {
            const binding = receipt?.binding;
            return receipt?.status === 'passed' && receipt.runId === record.runId && receipt.attempt === record.repairItem.attempt &&
              binding && key === `${prefix}${digest(binding)}` && binding.issue === active.issue &&
              binding.worktree === active.scope.worktree && binding.branch === active.scope.branch &&
              binding.headSha === local.headSha && binding.headTree === local.headTree &&
              binding.baseSha === result.baseSha && binding.baseTree === local.baseTree &&
              verifiedTestExecution(journal, item, receipt);
          });
        requireEvidence(receipts.length === 1 && local.branch === active.scope.branch &&
          !local.dirtyFiles.length && !local.conflictFiles.length && !local.mergeHead,
        'The hold lacks exact settled Test or clean checkout evidence.');
        witness = { test: digest(receipts[0].receipt), checkout: checkoutFingerprint(local) };
        if (automaticKind === 'publication-read') {
          const publication = `${item}:candidate-publication:${digest([local.headSha, result.baseSha])}`;
          requireEvidence(!journal.read(`${publication}:intent`) && !journal.read(`${publication}:outcome`),
            'The publication read hold has a competing publication effect.');
        } else {
          const write = evidence.writes.at(-1);
          const outcome = evidence.outcomes.get(write?.ordinal);
          const repair = write?.correction;
          const focus = outcome?.focused;
          const rows = integrations.records.filter(({ intent, result: settled }) =>
            intent.runId === record.runId && intent.attempt === record.repairItem.attempt && intent.after === write?.ordinal &&
            intent.pr === result.pr && intent.nodeId === published.nodeId && intent.headSha === focus?.headSha &&
            intent.baseSha === result.baseSha && settled?.status === 'merged' && settled.headSha === result.headSha);
          const dispatches = result.correctionDispatches;
          const prefix = `${item}:focused-repair:`;
          const intents = repair && journal.keysWithPrefix(prefix).map((key) => ({ key, value: journal.read(key) }))
            .filter(({ key, value }) => value?.current?.headSha === result.headSha && value.current.baseSha === result.baseSha &&
              /^[a-f0-9]{64}$/.test(value.current.inputs ?? '') && key === `${item}:${focusedRepairKey(repair, value.current)}`);
          const intent = intents?.length === 1 && intents[0];
          requireEvidence(local.headSha === result.headSha && panel?.headSha !== result.headSha && rows.length === 1 &&
            result.repairs?.remaining > 0 && outcome?.status === 'done' && focus?.headSha === outcome.headSha &&
            repair?.checks?.length && digest([...repair.checks].sort()) === digest(focus.checks?.map(({ finding }) => finding).sort()) &&
            focus.baseSha === repair.candidate.baseSha && focus.inputs === repair.candidate.inputs &&
            dispatches?.verification === 1 && ['source', 'receipt', 'external', 'issue', 'reconciliation'].every((name) => dispatches[name] === 0) &&
            intent && !journal.read(`${intent.key}:verified`) && !journal.read(focusedControllerKey(intent.key)),
          'The focused hold is not an exact settled legacy attempt on an integrated repair.');
          witness = { ...witness, intent: intent.key.slice(item.length + 1), repair: digest(focus) };
        }
      } else {
        requireEvidence(checkpoint && integrations.pending?.key === checkpoint.key &&
          digest(integrations.pending.intent) === checkpoint.intent, 'Original launched conflict evidence changed.');
        witness = { integration: checkpoint.intent, witness: checkpoint.witness };
      }
      const io = realityFactory({ ...batch, ...active.scope });
      const live = await io.readPr(result.pr, signal);
      requireEvidence(ownsPr(active.scope, live) && live.state === 'open' && live.isDraft === true &&
        live.nodeId === published.nodeId && live.headSha === result.headSha,
      `The exact held draft changed before automatic ${automaticKind === 'review' ? 'Review' : automaticKind} recovery.`);
      const checked = await verifyRecoveryEffects({ journal, record: { ...record, scope: active.scope }, native: current,
        reality: realityFactory, signal, automatic: !reobserveConflict,
        requireSettledEffects: reobserveConflict || ['publication-read', 'focused-repair'].includes(automaticKind) ||
          claimKind === 'settled-inspection' });
      requireEvidence(!checked.merged && !checked.checkpoint && !pendingBatchForce(journal, batch, active) &&
        !resetBatchFence(journal, batch.id) && readAdmission(active.scope, batch.request)?.runId === record.runId,
      'The original batch or its effects changed before automatic recovery.');
      await observe({ batch, original: batch.request });
      await observeMember(batch, active);
      await checkActor(batch, signal);
      if (reobserveConflict) requireEvidence(digest(await verify(current) ?? null) === digest(checkpoint),
        'The exact conflict changed during read-only recovery.');
      const latest = await readNative(active, record);
      signal?.throwIfAborted();
      requireEvidence(terminal(latest) && latest.attempt === current.attempt && latest.revision === current.revision &&
        !resetBatchFence(journal, batch.id) &&
        digest(readBatchPosition(journal, batch).active) === digest(active) &&
        !pendingBatchForce(journal, batch, readBatchPosition(journal, batch).active) &&
        readAdmission(active.scope, batch.request)?.runId === record.runId,
      'The original owner changed during automatic recovery.');
      if (reobserveConflict) settleObservedConflict(journal, item, checkpoint);
      requireEvidence(journal.claim(automaticRecoveryKey(item, claimKind),
        { runId: record.runId, attempt: current.attempt, ...witness }), 'Automatic recovery of this hold was already attempted.');
    }
    claimTransition(batch, active, record, 'successor', released);
    const result = await startItem(batch, active.scope, policy, signal, { runId: record.runId, released });
    const next = readAdmission(active.scope, batch.request);
    requireEvidence(next?.runId && next.runId !== record.runId && next.runId === result?.runId,
      'The same-item successor did not return a verified native admission; inspect status without replay.');
  }
  const view = async (batch) => {
    const { slot, completed, order, active, removed = [] } = readBatchPosition(journal, batch);
    const record = active?.scope && readAdmission(active.scope, batch.request);
    const native = record && await session.workflow.getRun(record.runId).catch(() => null);
    const retainedHold = journal.keysWithPrefix(`${batchKey(batch.id)}:hold:${slot}:`).sort().at(-1);
    const hold = blocking.get(batch.id) ?? (retainedHold && journal.read(retainedHold));
    const currentOrder = active ? order : hold?.order ?? order;
    const pending = active ? currentOrder.slice(1) : currentOrder;
    const pr = (native?.runId === record?.runId ? native?.result?.pr : undefined) ??
      (record && journal.read(`${record.repairItem.key}:batch-published-pr`)?.pr) ?? (active?.scope &&
      deliveryLedger(journal, active.scope).read().find(({ intent }) => intent.runId === record?.runId)?.intent.pr);
    const resultStatus = native?.runId === record?.runId ? native?.result?.status ?? null : null;
    const recovery = native?.runId === record?.runId && native && (resumeReceipt(journal, native) ??
      journal.read(`v2:run:${native.runId}:recovery:${native.attempt}:auto-hold`));
    const reason = (pendingBatchForce(journal, batch, active) && 'The current member has an unresolved force replacement.') ||
      (hold?.reason ?? recovery?.reason ?? (resultStatus === 'blocked' ? native.result.blocker : undefined) ??
      (!active && !completed.length ? batch.holds[order[0]] : undefined) ??
      (active?.scope && !record ? 'Active reservation has no verified native start receipt; do not retry admission.' :
        record && !native ? 'Exact native run is unavailable.' : undefined));
    return { engine: 'v2', endpoint: 'merge', batchId: batch.id, originalOrder: batch.order, currentOrder,
      completed, removed, pending, status: completed.length === batch.issues.length ? 'merged' :
        completed.length + removed.length === batch.issues.length ? 'completed-with-removals' : hold?.waiting ? 'waiting' : reason ? 'blocked' :
        resultStatus === 'queued' || resultStatus === 'pending-ci' ? 'waiting' : 'active',
      activeIssue: active?.issue ?? null, runId: record?.runId ?? null, pr: pr ?? null, nativeStatus: native?.status ?? null,
      resultStatus, ...(record?.attempts?.length > 1 && { recoveredFrom: record.attempts.at(-2).runId }),
      ...(hold?.rescueAvailable && { recovery: 'source-rescue-available' }),
      ...(reason && { reason, nextAction: 'Inspect the held issue and resume this batch when the original evidence can be verified.' }),
      report: `Factory v2 batch ${batch.id}: dependency order ${batch.order.map((issue) => `#${issue}`).join(', ')}.` +
        ` Active: ${active ? `#${active.issue}` : 'none'}; pending: ${pending.map((issue) => `#${issue}`).join(', ') || 'none'}.` +
        (removed.length ? ` Removed: ${removed.map((issue) => `#${issue}`).join(', ')}.` : '') +
        (resultStatus ? ` Current result: ${resultStatus}.` : '') +
        (reason ? ` ${reason}` : '') };
  };

  async function step(batch, signal, resume = false, recovery) {
    const key = batchKey(batch.id);
    for (let pass = 0; pass <= batch.issues.length; pass++) {
      signal?.throwIfAborted();
      requireEvidence(!resetBatchFence(journal, batch.id), 'Factory reset fenced this batch; it cannot advance.');
      const { slot, completed, deliveries, active, removed = [] } = readBatchPosition(journal, batch);
      if (slot === batch.issues.length) return 'done';
      if (recovery && (!active?.scope || readAdmission(active.scope, batch.request)?.runId !== recovery.runId)) return 'hold';
      requireEvidence(!pendingBatchForce(journal, batch, active),
        'Reconcile the current member force replacement before advancing the batch.');
      requireEvidence(batch.issues.every((target) => batchForMember(journal, target) === batch.id),
        'Batch member reservation is incomplete or belongs to another admission.');
      await ensureAuthority(batch, signal, resume ? 'resume' : undefined);
      requireEvidence(!resetBatchFence(journal, batch.id), 'Factory reset fenced this batch; it cannot advance.');
      if (active) {
        if (active.delivered) {
          await checkActor(batch, signal);
          const proof = await realityFactory(batch).readHistoricalBatchDelivery({ issue: active.issue, base: batch.base,
            exact: active.delivered, signal });
          requireEvidence(proof && digest(proof) === digest(active.delivered),
            `Historical delivery for #${active.issue} could not be reverified.`);
          requireEvidence(!resetBatchFence(journal, batch.id), 'Factory reset fenced this batch settlement.');
          journal.claim(`${key}:settled:${slot}`, { reservation: digest(active), delivery: proof });
          continue;
        }
        const record = readAdmission(active.scope, batch.request);
        const native = await readNative(active, record);
        if (!native) return 'wait';
        if (['pending', 'running', 'waiting', 'waiting-for-input', 'awaiting-approval'].includes(native.status) || native.liveAgentCount) return 'wait';
        await checkActor(batch, signal);
        if (recovery) {
          if (record.runId !== recovery.runId || native.status !== 'completed' || native.revision !== recovery.revision ||
              settledRecoveryKind(native.result?.blocker) !== recovery.kind) return 'hold';
          await recoverItem(batch, active, record, native, completed, signal, undefined, recovery.kind);
          return 'watch';
        }
        const outcome = await observed(`Could not reverify delivery and closure for #${active.issue}.`, () =>
          settledDelivery({ journal, batch, active, record, native, io: realityFactory(batch), signal }), signal);
        requireEvidence(!resetBatchFence(journal, batch.id), 'Factory reset fenced this batch settlement.');
        if (outcome) {
          journal.claim(`${key}:settled:${slot}`, { reservation: digest(active), delivery: outcome });
          continue;
        }
        if (resume && terminal(native) && native.result?.status !== 'queued') {
          const proof = await realityFactory(batch).readHistoricalBatchDelivery({ issue: active.issue, base: batch.base, signal });
          if (proof) {
            await verifyEffects(batch, active, record, signal, { historical: proof });
            requireEvidence(!resetBatchFence(journal, batch.id), 'Factory reset fenced this batch settlement.');
            claimTransition(batch, active, record, 'adopt');
            journal.claim(`${key}:settled:${slot}`, { reservation: digest(active), delivery: proof });
            continue;
          }
          await recoverItem(batch, active, record, native, completed, signal);
          return 'watch';
        }
        const resumable = ['paused', 'halted', 'error'].includes(native.status) && native.canResume === true;
        if (resume && resumable) {
          await checkBatchPrerequisites(batch, active.scope, completed, realityFactory, signal);
          const hold = await checkMode();
          requireEvidence(!hold, hold?.reason);
          const before = await verifyRecoveryEffects({ journal, record: { ...record, scope: active.scope }, native,
            reality: realityFactory, signal });
          requireEvidence(!before.merged, 'Delivery settled during recovery; inspect the current batch without replay.');
          await observe({ batch, original: batch.request });
          await observeMember(batch, active);
          requireEvidence(!resetBatchFence(journal, batch.id), 'Factory reset fenced this resume.');
          const result = await resumeNativeAttempt({ session, journal, native, batchId: batch.id, signal, verifyCurrent: async () => {
            const latest = await readNative(active, record);
            requireEvidence(latest && !resetBatchFence(journal, batch.id) && readAdmission(active.scope, batch.request)?.runId === record.runId &&
              (!latest.liveAgentCount || ['running', 'pending'].includes(latest.status)),
            'The native attempt or its original batch ownership changed before resume.');
            await observe({ batch, original: batch.request });
            await observeMember(batch, active);
            if (latest.attempt === native.attempt && latest.revision === native.revision && latest.status === native.status) {
              const final = await verifyRecoveryEffects({ journal, record: { ...record, scope: active.scope }, native: latest,
                reality: realityFactory, signal });
              requireEvidence(!final.merged && final.stamp === before.stamp,
                'Discover evidence changed before native recovery.');
              requireEvidence(!resetBatchFence(journal, batch.id), 'Factory reset fenced this resume.');
              final.settle();
            }
            return latest;
          } });
          requireEvidence(!result.reason, result.reason);
          return 'watch';
        }
        if (native.result?.status === 'queued') return 'wait';
        requireEvidence(false, `Issue #${active.issue} is ${native.result?.status ?? native.status}; no settled verified merge.` +
          (resumable ? ' Resume the original batch to continue the same native run.' : ' Inspect the exact native run for its blocker.'));
      }
      await checkActor(batch, signal);
      const remaining = { ...batch, issues: batch.issues.filter(({ issue }) => !removed.includes(issue)) };
      const graph = await readBatchGraph(remaining, completed, realityFactory, signal, deliveries);
      const issue = removed.length ? graph.order.find((number) => !graph.holds[number] &&
        graph.nodes.find((node) => node.issue === number).refs.every(({ target }) =>
          !remaining.issues.some((other) => issueIdentity(other) === issueIdentity(target)) || graph.delivered[target.issue]))
        : graph.order[0];
      if (removed.length && issue === undefined) throw Object.assign(
        new BatchHold(graph.holds[graph.order[0]] ?? 'Waiting for verified prerequisite delivery.'),
        { order: graph.order, waiting: true });
      const hold = graph.holds[issue];
      if (hold) throw Object.assign(new BatchHold(hold), { order: graph.order });
      const destination = batch.destinations.find((entry) => entry.issue === issue);
      const held = await checkMode();
      requireEvidence(!held, held?.reason);
      const scope = graph.delivered[issue] ? undefined : bindScope({
        ...destination, host: batch.host, repository: batch.repository, actor: batch.actor.login, base: batch.base,
        baseSha: await realityFactory(batch).readRemoteRef(batch.base, signal),
        endpoint: 'merge', mergeConsent: '--runner --merge', backend: 'subagent', authorityRef: batch.id,
      });
      if (scope) {
        requireEvidence(sha.test(scope.baseSha), `Could not verify the current target tip for #${issue}.`);
        await observed(`Destination is occupied or unavailable for #${issue}.`,
          () => realityFactory(batch).verifyBatchDestination(scope, signal), signal);
        await checkFreshAdmission?.(batch, scope, signal);
        await checkActor(batch, signal);
      }
      const policyPin = scope && await observed(`Trusted target policy is unavailable for #${issue}.`,
        () => realityFactory(batch).readBatchPolicy(scope, signal), signal);
      requireEvidence(!scope || idPattern.test(policyPin), `Could not verify the original target policy pin for #${issue}.`);
      await observe({ batch, original: batch.request });
      signal?.throwIfAborted();
      requireEvidence(!resetBatchFence(journal, batch.id), 'Factory reset fenced this batch before the next reservation.');
      requireEvidence(!scope || !foreignOwner(scope), `Issue #${issue} already has a native delivery owner.`);
      const graphFingerprint = digest(graph);
      saveGraph(`${key}:graph:${slot}:${graphFingerprint}`, graph);
      const reservation = { slot, issue, order: [issue, ...graph.order.filter((member) => member !== issue)], graphFingerprint,
        ...(scope ? { scope, policyPin } : { delivered: graph.delivered[issue] }) };
      if (!journal.claim(`${key}:slot:${slot}`, reservation)) return 'wait';
      if (scope) {
        await startItem(batch, scope, policyPin, signal);
        return 'watch';
      }
    }
    return 'done';
  }

  function saveGraph(key, graph, header = { order: graph.order, holds: graph.holds, delivered: graph.delivered }) {
    for (const node of graph.nodes) {
      const value = { ...node, refs: node.refs.map((ref) => ({ ...ref,
        delivery: graph.deliveries.find(([id]) => id === issueIdentity(ref.target))?.[1] ?? null })) };
      requireEvidence(journalRecordFits(`${key}:${node.issue}`, value), `Dependency evidence for #${node.issue} exceeds its journal bound.`);
      journal.claim(`${key}:${node.issue}`, value);
    }
    journal.claim(key, header);
  }

  async function control(batch, signal, action, issue) {
    const key = batchKey(batch.id);
    const { active, slot, completed } = readBatchPosition(journal, batch);
    const released = releasedMember(journal, batch, issue);
    const target = action === 'release' ? active : released?.reservation;
    if (action === 'release' && released) return 'continue';
    requireEvidence(target?.issue === issue && target.scope, 'No exact active or released batch member matches this request.');
    requireEvidence(!pendingBatchForce(journal, batch, target), 'The force replacement owns this slot; do not release or resume it.');
    requireEvidence(action !== 'release' || !target.replacement,
      'The replacement must reach its original verified endpoint before the batch can advance.');
    await checkActor(batch, signal);
    const record = readAdmission(target.scope, batch.request);
    const native = await readNative(target, record);
    if (action === 'resume-member' && native && !terminal(native) && native.status === 'running') return 'wait';
    requireEvidence(terminal(native), 'The native attempt is not verifiably settled; do not release or replace it.');
    const outcome = await settledDelivery({ journal, batch, active: target, record, native, io: realityFactory(batch), signal });
    requireEvidence(!outcome && native.result?.status !== 'queued',
      'The member has a merge or queue receipt; resume the original batch to reconcile it.');
    if (action === 'resume-member') {
      const proof = await realityFactory(batch).readHistoricalBatchDelivery({ issue, base: batch.base, signal });
      if (proof) return 'continue';
      await ensureAuthority(batch, signal, action, issue);
      await recoverItem(batch, target, record, native, completed, signal, released.digest);
      return 'wait';
    }
    await verifyEffects(batch, target, record, signal);
    await ensureAuthority(batch, signal, action, issue);
    const currentRecord = readAdmission(target.scope, batch.request);
    const current = await readNative(target, currentRecord);
    requireEvidence(currentRecord?.runId === record.runId && terminal(current) && current.attempt === native.attempt &&
      current.revision === native.revision, 'Native ownership changed during release confirmation.');
    await verifyEffects(batch, target, record, signal);
    signal?.throwIfAborted();
    requireEvidence(!resetBatchFence(journal, batch.id), 'Factory reset fenced this release.');
    claimTransition(batch, target, record, 'release');
    const release = { slot, reservation: digest(target), runId: record.runId, attempt: record.attempt, nativeAttempt: native.attempt };
    requireEvidence(journal.claim(`${key}:release:${issue}`, release) ||
      digest(journal.read(`${key}:release:${issue}`)) === digest(release), 'Release does not match the settled member.');
    return 'continue';
  }

  function drive(batch, signal, action, issue, recovery) {
    if (resetBatchFence(journal, batch.id)) return Promise.resolve('hold');
    const current = transitions.get(batch.id);
    if (current) return action && (current.action !== action || current.issue !== issue)
      ? current.promise.then(() => drive(batch, signal, action, issue, recovery)) : current.promise;
    const transition = (async () => {
      try {
        const controlState = action && action !== 'resume' && !recovery ? await control(batch, signal, action, issue) : undefined;
        const state = controlState === 'wait' ? controlState : await step(batch, signal, action === 'resume', recovery);
        blocking.set(batch.id, {});
        return state;
      } catch (error) {
        const reason = error instanceof BatchHold || error instanceof RecoveryHold ? error.message :
          signal?.aborted ? 'Factory batch observation was cancelled; resume the original batch.' :
            'Factory batch evidence or native receipt could not be verified; inspect the same batch without replay.';
        const hold = { reason, ...(error.order && { order: error.order }), ...(error.waiting && { waiting: true }),
          ...(error instanceof RecoveryHold && error.kind === 'source-rescue-available' && { rescueAvailable: true }) };
        blocking.set(batch.id, hold);
        if (signal?.aborted) return 'hold';
        const { slot } = readBatchPosition(journal, batch);
        const prefix = `${batchKey(batch.id)}:hold:${slot}:`;
        const entries = journal.keysWithPrefix(prefix).sort();
        if (entries.length < 16 && (!entries.length || digest(journal.read(entries.at(-1))) !== digest(hold))) {
          journal.claim(`${prefix}${String(entries.length).padStart(2, '0')}`, hold);
        }
        return 'hold';
      }
    })().finally(() => transitions.delete(batch.id));
    transitions.set(batch.id, { promise: transition, action, issue });
    return transition;
  }
  function watch(batch) {
    const signal = observationSignal;
    if (observers.has(batch.id)) return;
    const runner = (async () => {
      let backoff = 100;
      while (true) {
        if (resetBatchFence(journal, batch.id)) return;
        await sleep(backoff, signal);
        const state = await drive(batch, signal);
        if (state === 'done' || state === 'hold') return;
        backoff = state === 'watch' ? 100 : Math.min(backoff * 2, 5000);
      }
    })().catch(() => {
      blocking.set(batch.id, { reason: 'Automatic observation was interrupted; resume this same batch.' });
    }).finally(() => observers.delete(batch.id));
    observers.set(batch.id, runner);
  }
  const controller = async (args, invocation, expectedInvocation) => {
    const signal = invocation.signal;
    if (args.action === 'start') {
      requireEvidence(args.engine === 'v2' && args.batch === true &&
        Object.keys(args).every((key) => ['engine', 'action', 'batch'].includes(key)),
      'Factory v2 batch kickoff accepts no generated scope, selector, endpoint or execution options.');
      const original = await observe({});
      requireEvidence(expectedInvocation === undefined || original.invocation.trim() === expectedInvocation,
        'Proposed batch arguments differ from the original Factory request.');
      const prepared = await observed('Could not verify a single checkout origin, GitHub actor and target branch.', () => prepare(signal), signal);
      const issues = parseBatchInvocation(original.invocation, prepared);
      const id = digest([session.sessionId, original.id]);
      const key = batchKey(id);
      const existing = journal.read(key);
      if (existing) return view(existing);
      const request = { ...original, batchId: id };
      const batch = { version: 1, id, ...prepared, issues, endpoint: 'merge', request,
        destinations: issues.map(({ issue }) => prepared.destination(id, issue)) };
      delete batch.destination;
      requireEvidence(batch.actor?.writeAccess === true && Number.isSafeInteger(batch.actor.id), 'No eligible GitHub batch actor.');
      const mode = await checkMode();
      requireEvidence(!mode, mode?.reason);
      const graph = await readBatchGraph(batch, [], realityFactory, signal);
      batch.order = graph.order;
      batch.holds = graph.holds;
      const destinations = new Set();
      for (const dest of batch.destinations) {
        requireEvidence(dest.base === batch.base && !destinations.has(dest.branch.toLowerCase()) &&
          !destinations.has(dest.worktree.toLowerCase()), `Unsafe or repeated destination for #${dest.issue}.`);
        destinations.add(dest.branch.toLowerCase());
        destinations.add(dest.worktree.toLowerCase());
        bindScope({ ...dest, host: batch.host, repository: batch.repository, actor: batch.actor.login,
          authorityRef: id, endpoint: 'merge', mergeConsent: '--runner --merge', baseSha: '0'.repeat(40) });
        requireEvidence(!batchForMember(journal, { ...batch, issue: dest.issue }) &&
          (graph.delivered[dest.issue] || !foreignOwner({ ...batch, issue: dest.issue })),
        `Issue #${dest.issue} already belongs to a Factory admission.`);
        if (!graph.delivered[dest.issue]) await observed(`Destination is occupied or unavailable for #${dest.issue}.`,
          () => realityFactory(batch).verifyBatchDestination(dest, signal), signal);
      }
      await confirm({ original, batch, invocation });
      await observe({ batch, original: request });
      signal?.throwIfAborted();
      requireEvidence(issues.every((issue) => !batchForMember(journal, issue) &&
        (graph.delivered[issue.issue] || !foreignOwner(issue))),
      'A Factory owner appeared during preflight; no new batch was admitted.');
      saveGraph(`${key}:original`, graph);
      requireEvidence(journal.claim(key, batch), 'This Factory batch admission is already reserved; use status.');
      for (const target of issues) {
        const member = memberReservation(journal, target);
        requireEvidence(!member.batchId && journal.claim(member.key, { batchId: id }),
          `Issue #${target.issue} was concurrently claimed; this batch is held without launching work.`);
      }
      const state = await drive(batch, signal);
      if (state === 'wait' || state === 'watch') watch(batch);
      return view(batch);
    }
    const memberControl = ['release', 'resume-member'].includes(args.action);
    requireEvidence((memberControl || ['status', 'resume'].includes(args.action)) && (args.engine === undefined || args.engine === 'v2') &&
      Object.keys(args).every((key) => ['action', 'engine', 'batchId', 'host', 'repository', 'issue'].includes(key)) &&
      (memberControl ? args.batchId && !args.host && !args.repository && Number.isSafeInteger(args.issue) && args.issue > 0
        : !(args.batchId && (args.host || args.repository || args.issue))), memberControl
      ? 'Use the exact batch ID and member for a release or member recovery.' : 'Use only the batch ID or an exact original member.');
    const id = args.batchId ?? batchForMember(journal, args);
    requireEvidence(idPattern.test(id ?? ''), 'No exact Factory v2 batch was specified.');
    const batch = journal.read(batchKey(id));
    requireEvidence(batch?.version === 1 && batch.id === id && batch.request?.batchId === id &&
      batch.request.sessionId === session.sessionId && digest([session.sessionId, batch.request.id]) === id,
      'Factory v2 batch was not found in the original owning session.');
    if (resetBatchFence(journal, id)) {
      const retired = resetBatchRetired(journal, id);
      return { engine: 'v2', batchId: id, status: retired ? 'reset' : 'blocked',
        reason: retired ? 'This batch was reset and cannot continue.' : 'Factory reset is reconciling this batch; it cannot continue.',
        dropped: retired?.pending ?? [] };
    }
    if (args.action === 'resume' || memberControl) {
      requireEvidence(!memberControl || batch.issues.some(({ issue }) => issue === args.issue),
        'No matching member in the original batch.');
      const state = await drive(batch, signal, args.action, args.issue);
      if (state === 'wait' || state === 'watch') watch(batch);
    }
    const result = await view(batch);
    if (args.action === 'resume-member' && result.removed.includes(args.issue)) {
      const { reservation } = releasedMember(journal, batch, args.issue);
      const record = readAdmission(reservation.scope, batch.request);
      const native = await readNative(reservation, record);
      return { ...result, releasedMember: { issue: args.issue, runId: record.runId,
        nativeStatus: native?.status ?? null, resultStatus: native?.result?.status ?? null } };
    }
    return result;
  };
  controller.recoverSettled = async (record, native, signal) => {
    const id = record.admission?.request.batchId;
    const batch = id && journal.read(batchKey(id));
    const kind = settledRecoveryKind(native.result?.blocker);
    if (!batch || resetBatchFence(journal, id) || batch.request.sessionId !== session.sessionId || record.releasedBatchMember ||
        !kind || !record.repairItem) return;
    const claimed = (type) => journal.read(automaticRecoveryKey(record.repairItem.key, type));
    if (claimed(kind) && (kind !== 'inspection' || claimed('carried-inspection') && claimed('paged-inspection') &&
        journal.read(`${record.repairItem.key}:${settledInspectionRecovery}`) && claimed('mixed-review-repair'))) return;
    const { active } = readBatchPosition(journal, batch);
    if (!active?.scope || active.issue !== record.scope.issue || readAdmission(active.scope, batch.request)?.runId !== record.runId) return;
    const state = await drive(batch, signal, `recover-${kind}`, active.issue, { kind, runId: record.runId, revision: native.revision });
    if (state === 'watch' || state === 'wait') watch(batch);
    const next = readAdmission(active.scope, batch.request);
    return { ...await view(batch), ...(state === 'watch' && next?.runId && next.runId !== record.runId &&
      { successorRunId: next.runId, recovery: `${kind}-successor` }) };
  };
  controller.observeRecovered = (scope, runId) => {
    const id = batchForMember(journal, scope);
    const batch = id && journal.read(batchKey(id));
    if (!batch || resetBatchFence(journal, id) || batch.request.sessionId !== session.sessionId) return;
    const { active } = readBatchPosition(journal, batch);
    if (!active?.scope || active.issue !== scope.issue || readAdmission(active.scope, batch.request)?.runId !== runId) return;
    blocking.set(id, {});
    watch(batch);
  };
  controller.replace = async (batch, execute) => {
    if (transitions.has(batch.id)) await transitions.get(batch.id).promise;
    requireEvidence(!transitions.has(batch.id) && !resetBatchFence(journal, batch.id), 'Batch control changed before force replacement.');
    const promise = Promise.resolve().then(execute);
    transitions.set(batch.id, { promise: promise.then(() => 'watch', () => 'hold'), action: 'force' });
    try {
      const result = await promise;
      if (result.runId && ['running', 'existing', 'active', 'pending'].includes(result.status)) {
        blocking.set(batch.id, {});
        watch(batch);
      }
      return result;
    } finally {
      transitions.delete(batch.id);
    }
  };
  return controller;
}
