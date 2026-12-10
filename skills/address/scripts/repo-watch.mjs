import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { githubHost, githubRoot, isCanonicalGitHubRepository, parseGitHubRemote } from '../../setup-repo/scripts/github-target.mjs';
import { AuthorityChanged, bindGitHub, discoverPulls, fingerprint, inspectPull, isSha, same } from './repo-watch-github.mjs';

const waits = ['1h', '2h', '4h', '8h', '24h'];
const token = (value) => typeof value === 'string' && /^[a-z\d_.:+/=-]{1,200}$/i.test(value);
const digest = (value) => typeof value === 'string' && /^[a-f\d]{64}$/.test(value);
const timestamp = (value) => Number.isSafeInteger(value) && value >= 0;
const prNumber = (value) => Number.isSafeInteger(value) && value > 0;
const nextDue = (start, stage) => start + Number.parseInt(waits[stage], 10) * 3_600_000;

export function parseRepoInvocation(argv, remote) {
  const args = [...argv];
  const operation = ['status', 'stop'].includes(args[0]) ? args.shift() : 'pass';
  const flags = new Set();
  let target;
  while (args.length) {
    const arg = args.shift();
    assert(['--repo', '--draft', '--watch', '--plan', '--dry-run'].includes(arg) && !flags.has(arg),
      'Mixed PR/repository selectors, duplicate flags or unsupported repository option');
    flags.add(arg);
    if (arg === '--repo') {
      const selected = args.shift();
      assert(typeof selected === 'string', 'Missing repository selector');
      if (/^https:\/\//i.test(selected)) {
        target = parseGitHubRemote(selected);
      } else {
        const parts = selected.toLowerCase().split('/');
        if (parts.length === 3) {
          target = { host: githubHost(parts.shift()), repository: parts.join('/') };
        } else {
          const local = remote === undefined ? null : parseGitHubRemote(remote);
          const repository = parts.join('/');
          assert(!local || local.host === 'github.com' || local.repository === repository,
            'Qualify an Enterprise repository when it differs from the selected remote');
          target = { host: local?.repository === repository ? local.host : 'github.com', repository };
        }
      }
      assert(isCanonicalGitHubRepository(target.repository), 'Expected owner/repo or host/owner/repo');
    }
  }
  assert(target, 'Missing --repo');
  const draft = flags.has('--draft'), watch = flags.has('--watch');
  const plan = flags.has('--plan') || flags.has('--dry-run');
  assert((operation === 'pass' || flags.size === 1) && !(plan && watch) &&
    !(flags.has('--plan') && flags.has('--dry-run')), 'Incompatible repository options');
  return { operation, target, draft, watch, plan };
}

const exactScope = (binding) => ({
  session: binding.session, host: binding.host, repository: binding.repository,
});
const stepResult = (action, state, extra = {}) => ({ action, state, ...extra });

function prompt(state, generation) {
  return `Address repository watch tick ${JSON.stringify({
    ...exactScope(state.binding), run: state.run, generation, contract: state.contract,
  })}. Follow that contract. Run at most one due pass; no child schedules.`;
}

function verifyList(jobs) {
  assert(Array.isArray(jobs) && jobs.every(({ id }) => Number.isSafeInteger(id) && id > 0) &&
    new Set(jobs.map(({ id }) => id)).size === jobs.length, 'Native scheduler list is unavailable or ambiguous');
}

function exactJob(state, job, record) {
  return job.prompt === prompt(state, record.generation) && job.interval === waits[record.stage];
}

function scopedJobs(jobs, scope) {
  const prefix = 'Address repository watch tick ';
  const suffix = '. Follow that contract. Run at most one due pass; no child schedules.';
  return jobs.filter(({ prompt }) => {
    if (typeof prompt !== 'string' || !prompt.startsWith(prefix)) return false;
    assert(prompt.endsWith(suffix), 'Unverifiable repository schedule');
    const record = JSON.parse(prompt.slice(prefix.length, -suffix.length));
    return same(exactScope(record), exactScope(scope));
  });
}

