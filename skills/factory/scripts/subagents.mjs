import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ghApiArgs, githubHost, githubRoot, storedGitHubHost } from '../../setup-repo/scripts/github-target.mjs';
import { issueSelector, normalizeFactoryStart, routeFactoryStart } from './intake.mjs';
import { modelPanelGrant, modelPanelGrants, pinPanelScheduling } from './panel-scheduling.mjs';
import { initializeFactoryGlobalDefaults, resolveTargetFactoryProfile } from './phase-config.mjs';
import { createParentReset } from './reset-parent.mjs';
import { createResetFormHost } from './reset-host.mjs';
import { digest, openRecords } from './session-records.mjs';
import { defaultLogDirectory, flushSubagentLog, formatSubagentProgress, isProgressBlocker, progressCodes,
  projectProgress, safeId, safeLinks, safeUsage, whole } from './subagent-progress.mjs';

const sha = (value) => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const fingerprint = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const number = (value) => whole(value) && value > 0;
const roles = ['coordinator', 'planning', 'implementation', 'review', 'proof', 'delivery'];
const effects = ['checkout', 'plan-comment', 'source', 'push', 'pull-request', 'review-comment', 'ready', 'queue', 'merge'];
const prerequisites = ['launch', 'nesting', 'capacity', 'model', 'effort', 'acceptance', 'plan', 'writer', 'candidate',
  'review', 'proof', 'policy', 'validation', 'queue', 'credentials'];
const progress = new Set(progressCodes.filter((code) => !['admitted', 'reserved', 'launched', 'ready', 'starting',
  'running', 'settled', 'draft', 'ready_pr', 'merged', 'blocked'].includes(code)));
const same = (left, right) => left?.host === right?.host && left?.repository === right?.repository;
const nativeKey = (target) => {
  const stored = storedGitHubHost(target.host);
  return `kickoff:${stored ? `host-${digest([stored, target.repository])}` : target.repository}#${target.issue}`;
};
const batchMember = (target) => `v2:batch-member:${digest(`${target.host}/${target.repository}#${target.issue}`)}`;
const runPrefix = 'event:';
const rosterPrefix = 'roster:';
const resetFenceReason = 'An exact native Factory reset is in progress or unsettled; reconcile it in the original session before admitting subagents.';
const recoveryFenceReason = 'An exact subagent recovery is in progress or unsettled; inspect the original item before resetting or admitting work.';
const fenceReason = ({ kind }) => ({
  reset: resetFenceReason, recovery: recoveryFenceReason,
  stop: 'An explicit stop is in progress or unsettled; reconcile its exact receipt in the original session.',
  admission: 'An admission is in progress or unsettled; reconcile the original preparation before resetting.',
})[kind];
const seqKey = (index) => String(index).padStart(6, '0');
const idCompare = (a, b) => a.localeCompare(b);
const triageBinding = (binding, issue, receipt) =>
  digest([binding.sessionId, binding.id, binding.host, binding.repository, binding.selectionSource, issue, receipt]);

function assertWorkspace(path) {
  assert(typeof path === 'string' && isAbsolute(path) && lstatSync(path).isDirectory(), 'Verified native session workspace is required');
  const actual = realpathSync(path);
  for (let dir = actual; ; dir = dirname(dir)) {
    assert(!lstatSync(join(dir, '.git'), { throwIfNoEntry: false }), 'Factory state must be outside any source checkout');
    if (dirname(dir) === dir) break;
  }
  return actual;
}

function sequence(records, prefix, base, reduce) {
  const { entries, incomplete } = records.scanEntries((key) => key.startsWith(prefix));
  assert(!incomplete, 'Factory control records are incomplete; reconcile the original owner');
  entries.sort((a, b) => idCompare(a.key, b.key));
  assert(entries.length < 999_999, 'Factory control records exceed the bounded sequence');
  for (let i = 0; i < entries.length; i++) {
    const { key, value } = entries[i];
    assert(key === `${prefix}${seqKey(i)}`, 'Factory control sequence has a missing or foreign record');
    reduce(base, value, i);
  }
  return { value: base, next: `${prefix}${seqKey(entries.length)}`, revision: entries.length };
}

function inspectNative(records, target) {
  const key = nativeKey(target), v2 = `v2:${key}`, member = batchMember(target);
  const { entries, incomplete } = records.scanEntries((name) => name === key || name.startsWith(`${key}:`) ||
    name === v2 || name.startsWith(`${v2}:`) || name === member || name.startsWith(`${member}:after:`) ||
    /^batch:kickoff:/.test(name) || /^v2:batch:[a-f0-9]{64}$/.test(name));
  const matches = (scope) => scope?.issue === target.issue && scope.repository === target.repository &&
    githubHost(scope.host) === target.host;
  const owners = new Map();
  for (const { key: name, value } of entries) {
    if (name.startsWith(`batch:kickoff:`)) {
      if (value.binding?.batch?.issues?.some(matches)) owners.set('native-v1', { route: 'native-v1' });
    } else if (name.startsWith('v2:batch:')) {
      if (same({ host: githubHost(value.host), repository: value.repository }, target) &&
          (value.issues?.includes(target.issue) || value.issues?.some(matches) ||
            value.items?.some(matches) || value.slots?.some(({ scope }) => matches(scope)))) {
        owners.set('native-v2', { route: 'native-v2', batchId: name.slice(9) });
      }
    } else if (name === member || name.startsWith(`${member}:after:`)) {
      owners.set('native-v2', { route: 'native-v2', ...(fingerprint(value.batchId) && { batchId: value.batchId }) });
    } else if (name === v2 || name.startsWith(`${v2}:`)) {
      owners.set('native-v2', { route: 'native-v2', ...(safeId(value.runId) && { runId: value.runId }) });
    } else {
      owners.set('native-v1', { route: 'native-v1' });
    }
  }
  return { owners: [...owners.values()], incomplete };
}

function findNativeTarget(records, target, sessionId) {
  if (!safeId(target)) return null;
  const { entries, incomplete } = records.scanEntries((name) => name.startsWith('v2:kickoff:') ||
    name.endsWith(':native') || name === `v2:batch:${target}`);
  if (incomplete) return { status: 'held', reason: 'Existing native owner records are incomplete.' };
  const found = entries.flatMap(({ key, value }) => {
    if (key === `v2:batch:${target}` && value.request?.sessionId === sessionId) {
      return [{ route: 'native-v2', batchId: target }];
    }
    if (value.runId !== target) return [];
    if (key.startsWith('v2:kickoff:') && value.admission?.request?.sessionId === sessionId) {
      return [{ route: 'native-v2', runId: target }];
    }
    if (/^(?:batch:)?kickoff:.*:native$/.test(key)) return [{ route: 'native-v1', runId: target }];
    return [];
  });
  if (!found.length) return null;
  if (new Set(found.map(digest)).size > 1) return { status: 'held', reason: 'Multiple existing native owners match this target.' };
  return { status: 'existing', ...found[0], reason: 'Use only the original owner’s compatibility status or resume path.' };
}

function selectIssues(request, selected) {
  if (request.selection === 'explicit') {
    assert(selected === undefined, 'Explicit Factory selectors cannot be replaced by triage results');
    return request.issues;
  }
  assert(Array.isArray(selected) && selected.length === 1 && number(selected[0]), 'Verify the bounded triaged issue selection first');
  return selected.map((issue) => ({ ...request.target, issue }));
}

