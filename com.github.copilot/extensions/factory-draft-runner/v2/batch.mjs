import { setTimeout as delay } from 'node:timers/promises';
import { digest, journalRecordFits } from '../journal.mjs';
import { githubHost, githubRoot, isCanonicalGitHubRepository } from '../../../../skills/setup-repo/scripts/github-target.mjs';
import { deliveryLedger, outstandingDelivery } from './evidence.mjs';

export class BatchHold extends Error {}
const requireEvidence = (ok, reason) => { if (!ok) throw new BatchHold(reason); };
const idPattern = /^[a-f0-9]{64}$/;
const sha = /^[a-f0-9]{40}$/;
const number = (value) => /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : null;
export const issueIdentity = ({ host, repository, issue }) => `${githubHost(host)}/${repository.toLowerCase()}#${issue}`;
const label = ({ host, repository, issue }) => `${githubRoot({ host, repository })}/issues/${issue}`;
const batchKey = (id) => `v2:batch:${id}`;
const memberKey = (target) => `v2:batch-member:${digest(issueIdentity(target))}`;
export const batchForMember = (journal, target) => target?.repository && Number.isSafeInteger(target.issue)
  ? journal.read(memberKey(target))?.batchId : undefined;

export function issueSelector(token, target) {
  const short = /^#?([1-9]\d*)$/.exec(token);
  const qualified = /^([a-z\d_-]+\/[a-z\d_.-]+)#([1-9]\d*)$/i.exec(token);
  const url = /^https:\/\/([^/]+)\/([a-z\d_-]+\/[a-z\d_.-]+)\/issues\/([1-9]\d*)\/?$/i.exec(token);
  if (!short && !qualified && !url) return null;
  const repository = (url?.[2] ?? qualified?.[1] ?? target?.repository)?.toLowerCase();
  const issue = number(url?.[3] ?? qualified?.[2] ?? short?.[1]);
  if (!isCanonicalGitHubRepository(repository) || !issue) return null;
  let host;
  try { host = githubHost(url?.[1] ?? target?.host); } catch { return null; }
  return { host, repository, issue };
}

export function parseBatchInvocation(input, target) {
  requireEvidence(typeof input === 'string' && input.length <= 4096 && !/[\r\n]/.test(input),
    'Factory batch requires one bounded original command line.');
  const tokens = input.trim().split(/\s+/);
  requireEvidence(tokens.length <= 64, 'Factory batch has too many selectors or options.');
  const flags = new Set(), selectors = [];
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (!token.startsWith('-')) { selectors.push(token); continue; }
    const flag = token === '--mode' && tokens[index + 1] === 'merge' ? (index++, '--merge') : token;
    requireEvidence(['--runner', '--v2', '--merge', '--sequential'].includes(flag), `Unsupported Factory v2 batch option: ${token}.`);
    requireEvidence(!flags.has(flag), `Repeated or conflicting Factory v2 batch option: ${token}.`);
    flags.add(flag);
  }
  requireEvidence(['--runner', '--v2', '--merge'].every((flag) => flags.has(flag)),
    'Factory v2 batches require explicit --runner --v2 --merge.');
  requireEvidence(target?.host && target?.repository, 'Factory batch has no unambiguous checkout repository.');
  requireEvidence(selectors.length > 1 || /^#?\d+-/.test(selectors[0] ?? ''),
    'Use the single-issue Factory v2 route for one issue selector.');
  const issues = new Map();
  let expanded = 0;
  for (const token of selectors) {
    let resolved;
    const range = /^#?(\d+)-#?(\d+)$/.exec(token);
    if (range) {
      const start = number(range[1]), end = number(range[2]);
      requireEvidence(start && end && start <= end && end - start < 16, `Invalid or over-limit issue range: ${token}.`);
      resolved = Array.from({ length: end - start + 1 }, (_, offset) => issueSelector(String(start + offset), target));
    } else resolved = [issueSelector(token, target)];
    expanded += resolved.length;
    requireEvidence(expanded <= 128, `Factory batch expansion exceeds its bound at ${token}.`);
    for (const ref of resolved) {
      requireEvidence(ref, `Invalid Factory batch selector: ${token}.`);
      requireEvidence(ref.host === target.host && ref.repository === target.repository,
        `Mixed or mismatched repository for selector ${token}; expected ${githubRoot(target)}.`);
      if (!issues.has(ref.issue)) issues.set(ref.issue, ref);
      requireEvidence(issues.size <= 16, `Factory batch exceeds 16 distinct issues at ${token}.`);
    }
  }
  return [...issues.values()];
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