function status(state, jobs) {
  if (!state) return { phase: 'absent' };
  const job = state.job;
  const listed = Array.isArray(jobs) && statusJob(state, jobs);
  return {
    phase: state.phase === 'active' && !listed ? 'unverified' : state.phase, run: state.run,
    binding: state.binding, interval: job ? waits[job.stage] : null, nextDue: job?.due ?? null,
    scheduleId: job?.id ?? null, scheduleVerified: Boolean(listed), lastComplete: state.lastComplete,
    stoppedReason: state.stoppedReason ?? null,
    retired: state.phase === 'stopped' ? state.retired : undefined,
    blockers: Object.entries(state.prs).flatMap(([number, pr]) => {
      const hold = pr.uncertain ? 'owner-reconciliation' : pr.hold ?? (pr.checkpoint ? 'owner-checkpoint' : null);
      return hold ? [{ number: Number(number), hold }] : [];
    }),
  };
}

function statusJob(state, jobs) {
  verifyList(jobs);
  if (!state.job) return false;
  const found = scopedJobs(jobs, state.binding);
  return found.length === 1 && found[0].id === state.job.id && exactJob(state, found[0], state.job);
}

function schedule(state, event) {
  verifyList(event.jobs);
  const pending = state.transition;
  const old = state.job;
  const stopped = state.phase === 'stopped';
  const matching = pending ? event.jobs.filter((job) => job.prompt === prompt(state, pending.generation)) : [];
  assert(matching.length <= 1 && (!matching.length || exactJob(state, matching[0], pending)),
    'Ambiguous native creation receipt');
  const created = matching[0];
  assert(!created || (pending.requestedAt !== null && (!pending.id || pending.id === created.id)),
    'Native job is not the recorded creation');
  const oldListed = old && event.jobs.find((job) => job.id === old.id);
  assert(!oldListed || exactJob(state, oldListed, old), 'Old scheduler receipt no longer matches');
  assert(scopedJobs(event.jobs, state.binding).every(({ id }) => id === oldListed?.id || id === created?.id),
    'Unknown repository schedule; do not adopt or replace it');
  assert(!(created && oldListed), 'Overlapping jobs require reconciliation');

  if (oldListed || (stopped && created)) {
    const job = oldListed ?? created;
    state.cancelId = job.id;
    return stepResult('stop-job', state, { id: job.id });
  }
  if (old) {
    state.removal = { id: old.id, generation: old.generation, verifiedAt: event.now };
    state.job = null;
  }
  if (state.cancelId) {
    state.removal = { id: state.cancelId, generation: old?.generation ?? pending.generation, verifiedAt: event.now };
    if (pending && !old) state.transition = null;
    state.cancelId = null;
  }
  if (stopped) {
    if (state.transition?.requestedAt != null) return stepResult('creation-unverified', state);
    state.transition = null;
    state.retired = true;
    return stepResult('stopped', state);
  }
  if (created) {
    state.job = {
      id: created.id, generation: pending.generation, stage: pending.stage,
      verifiedAt: event.now, due: nextDue(pending.requestedAt, pending.stage),
    };
    state.transition = null;
    state.phase = 'active';
    return stepResult('active', state);
  }
  if (pending.requestedAt !== null) return stepResult('creation-unverified', state);
  pending.requestedAt = event.now;
  return stepResult('create-job', state, { interval: waits[pending.stage], prompt: prompt(state, pending.generation) });
}

const newPass = (id, stage) => ({ id, stage, numbers: null, index: 0, complete: true, actionable: false });

function scopedFindings(snapshot, classification, prior, actor) {
  assert(Array.isArray(snapshot.sources) && Array.isArray(classification) && classification.length <= 1000,
    'Feedback classification is incomplete');
  const own = new Set(prior.effects.replies);
  const sources = new Map(snapshot.sources.filter(({ id, author }) => !own.has(id) || author !== actor)
    .map((item) => [item.id, item]));
  const findings = {};
  for (const { key, evidence, disposition, ids } of classification) {
    assert(digest(key) && digest(evidence) && !findings[key] &&
      ['actionable', 'pending', 'handled', 'irrelevant'].includes(disposition) && Array.isArray(ids) && ids.length,
    'Malformed or duplicate feedback decision');
    for (const id of ids) {
      assert(sources.has(id), 'Feedback decision is not bound to a distinct observed source');
      sources.delete(id);
    }
    if (disposition !== 'irrelevant') findings[key] = { evidence, disposition };
  }
  assert(sources.size === 0, 'Not every feedback source was classified');
  return findings;
}