function defaultTargetRead(target, issues) {
  const read = (endpoint) => JSON.parse(execFileSync('gh', ghApiArgs(target, endpoint, '--method', 'GET'),
    { encoding: 'utf8', timeout: 45_000, maxBuffer: 8 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }));
  const root = `repos/${target.repository}`;
  const repo = read(root), actor = read('user');
  assert(repo.full_name?.toLowerCase() === target.repository && repo.html_url?.toLowerCase() === githubRoot(target) &&
    repo.permissions?.push === true && safeId(actor.login), 'Verify the canonical GitHub target and original writer');
  const base = repo.default_branch;
  assert(typeof base === 'string' && base.length <= 200 && !/[\s\\?#%]/.test(base), 'Verify the actual base branch');
  const ref = read(`${root}/branches/${encodeURIComponent(base)}`);
  assert(ref.name === base && sha(ref.commit?.sha), 'Verify the actual base commit');
  for (const { issue } of issues) {
    const record = read(`${root}/issues/${issue}`);
    assert(record.number === issue && record.state === 'open' && !record.pull_request &&
      record.html_url?.toLowerCase() === `${githubRoot(target)}/issues/${issue}`, 'Verify the exact open Factory issue');
  }
  return { base, baseSha: ref.commit.sha, actor: actor.login, access: repo.permissions.admin === true ? 'admin' :
    repo.permissions.maintain === true ? 'maintain' : 'write' };
}

function checkHost(capabilities, maxAgents) {
  assert(capabilities?.launch === true && capabilities?.message === true && capabilities?.observe === true &&
    number(capabilities.maxDepth) && capabilities.maxDepth >= 2 &&
    number(capabilities.maxConcurrent) && capabilities.maxConcurrent >= maxAgents * 2,
  'Verify native agent launch, messaging, observation, nesting depth and coordinator/phase capacity');
}

function caseInfo(state, issue) {
  const item = state.items.get(issue);
  assert(item, 'Factory issue has no admitted item in this run');
  return item;
}

function checkExpected(context, act) {
  assert(act.protocol === context.capabilityProtocol && act.sessionId === context.sessionId &&
    act.runId === context.id, 'Foreign session, run or capability protocol');
}

function pinnedModel(act, pending) {
  const native = act.native;
  assert(native?.agentId === pending.agentId && native.model === pending.model.id &&
    (native.effectiveEffort === undefined || native.effectiveEffort === pending.model.effort) &&
    (native.effectiveEffort !== undefined || native.acceptedEffort === pending.model.effort),
  'Reconcile the exact native agent and pinned model/effort; do not substitute another selection');
  return { ...pending.model, selection: native.effectiveEffort === undefined ? 'accepted' : 'observed' };
}

function observationFingerprint(act) {
  const { at, usage, blockerProjection, ...rest } = act;
  return digest([rest, usage?.state === 'measured' ? usage : usage?.state ?? null]);
}

function observedCoordinator(phase, native) {
  return native?.status === 'idle' && native.agentId === phase.agentId && native.handoff === phase.handoff &&
    native.model === phase.model.id && (native.effectiveEffort == null || native.effectiveEffort === phase.model.effort);
}

function currentProgressBlocker(item) {
  let latest;
  for (const phase of item.phases.values()) {
    const observed = phase.progressBlocker;
    if (observed && (!latest || observed.revision > latest.revision)) latest = observed;
  }
  return latest;
}

function clearProgressBlockers(item, matches = () => true) {
  for (const phase of item.phases.values()) if (matches(phase)) delete phase.progressBlocker;
}

function retainedBlocker(item, projection) {
  // Replay accumulates facts independently of the projection chosen for each historical event.
  const fact = [...(item.progressFacts?.values() ?? [])].at(-1);
  return fact && { ...fact, resolution: { revision: fact.revision, subject: fact.subject }, projection };
}

function retireProgressFacts(item, matches) {
  for (const [revision, fact] of item.progressFacts ?? []) if (matches(fact)) item.progressFacts.delete(revision);
}

function applyAction(binding, state, act, id, replay = false) {
  checkExpected(binding, act);
  assert(number(act.at) && act.at >= binding.startedAt && act.at >= state.lastAt, 'Factory timestamps must not move backwards');
  state.lastAt = act.at;
  if (act.kind === 'admit') {
    assert(act.owner === binding.sessionId && !state.items.has(act.issue) &&
      binding.issues[state.items.size] === act.issue && !binding.stopped?.has(act.issue),
      'Only admit the next authorized issue; do not replace a retained member');
    assert(![...state.items.values()].some((item) => item.terminal === 'blocked'),
      'An earlier admitted issue is blocked; do not advance the batch');
    assert(number(act.slot) && act.slot <= binding.maxAgents && number(act.generation) &&
      sha(act.baseSha) && sha(act.headSha) && fingerprint(act.checkout) && act.worktree && act.branch,
      'Verify the exact checkout, candidate and reserved slot');
    const checkoutKey = (value) => process.platform === 'win32' ? resolve(value).toLowerCase() : resolve(value);
    assert(![...state.items.values()].some((row) => row.branch.toLowerCase() === act.branch.toLowerCase() ||
      checkoutKey(row.worktree) === checkoutKey(act.worktree)), 'Another issue owns this worktree or branch');
    const prior = [...state.items.values()].findLast((item) => item.slot === act.slot);
    assert(prior ? prior.terminal && prior.generation + 1 === act.generation : act.generation === 1,
      'The original slot is still occupied or the generation is wrong');
    const item = { issue: act.issue, ordinal: state.items.size + 1, slot: act.slot, generation: act.generation,
      startedAt: act.at, baseSha: act.baseSha, headSha: act.headSha, checkout: act.checkout,
      worktree: act.worktree, branch: act.branch,
      phases: new Map(), corrections: 0, events: [], usage: new Map() };
    state.items.set(act.issue, item);
    item.events.push(projectProgress(binding, item, { id, kind: act.kind, at: act.at, code: 'admitted' }));
    return;
  }
  const item = caseInfo(state, act.issue);
  assert(item.slot === act.slot && item.generation === act.generation &&
    (!item.terminal || item.terminal === 'blocked' && act.kind === 'reopen'), 'Foreign or settled Factory slot');
  const coordinator = [...item.phases.values()].findLast(({ role }) => role === 'coordinator');
  const activeWorkers = [...item.phases.values()].filter(({ role, status }) => role !== 'coordinator' && status !== 'settled');
  if (act.kind === 'reopen') {
    assert(act.owner === binding.sessionId && item.terminal === 'blocked' && item.blocker.receipt === act.blocker &&
      act.headSha === item.headSha && act.baseSha === item.baseSha && fingerprint(act.evidence) &&
      act.evidence !== item.blocker.evidence && !item.recoveryEvidence?.has(act.evidence) &&
      activeWorkers.length === 0 && !item.queuePending && state.turn?.issue !== item.issue,
    'Reconcile the exact blocked item, current candidate, and fresh evidence before continuing');
    if (coordinator) {
      assert(coordinator.status === 'settled' && !coordinator.effect, 'Original coordinator is not verifiably quiescent');
      if (coordinator.agentId) {
        assert(observedCoordinator(coordinator, act.native), 'Verify the same live, idle coordinator on the original handoff');
        if (coordinator.model.selection === 'requested') coordinator.model = pinnedModel(act, coordinator);
        Object.assign(coordinator, { status: 'ready', start: undefined, recoveryEvidence: act.evidence });
      } else {
        assert(coordinator.aborted, 'Original unacknowledged launch is not proven absent');
        item.abortedCoordinator = coordinator.id;
      }
    }
    (item.recoveryEvidence ??= new Set()).add(act.evidence);
    item.terminal = undefined;
    clearProgressBlockers(item);
    item.progressFacts?.clear();
    item.events.push(projectProgress(binding, item, { id, kind: act.kind, at: act.at, code: 'resumed', links: item.links,
      usage: item.usage.get('feature') }));
    return coordinator?.agentId ? { handoff: coordinator.handoff, agentId: coordinator.agentId, attempt: coordinator.id,
      phaseGeneration: coordinator.generation, model: coordinator.model } : {};
  }
  if (['grant-merge', 'release-merge'].includes(act.kind)) {
    assert(binding.endpoint === 'merge' && act.owner === binding.sessionId && act.executor === coordinator?.agentId &&
      item.pr && act.pr === item.pr && act.headSha === item.headSha && act.baseSha === item.baseSha &&
      safeId(act.turn) && fingerprint(act.evidence), 'Merge turn requires current candidate, original executor and verified evidence');
    if (act.kind === 'grant-merge') {
      assert(!state.turn && !item.queuePending, 'The original merge turn is still occupied');
      state.turn = { issue: act.issue, id: act.turn, executor: act.executor };
    } else {
      assert(state.turn?.id === act.turn && state.turn.issue === act.issue && act.quiescent === true &&
        !activeWorkers.some((worker) => worker.effect) &&
        (!item.queuePending || act.outcome === 'verified'), 'Reconcile queue or merge effects before releasing the exact turn');
      item.queuePending = false;
      state.turn = null;
    }
    item.events.push(projectProgress(binding, item, { id, kind: act.kind, at: act.at,
      code: 'running', links: item.links, usage: item.usage.get('feature'),
      blocker: act.blockerProjection >= 2 ? retainedBlocker(item, act.blockerProjection) : undefined }));
    return;
  }
  if (act.kind === 'terminal') {
    assert(act.owner === binding.sessionId && activeWorkers.length === 0 &&
      (coordinator?.status === 'settled' || !coordinator && act.code === 'blocked') &&
      ['draft', 'ready_pr', 'merged', 'blocked'].includes(act.code) && fingerprint(act.evidence) &&
      !item.queuePending && state.turn?.issue !== item.issue &&
      (act.code === 'blocked' || item.links?.pr && act.code === ({ draft: 'draft', ready: 'ready_pr', merge: 'merged' })[binding.endpoint]),
      'Verify the selected endpoint and settle the exact worker and coordinator before releasing this slot');
    item.terminal = act.code;
    if (act.code === 'blocked') item.blocker = { evidence: act.evidence,
      receipt: digest([binding.id, item.issue, item.slot, item.generation, id, act.evidence]) };
    const last = [...item.phases.values()].findLast((phase) => phase.role !== 'coordinator') ?? coordinator;
    item.events.push(projectProgress(binding, item, { id, kind: act.kind, at: act.at, code: act.code, links: item.links,
      ...(last && { phase: last.role, attempt: last.id, model: last.model, phaseStart: last.since }),
      blocker: act.code !== 'blocked' ? undefined : act.blockerProjection >= 2 ? retainedBlocker(item, act.blockerProjection) :
        act.blockerProjection === 1 ? currentProgressBlocker(item) : undefined,
      usage: item.usage.get('feature') }));
    return;
  }
  assert(safeId(act.attempt), 'Exact phase attempt is required');
  let phase = item.phases.get(act.attempt);
  assert(act.owner === ((phase?.role ?? act.role) === 'coordinator' ? binding.sessionId : coordinator?.agentId),
    'Foreign executor or parent');
  let code = act.kind;
  if (act.kind === 'reserved') {
    assert(!phase && roles.includes(act.role) && number(act.phaseGeneration) && act.headSha === item.headSha &&
      act.baseSha === item.baseSha, 'Attempt must bind a fresh ID, role, generation and exact candidate');
    const prior = [...item.phases.values()].filter(({ role }) => role === act.role);
    if (act.role === 'coordinator') {
      assert((!coordinator || item.abortedCoordinator === coordinator.id) && act.phaseGeneration === prior.length + 1,
        'Only one coordinator is allowed per issue; verify that any prior launch did not occur');
      item.abortedCoordinator = undefined;
    } else {
      assert(coordinator?.status === 'running' && act.executor === coordinator.agentId && !coordinator.effect,
        'Verify the running coordinator and settle its pending effects first');
      const slots = modelPanelGrant(binding.allocation, { allocationFingerprint: binding.grantFingerprint, slot: String(item.slot),
        generation: item.generation, ...(item.generation > 1 && { prior: {
          allocationFingerprint: binding.grantFingerprint, slot: String(item.slot), generation: item.generation - 1,
          status: 'settled', source: 'verified prior item settlement',
        } }) });
      assert(act.lens ? act.role === 'review' && safeId(act.lens) && activeWorkers.every((row) => row.lens && row.lens !== act.lens) &&
        activeWorkers.length < slots.length : activeWorkers.length === 0, 'Another phase or review panel owns this feature');
      assert(act.phaseGeneration === prior.length + 1, 'Do not replay or skip a phase generation');
    }
    const pinned = binding.profile.phases[act.role];
    assert(!act.escalate || pinned.escalationEffort, 'No escalation is pinned for this role');
    const model = { id: pinned.model, effort: act.escalate ? pinned.escalationEffort : pinned.reasoningEffort, selection: 'requested' };
    const handoff = digest([binding.id, act.issue, act.slot, act.generation, act.protocol, binding.profile.configFingerprint,
      binding.authority, item.checkout, act.attempt, act.role, act.phaseGeneration, act.lens ?? null,
      act.baseSha, act.headSha, act.executor ?? null, model]);
    phase = { id: act.attempt, role: act.role, generation: act.phaseGeneration, owner: act.owner, model,
      handoff, since: act.at, status: 'reserved', ...(act.lens && { lens: act.lens }) };
    item.phases.set(act.attempt, phase);
  } else {
    assert(phase && act.phaseGeneration === phase.generation && act.handoff === phase.handoff,
      'Verify the exact phase generation and handoff before recording activity');
    if (act.kind === 'aborted') {
      assert(['reserved', 'launched', 'ready', 'starting'].includes(phase.status) && act.agentId === phase.agentId &&
        act.start === phase.start && act.quiescent === true && fingerprint(act.receipt),
        'Require verified settlement of the exact attempt and no start or write effect');
      phase.status = 'settled';
      phase.aborted = true;
      code = 'settled';
    } else if (act.kind === 'launched') {
      assert(phase.status === 'reserved' && safeId(act.agentId) && fingerprint(act.receipt) &&
        ![...state.items.values()].some((row) => [...row.phases.values()].some((p) => p.agentId === act.agentId)),
      'Reconcile the reserved launch through the exact native agent receipt');
      Object.assign(phase, { status: 'launched', agentId: act.agentId });
    } else {
      assert(act.agentId === phase.agentId, 'Foreign native agent');
      if (act.kind === 'ready') {
        assert(phase.status === 'launched' && fingerprint(act.receipt), 'Readiness must corroborate the one native launch');
        Object.assign(phase, { status: 'ready', model: pinnedModel(act, phase) });
      } else if (act.kind === 'starting') {
        assert(phase.status === 'ready' && safeId(act.start) && !phase.starts?.has(act.start) && fingerprint(act.evidence) &&
          (!phase.recoveryEvidence || phase.recoveryEvidence === act.evidence), 'Bind a fresh separate start and current owner gates');
        (phase.starts ??= new Set()).add(act.start);
        Object.assign(phase, { status: 'starting', start: act.start });
      } else {
        assert(act.start === phase.start && phase.start, 'Verify the separate bound start');
        switch (act.kind) {
          case 'running':
            assert(phase.status === 'starting' && fingerprint(act.receipt), 'Verify native start delivery; do not resend uncertain work');
            phase.status = 'running';
            if (phase.role !== 'coordinator') clearProgressBlockers(item, (old) =>
              old !== phase && old.role !== 'coordinator' && (!phase.lens || !old.lens));
            break;
          case 'intent':
            assert(phase.status === 'running' && !phase.effect && effects.includes(act.effect) && safeId(act.effectId) &&
              !item.effectIds?.has(act.effectId) && !phase.lens &&
              ({ checkout: 'coordinator', 'plan-comment': 'planning', source: 'implementation', push: 'implementation',
                'pull-request': 'implementation', 'review-comment': 'review', ready: 'delivery', queue: 'delivery',
                merge: 'delivery' })[act.effect] === phase.role &&
              (phase.role !== 'coordinator' || activeWorkers.length === 0) &&
              (act.effect !== 'ready' || binding.endpoint !== 'draft') &&
              (!['queue', 'merge'].includes(act.effect) || binding.endpoint === 'merge' && !item.queuePending &&
                state.turn?.issue === item.issue && state.turn.id === act.turn),
              'Another write is pending, the effect is outside the endpoint, or this is a read-only lens');
            (item.effectIds ??= new Set()).add(act.effectId);
            phase.effect = { kind: act.effect, id: act.effectId };
            code = 'running';
            break;
          case 'effect-settled':
            assert(phase.status === 'running' && phase.effect?.id === act.effectId &&
              ['verified', 'verified-no-effect'].includes(act.outcome) && fingerprint(act.receipt),
              'Reconcile the exact previous effect with positive evidence, not an idle agent or an absent reply');
            if (act.headSha !== undefined || act.baseSha !== undefined) {
              assert(act.outcome === 'verified' && phase.role === 'implementation' && sha(act.headSha) && sha(act.baseSha),
                'Only the implementation owner can advance the exact candidate');
              if (act.headSha !== item.headSha || act.baseSha !== item.baseSha) {
                for (const kind of ['commit', 'validation', 'review', 'proof']) delete item.links?.[kind];
                clearProgressBlockers(item);
                retireProgressFacts(item, (fact) => fact.candidate &&
                  (fact.headSha !== act.headSha || fact.baseSha !== act.baseSha));
              }
              Object.assign(item, { headSha: act.headSha, baseSha: act.baseSha });
            }
            if (number(act.pr)) {
              assert((item.pr === undefined || item.pr === act.pr) && act.outcome === 'verified',
                'A phase cannot replace the original verified PR');
              item.pr = act.pr;
            }
            if (phase.effect.kind === 'queue' && act.outcome === 'verified') item.queuePending = true;
            if (act.repair === true) {
              assert(phase.role === 'implementation' && phase.effect.kind === 'source' &&
                item.corrections < binding.profile.limits.correctionCycles, 'Corrections must keep the original limit');
              item.corrections++;
            }
            if (phase.progressBlocker?.code === 'effect-unknown' && phase.progressBlocker.effectId === act.effectId) {
              delete phase.progressBlocker;
            }
            retireProgressFacts(item, (fact) => fact.code === 'effect-unknown' && fact.effectId === act.effectId);
            phase.effect = null;
            code = 'running';
            break;
          case 'progress':
            assert(phase.status === 'running' && progress.has(act.code) && safeId(act.observation) &&
              !phase.observations?.has(act.observation), 'Unknown progress state, duplicate observation or inactive phase');
            code = act.code;
            if (isProgressBlocker(code)) {
              phase.progressBlocker = { code, prerequisite: act.prerequisite, phase: phase.role, attempt: phase.id,
                revision: id, effectId: phase.effect?.id };
              (item.progressFacts ??= new Map()).set(id, { ...phase.progressBlocker, observation: act.observation,
                subject: digest([binding.id, item.issue, item.slot, item.generation, phase.id, act.observation, id]),
                lens: phase.lens, headSha: item.headSha, baseSha: item.baseSha,
                candidate: code === 'validation-failed' ||
                  (code === 'evidence-missing' && ['candidate', 'validation', 'review', 'proof'].includes(act.prerequisite)) });
            } else delete phase.progressBlocker;
            break;
          case 'blocker-resolved': {
            const fact = item.progressFacts?.get(act.blockerRevision);
            const legacy = replay && act.blockerProjection === 2 && act.blockerSubject === undefined;
            assert(phase.status === 'running' && fact && fact.code !== 'effect-unknown' &&
              (legacy ? fact.observation === act.observation : fact.subject === act.blockerSubject) && fact.code === act.code &&
              fact.phase === phase.role && fact.lens === phase.lens &&
              fact.prerequisite === act.prerequisite &&
              (!legacy && !fact.candidate || fact.headSha === act.headSha && fact.baseSha === act.baseSha) &&
              item.headSha === act.headSha && item.baseSha === act.baseSha && act.outcome === 'verified' &&
              fingerprint(act.receipt) && !item.progressResolutionReceipts?.has(act.receipt),
            'Require the bound phase owner’s verified resolution of the exact blocker observation and candidate');
            (item.progressResolutionReceipts ??= new Set()).add(act.receipt);
            item.progressFacts.delete(act.blockerRevision);
            code = 'running';
            break;
          }
          case 'settled':
            assert(phase.status === 'running' && !phase.effect && act.quiescent === true && fingerprint(act.receipt) &&
              (phase.role !== 'coordinator' || activeWorkers.length === 0),
              'Settle the exact worker, commands and pending effects before releasing capacity');
            phase.status = 'settled';
            break;
          default: assert.fail('Unknown Factory action');
        }
      }
    }
  }
  const links = safeLinks({ ...binding, issue: item.issue }, act.links, item.pr);
  if (Object.keys(links).length) {
    assert(fingerprint(act.linkEvidence) || act.kind === 'effect-settled', 'Links must have current verification evidence');
    item.links = { ...item.links, ...links };
  }
  let usage = act.usage;
  if (usage?.state === 'measured') {
    const key = usage.scope === 'feature' ? 'feature' : phase.id;
    const prior = item.usage.get(key);
    if (usage.scope === 'feature' && phase.role !== 'coordinator' || prior &&
      (usage.asOf <= prior.asOf || usage.nanoAiu < prior.nanoAiu)) usage = undefined;
    if (usage && safeUsage(usage, act.at).state === 'measured') item.usage.set(key, usage);
    else usage = prior;
  }
  const blocker = act.blockerProjection >= 2 ? retainedBlocker(item, act.blockerProjection) :
    act.blockerProjection === 1 && act.kind === 'settled' ? currentProgressBlocker(item) : undefined;
  const event = projectProgress(binding, item, { id, kind: act.kind, at: act.at, code, phase: phase.role,
    attempt: act.attempt, model: phase.model, phaseStart: phase.since, links: item.links, usage, blocker,
    prerequisite: act.blockerProjection >= 2 && blocker ? blocker.prerequisite : act.prerequisite });
  item.events.push(event);
  if (act.kind === 'progress') (phase.observations ??= new Map()).set(act.observation, { fingerprint: observationFingerprint(act), event });
  if (replay) return;
  return { handoff: phase.handoff, ...(phase.lens && { lens: phase.lens }), model: phase.model };
}

const actionFields = Object.freeze({
  admit: ['checkout', 'headSha', 'baseSha', 'worktree', 'branch', 'preparation'],
  reopen: ['headSha', 'baseSha', 'blocker', 'evidence', 'native'],
  'grant-merge': ['pr', 'turn', 'executor', 'headSha', 'baseSha', 'evidence'],
  'release-merge': ['pr', 'turn', 'executor', 'headSha', 'baseSha', 'evidence', 'quiescent', 'outcome'],
  reserved: ['attempt', 'phaseGeneration', 'role', 'lens', 'headSha', 'baseSha', 'executor', 'escalate'],
  aborted: ['attempt', 'phaseGeneration', 'handoff', 'agentId', 'start', 'quiescent', 'receipt'],
  launched: ['attempt', 'phaseGeneration', 'handoff', 'agentId', 'receipt'],
  ready: ['attempt', 'phaseGeneration', 'handoff', 'agentId', 'receipt', 'native'],
  starting: ['attempt', 'phaseGeneration', 'handoff', 'agentId', 'start', 'evidence'],
  running: ['attempt', 'phaseGeneration', 'handoff', 'agentId', 'start', 'receipt'],
  intent: ['attempt', 'phaseGeneration', 'handoff', 'agentId', 'start', 'effect', 'effectId', 'turn'],
  'effect-settled': ['attempt', 'phaseGeneration', 'handoff', 'agentId', 'start', 'effectId', 'outcome', 'receipt',
    'pr', 'headSha', 'baseSha', 'repair', 'links'],
  progress: ['attempt', 'phaseGeneration', 'handoff', 'agentId', 'start', 'code', 'observation', 'links', 'linkEvidence', 'usage', 'prerequisite'],
  'blocker-resolved': ['attempt', 'phaseGeneration', 'handoff', 'agentId', 'start', 'blockerRevision', 'blockerSubject', 'code',
    'prerequisite', 'headSha', 'baseSha', 'outcome', 'receipt'],
  settled: ['attempt', 'phaseGeneration', 'handoff', 'agentId', 'start', 'quiescent', 'receipt'],
  terminal: ['code', 'evidence'],
});
const idFields = ['owner', 'attempt', 'agentId', 'start', 'effectId', 'executor', 'lens', 'turn', 'observation'];
const hashFields = ['checkout', 'handoff', 'receipt', 'evidence', 'linkEvidence', 'blocker', 'blockerSubject', 'preparation'];
const allowedOutcomes = ['verified', 'verified-no-effect'];
const efforts = ['low', 'medium', 'high', 'xhigh', 'max'];
const selectionOnly = (request) => ({ route: request.route, target: request.target, scope: request.issues.map(({ issue }) => issue),
  endpoint: request.endpoint, ship: request.ship, selection: request.selection, limit: request.limit ?? null,
  mode: request.mode, maxAgents: request.maxAgents, reviewLensConcurrency: request.reviewLensConcurrency ?? null });

function normalizeAction(binding, state, input, at) {
  const { kind } = input;
  assert(Object.hasOwn(actionFields, kind) && safeId(input.owner), 'Unknown Factory action or missing owner');
  checkExpected(binding, input);
  // Keep the historical JSONL prefix byte-for-byte unchanged on replay.
  const result = { kind, at, blockerProjection: 3 };
  for (const key of ['sessionId', 'runId', 'protocol', 'issue', 'slot', 'generation', 'owner', ...actionFields[kind]]) {
    const value = input[key];
    if (value === undefined) continue;
    if (idFields.includes(key)) assert(safeId(value), 'Invalid Factory identity');
    else if (hashFields.includes(key)) assert(fingerprint(value), 'Expected a bounded evidence fingerprint');
    else if (key === 'role') assert(roles.includes(value), 'Unknown phase role');
    else if (key === 'code') assert(progressCodes.includes(value), 'Unknown progress state');
    else if (key === 'prerequisite') assert(prerequisites.includes(value), 'Unknown reported prerequisite');
    else if (key === 'effect') assert(effects.includes(value), 'Unknown effect');
    else if (key === 'outcome') assert(allowedOutcomes.includes(value), 'Unknown effect outcome');
    else if (['pr', 'issue', 'slot', 'generation', 'phaseGeneration', 'protocol', 'blockerRevision'].includes(key)) assert(number(value), 'Invalid Factory ordinal');
    else if (['quiescent', 'escalate', 'repair'].includes(key)) assert(typeof value === 'boolean', 'Expected a Boolean');
    else if (['headSha', 'baseSha'].includes(key)) assert(sha(value), 'Invalid candidate revision');
    else if (key === 'worktree') assert(typeof value === 'string' && value.length <= 2048 &&
      isAbsolute(value) && !/[\x00-\x1f]/.test(value), 'Expected the isolated worktree path');
    else if (key === 'branch') assert(typeof value === 'string' && value.length <= 160 &&
      /^[a-z\d][a-z\d/_-]*$/i.test(value), 'Expected the isolated task branch');
    if (key === 'links') {
      result[key] = safeLinks({ ...binding, issue: input.issue }, value, input.pr ?? state.items.get(input.issue)?.pr);
    } else if (key === 'usage') {
      result[key] = safeUsage(value, at);
    } else if (key === 'native') {
      const { agentId, model, acceptedEffort, effectiveEffort, handoff, status } = value ?? {};
      assert(safeId(agentId) && safeId(model) && (handoff === undefined || fingerprint(handoff)) &&
        (status === undefined || ['idle', 'running'].includes(status)) &&
        [acceptedEffort, effectiveEffort].every((v) => v == null || efforts.includes(v)),
        'Expected bounded native model selection evidence');
      result[key] = { agentId, model, ...(acceptedEffort && { acceptedEffort }), ...(effectiveEffort && { effectiveEffort }),
        ...(handoff && { handoff }), ...(status && { status }) };
    } else result[key] = value;
  }
  return result;
}

function recoverAttempt(binding, item, host) {
  if (item.terminal === 'blocked') {
    const coordinator = [...item.phases.values()].findLast(({ role }) => role === 'coordinator');
    const expected = { runId: binding.id, slot: item.slot, generation: item.generation, blocker: item.blocker.receipt,
      headSha: item.headSha, baseSha: item.baseSha };
    if (coordinator?.agentId && !host?.some((agent) => observedCoordinator(coordinator, agent))) {
      return { status: 'held', ...expected, reason: 'Observe the same live, idle coordinator before reopening; do not launch a replacement.' };
    }
    return { status: 'recoverable', ...expected,
      ...(coordinator?.agentId && { agentId: coordinator.agentId, handoff: coordinator.handoff }),
      reason: 'Verify the blocker is cleared on this candidate, then reopen this same item and bind a fresh start.' };
  }
  if (item.terminal) return { status: 'settled', reason: 'Observe the retained endpoint; no replay.' };
  const active = [...item.phases.values()].filter(({ status }) => status !== 'settled');
  if (!active.length) return { status: 'waiting', reason: 'Verify the admitted checkout before reserving its coordinator.' };
  if (active.some(({ status, effect }) => status === 'reserved' || status === 'starting' || effect)) {
    return { status: 'held', reason: 'Reconcile the exact pending launch, start or write against native and Git/GitHub state; never resend it.' };
  }
  if (!host || active.some(({ agentId, model, handoff }) => !host.some((entry) => entry?.agentId === agentId &&
    entry.handoff === handoff && entry.model === model.id && ['running', 'idle'].includes(entry.status) &&
    (entry.effectiveEffort == null || entry.effectiveEffort === model.effort)))) {
    return { status: 'held', reason: 'Original native agent handle or pinned model is unavailable. Restart survival is not assumed.' };
  }
  return { status: 'reconciled', route: 'subagent', runId: binding.id,
    actions: active.map(({ agentId, handoff, id, status }) => ({ agentId, handoff, attempt: id, status })),
    reason: 'Use only the original live agents; reverify the exact candidate and owner gates before any next action.' };
}

export function createSubagentFactory({ workspace, sessionId, readTarget = defaultTargetRead, resolveProfile = resolveTargetFactoryProfile,
  initializeGlobal = initializeFactoryGlobalDefaults, resetHost, logs = defaultLogDirectory(), now = Date.now, emit = () => {} }) {
  assert(safeId(sessionId), 'An exact native session identity is required');
  const path = assertWorkspace(workspace);
  const records = openRecords(path, 'workloom-subagents-v1');
  const native = openRecords(path, 'workloom-draft-runner-v1');
  const roster = () => {
    const snapshot = sequence(records, rosterPrefix, { runs: [], fence: null, stops: new Map() }, (state, entry) => {
      assert(entry.version === 1 && entry.sessionId === sessionId && entry.capabilityProtocol === 1 &&
        safeId(entry.id), 'Foreign or invalid Factory admission');
      const kind = ['reset', 'recovery', 'stop', 'admission'].find((type) => entry[type] !== undefined);
      if (kind) {
        assert(fingerprint(entry.id), 'Invalid roster fence');
        if (entry[kind] === 'reserve') {
          assert(!state.fence, 'Another operation owns the roster fence');
          state.fence = { kind, id: entry.id };
        } else {
          assert(entry[kind] === 'release' && state.fence?.kind === kind && state.fence.id === entry.id,
            'Foreign roster fence release');
          state.fence = null;
        }
        return;
      }
      if (entry.stopReceipt) {
        const receipt = entry.stopReceipt;
        assert(state.fence?.kind === 'stop' && state.fence.id === entry.id && receipt.fingerprint === entry.id &&
          digest(receipt.preview) === entry.id && !state.stops.has(entry.id), 'Explicit stop receipt cannot be verified');
        for (const { runId, issue, ordinal } of receipt.preview.selection.tail) {
          const run = state.runs.find(({ id }) => id === runId);
          assert(run?.request.selection === 'explicit' && run.issues[ordinal - 1] === issue &&
            !run.stopped.has(issue), 'Explicit stop does not match the retained selection');
          run.stopped.add(issue);
        }
        state.stops.set(entry.id, { receipt, native: receipt.preview.native.kind === 'empty' ? 'none' : 'unsettled' });
        return;
      }
      if (entry.nativeStopResult) {
        const existing = state.stops.get(entry.id);
        assert(state.fence?.kind === 'stop' && state.fence.id === entry.id && existing?.native === 'unsettled',
          'Native retirement does not match the retained stop');
        Object.assign(existing, { native: 'recorded', nativeResult: entry.nativeStopResult });
        return;
      }
      const underOwnClaim = state.fence?.kind === 'admission' && entry.claimFence === state.fence.id;
      assert(!state.fence || underOwnClaim, 'Subagent admission overlaps a roster fence');
      const prior = state.runs.find(({ id }) => id === entry.id);
      if (entry.prepared) {
        const { issue, receipt } = entry.prepared;
        assert(prior?.issues.includes(issue) && !prior.stopped.has(issue) &&
          !prior.prepared.has(issue) && fingerprint(receipt), 'Foreign or duplicate preparation');
        prior.prepared.set(issue, entry.prepared);
      } else if (entry.preparationAborted) {
        const { issue, receipt, evidence } = entry.preparationAborted;
        assert(prior?.prepared.get(issue)?.receipt === receipt && fingerprint(evidence), 'Unverified preparation settlement');
        prior.prepared.delete(issue);
      } else if (entry.selectionClosed !== undefined) {
        assert(prior?.request.selection === 'auto' && !prior.selectionClosed && entry.source === prior.selectionSource &&
          entry.selectionClosed === 'empty' && fingerprint(entry.receipt) && !prior.selectionReceipts.has(entry.receipt),
        'Automatic selection closure cannot be verified');
        prior.selectionClosed = entry.receipt;
      } else if (entry.member) {
        assert(prior?.request.selection === 'auto' && entry.source === prior.selectionSource &&
          fingerprint(entry.receipt) && number(entry.member) && !prior.issues.includes(entry.member) &&
          (entry.selectionBinding === undefined || !prior.selectionReceipts.has(entry.receipt) &&
            entry.selectionBinding === triageBinding(prior, entry.member, entry.receipt)) &&
          !prior.selectionClosed && prior.issues.length < prior.request.limit, 'Foreign or stale auto selection');
        prior.issues.push(entry.member);
        prior.selectionReceipts.add(entry.receipt);
      } else {
        assert(!prior && (!entry.claimFence || underOwnClaim), 'Duplicate or unfenced original Factory admission');
        state.runs.push({ ...entry, stopped: new Set(), prepared: new Map(),
          selectionReceipts: new Set(entry.selectionReceipt ? [entry.selectionReceipt] : []) });
      }
    });
    return { ...snapshot, value: snapshot.value.runs, fence: snapshot.value.fence, stops: snapshot.value.stops };
  };
  const readBinding = (id) => {
    assert(safeId(id), 'Exact Factory run ID is required');
    const binding = roster().value.find((row) => row.id === id);
    assert(binding, 'Factory run does not belong to this session');
    return binding;
  };
  const runRecords = (id) => openRecords(path, `workloom-subagents-${id}-v1`);
  const readState = (binding) => sequence(runRecords(binding.id), runPrefix, { items: new Map(), lastAt: binding.startedAt },
    (state, act, revision) => applyAction(binding, state, act, revision, true));

  function reserveFence(snapshot, kind, id) {
    const record = { version: 1, sessionId, capabilityProtocol: 1, id };
    if (snapshot.fence || !records.claimAtomic(snapshot.next, { ...record, [kind]: 'reserve' })) return;
    return { status: 'reserved', release() {
      const current = roster();
      return current.fence?.kind === kind && current.fence.id === id &&
        records.claimAtomic(current.next, { ...record, [kind]: 'release' });
    } };
  }

  function selectionView(binding, state) {
    return binding.issues.map((issue, index) => {
      const item = state.items.get(issue);
      return { issue, ordinal: index + 1, item, state: item ? item.terminal ?? 'active' :
        binding.stopped.has(issue) ? 'stopped' : binding.prepared.has(issue) ? 'preparing' : 'pending' };
    });
  }

  function selectionStatus(binding, state, issue) {
    const selected = selectionView(binding, state).filter((entry) => issue === undefined || entry.issue === issue);
    const entries = (state) => selected.filter((item) => item.state === state).map(({ issue }) => issue);
    const preparing = entries('preparing'), stopped = entries('stopped');
    return { pending: entries('pending'), ...(preparing.length && { preparing }), ...(stopped.length && { stopped }) };
  }

  function inspectNativeReset(snapshot = roster(), allowStop = false) {
    if (snapshot.fence) return { status: 'blocked', reason: fenceReason(snapshot.fence), fence: snapshot.fence.id };
    const owners = [], tail = [], blockers = [], revisions = [];
    for (const binding of snapshot.value) {
      const { selection, limit } = binding.request ?? {};
      assert(['explicit', 'next', 'auto'].includes(selection) && Array.isArray(binding.issues) &&
        binding.issues.length && binding.issues.every(number) &&
        (selection !== 'auto' || number(limit) && binding.issues.length <= limit), 'Subagent admission cannot be verified');
      const run = readState(binding);
      const selected = selectionView(binding, run.value);
      const pending = selected.filter((item) => item.state === 'pending').map(({ issue }) => issue);
      // Terminal records already require settled workers and no pending write/queue.
      const active = selected.filter((item) => ['active', 'preparing'].includes(item.state)).map(({ issue }) => issue);
      const automatic = selection === 'auto' && binding.issues.length < limit && !binding.selectionClosed;
      const blocked = selected.filter((item) => item.state === 'blocked');
      if (allowStop && binding.selectionStopProtocol === 1 && selection === 'explicit' && !active.length &&
          pending.length && blocked.length && selected.slice(-pending.length).every(({ state }) => state === 'pending')) {
        const ref = { host: binding.host, repository: binding.repository, runId: binding.id };
        tail.push(...selected.filter(({ state }) => state === 'pending').map(({ issue, ordinal }) => ({ ...ref, issue, ordinal })));
        blockers.push(...blocked.map(({ issue, ordinal, item }) => ({ ...ref, issue, ordinal, ...(item.pr && { pr: item.pr }),
          headSha: item.headSha, baseSha: item.baseSha, receipt: item.blocker.receipt })));
        revisions.push({ runId: binding.id, revision: run.revision, authority: binding.authority });
        continue;
      }
      if (pending.length || active.length || automatic) {
        owners.push({ runId: binding.id, ...(active.length && { active: active.slice(0, 8) }),
          ...(pending.length && { pending: pending.slice(0, 8) }), ...(automatic && { automatic }) });
      }
    }
    return owners.length ? { status: 'blocked', owners: owners.slice(0, 8), ownerCount: owners.length,
      reason: 'Regular subagent Factory ownership remains active, pending, or unsettled. Use Factory status or resume in the original session to reconcile it; no native jobs were changed.' } :
      { status: 'clear', revision: snapshot.revision, ...(allowStop && { tail, blockers, revisions }) };
  }

  function ownership(target, rows, historical = []) {
    try {
      const fromNative = inspectNative(native, target);
      return { incomplete: fromNative.incomplete, owners: [...fromNative.owners,
        ...rows.filter((row) => same(row, target) && row.issues.includes(target.issue) && !row.stopped.has(target.issue))
          .map(({ id }) => ({ route: 'subagent', runId: id })),
        ...historical.filter((row) => same(row, target) && row.issue === target.issue)
          .map((row) => ({ route: 'skill-led-legacy', ...(safeId(row.runId) && { runId: row.runId }) }))] };
    } catch { return { incomplete: true, owners: [] }; }
  }

  function preflight(input, currentRoster) {
    const request = normalizeFactoryStart(input.original, input.checkout);
    if (request.configure) return { summary: { ...routeFactoryStart(request), selection: 'configure' } };
    if (currentRoster.fence) return { summary: { status: 'blocked', reason: fenceReason(currentRoster.fence) } };
    const issues = selectIssues(request, input.selected);
    assert(request.selection === 'explicit' || fingerprint(input.selectionSource) && fingerprint(input.selectionReceipt),
      'Verify the frozen Triage source and exact selected-issue receipt');
    const { target } = request;
    const owners = issues.map((issue) => ownership(issue, currentRoster.value, input.historicalOwners));
    const distinct = new Map(owners.flatMap(({ owners }) => owners).map((owner) => [digest(owner), owner]));
    const selection = routeFactoryStart(request, { ownership: {
      owners: [...distinct.values()], incomplete: owners.some((row) => row.incomplete) || input.ownershipIncomplete === true,
    }, hostReady: true });
    const summary = { ...selection, ...selectionOnly(request), ...(selection.route && { route: selection.route }),
      scope: issues.map(({ issue }) => issue), dryRun: request.dryRun };
    if (summary.status !== 'ready') return { summary };
    let remote, profile, allocation, grantFingerprint;
    try {
      checkHost(input.capabilities, request.maxAgents);
      remote = readTarget(target, issues);
      assert(sha(remote.baseSha) && typeof remote.base === 'string' && remote.base.length <= 200 &&
        safeId(remote.actor) && ['admin', 'maintain', 'write'].includes(remote.access), 'GitHub target or current write access cannot be verified');
      profile = resolveProfile({ ...target, baseSha: remote.baseSha }, input.capabilities);
      assert(profile.capabilitiesChecked === true && fingerprint(profile.configFingerprint) &&
        fingerprint(profile.profileSource?.sha256), 'The trusted phase profile could not be pinned');
      const pin = pinPanelScheduling(request.reviewLensConcurrency, input.capabilities.maxConcurrent, 'subagent');
      allocation = { id: digest([sessionId, input.original, target]).slice(0, 40), pin, coordinatorSlots: request.maxAgents,
        slots: Array.from({ length: request.maxAgents }, (_, index) => String(index + 1)) };
      grantFingerprint = modelPanelGrants(allocation).fingerprint;
    } catch (error) {
      const reason = /^Verify native agent/.test(error.message) ? error.message :
        /unavailable or ambiguous|reasoning effort is unavailable/.test(error.message) ? error.message :
          'Verify the canonical GitHub actor, open issue and live base, then resolve the trusted model profile.';
      return { summary: { ...summary, status: 'blocked', reason } };
    }
    const bound = { ...target, ...remote, request: selectionOnly(request), issues: summary.scope, mode: request.mode,
      endpoint: request.endpoint, maxAgents: request.maxAgents, profile, allocation, grantFingerprint,
      ...(request.selection !== 'explicit' && { selectionSource: input.selectionSource, selectionReceipt: input.selectionReceipt }),
      authority: digest([sessionId, input.original, remote.actor, request.endpoint, target, summary.scope]) };
    return { bound, summary: { ...summary, base: remote.base, baseSha: remote.baseSha, actor: remote.actor,
      profile: { fingerprint: profile.configFingerprint, source: profile.profileSource, phases: profile.phases,
        ...(profile.modelSelections && { modelSelections: profile.modelSelections }) },
      intakeFingerprint: digest(bound) } };
  }

  function select(target, historical) {
    const snapshot = roster();
    const rows = snapshot.value;
    if (target === undefined) return { status: 'overview', coverage: 'current native session; historical native overview is separate',
      ...(snapshot.fence && { hold: fenceReason(snapshot.fence), fence: snapshot.fence.id }),
      runs: rows.map((row) => {
        const state = readState(row).value;
        return { runId: row.id, repository: row.repository, host: row.host, endpoint: row.endpoint,
          ...(row.selectionClosed && { selection: 'exhausted' }),
          items: [...state.items.values()].map(({ issue, events }) => ({ issue, latest: events.at(-1) })),
          ...selectionStatus(row, state) };
      }) };
    const exact = rows.find(({ id }) => id === target);
    if (exact) return { binding: exact };
    const issue = issueSelector(target, historical?.checkout);
    if (!issue) return findNativeTarget(native, target, sessionId) ??
      { status: 'not-found', reason: 'Use an exact recorded run ID or a canonical issue reference.' };
    if (historical?.ownershipIncomplete === true) return { status: 'held', reason: 'Original Factory ownership is incomplete.' };
    const found = ownership(issue, rows, historical?.historicalOwners);
    if (found.incomplete || found.owners.length > 1) return { status: 'held', reason: 'Original Factory ownership is incomplete or ambiguous.' };
    const [owner] = found.owners;
    if (!owner) {
      const stopped = rows.filter((row) => same(row, issue) && row.stopped.has(issue.issue)).map(({ id }) => id);
      return stopped.length ? { status: 'stopped', issue: issue.issue, runs: stopped, reason: 'The exact selection was stopped before admission.' } :
        { status: 'not-found', reason: 'No owner was found in the verified session records.' };
    }
    if (owner.route !== 'subagent') return { status: 'existing', ...owner, issue: issue.issue, host: issue.host,
      repository: issue.repository, reason: 'Use only the original owner’s compatibility status or resume path.' };
    return { binding: readBinding(owner.runId), issue: issue.issue };
  }

  function readStop(id) {
    const current = roster();
    const found = current.stops.get(id);
    if (!found) return;
    return { status: found.native === 'unsettled' || found.nativeResult?.status === 'partial' ? 'partial' : 'stopped', ...found,
      stopped: found.receipt.preview.selection.tail, ...(current.fence?.id === id && { fence: id }) };
  }

  const reset = createParentReset({ sessionId, host: resetHost, inspectSelection: () => inspectNativeReset(roster(), true),
    readReceipt: readStop, async commit({ preview, fingerprint: id, confirmation, readNative, retireNative }) {
      const before = roster();
      const existing = readStop(id);
      if (existing) return existing;
      const verified = inspectNativeReset(before, true);
      if (digest(verified) !== digest(preview.selection)) return { status: 'blocked', reason: 'Selection or run state changed after confirmation.' };
      if ([...before.stops.values()].some(({ receipt }) => receipt.confirmation.requestId === confirmation.requestId ||
          receipt.confirmation.resultId === confirmation.resultId)) {
        return { status: 'blocked', reason: 'That human request or result already belongs to a different stop.' };
      }
      const reservation = reserveFence(before, 'stop', id);
      if (!reservation) return { status: 'held', reason: 'The original roster changed; no stop was recorded.' };
      const pending = { status: 'held', fence: id, reason: 'The exact stop outcome is unsettled; reconcile it read-only before another action.' };
      const record = { version: 1, id, sessionId, capabilityProtocol: 1 };
      let safeToRelease = true;
      try {
        const currentNative = await readNative();
        const current = roster();
        const selection = inspectNativeReset({ ...current, fence: null, revision: before.revision }, true);
        if (current.fence?.id !== id || digest(selection) !== digest(preview.selection) ||
            digest(currentNative ?? null) !== digest(preview.native)) {
          return { status: 'blocked', reason: 'Selection or native ownership changed under the fence; no stop was recorded.' };
        }
        safeToRelease = false;
        const stopReceipt = { fingerprint: id, preview, confirmation };
        if (!records.claimAtomic(current.next, { ...record, stopReceipt }) ||
            digest(readStop(id)?.receipt ?? null) !== digest(stopReceipt)) return pending;
        if (preview.native.kind === 'owned') {
          const nativeResult = await retireNative({ sessionId, fingerprint: id, preview: preview.native, stopReceipt });
          if (!['reset', 'partial'].includes(nativeResult?.status) || !fingerprint(nativeResult.receipt)) return readStop(id) ?? pending;
          if (!records.claimAtomic(roster().next, { ...record, nativeStopResult: {
            status: nativeResult.status, receipt: nativeResult.receipt,
            retired: nativeResult.retired, dropped: nativeResult.dropped, cancellation: nativeResult.cancellation,
          } })) return readStop(id) ?? pending;
          if (nativeResult.status === 'partial') return readStop(id) ?? pending;
        }
        safeToRelease = true;
      } catch {
        return safeToRelease ? { status: 'blocked', reason: 'Verified ownership was lost; no stop was recorded.' } : pending;
      } finally {
        if (safeToRelease) assert(reservation.release(), 'Stop fence release is unsettled; inspect the exact receipt without replaying it.');
      }
      return readStop(id) ?? pending;
    },
  });

  return {
    reset,
    stopReceipt: readStop,
    inspectStopSelection: () => inspectNativeReset(roster(), true),
    inspectNativeReset,
    reserveNativeReset(revision, id) {
      assert(fingerprint(id), 'Exact native reset fingerprint is required');
      const snapshot = roster();
      const inspected = inspectNativeReset(snapshot);
      if (inspected.status !== 'clear') return inspected;
      // Share the atomic next roster entry with fresh and automatic claims.
      return (revision === snapshot.revision && reserveFence(snapshot, 'reset', id)) ||
        { status: 'blocked', reason: 'Subagent ownership changed after preview; inspect the original session before resetting.' };
    },
    preflight(input) { return preflight(input, roster()).summary; },
    claim(input) {
      const snapshot = roster();
      const { summary, bound } = preflight(input, snapshot);
      if (!bound || summary.dryRun || input.intakeFingerprint !== summary.intakeFingerprint) {
        return { ...summary, ...(bound && { status: 'held', reason: 'Dry run or changed preflight; no ownership was claimed.' }) };
      }
      const id = randomUUID(), startedAt = now();
      assert(number(startedAt), 'Original run time is unavailable');
      const fence = digest([sessionId, snapshot.revision, id, summary.intakeFingerprint]);
      const reservation = reserveFence(snapshot, 'admission', fence);
      if (!reservation) {
        return { status: 'held', reason: 'A concurrent admission won the original roster revision; inspect ownership before acting.' };
      }
      try {
        let profile;
        try {
          initializeGlobal();
          profile = resolveProfile({ host: bound.host, repository: bound.repository, baseSha: bound.baseSha }, input.capabilities);
        } catch { return { status: 'held', reason: 'The exact global/profile selection could not be verified; no run was claimed.' }; }
        if (profile?.capabilitiesChecked !== true || profile.configFingerprint !== bound.profile.configFingerprint ||
            profile.profileSource?.sha256 !== bound.profile.profileSource.sha256) {
          return { status: 'held', reason: 'The selected model profile changed; use a new read-only preview before claiming the run.' };
        }
        const binding = { version: 1, id, sessionId, capabilityProtocol: 1, selectionStopProtocol: 1,
          startedAt, ...bound, profile, claimFence: fence };
        const current = roster();
        if (current.fence?.id !== fence || !records.claimAtomic(current.next, binding)) {
          return { status: 'held', reason: 'Run admission is unsettled; reconcile its exact ownership without retrying.' };
        }
        return { ...summary, profile: { ...summary.profile, source: profile.profileSource }, status: 'claimed', runId: id,
          capabilityProtocol: binding.capabilityProtocol, authority: binding.authority,
          capacity: binding.allocation.pin.aggregateLimit, startedAt };
      } finally {
        assert(reservation.release(), 'The original claim fence could not be released; inspect this transition without replaying it');
      }
    },
    prepare(input) {
      const snapshot = roster();
      if (snapshot.fence) return { status: 'held', reason: fenceReason(snapshot.fence) };
      const binding = snapshot.value.find(({ id }) => id === input.runId);
      assert(binding && !binding.prepared.has(input.issue), 'Exact issue preparation is already reserved or unknown');
      const run = readState(binding);
      const action = normalizeAction(binding, run.value, { ...input, kind: 'admit' }, now());
      applyAction(binding, run.value, action, run.revision);
      const destination = digest([action.worktree, action.branch, action.checkout]);
      const receipt = digest([binding.id, snapshot.revision, action.issue, action.slot, action.generation, destination]);
      const prepared = { issue: action.issue, slot: action.slot, generation: action.generation, destination, receipt };
      return records.claimAtomic(snapshot.next, { version: 1, id: binding.id, sessionId, capabilityProtocol: 1, prepared }) ?
        { status: 'reserved', receipt } : { status: 'held', reason: 'The roster changed before preparation. Do not prepare the checkout.' };
    },
    settlePreparation(input) {
      const snapshot = roster();
      if (snapshot.fence) return { status: 'held', reason: fenceReason(snapshot.fence) };
      const binding = snapshot.value.find(({ id }) => id === input.runId);
      assert(binding, 'Factory run does not belong to this session');
      checkExpected(binding, input);
      const current = binding.prepared.get(input.issue);
      assert(input.owner === binding.sessionId && current && current.slot === input.slot &&
        current.generation === input.generation && current.receipt === input.preparation &&
        !readState(binding).value.items.has(input.issue) && input.outcome === 'verified-no-effect' && fingerprint(input.evidence),
      'Verify that the exact outstanding preparation settled without an effect');
      return records.claimAtomic(snapshot.next, { version: 1, id: binding.id, sessionId, capabilityProtocol: 1,
        preparationAborted: { issue: current.issue, receipt: current.receipt, evidence: input.evidence } }) ?
        { status: 'settled' } : { status: 'held', reason: 'The roster changed before preparation settlement.' };
    },
    selectNext(input) {
      const snapshot = roster();
      if (snapshot.fence) return { status: 'held', reason: fenceReason(snapshot.fence) };
      const binding = snapshot.value.find(({ id }) => id === input.runId);
      assert(binding, 'Factory run does not belong to this session');
      checkExpected(binding, input);
      assert(input.owner === binding.sessionId && binding.request.selection === 'auto' &&
        !binding.selectionClosed && binding.selectionSource === input.selectionSource && fingerprint(input.selectionReceipt) &&
        number(input.issue) && binding.issues.length < binding.request.limit,
      'Keep the original automatic selection source, receipt and finite limit');
      assert(!binding.selectionReceipts.has(input.selectionReceipt), 'The Triage receipt was already used; verify a fresh receipt for this issue');
      const state = readState(binding).value;
      assert(binding.issues.length === state.items.size &&
        ![...state.items.values()].some((item) => item.terminal === 'blocked') &&
        [...state.items.values()].filter((item) => !item.terminal).length < binding.maxAgents,
      'No verified automatic admission capacity is available');
      const target = { host: binding.host, repository: binding.repository, issue: input.issue };
      const found = ownership(target, snapshot.value, input.historicalOwners);
      assert(!found.incomplete && input.ownershipIncomplete !== true && found.owners.length === 0,
        'The next triaged issue has an existing or incomplete Factory owner');
      const remote = readTarget(target, [target]);
      assert(remote.actor === binding.actor && remote.base === binding.base && sha(remote.baseSha),
        'Original actor, target base or issue readiness no longer matches');
      const entry = { version: 1, id: binding.id, sessionId, capabilityProtocol: 1,
        member: input.issue, receipt: input.selectionReceipt, source: input.selectionSource,
        selectionBinding: triageBinding(binding, input.issue, input.selectionReceipt) };
      return records.claimAtomic(snapshot.next, entry) ? { status: 'claimed', issue: input.issue, baseSha: remote.baseSha } :
        { status: 'held', reason: 'A concurrent claim won; inspect the original owner before any admission.' };
    },
    closeSelection(input) {
      const snapshot = roster();
      if (snapshot.fence) return { status: 'held', reason: fenceReason(snapshot.fence) };
      const binding = snapshot.value.find(({ id }) => id === input.runId);
      assert(binding, 'Factory run does not belong to this session');
      checkExpected(binding, input);
      assert(input.owner === binding.sessionId && binding.request.selection === 'auto' &&
        binding.selectionSource === input.selectionSource && fingerprint(input.selectionReceipt) &&
        !binding.selectionReceipts.has(input.selectionReceipt) && input.outcome === 'empty' && input.coverage === 'complete',
      'Verify complete exhaustion from the original Triage source with a new receipt');
      if (binding.selectionClosed) {
        assert(binding.selectionClosed === input.selectionReceipt, 'The original automatic selection is already closed');
        return { status: 'closed', runId: binding.id };
      }
      const entry = { version: 1, id: binding.id, sessionId, capabilityProtocol: 1,
        selectionClosed: 'empty', source: input.selectionSource, receipt: input.selectionReceipt };
      return records.claimAtomic(snapshot.next, entry) ? { status: 'closed', runId: binding.id } :
        { status: 'held', reason: 'The roster changed before exhaustion could be recorded; inspect the original owner.' };
    },
    record(input) {
      const binding = readBinding(input.runId);
      const snapshot = readState(binding);
      const at = now();
      const action = normalizeAction(binding, snapshot.value, input, at);
      if (action.kind === 'progress') {
        const previous = snapshot.value.items.get(action.issue)?.phases.get(action.attempt)?.observations?.get(action.observation);
        if (previous) {
          assert(previous.fingerprint === observationFingerprint(action), 'Conflicting observation for the original phase');
          return { status: 'observed', event: previous.event };
        }
      }
      let admissionSnapshot;
      if (action.kind === 'admit') {
        admissionSnapshot = roster();
        if (admissionSnapshot.fence) return { status: 'held', reason: fenceReason(admissionSnapshot.fence) };
        const current = admissionSnapshot.value.find(({ id }) => id === binding.id);
        const prepared = current.prepared.get(action.issue);
        assert(!current.stopped.has(action.issue) && (prepared ?
          prepared.receipt === action.preparation && prepared.slot === action.slot && prepared.generation === action.generation &&
          prepared.destination === digest([action.worktree, action.branch, action.checkout]) : current.selectionStopProtocol !== 1),
        'Verify the exact preparation reservation; a stopped selection cannot be admitted');
        const competing = ownership({ host: binding.host, repository: binding.repository, issue: input.issue }, admissionSnapshot.value);
        assert(!competing.incomplete && competing.owners.length === 1 && competing.owners[0].runId === binding.id,
          'Competing or incomplete ownership holds admission');
      }
      const result = applyAction(binding, snapshot.value, action, snapshot.revision);
      let recovery;
      if (admissionSnapshot) {
        recovery = reserveFence(admissionSnapshot, 'admission', digest([binding.id, action.issue, snapshot.revision, action.preparation ?? null]));
        if (!recovery) return { status: 'held', reason: 'The roster changed before admission; reconcile the original preparation.' };
      } else if (action.kind === 'reopen') {
        const current = roster();
        if (current.fence) return { status: 'held', reason: fenceReason(current.fence) };
        recovery = reserveFence(current, 'recovery', digest([binding.id, action.issue, action.blocker, action.evidence]));
        if (!recovery) return { status: 'held', reason: 'The roster changed before reopening; inspect the original owner.' };
      }
      try {
        if (!runRecords(binding.id).claimAtomic(snapshot.next, action)) {
          return { status: 'held', reason: 'A concurrent transition won; read the exact recorded attempt before any action.' };
        }
      } finally {
        if (recovery) assert(recovery.release(), 'The original roster fence could not be released; inspect this transition without replaying it');
      }
      const item = caseInfo(snapshot.value, action.issue), event = item.events.at(-1);
      const stamp = new Date(item.startedAt).toISOString().replaceAll(':', '-');
      const logging = flushSubagentLog(logs, `${stamp}-${item.issue}-${binding.id}.jsonl`, item.events);
      const report = formatSubagentProgress(event);
      try { emit(report); } catch { /* Reporting cannot decide or undo control actions. */ }
      return { status: 'recorded', ...result, event, report, logging };
    },
    status(input = {}) {
      const selected = select(input.target, input);
      if (!selected.binding) return selected;
      const { binding, issue } = selected;
      const state = readState(binding).value;
      const list = [...state.items.values()].filter((item) => issue === undefined || item.issue === issue);
      return { status: 'found', route: 'subagent', runId: binding.id, profileFingerprint: binding.profile.configFingerprint,
        endpoint: binding.endpoint, ...(binding.selectionClosed && { selection: 'exhausted' }),
        items: list.map((item) => ({ issue: item.issue, event: item.events.at(-1),
          report: formatSubagentProgress(item.events.at(-1)) })),
        ...selectionStatus(binding, state, issue) };
    },
    resume(input = {}) {
      const selected = select(input.target, input);
      if (!selected.binding) return selected;
      const { binding, issue } = selected;
      const items = [...readState(binding).value.items.values()].filter((item) => (!item.terminal || item.terminal === 'blocked') &&
        (issue === undefined || item.issue === issue));
      if (!items.length) return { status: 'waiting', runId: binding.id, reason: 'No live owned attempt found; inspect pending items and the exact batch cursor.' };
      return { status: 'observe-only', runId: binding.id, ...(binding.stopped.size && { stopped: binding.issues.filter((id) => binding.stopped.has(id)) }),
        items: items.map((item) => ({ issue: item.issue,
        ...recoverAttempt(binding, item, Array.isArray(input.agents) ? input.agents : undefined) })) };
    },
  };
}

// Only an owning in-process host can supply a session and independent inventory.
export function createOriginalParentReset(session, readNativeOwnership, workspace = session?.workspacePath) {
  try {
    return createSubagentFactory({ workspace, sessionId: session?.sessionId, resetHost: {
      ...createResetFormHost(session), readNativeOwnership,
    } }).reset;
  } catch {
    return async () => ({ status: 'blocked', reason: 'The exact original parent session workspace is unavailable; no reset was attempted.' });
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const [action, ...extra] = process.argv.slice(2);
    assert(['preflight', 'claim', 'prepare', 'settlePreparation', 'selectNext', 'closeSelection', 'record', 'status', 'resume', 'resetPreview'].includes(action) && !extra.length,
      'Use subagents.mjs preflight|claim|prepare|settlePreparation|selectNext|closeSelection|record|status|resume|resetPreview with bounded JSON on stdin');
    const chunks = [];
    let bytes = 0;
    for await (const chunk of process.stdin) {
      bytes += chunk.length;
      assert(bytes <= 64 * 1024, 'Factory input exceeds its bound');
      chunks.push(chunk);
    }
    const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    assert(input && typeof input === 'object', 'Factory input must be an object');
    const factory = createSubagentFactory({ workspace: input.workspace, sessionId: input.sessionId });
    console.log(JSON.stringify(action === 'resetPreview' ? await factory.reset({ action: 'preflight', request: input.request }) : factory[action](input)));
  } catch (error) {
    console.error(error instanceof assert.AssertionError ? error.message : 'Factory session evidence could not be verified; do not replay work.');
    process.exitCode = 1;
  }
}