export function readBatchPosition(journal, batch) {
  const completed = [];
  const deliveries = {};
  let order = batch.order;
  const key = batchKey(batch.id);
  for (let slot = 0; slot < batch.issues.length; slot++) {
    const reservation = journal.read(`${key}:slot:${slot}`);
    const settled = journal.read(`${key}:settled:${slot}`);
    if (!reservation) {
      requireEvidence(!settled, 'Factory batch settlement has no reservation.');
      return { slot, completed, deliveries, order: order.filter((issue) => !completed.includes(issue)) };
    }
    requireEvidence(reservation.slot === slot && reservation.order[0] === reservation.issue &&
      batch.issues.some(({ issue }) => issue === reservation.issue) && !completed.includes(reservation.issue),
    'Factory batch cursor does not match its selected issues.');
    order = reservation.order;
    if (!settled) return { slot, completed, deliveries, order, active: reservation };
    requireEvidence(settled.reservation === digest(reservation), 'Factory batch settlement differs from its reservation.');
    completed.push(reservation.issue);
    deliveries[reservation.issue] = settled.delivery;
  }
  return { slot: completed.length, completed, deliveries, order: [] };
}

export function verifyBatchMember(journal, scope, request) {
  const batch = journal.read(batchKey(request.batchId));
  requireEvidence(batch?.version === 1 && batch.id === request.batchId && digest(batch.request) === digest(request) &&
    batchForMember(journal, scope) === batch.id, 'Original Factory batch membership or authority changed.');
  const { active } = readBatchPosition(journal, batch);
  requireEvidence(active?.issue === scope.issue && digest(active.scope) === digest(scope),
    'This issue, attempt scope or destination does not own the active Factory batch slot.');
  return batch;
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
  const owned = rows.filter(({ intent }) => intent.authority === batch.request.id && intent.runId === record.runId &&
    intent.attempt === record.attempt && Number.isSafeInteger(intent.nativeAttempt) &&
    intent.nativeAttempt >= 1 && intent.nativeAttempt <= native.attempt && intent.ownerId === batch.actor.id);
  requireEvidence(rows.length === owned.length, `Issue #${active.issue} has foreign or mismatched native delivery evidence.`);
  const submitted = owned.filter(({ intent }) => ['merge', 'enqueue'].includes(intent.operation));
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

export function createBatchController({ session, journal, realityFactory, prepare, observe, confirm, checkMode,
  readAdmission, bindScope, startItem, foreignOwner, workflowName, observationSignal,
  sleep = (ms, signal) => delay(ms, undefined, { signal, ref: false }) }) {
  const observers = new Map();
  const blocking = new Map(), transitions = new Map();
  const checkActor = async (batch, signal) => {
    const actor = await realityFactory(batch).readBatchActor({ signal });
    requireEvidence(actor?.writeAccess === true && actor.id === batch.actor.id && actor.login === batch.actor.login &&
      actor.role === batch.actor.role, 'GitHub actor or repository access changed from the original Factory batch.');
  };
  const view = async (batch) => {
    const { slot, completed, order, active } = readBatchPosition(journal, batch);
    const record = active?.scope && readAdmission(active.scope, batch.request);
    const native = record && await session.workflow.getRun(record.runId).catch(() => null);
    const retainedHold = journal.keysWithPrefix(`${batchKey(batch.id)}:hold:${slot}:`).sort().at(-1);
    const hold = blocking.get(batch.id) ?? (retainedHold && journal.read(retainedHold));
    const currentOrder = active ? order : hold?.order ?? order;
    const pending = active ? currentOrder.slice(1) : currentOrder;
    const pr = (native?.runId === record?.runId ? native?.result?.pr : undefined) ??
      (record && journal.candidateEvidence?.read(`${record.repairItem.key}:batch-published-pr`)?.pr) ?? (active?.scope &&
      deliveryLedger(journal, active.scope).read().find(({ intent }) => intent.runId === record?.runId)?.intent.pr);
    const resultStatus = native?.runId === record?.runId ? native?.result?.status ?? null : null;
    const reason = hold?.reason ??
      (!active && !completed.length ? batch.holds[order[0]] : undefined) ??
      (active?.scope && !record ? 'Active reservation has no verified native start receipt; do not retry admission.' :
        record && !native ? 'Exact native run is unavailable.' : undefined);
    return { engine: 'v2', endpoint: 'merge', batchId: batch.id, originalOrder: batch.order, currentOrder,
      completed, pending, status: completed.length === batch.issues.length ? 'merged' : reason ? 'blocked' :
        resultStatus === 'queued' || resultStatus === 'pending-ci' ? 'waiting' : 'active',
      activeIssue: active?.issue ?? null, runId: record?.runId ?? null, pr: pr ?? null, nativeStatus: native?.status ?? null,
      resultStatus,
      ...(reason && { reason, nextAction: 'Inspect the held issue and resume this batch when the original evidence can be verified.' }),
      report: `Factory v2 batch ${batch.id}: dependency order ${batch.order.map((issue) => `#${issue}`).join(', ')}.` +
        ` Active: ${active ? `#${active.issue}` : 'none'}; pending: ${pending.map((issue) => `#${issue}`).join(', ') || 'none'}.` +
        (resultStatus ? ` Current result: ${resultStatus}.` : '') +
        (reason ? ` ${reason}` : '') };
  };

  async function step(batch, signal, resume = false) {
    const key = batchKey(batch.id);
    for (let pass = 0; pass <= batch.issues.length; pass++) {
      signal?.throwIfAborted();
      const { slot, completed, deliveries, active } = readBatchPosition(journal, batch);
      if (slot === batch.issues.length) return 'done';
      requireEvidence(batch.issues.every((target) => batchForMember(journal, target) === batch.id),
        'Batch member reservation is incomplete or belongs to another admission.');
      await observe({ batch, original: batch.request });
      if (active) {
        if (active.delivered) {
          await checkActor(batch, signal);
          const proof = await realityFactory(batch).readHistoricalBatchDelivery({ issue: active.issue, base: batch.base,
            exact: active.delivered, signal });
          requireEvidence(proof && digest(proof) === digest(active.delivered),
            `Historical delivery for #${active.issue} could not be reverified.`);
          journal.claim(`${key}:settled:${slot}`, { reservation: digest(active), delivery: proof });
          continue;
        }
        const record = readAdmission(active.scope, batch.request);
        requireEvidence(record, `Issue #${active.issue} has no verified native admission receipt; do not start it again.`);
        const detail = await session.workflow.getRunDetail(record.runId);
        const run = await session.workflow.getRun(record.runId);
        requireEvidence(run?.runId === record.runId && detail?.runId === record.runId &&
          Number.isSafeInteger(detail.liveAgentCount) && detail.liveAgentCount >= 0 &&
          Number.isSafeInteger(run.attempt) && (!run.workflowName || run.workflowName === workflowName),
        `Exact native run detail is unavailable for #${active.issue}.`);
        if (detail.status !== run.status || detail.attempt !== undefined && detail.attempt !== run.attempt) return 'wait';
        const native = { ...run, liveAgentCount: detail.liveAgentCount };
        if (['pending', 'running', 'waiting', 'waiting-for-input', 'awaiting-approval'].includes(native.status) || native.liveAgentCount) return 'wait';
        await checkActor(batch, signal);
        const outcome = await observed(`Could not reverify delivery and closure for #${active.issue}.`, () =>
          settledDelivery({ journal, batch, active, record, native, io: realityFactory(batch), signal }), signal);
        if (outcome) {
          journal.claim(`${key}:settled:${slot}`, { reservation: digest(active), delivery: outcome });
          continue;
        }
        const resumable = ['paused', 'halted', 'error'].includes(native.status) && native.canResume === true;
        if (resume && resumable) {
          await checkBatchPrerequisites(batch, active.scope, completed, realityFactory, signal);
          const hold = await checkMode();
          requireEvidence(!hold, hold?.reason);
          await observe({ batch, original: batch.request });
          requireEvidence(journal.claim(`${key}:resume:${slot}:${native.attempt}:${native.revision ?? 'unknown'}`,
            { runId: record.runId }), 'The exact native resume is already reserved; inspect its current state.');
          signal?.throwIfAborted();
          const resumed = await session.workflow.resume(record.runId, { notifyOnComplete: true, logPhaseNames: false });
          requireEvidence(resumed?.runId === record.runId, 'Native resume receipt does not match the original batch run.');
          return 'watch';
        }
        if (native.result?.status === 'queued') return 'wait';
        requireEvidence(false, `Issue #${active.issue} is ${native.result?.status ?? native.status}; no settled verified merge.` +
          (resumable ? ' Resume the original batch to continue the same native run.' : ' Inspect the exact native run for its blocker.'));
      }
      await checkActor(batch, signal);
      const graph = await readBatchGraph(batch, completed, realityFactory, signal, deliveries);
      const issue = graph.order[0];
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
        await checkActor(batch, signal);
      }
      const policyPin = scope && await observed(`Trusted target policy is unavailable for #${issue}.`,
        () => realityFactory(batch).readBatchPolicy(scope, signal), signal);
      requireEvidence(!scope || idPattern.test(policyPin), `Could not verify the original target policy pin for #${issue}.`);
      await observe({ batch, original: batch.request });
      signal?.throwIfAborted();
      requireEvidence(!scope || !foreignOwner(scope), `Issue #${issue} already has a native delivery owner.`);
      const graphFingerprint = digest(graph);
      saveGraph(`${key}:graph:${slot}:${graphFingerprint}`, graph);
      const reservation = { slot, issue, order: graph.order, graphFingerprint,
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

  function drive(batch, signal, resume) {
    const current = transitions.get(batch.id);
    if (current) return resume && !current.resume ? current.promise.then(() => drive(batch, signal, true)) : current.promise;
    const transition = (async () => {
      try {
        const state = await step(batch, signal, resume);
        blocking.set(batch.id, {});
        return state;
      } catch (error) {
        const reason = error instanceof BatchHold ? error.message :
          signal?.aborted ? 'Factory batch observation was cancelled; resume the original batch.' :
            'Factory batch evidence or native receipt could not be verified; inspect the same batch without replay.';
        const hold = { reason, ...(error.order && { order: error.order }) };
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
    transitions.set(batch.id, { promise: transition, resume });
    return transition;
  }
  function watch(batch) {
    const signal = observationSignal;
    if (observers.has(batch.id)) return;
    const runner = (async () => {
      let backoff = 100;
      while (true) {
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
  return async (args, invocation) => {
    const signal = invocation.signal;
    if (args.action === 'start') {
      requireEvidence(args.engine === 'v2' && args.batch === true &&
        Object.keys(args).every((key) => ['engine', 'action', 'batch'].includes(key)),
      'Factory v2 batch kickoff accepts no generated scope, selector, endpoint or execution options.');
      const original = await observe({});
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
      saveGraph(`${key}:original`, graph);
      requireEvidence(journal.claim(key, batch), 'This Factory batch admission is already reserved; use status.');
      for (const target of issues) requireEvidence(journal.claim(memberKey(target), { batchId: id }),
        `Issue #${target.issue} was concurrently claimed; this batch is held without launching work.`);
      const state = await drive(batch, signal);
      if (state === 'wait' || state === 'watch') watch(batch);
      return view(batch);
    }
    requireEvidence(['status', 'resume'].includes(args.action) && (args.engine === undefined || args.engine === 'v2') &&
      Object.keys(args).every((key) => ['action', 'engine', 'batchId', 'host', 'repository', 'issue'].includes(key)) &&
      !(args.batchId && (args.host || args.repository || args.issue)), 'Use only the batch ID or an exact original member.');
    const id = args.batchId ?? batchForMember(journal, args);
    requireEvidence(idPattern.test(id ?? ''), 'No exact Factory v2 batch was specified.');
    const batch = journal.read(batchKey(id));
    requireEvidence(batch?.version === 1 && batch.id === id && batch.request.sessionId === session.sessionId,
      'Factory v2 batch was not found in the original owning session.');
    if (args.action === 'resume') {
      const state = await drive(batch, signal, true);
      if (state === 'wait' || state === 'watch') watch(batch);
    }
    return view(batch);
  };
}