const emptyPR = () => ({ findings: {}, effects: { replies: [], threads: [] }, lastComplete: null });
const outstanding = (pr) => pr.uncertain || pr.checkpoint;
const settled = (pass, state, entry, complete) => {
  pass.index++;
  pass.complete &&= complete;
  return stepResult('next-pr', state, entry ?? {});
};

function incomplete(state, number, reason) {
  const older = state.prs[number] ?? emptyPR();
  state.prs[number] = { ...older, hold: reason };
  return settled(state.pass, state, older.hold === reason ? null : { number, hold: reason }, false);
}

function findingUpdate(old, { evidence, disposition, suppressed }) {
  const unchanged = old?.evidence === evidence;
  const wasHandled = unchanged && old.state === 'handled';
  const actionable = disposition === 'actionable' && !wasHandled && !suppressed;
  return {
    receipt: {
      evidence,
      state: wasHandled || disposition === 'handled' ? 'handled' : actionable ? 'actionable' : 'pending',
      attempts: unchanged ? old.attempts : 0,
      ...(suppressed ? { suppressed: true } : {}),
    },
    unchanged, actionable, isNew: actionable && (!unchanged || old.state === 'pending'),
  };
}

function conflictFinding(previous, observedDigest, conflictEvidence, ownRevision, key) {
  const changed = !ownRevision && conflictEvidence !== undefined && observedDigest !== undefined &&
    conflictEvidence !== observedDigest;
  return {
    evidence: changed ? conflictEvidence : previous?.evidence ?? conflictEvidence ?? key,
    disposition: 'actionable',
    suppressed: !changed && (previous?.suppressed || (ownRevision && !previous)),
  };
}

