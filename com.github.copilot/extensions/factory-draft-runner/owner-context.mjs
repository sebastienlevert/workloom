import assert from 'node:assert/strict';
import { digest, journalRecordFits } from './journal.mjs';
import { byteHash, issueAcceptance } from './v2/evidence.mjs';
import { sanitizeText } from './v2/sanitize.mjs';

const hash = /^[a-f0-9]{64}$/;
const sameActor = (left, right) => typeof left === 'string' && left.toLowerCase() === right?.toLowerCase();
const directive = /^Factory context:[ \t]*(?:\r?\n)?/i;
const contextLimit = 12_000;

export class OwnerContextHold extends Error {}
export class OwnerContextChanged extends Error {}

export function ownerContext({ journal, scope, item, runId, startedAt }) {
  const target = { host: scope.host ?? 'github.com', repository: scope.repository, issue: scope.issue, actor: scope.actor };
  const prefix = `owner-context:v1:${digest([item, target])}:`;
  const read = (key) => journal.read(prefix + key);
  const record = (key, value) => {
    if (!journalRecordFits(prefix + key, value)) throw new OwnerContextHold('Owner context evidence exceeds the durable record limit.');
    assert(journal.claim(prefix + key, value) || digest(read(key)) === digest(value), 'Owner context receipt conflicts.');
  };
  const entries = () => journal.keysWithPrefix(`${prefix}observation:`).map((key) => {
    const row = journal.read(key);
    assert(key === `${prefix}observation:${digest(row)}` && digest(row.target) === digest(target),
      'Owner context observation does not match its target.');
    return { id: digest(row), ...row };
  });
  const retain = (evidence) => {
    const observation = { target, ...evidence };
    const id = digest(observation);
    if (!read(`observation:${id}`)) {
      if (evidence.text) {
        for (let index = 0; ; index++) {
          const key = `sequence:${index}`;
          const receipt = read(key);
          if (receipt === id || !receipt && (journal.claimAtomic?.(prefix + key, id) ?? journal.claim(prefix + key, id))) break;
          if (!receipt && read(key) === id) break;
        }
      }
      record(`observation:${id}`, observation);
    }
    return id;
  };
  const resolution = (id) => read(`dismissed:${id}`) ? 'reject' : read(`decision:${id}`)?.selection;
  const appliedWithdrawals = (rows) => new Map(rows
    .filter((row) => row.kind === 'withdrawal' && read(`applied:${row.id}`))
    .map((row) => [row.withdraws, row.id]));
  const disposition = (row) => {
    if (row.kind === 'evidence' || resolution(row.id) === 'reject' || read(`superseded:${row.id}`)) return 'rejected';
    return read(`applied:${row.id}`) ? 'applied' : 'pending';
  };
  const hasRevision = (id) => hash.test(id) && read(`observation:${id}`);
  const api = {
    receive(text, issueBodyHash, actorId, replaceContextIds) {
      assert(typeof text === 'string' && text.trim() && Buffer.byteLength(text) <= 4000,
        'Submit bounded supplemental context in the native owner form.');
      assert(issueBodyHash === undefined || hash.test(issueBodyHash), 'Invalid requested issue body fingerprint.');
      let replaces;
      if (replaceContextIds !== undefined) {
        if (!Array.isArray(replaceContextIds) || !replaceContextIds.length || replaceContextIds.length > 128 ||
            new Set(replaceContextIds).size !== replaceContextIds.length ||
            replaceContextIds.some((id) => typeof id !== 'string' || hasRevision(id)?.source !== 'session' || !read(`applied:${id}`))) {
          throw new OwnerContextHold('Consolidation must name exact applied session receipt IDs in this Factory item.');
        }
        replaces = replaceContextIds.toSorted();
      }
      const id = retain({ source: 'session', artifact: runId,
        revision: digest(replaces ? [text, issueBodyHash ?? null, replaces] : [text, issueBodyHash ?? null]),
        fingerprint: digest(text), author: scope.actor, runId, kind: 'supplement', text,
        ...(issueBodyHash && { issueBodyHash }), ...(Number.isSafeInteger(actorId) && { actorId }), ...(replaces && { replaces }) });
      return { id, receipt: 'received', disposition: disposition({ id, kind: 'supplement' }) };
    },
    decisionInfo(id) {
      const row = hasRevision(id);
      if (!row || row.kind === 'evidence') throw new OwnerContextHold('No eligible exact context revision in this run.');
      return { source: row.source, artifact: row.artifact, revision: row.revision, fingerprint: row.fingerprint,
        author: row.author, ...(row.withdraws && { withdraws: row.withdraws }),
        ...(read(`inactive:${id}`) && { inactive: true }) };
    },
    decide(id, selection) {
      const row = hasRevision(id);
      if (!row || row.kind === 'evidence' || !['accept', 'reject', 'dismiss'].includes(selection) ||
          read(`applied:${id}`) || read(`superseded:${id}`)) {
        throw new OwnerContextHold('Context decision is not eligible for that exact revision.');
      }
      if (selection === 'dismiss') {
        if (!read(`inactive:${id}`)) throw new OwnerContextHold('Dismissal requires an observed inactive revision.');
        if (!read(`dismissed:${id}`)) record(`dismissed:${id}`, { actor: scope.actor, runId });
        return { id, receipt: 'received', disposition: 'rejected' };
      }
      const previous = resolution(id);
      if (previous && previous !== selection) throw new OwnerContextHold('A conflicting disposition was already recorded for this revision.');
      if (!previous) record(`decision:${id}`, { selection, actor: scope.actor, runId });
      return { id, receipt: 'received', disposition: disposition({ id, ...row }) };
    },
    status() {
      const rows = entries();
      const withdrawn = appliedWithdrawals(rows);
      return rows.map((row) => ({
        id: row.id, source: row.source, revision: row.revision, fingerprint: row.fingerprint, author: row.author,
        ...(row.source !== 'session' && { artifact: row.artifact }),
        ...(row.withdraws && { withdraws: row.withdraws }),
        ...(row.restores && { restores: row.restores }),
        ...(row.replaces && { replaces: row.replaces }),
        ...(read(`inactive:${row.id}`) && { inactive: true }),
        ...(withdrawn.has(row.id) && { withdrawnBy: withdrawn.get(row.id) }),
        disposition: disposition(row),
      }));
    },
    async observe(io, signal, { initialAcceptance, requireInitialAcceptance, planCommentId } = {}) {
      const snapshot = await io.readOwnerContext({ issue: scope.issue, signal });
      const { issue, comments } = snapshot;
      const acceptance = issueAcceptance(issue, scope.issue);
      assert(Array.isArray(comments) && issue.state === 'open', 'Cannot reassess context on a closed or unverified source issue.');
      const commentKeys = comments.map(({ id, revision, body }) => digest([id, revision, digest(body)]));
      // Only revisions strictly before the start second are provably historical.
      const startCutoff = Number.isSafeInteger(startedAt) ? Math.floor(startedAt / 1_000) * 1_000 : null;
      const historical = (revision, cutoff) => cutoff !== null && Date.parse(revision) < cutoff;
      if (!read('baseline')) {
        record('baseline', { acceptance: initialAcceptance ?? (requireInitialAcceptance ? null : acceptance),
          cutoff: startCutoff, comments: commentKeys.filter((_, i) => historical(comments[i].revision, startCutoff)) });
      }
      const baseline = read('baseline');
      const cutoff = baseline.cutoff === undefined ? startCutoff : baseline.cutoff;
      const active = new Set();
      const priorRows = entries();
      const withdrawn = appliedWithdrawals(priorRows);
      for (const [index, comment] of comments.entries()) {
        if (comment.databaseId === planCommentId ||
            historical(comment.revision, cutoff) && baseline.comments.includes(commentKeys[index])) continue;
        const marked = directive.test(comment.body);
        const owner = sameActor(comment.revisionAuthor, scope.actor);
        const ownComment = sameActor(comment.author, scope.actor);
        const text = comment.body.replace(directive, '').trim();
        const kind = owner && text ? (marked && ownComment ? 'supplement' : 'unclassified')
          : text && ownComment && !comment.revisionAuthor ? 'unattributed' : 'evidence';
        const seen = `comment-origin:${commentKeys[index]}`;
        const evidence = { source: 'comment', artifact: comment.id, revision: comment.revision, fingerprint: digest(comment.body),
          author: comment.revisionAuthor, kind, runId: observeOrigin(seen),
          ...(kind !== 'evidence' && text && Buffer.byteLength(text) <= contextLimit && { text }) };
        let id = retain(evidence);
        while (withdrawn.has(id)) {
          const restores = withdrawn.get(id);
          id = retain({ ...evidence, kind: 'unclassified', restores, runId: observeOrigin(`${seen}:restored:${restores}`) });
        }
        active.add(id);
      }
      const rows = entries();
      // Once a changed issue has been applied, admitted wording is no longer an implicit approval.
      const trackIssue = acceptance !== baseline.acceptance ||
        rows.some((row) => row.kind === 'issue' && read(`applied:${row.id}`));
      const issueEvidence = { source: 'issue', artifact: issue.nodeId, revision: issue.revision, fingerprint: acceptance,
        author: issue.revisionAuthor, kind: 'issue' };
      const epoch = observeIssueEpoch(issueEvidence);
      let issueObservation;
      if (trackIssue) {
        const evidence = { ...issueEvidence, ...epoch };
        issueObservation = retain(evidence);
        if (!rows.some(({ id }) => id === issueObservation)) rows.push({ id: issueObservation, ...evidence });
        active.add(issueObservation);
      }
      const commentById = new Map(comments.map((comment) => [comment.id, comment]));
      const withdrawals = new Map();
      for (const row of rows) {
        if (row.kind !== 'withdrawal') continue;
        const related = withdrawals.get(row.withdraws) ?? [];
        related.push(row);
        withdrawals.set(row.withdraws, related);
      }
      const included = [];
      const pending = [];
      const bodyHash = byteHash(Buffer.from(issue.body));
      const waitingForEdit = (row) => row.issueBodyHash && !read(`applied:${row.id}`) && row.issueBodyHash !== bodyHash;
      const replaced = new Set(rows.filter((row) => row.replaces && resolution(row.id) !== 'reject' && !waitingForEdit(row))
        .flatMap((row) => row.replaces));
      for (const row of rows) {
        if (row.kind === 'withdrawal') {
          if (withdrawn.get(row.withdraws) === row.id) included.push(row);
          continue;
        }
        const decision = resolution(row.id);
        if (row.kind === 'evidence' || decision === 'reject' || read(`superseded:${row.id}`) ||
            withdrawn.has(row.id) || replaced.has(row.id)) continue;
        if (row.source === 'comment' && read(`applied:${row.id}`)) {
          const withdrawal = observeWithdrawal(row, commentById.get(row.artifact), active.has(row.id), withdrawals.get(row.id) ?? []);
          if (withdrawal) {
            const choice = resolution(withdrawal.id);
            if (choice === 'accept') included.push(withdrawal);
            else if (choice === 'reject') included.push(row);
            else pending.push(withdrawal);
            continue;
          }
        }
        if (row.source !== 'session' && !active.has(row.id)) {
          if (!read(`applied:${row.id}`)) {
            if (!read(`inactive:${row.id}`)) record(`inactive:${row.id}`, true);
            pending.push(row);
          }
          continue;
        }
        if (row.kind !== 'supplement' && decision !== 'accept' || row.kind !== 'issue' && !row.text ||
            waitingForEdit(row)) pending.push(row);
        else included.push(row);
      }
      if (pending.some((row) => row.kind === 'withdrawal')) {
        throw new OwnerContextHold('Applied owner context changed or disappeared: accept the exact withdrawal to reassess without it, or reject the withdrawal to keep it.');
      }
      if (pending.length) throw new OwnerContextHold('Owner context is pending: verify the exact source issue revision or requested owner edit, then accept or reject the named observation.');
      if (issueObservation && !included.some(({ id }) => id === issueObservation)) {
        throw new OwnerContextHold('The current issue revision is not approved; reconcile the exact current revision before dependent work.');
      }
      const ids = included.map(({ id }) => id).sort();
      const order = new Map();
      for (let index = 0, id; (id = read(`sequence:${index}`)); index++) order.set(id, index);
      const textual = included.filter((row) => row.text);
      if (textual.filter(({ id }) => !order.has(id)).length > 1) {
        throw new OwnerContextHold('The saved context order is ambiguous. Consolidate applied session observations or reject pending observations before reassessment.');
      }
      const text = textual.sort((a, b) => (order.get(a.id) ?? -1) - (order.get(b.id) ?? -1))
        .map((row) => `Context ${row.id} (${row.source}):\n${sanitizeText(row.text)}`).join('\n\n');
      if (Buffer.byteLength(text) > contextLimit) throw new OwnerContextHold('Owner context exceeds the bounded reassessment; reject or consolidate observations first.');
      const revision = ids.length || read('reassessment-started') ? digest([acceptance, issue.revision, ids]) : null;
      for (const { ref, context } of api.planEdits()) {
        if (context !== revision) record(`plan-superseded:${context}:${ref.hash}`, true);
      }
      return { issue, comments, acceptance, ids, text, revision };
    },
    requirePlanEdit(projection, ref, body) {
      record('reassessment-started', true);
      record(`plan-edit:${projection.revision}:${ref.hash}`, { ref, body, context: projection.revision });
    },
    planEdits() {
      return journal.keysWithPrefix(`${prefix}plan-edit:`).map((key) => journal.read(key))
        .filter(({ ref, context }) => !read(`plan-synced:${context}:${ref.hash}`) &&
          !read(`plan-superseded:${context}:${ref.hash}`));
    },
    appliedPlan(context, revision) {
      const epoch = read(`applied-epoch:${context}:${revision}`);
      if (epoch && epoch.ids.every((id) => read(`applied:${id}`))) {
        return read(`applied-publication:${context}:${revision}`) ?? epoch.plan;
      }
    },
    async apply(projection, plan, io, signal, options) {
      if (!projection.revision) return;
      const current = await api.observe(io, signal, options);
      if (current.revision !== projection.revision) {
        throw new OwnerContextHold('A newer context revision arrived before Plan acknowledgement; the older projection was not applied.');
      }
      if (plan.publication && !current.comments.some((comment) => comment.databaseId === plan.publication.id &&
          sameActor(comment.author, scope.actor) && sameActor(comment.revisionAuthor, scope.actor) &&
          digest(comment.body) === plan.publication.hash)) {
        throw new OwnerContextHold('The original published Plan changed before acknowledgement; verify the exact owner edit.');
      }
      record('reassessment-started', true);
      const key = `applied-epoch:${projection.revision}:${plan.revision}`;
      const prior = read(key);
      assert(!prior || !prior.plan.publication || digest(prior.plan) === digest(plan),
        'A different published Plan is already bound to this context revision.');
      record(key, { acceptance: projection.acceptance, ids: projection.ids, plan: prior?.plan ?? plan });
      if (plan.publication) {
        // Optional first publication can follow verification of the same private Plan.
        if (prior && !prior.plan.publication) record(`applied-publication:${projection.revision}:${plan.revision}`, plan);
        record(`plan-synced:${projection.revision}:${plan.publication.hash}`, true);
      }
      for (const id of projection.ids) {
        if (!read(`applied:${id}`)) record(`applied:${id}`, { revision: projection.revision, plan });
      }
    },
  };
  return api;

  function observeIssueEpoch(evidence) {
    // Provider timestamps can collide. Only consecutive observations of the same issue evidence may share a decision.
    // Older receipts without transition history cannot establish that ordering.
    const identity = digest(evidence);
    let epoch = 0, previous, next;
    while ((next = read(`issue-transition:${epoch}`))) {
      previous = next;
      epoch++;
    }
    if (previous?.identity === identity) return { epoch: epoch - 1, runId: previous.runId };
    // Record the baseline transition even when it needs no decision.
    const key = `issue-transition:${epoch}`;
    const receipt = { identity, runId, evidence };
    const claimed = journal.claimAtomic?.(prefix + key, receipt) ?? journal.claim(prefix + key, receipt);
    const current = claimed ? receipt : read(key);
    if (current?.identity !== identity) {
      throw new OwnerContextHold('The observed issue transition changed concurrently. Verify the latest issue before dependent work.');
    }
    return { epoch, runId: current.runId };
  }

  function observeWithdrawal(row, comment, isActive, related) {
    const previous = related.find(({ id }) => !read(`superseded:${id}`));
    const revision = comment?.revision ?? null;
    const fingerprint = digest(comment?.body ?? null);
    const author = comment?.revisionAuthor ?? null;
    if (!isActive && previous && previous.revision === revision && previous.fingerprint === fingerprint && previous.author === author) {
      return previous;
    }
    if (previous) record(`superseded:${previous.id}`, { reason: 'The observed comment revision changed again.' });
    if (isActive) return null;
    // A later disappearance must not inherit a decision from an earlier disappearance.
    const evidence = { source: 'comment', artifact: row.artifact, revision, fingerprint, author,
      kind: 'withdrawal', withdraws: row.id, runId, sequence: related.length };
    return { id: retain(evidence), ...evidence };
  }

  function observeOrigin(key) {
    const existing = read(key);
    if (existing) return existing.runId;
    const receipt = { runId };
    if (!(journal.claimAtomic?.(prefix + key, receipt) ?? journal.claim(prefix + key, receipt))) return read(key).runId;
    return runId;
  }
}