function observe(state, event) {
  const { pass } = state;
  const number = pass.numbers?.[pass.index];
  assert(number === event.number && prNumber(number), 'Unexpected or out-of-order PR observation');
  const prior = state.prs[number] ?? emptyPR();
  assert(!state.attempt, 'An owner call is already in flight');
  if (event.snapshot?.eligible === false) return settled(pass, state, null, true);
  if (prior.uncertain) return incomplete(state, number, 'owner-reconciliation');
  if (!event.snapshot?.eligible) return incomplete(state, number, 'incomplete-read');
  const { snapshot, preflight, worktree } = event;
  const { revision, sourceKey, conflict, conflictEvidence, writable, queued } = snapshot;
  assert(revision?.number === number && isSha(revision.head?.sha) && isSha(revision.base?.sha) &&
    digest(sourceKey) && [conflict, writable, queued].every((v) => typeof v === 'boolean') &&
    (conflictEvidence === undefined || conflict && digest(conflictEvidence)),
  'Invalid candidate receipt');
  const classified = scopedFindings(snapshot, event.classification, prior, state.binding.actor.login);
  const conflictKey = fingerprint(['conflict', revision.id]);
  // Verify a fresh exact candidate and unchanged feedback set before handing off.
  const due = conflict || Object.values(classified).some(({ disposition }) => disposition === 'actionable');
  if (due && (!preflight?.eligible || !same(preflight.revision, revision) || preflight.sourceKey !== sourceKey ||
      preflight.conflict !== conflict || preflight.conflictEvidence !== conflictEvidence ||
      preflight.writable !== writable || preflight.queued !== queued)) {
    return incomplete(state, number, 'candidate-changed');
  }
  const checkpoint = prior.checkpoint;
  const owned = checkpoint && worktree?.kind === 'owned-checkpoint' && same(checkpoint, worktree.checkpoint) &&
    checkpoint.revision === fingerprint(revision) && checkpoint.run === state.run;
  const clean = ['new', 'owned-clean'].includes(worktree?.kind) && digest(worktree.fingerprint);
  const worktreeHold = ['dirty', 'foreign'].includes(worktree?.kind) ? worktree.kind : 'worktree-unverified';
  const unownedCheckpoint = checkpoint && !owned;
  const hold = unownedCheckpoint ? worktreeHold : !due ? null : !writable ? 'head-access' :
    queued ? 'queue-or-auto-merge' : !clean && !owned ? worktreeHold : null;
  const incompleteWorktree = unownedCheckpoint || hold === 'worktree-unverified';
  const recoveryKeys = checkpoint ? prior.checkpointAttempt?.keys ?? [] : null;

  const entries = { ...classified };
  const ownRevision = prior.effects.head === revision.head.sha && same(prior.effects.base, revision.base);
  const observed = { ...prior, findings: { ...prior.findings }, checkpointObservations: { ...prior.checkpointObservations } };
  const conflictPinned = recoveryKeys?.includes(conflictKey);
  if (conflict) {
    entries[conflictKey] = conflictFinding(prior.findings[conflictKey], prior.conflictEvidence,
      conflictEvidence, ownRevision, conflictKey);
  } else {
    if (conflictPinned) observed.checkpointObservations[conflictKey] = null;
    else delete observed.findings[conflictKey];
  }
  if (!conflictPinned) {
    if (!conflict) delete observed.conflictEvidence;
    else if (conflictEvidence !== undefined) observed.conflictEvidence = conflictEvidence;
  }
  const calls = [];
  let newActionable = false;
  let recoveryChanged = false;
  for (const [key, finding] of Object.entries(entries)) {
    const { receipt, unchanged, actionable, isNew } = findingUpdate(prior.findings[key], finding);
    const pinned = recoveryKeys?.includes(key);
    let reopened = false;
    if (pinned) {
      // Remember new activity without replacing the evidence that guards checkpoint recovery.
      const last = Object.hasOwn(prior.checkpointObservations ?? {}, key)
        ? prior.checkpointObservations[key] : prior.findings[key];
      const cadenceFinding = key === conflictKey
        ? conflictFinding(last, last === null ? undefined : last?.conflictDigest ?? prior.conflictEvidence,
          conflictEvidence, ownRevision, key) : finding;
      const cadence = findingUpdate(last, cadenceFinding);
      const conflictDigest = key === conflictKey ? conflictEvidence ?? last?.conflictDigest ??
        (last === null ? undefined : prior.conflictEvidence) : undefined;
      reopened = key === conflictKey && (last === null || last?.reopened === true ||
        cadence.isNew && last?.evidence !== undefined && cadenceFinding.evidence !== last.evidence);
      observed.checkpointObservations[key] = { ...cadence.receipt,
        ...(conflictDigest && { conflictDigest }), ...(reopened && { reopened }) };
      newActionable ||= cadence.isNew;
      recoveryChanged ||= reopened || actionable && !unchanged;
    } else {
      observed.findings[key] = receipt;
      newActionable ||= isNew;
    }
    if (actionable && !hold && !reopened && receipt.attempts < 3 && (checkpoint ? pinned && unchanged : !receipt.attempts)) {
      calls.push(key);
    }
  }
  if (Object.keys(observed.findings).length > 1000) {
    return incomplete(state, number, 'finding-ledger-limit');
  }
  pass.actionable ||= newActionable;
  if (incompleteWorktree || checkpoint && (!recoveryKeys.length || recoveryKeys.length !== calls.length)) {
    const reason = hold ?? 'owner-checkpoint';
    state.prs[number] = { ...observed, hold: reason };
    return settled(pass, state, prior.hold === reason ? null : { number, hold: reason },
      !incompleteWorktree && !recoveryChanged);
  }
  const current = { ...observed, revision, sourceKey, lastComplete: event.now, hold };
  if (conflictPinned && conflictEvidence !== undefined) current.conflictEvidence = conflictEvidence;
  state.prs[number] = current;
  if (!calls.length) {
    const reported = prior.hold === hold ? null : { number, hold };
    return settled(pass, state, reported, true);
  }
  const feedback = calls.filter((key) => key !== conflictKey);
  const owner = feedback.length ? 'address' : 'resolve';
  const attempt = { id: event.id, number, owner, revision, keys: calls, conflict: calls.includes(conflictKey) };
  assert(token(attempt.id), 'Missing unique owner attempt ID');
  state.attempt = attempt;
  for (const key of calls) current.findings[key].attempts++;
  return stepResult('owner', state, { request: {
    ...attempt, pr: `${githubRoot(state.binding)}/pull/${number}`,
    feedback: event.classification.filter(({ key }) => feedback.includes(key)).map(({ key, ids }) => ({ key, ids })),
    publication: owner === 'address' ? 'addressed-feedback-only' : 'off', watch: false,
    worktree: owned ? { checkpoint } : { fingerprint: worktree.fingerprint },
  } });
}

function settleOwner(state, event, retiresCheckpoint) {
  const current = state.prs[event.number];
  const attempt = state.attempt ?? current?.uncertain ?? current?.checkpointAttempt;
  assert(attempt && attempt.id === event.attempt && event.number === attempt.number,
    'Owner receipt is not for the pending attempt');
  assert(['verified', 'pending', 'no-effect', 'uncertain'].includes(event.outcome), 'Unknown owner outcome');
  const actual = event.effects ?? {};
  const handled = event.handled ?? [];
  const replies = actual.replies ?? [], threads = actual.threads ?? [];
  assert(Array.isArray(handled) && handled.every((key) => attempt.keys.includes(key)) &&
    [replies, threads].every((list) => Array.isArray(list) && list.length <= 1000 && list.every(token)) &&
    (actual.head === undefined || isSha(actual.head)) &&
    (attempt.owner === 'address' || (!replies.length && !threads.length)), 'Invalid owner effect receipt');
  assert(event.outcome !== 'no-effect' || (!handled.length && !replies.length && !threads.length && !actual.head),
    'No-effect receipt cannot contain effects');
  if (handled.length || actual.head || replies.length || threads.length) {
    for (const key of handled) current.findings[key].state = 'handled';
    const unique = (values) => [...new Set(values)].slice(-1000);
    current.effects = {
      replies: unique([...current.effects.replies, ...replies]),
      threads: unique([...current.effects.threads, ...threads]),
      head: actual.head ?? current.effects.head ?? null,
      base: actual.head ? attempt.revision.base : current.effects.base ?? null,
      attempt: attempt.id,
    };
  }
  if (event.checkpoint) {
    const cp = event.checkpoint;
    assert(event.outcome === 'pending' && token(cp.id) && digest(cp.worktree) && digest(cp.state) &&
      cp.run === state.run && cp.revision === fingerprint(attempt.revision), 'Checkpoint is not for the exact attempt');
    current.checkpoint = { id: cp.id, worktree: cp.worktree, state: cp.state, run: cp.run, revision: cp.revision };
    current.checkpointAttempt = attempt;
  } else if (retiresCheckpoint) {
    const conflictKey = fingerprint(['conflict', attempt.revision.id]);
    for (const [key, observation] of Object.entries(current.checkpointObservations ?? {})) {
      if (key === conflictKey && observation === null) {
        delete current.findings[key];
        delete current.conflictEvidence;
      } else if (observation) {
        const { conflictDigest, reopened, ...receipt } = observation;
        if (reopened || current.findings[key]?.evidence !== receipt.evidence) current.findings[key] = receipt;
        if (key === conflictKey) {
          if (conflictDigest === undefined) delete current.conflictEvidence;
          else current.conflictEvidence = conflictDigest;
        }
      }
    }
    delete current.checkpoint;
    delete current.checkpointAttempt;
    delete current.checkpointObservations;
  }
  if (event.outcome === 'uncertain') current.uncertain = attempt;
  else delete current.uncertain;
  if (!state.attempt) return stepResult('owner-reconciled', state);
  state.attempt = null;
  if (state.phase === 'stopped') {
    state.pass = null;
    return stepResult('owner-settled-after-stop', state);
  }
  return settled(state.pass, state, { number: attempt.number, outcome: event.outcome }, true);
}

// Propose one transition. The caller must commit it with the session-ledger CAS
// before using its returned effect; none of these transitions executes effects.
export function advance(prior, event) {
  const { scope } = event;
  assert(token(scope?.session) && isCanonicalGitHubRepository(scope.repository) && githubHost(scope.host) === scope.host,
    'Current session and canonical target required');
  if (prior && !same(exactScope(prior.binding), exactScope(scope))) return stepResult('foreign', prior);
  if (event.type === 'status') return stepResult('status', prior, { status: status(prior, event.jobs) });
  assert(timestamp(event.now), 'A current timestamp is required');
  if (event.type === 'start') {
    const { binding, watch, run, contract } = event;
    assert(same(exactScope(binding), exactScope(scope)) && token(binding.repoId) && token(binding.actor?.id) &&
      token(binding.actor?.login) && typeof binding.draft === 'boolean' && typeof watch === 'boolean' &&
      token(run) && isAbsolute(contract), 'Missing canonical start binding');
    if (prior && (!['stopped', 'finished'].includes(prior.phase) || !prior.retired || Boolean(prior.attempt) ||
      Object.values(prior.prs).some(outstanding))) {
      assert(same(prior.binding, binding), 'Existing run has different authority or draft policy');
      if (prior.phase === 'finished' && prior.retired && !prior.attempt && !prior.watch && !watch &&
          token(event.resumeAfter) && event.resumeAfter === prior.lastPass &&
          run !== prior.run && run !== prior.lastPass && contract === prior.contract) {
        verifyList(event.jobs);
        assert(!scopedJobs(event.jobs, scope).length, 'Existing native repository job requires reconciliation');
        return stepResult('scan', {
          ...structuredClone(prior), phase: 'scanning', pass: newPass(run, null), retired: false,
        });
      }
      return stepResult('status', prior, { status: status(prior, event.jobs) });
    }
    if (event.resumeAfter !== undefined) return stepResult('status', prior, { status: status(prior, event.jobs) });
    verifyList(event.jobs);
    if (watch) assert(!scopedJobs(event.jobs, scope).length, 'Existing native repository job requires reconciliation');
    assert(!prior || run !== prior.run, 'Fresh repository run ID required');
    const state = {
      binding: { ...exactScope(binding), repoId: binding.repoId, actor: { id: binding.actor.id, login: binding.actor.login },
        draft: binding.draft },
      phase: 'scanning', run, contract, watch, pass: newPass(run, null),
      prs: prior && same(prior.binding, binding) ? { ...prior.prs } : {},
      job: null, transition: null, attempt: null, lastComplete: null, retired: false,
    };
    return stepResult('scan', state);
  }
  if (!prior || prior.run !== event.run) return stepResult('ignore', prior);
  const state = structuredClone(prior);
  if (event.type === 'stop' || event.type === 'authority-changed') {
    if (state.phase === 'stopped' || state.phase === 'finished' && !Object.values(state.prs).some(outstanding)) {
      return stepResult('status', prior);
    }
    state.phase = 'stopped';
    state.stoppedReason = event.type;
    if (!state.attempt) state.pass = null;
    return stepResult('inactive', state);
  }
  if (event.type === 'receipt' && ['scheduling', 'stopped'].includes(state.phase) &&
      state.transition?.generation === event.generation && state.transition.requestedAt !== null) {
    if (state.transition.id === event.id && !event.noEffect && state.transition.id) return stepResult('receipt', prior);
    assert(!state.transition.id && (event.noEffect === true || (Number.isSafeInteger(event.id) && event.id > 0)),
      'Expected a verified native create outcome for the pending generation');
    if (event.noEffect) state.transition.requestedAt = null;
    else state.transition.id = event.id;
    return stepResult('receipt', state);
  }
  if (event.type === 'schedule' && (state.phase === 'scheduling' || state.phase === 'stopped' && !state.retired)) {
    return schedule(state, event);
  }
  if (event.type === 'tick') {
    const job = state.job;
    if (state.phase !== 'active' || !job || event.generation !== job.generation || event.id !== job.id ||
        event.now < job.due || !statusJob(state, event.jobs)) return stepResult('ignore', prior);
    state.phase = 'scanning';
    state.pass = newPass(job.generation, job.stage);
    return stepResult('scan', state);
  }
  if (event.type === 'settle') {
    if (state.phase === 'scanning' && state.pass.id !== event.pass) return stepResult('ignore', prior);
    const pr = state.prs[event.number];
    const retiresCheckpoint = pr?.checkpoint && same(pr.checkpoint, event.retiredCheckpoint) &&
      ['verified', 'no-effect'].includes(event.outcome) && !event.checkpoint;
    const reconcilesCheckpoint = retiresCheckpoint && pr.checkpointAttempt?.id === event.attempt;
    if (state.attempt || pr?.uncertain || reconcilesCheckpoint) return settleOwner(state, event, retiresCheckpoint);
    return stepResult('ignore', prior);
  }
  if (state.phase !== 'scanning' || state.pass?.id !== event.pass) return stepResult('ignore', prior);
  const pass = state.pass;
  if (event.type === 'discover') {
    assert(pass.numbers === null && Array.isArray(event.numbers) && event.numbers.length <= 100 &&
      event.numbers.every((number, i, all) => prNumber(number) && (!i || all[i - 1] < number)),
    'Expected bounded, ordered discovery receipt');
    pass.numbers = [...event.numbers];
    const eligible = new Set(pass.numbers.map(String));
    const evictable = Object.keys(state.prs).filter((number) =>
      !eligible.has(number) && !state.prs[number].uncertain && !state.prs[number].checkpoint);
    evictable.sort((a, b) => (state.prs[a].lastComplete ?? 0) - (state.prs[b].lastComplete ?? 0));
    let remaining = Object.keys(state.prs).length + pass.numbers.filter((n) => !state.prs[n]).length;
    for (const number of evictable) {
      if (remaining <= 250) break;
      delete state.prs[number];
      remaining--;
    }
    return stepResult('inspect', state);
  }
  if (event.type === 'observe') {
    assert(pass.numbers?.[pass.index] === event.number && prNumber(event.number) && !state.attempt,
      'Unexpected or out-of-order PR observation');
    if (!state.prs[event.number] && Object.keys(state.prs).length >= 250) {
      return settled(pass, state, { number: event.number, hold: 'pr-ledger-limit' }, false);
    }
    return observe(state, event);
  }
  if (event.type === 'finish') {
    assert(!state.attempt && (pass.numbers === null || pass.index === pass.numbers.length), 'Pass has outstanding work');
    const complete = pass.numbers !== null && pass.complete;
    if (complete) state.lastComplete = event.now;
    state.lastPass = pass.id;
    state.pass = null;
    if (!state.watch) {
      state.phase = 'finished';
      state.retired = true;
      return stepResult('finished', state, { complete });
    }
    assert(token(event.generation) && event.generation !== pass.id, 'Fresh schedule generation required');
    const stage = pass.stage === null || pass.actionable ? 0 :
      complete ? Math.min(pass.stage + 1, waits.length - 1) : pass.stage;
    state.phase = 'scheduling';
    state.transition = { generation: event.generation, stage, requestedAt: null };
    return stepResult('schedule', state, { complete, actionable: pass.actionable });
  }
  return stepResult('ignore', prior);
}

async function main({ op, input }) {
  const gh = (args, body) => JSON.parse(execFileSync('gh', args, {
    input: body === undefined ? undefined : JSON.stringify(body), encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 16 * 1024 * 1024, timeout: 30_000,
  }));
  switch (op) {
    case 'parse': return parseRepoInvocation(input.argv, input.remote);
    case 'bind': return bindGitHub(gh, input.target, input.previous);
    case 'discover': return discoverPulls(gh, input.binding, input.binding.draft);
    case 'inspect': return inspectPull(gh, input.binding, input.binding.draft, input.number);
    case 'fingerprint': return fingerprint(input);
    case 'advance': return advance(input.state, {
      now: Date.now(), run: randomUUID(), id: randomUUID(), generation: randomUUID(), ...input.event,
    });
    default: throw new Error('Unsupported Address repository helper operation');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    console.log(JSON.stringify(await main(JSON.parse(readFileSync(0, 'utf8')))));
  } catch (error) {
    // Do not echo gh's args, output or source data on errors.
    console.log(JSON.stringify({
      error: error instanceof AuthorityChanged ? 'authority-changed' : 'unverified',
      reason: error instanceof assert.AssertionError ? error.message : undefined,
    }));
    process.exitCode = 1;
  }
}
