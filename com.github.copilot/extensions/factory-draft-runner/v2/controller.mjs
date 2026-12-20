import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { isAbsolute, normalize, win32 } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { githubHost, githubRoot, isCanonicalGitHubRepository, storedGitHubHost } from '../../../../skills/setup-repo/scripts/github-target.mjs';
import { readFactoryConfig, resolveCorrectionBudget, validateValidationPolicy } from '../../../../skills/factory/scripts/phase-config.mjs';
import { factoryStartOptions, normalizeFactoryStart, routeFactoryStart } from '../../../../skills/factory/scripts/intake.mjs';
import { digest } from '../journal.mjs';
import { elicitFactoryDecision, executionModeHold } from '../human-input.mjs';
import { workflowV2Name } from './workflow.mjs';
import { sanitizeText } from './sanitize.mjs';
import { defaultReviewLenses, deliveryLedger, itemProgress, outstandingDelivery, readItemEvidence } from './evidence.mjs';
import { askDecision, decisionStatus, readDecision, readDecisionAnswer, uncertainDecisionPublication,
  verifyDecisionCandidate, v2IssueKey } from './decision.mjs';
import { formatDecisionStatus } from './progress.mjs';
import { createReality } from './reality.mjs';
import { canContinuePlanHold, planProgressText } from './plan.mjs';
import { BatchHold, batchForMember, batchReplacementAuthority, checkBatchPrerequisites, issueSelector,
  pendingBatchForce, readBatchPosition, settledRecoveryKind, verifyBatchMember } from './batch.mjs';
import { resetAbandonments, resetAttemptAbandoned, resetBatchFence, resetRunFence, resetRunRetired } from './reset-fence.mjs';
import { checkAbandonedAdmission } from './reset.mjs';
import { pendingRestart } from './restart.mjs';
import { activeStatus, providerDisconnected, readRecoveryAttempt, RecoveryHold, resumableStatus, resumeNativeAttempt,
  resumeReceipt, verifyRecoveryEffects } from './recovery.mjs';
import { inlineRescueKey, ownerSourceAdoptionKey } from './source-recovery.mjs';
import { publicReviewVersion } from './review-publication.mjs';

const isSha = (v) => typeof v === 'string' && /^[a-f0-9]{40}$/.test(v);
// Strict Git ref check (leading alphanumeric, no control chars, no option-like leading '-', no '..' or '.lock').
const isRef = (v) => typeof v === 'string' && v.length > 0 && v.length <= 200 &&
  /^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/.test(v) &&
  !v.includes('..') && !v.includes('//') && !v.endsWith('/') && !v.endsWith('.') &&
  !v.split('/').some((seg) => !seg || seg.startsWith('.') || seg.endsWith('.lock'));

export function bindV2Scope(input) {
  assert(input && typeof input === 'object' && !Array.isArray(input), 'Factory v2 scope is required');
  const host = storedGitHubHost(input.host);
  const endpoint = input.endpoint ?? 'draft';
  assert(['draft', 'ready', 'merge'].includes(endpoint), 'Unsupported endpoint');
  assert(endpoint !== 'merge' || input.mergeConsent === '--runner --merge',
    'Merge endpoint requires explicit mergeConsent: "--runner --merge"');
  assert(isCanonicalGitHubRepository(input.repository), 'Canonical GitHub repository is required');
  assert(Number.isSafeInteger(input.issue) && input.issue > 0, 'Positive integer issue is required');
  assert(typeof input.actor === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(input.actor), 'Valid actor login is required');
  assert(typeof input.authorityRef === 'string' && input.authorityRef.trim().length > 0 && input.authorityRef.length <= 256,
    'Authority reference is required');
  assert(isRef(input.base) && isSha(input.baseSha) && isRef(input.branch) && input.branch !== input.base,
    'Valid base, baseSha, and distinct branch are required');
  assert(typeof input.worktree === 'string' && input.worktree.length > 0 && input.worktree.length <= 1024 &&
    (isAbsolute(input.worktree) || /^[a-zA-Z]:[\\/]/.test(input.worktree) && win32.isAbsolute(input.worktree)),
  'Absolute isolated worktree path is required');
  return {
    repository: input.repository,
    issue: input.issue,
    actor: input.actor,
    authorityRef: input.authorityRef,
    base: input.base,
    baseSha: input.baseSha,
    branch: input.branch,
    worktree: input.worktree,
    endpoint,
    backend: input.backend ?? 'subagent',
    ...(endpoint === 'merge' ? { mergeConsent: input.mergeConsent } : {}),
    ...(host ? { host } : {}),
  };
}

export { v2IssueKey };

function attemptReservationKey(baseKey, attempt) {
  return `${baseKey}:attempt-${attempt}:reserve`;
}

function attemptNativeKey(baseKey, attempt) {
  return `${baseKey}:attempt-${attempt}:native`;
}

export function readV2Attempts(journal, baseKey) {
  const keys = journal.keysWithPrefix(`${baseKey}:attempt-`);
  const numbers = new Set(keys.flatMap((key) => {
    const match = /:attempt-([1-9]\d*):(?:reserve|native)$/.exec(key);
    return match ? [Number(match[1])] : [];
  }));
  const attempts = [...numbers].sort((a, b) => a - b).map((attempt) => ({
    attempt,
    reservation: journal.read(attemptReservationKey(baseKey, attempt)),
    record: journal.read(attemptNativeKey(baseKey, attempt)) ?? null,
  }));
  const legacy = journal.read(baseKey);
  if (legacy) attempts.unshift({ attempt: 1, reservation: legacy, record: legacy });
  return attempts;
}

function latestV2Attempt(attempts) {
  return attempts.at(-1) ?? { attempt: 0, reservation: null, record: null };
}

function retiredAttempt(journal, baseKey, { attempt, record }) {
  return resetRunRetired(journal, record?.runId) ?? resetAttemptAbandoned(journal, attemptReservationKey(baseKey, attempt));
}

export function v2ResetGeneration(journal, target) {
  const key = v2IssueKey(target);
  const row = latestV2Attempt(readV2Attempts(journal, key));
  return row.attempt && retiredAttempt(journal, key, row) ? row.record?.runId ?? attemptReservationKey(key, row.attempt) : null;
}

export async function checkFreshV2Admission({ session, journal, scope, realityFactory, repoDir, signal,
  history, onlyReset = false }) {
  if (onlyReset && resetAbandonments(journal).next().done) return;
  const key = v2IssueKey(scope);
  const retired = (history ?? readV2Attempts(journal, key)).filter((row) => onlyReset
    ? resetAttemptAbandoned(journal, attemptReservationKey(key, row.attempt)) : retiredAttempt(journal, key, row));
  if (!retired.length) return;
  const reality = realityFactory({ ...scope, repoDir });
  const branches = new Set();
  for (const attempt of retired) await checkAbandonedAdmission({ session, journal, attempt, scope, signal, reality, branches });
}

const v2NativeEntry = /^v2:kickoff:.+#[1-9]\d*(?::attempt-[1-9]\d*:native)?$/;
export function findV2Run(journal, runId) {
  const { entries, incomplete } = journal.scanEntries((key) => v2NativeEntry.test(key));
  const matches = entries.filter(({ key, value }) => value?.runId === runId && value.scope &&
    key === (key.endsWith(':native') ? attemptNativeKey(v2IssueKey(value.scope), value.attempt) : v2IssueKey(value.scope)));
  if (incomplete || matches.length > 1) throw new BatchHold('Factory cannot verify a unique journal owner for this run ID.');
  return matches[0]?.value;
}

const endpointOf = (scope) => scope.endpoint ?? 'draft';
const isPausedQueue = (scope, journal) => {
  const rows = deliveryLedger(journal, scope).read();
  return rows.some(({ intent, outcome, settlement }) => intent.operation === 'enqueue' && outcome?.status === 'queued' &&
    !settlement && !rows.some((row) => row.intent.operation === 'withdraw' && row.intent.entryId === outcome.entry.id &&
      row.outcome?.status === 'withdrawn'));
};

function requestSelection(raw, scope, unified = false) {
  if (typeof raw !== 'string' || /[\r\n]/.test(raw)) return;
  if (unified) {
    const checkout = { host: githubHost(scope.host), repository: scope.repository };
    try {
      const request = normalizeFactoryStart(raw, checkout);
      const [target] = request.issues;
      if (!request.batch && !request.dryRun && target?.issue === scope.issue &&
          routeFactoryStart(request, { availability: 'available', checkout }).route === 'native-v2') {
        return { endpoint: request.endpoint, action: 'start' };
      }
    } catch { /* Recovery actions retain their original grammar and owner. */ }
  }
  const [target, ...tokens] = raw.trim().split(/\s+/);
  const flags = [];
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (token === '--mode') {
      const mode = tokens[++index];
      if (!['draft', 'ready', 'merge'].includes(mode)) return;
      flags.push('--' + mode);
    } else flags.push(token);
  }
  const qualified = githubHost(scope.host) === 'github.com' ? `${scope.repository}#${scope.issue}` : null;
  const url = `${githubRoot(scope)}/issues/${scope.issue}`;
  if (![qualified, url].some((value) => value?.toLowerCase() === target.toLowerCase())) return;
  if (!flags.includes('--runner') || !flags.includes('--v2') ||
      flags.some((flag) => !['--runner', '--v2', '--draft', '--ready', '--merge', '--promote', '--resume', '--status'].includes(flag)) ||
      new Set(flags).size !== flags.length) return;
  const endpoints = flags.filter((flag) => ['--draft', '--ready', '--merge'].includes(flag));
  const actions = flags.filter((flag) => ['--promote', '--resume', '--status'].includes(flag));
  if (endpoints.length > 1 || actions.length > 1) return;
  return { endpoint: endpoints[0]?.slice(2) ?? 'draft', action: actions[0]?.slice(2) ?? 'start' };
}

const rootEvent = (event) => !event.agentId && !event.checkpoint && !event.occurredAt;
const userFactoryEvent = (event) => rootEvent(event) && event.type === 'skill.invoked' &&
  event.data?.trigger === 'user-invoked' && event.data?.name === 'factory' && event.data?.pluginName === 'workloom';
const factoryMessage = (row) => typeof row.data?.content === 'string'
  && /^\/(?:workloom:)?factory[ \t]+([^\r\n]+)$/.exec(row.data.content.trim());
const rootUserMessage = (row) => rootEvent(row) && row.type === 'user.message' &&
  !row.data?.isAutopilotContinuation && (row.data?.source === undefined || row.data.source === 'user');
const continuationSelector = (text) => typeof text === 'string' && !/[\r\n]/.test(text) &&
  /^[ \t]*(\S+)[ \t]+--continue[ \t]*$/.exec(text)?.[1];
const resumeSelector = (text) => typeof text === 'string' && !/[\r\n]/.test(text) &&
  /^[ \t]*(\S+)[ \t]+--resume[ \t]*$/.exec(text)?.[1];
function continuesIssue(text, scope, matchesRun) {
  const selector = continuationSelector(text) || resumeSelector(text);
  if (!selector || !scope) return false;
  const target = issueSelector(selector, /^#?\d+$/.test(selector) ? scope : undefined);
  return target ? Boolean(resumeSelector(text)) ||
    target.host === githubHost(scope.host) && target.repository === scope.repository.toLowerCase() && target.issue === scope.issue :
    matchesRun?.(selector, scope) === true;
}
const revokesRequest = (row) => rootEvent(row) && row.type === 'user.message' && !row.data?.isAutopilotContinuation &&
  typeof row.data?.content === 'string' &&
  /^(?:(?:please\s+)?(?:do not|don['\u2019]t|never)\s+(?:ready|merge|ship)\b|(?:please\s+)?(?:stop|cancel|abort|pause|hold)(?:\s+(?:(?:this|the|current)\s+)?(?:factory|run|delivery|merge|ship|here)\b|\s*[.!]?$)|\/(?:workloom:)?factory\s+stop\b)/i
    .test(row.data.content.trim());

const authorityEventTypes = ['user.message', 'skill.invoked', 'abort', 'session.shutdown', 'session.snapshot_rewind', 'session.start'];

// Adjacency alone does not bind arguments. Require the host's event-chain edge
// between the exact slash message and the root user-invoked skill event.
function linkedCommand(events, index) {
  const skill = events[index];
  if (!skill?.id) return;
  const boundary = (row) => rootEvent(row) && authorityEventTypes.includes(row.type);
  const before = events.slice(0, index).findLast(boundary);
  const after = events.slice(index + 1).find(boundary);
  const linked = [before?.id && skill.parentId === before.id && before, after?.parentId === skill.id && after]
    .filter((row) => row && rootUserMessage(row) && factoryMessage(row));
  const [command] = linked;
  if (linked.length !== 1 || !command.id || skill.id === command.id ||
      events.filter(({ id }) => id === command.id || id === skill.id).length !== 2) return;
  return command;
}

async function requestEvents(session, anchor, unfiltered = false) {
  const log = session?.rpc?.eventLog;
  if (anchor && typeof log?.read === 'function') {
    const events = [], seen = new Set(), cursors = new Set();
    let cursor;
    for (let i = 0; i < 64; i++) {
      let page;
      try {
        page = await log.read({ direction: 'backward', max: 100, ...(cursor && { cursor }),
          ...(unfiltered ? {} : { types: authorityEventTypes, agentScope: 'primary' }) });
      } catch {
        throw new FactoryAuthorityHold('Host could not read the pinned Factory authority history.');
      }
      if (!Array.isArray(page?.events) || typeof page.hasMore !== 'boolean' ||
          page.events.some((row) => typeof row?.id !== 'string' || !row.id || typeof row.type !== 'string') ||
          page.hasMore && (typeof page.cursor !== 'string' || !page.cursor || cursors.has(page.cursor))) {
        throw new FactoryAuthorityHold('Host returned incomplete Factory authority history.');
      }
      const relevant = page.events.filter((row) => row.id === anchor ||
        rootEvent(row) && authorityEventTypes.includes(row.type));
      for (const event of relevant) {
        if (seen.has(event.id)) {
          throw new FactoryAuthorityHold('Host returned ambiguous Factory authority history.');
        }
        seen.add(event.id);
      }
      events.unshift(...relevant);
      if (seen.has(anchor)) return events;
      if (!page.hasMore) {
        if (!unfiltered) return requestEvents(session, anchor, true);
        throw new FactoryAuthorityHold('Factory cannot verify the original command in this session history.');
      }
      cursors.add(page.cursor);
      cursor = page.cursor;
    }
    throw new FactoryAuthorityHold('Factory authority history exceeded the bounded lookup for its original command.');
  }
  if (typeof session?.getEvents !== 'function') throw new FactoryAuthorityHold('Host cannot observe current scoped Factory authority.');
  const events = await session.getEvents();
  if (!Array.isArray(events)) throw new FactoryAuthorityHold('Host did not return verifiable Factory request history.');
  return events;
}

function checkRequestCurrent(events, index, scope, request, readSelection, matchesRun) {
  const isRead = (text) => {
    if (typeof text !== 'string') return false;
    if (text.trim() === '--status' || /^--reset[ \t]+--dry-run$/.test(text.trim())) return true;
    try {
      if (factoryStartOptions(text).dryRun) return true;
      if (!readSelection) {
        const checkout = { host: githubHost(scope.host), repository: scope.repository };
        const start = normalizeFactoryStart(text, checkout);
        // A separate single-item admission does not revoke this one.
        if (!start.batch && start.issues.length === 1 && v2IssueKey(start.issues[0]) !== v2IssueKey(scope)) return true;
      }
    } catch { /* Not a fresh start. */ }
    return readSelection ? readSelection(text) :
      continuesIssue(text, scope, matchesRun) || (() => {
        const selection = requestSelection(text, scope);
        return selection?.action === 'status' || selection?.action === 'resume' &&
          (selection.endpoint === scope.endpoint || !/(?:\s--(?:draft|ready|merge|mode))(?:\s|$)/.test(text));
      })();
  };
  const subsequent = events.slice(index + 1);
  const superseded = subsequent.some((row, position) => {
    if (!rootEvent(row)) return false;
    if (request.source === 'direct-command' && [request.id, request.commandId].includes(row.id)) return false;
    if (['session.shutdown', 'session.snapshot_rewind', 'abort'].includes(row.type)) return true;
    if (userFactoryEvent(row)) {
      if (row.data.arguments !== undefined) return !isRead(row.data.arguments);
      const next = subsequent.slice(position + 1).find((event) => rootEvent(event) &&
        (event.type === 'user.message' || userFactoryEvent(event)));
      const command = (!readSelection && linkedCommand(events, index + position + 1)) || next;
      const text = command?.type === 'user.message' && !command.data?.isAutopilotContinuation && factoryMessage(command)?.[1];
      return !isRead(text);
    }
    if (row.type !== 'user.message' || row.data?.isAutopilotContinuation) return false;
    const message = factoryMessage(row);
    if (message) return message[1] !== request.invocation &&
      !isRead(message[1]);
    return revokesRequest(row);
  });
  if (superseded) throw new FactoryAuthorityHold('Original Factory request was stopped, replaced, or is no longer verifiably current.');
}

function fullRequest(events, { session, scope, action, original, expectedInvocation, matchesRun, batch }, selectedIndex) {
  const unified = expectedInvocation !== undefined || Boolean(original);
  const index = selectedIndex ?? events.findLastIndex((event) => userFactoryEvent(event) && (original ? event.id === original.id :
    requestSelection(event.data.arguments, scope, unified)?.action === action));
  const event = events[index];
  const request = event && { id: event.id, invocation: event.data.arguments, sessionId: session.sessionId, action };
  const selection = requestSelection(request?.invocation, scope, unified);
  if (!request?.id || (expectedInvocation !== undefined && request.invocation?.trim() !== expectedInvocation) ||
      selection?.endpoint !== scope.endpoint || selection.action !== action ||
      original && digest(request) !== digest(original)) return;
  checkRequestCurrent(events, index, scope, request, batch && ((text) => batchRead(text, batch)), matchesRun);
  return request;
}

const commandScope = ({ host, repository, issue, endpoint, actor, base, branch, worktree, backend, authorityRef }) =>
  digest([githubHost(host), repository.toLowerCase(), issue, endpoint, actor.toLowerCase(), base, branch, worktree, backend, authorityRef]);
const recentRequest = (time, now) => Number.isFinite(time) && now >= time && now - time <= 300_000;

function directRequest(events, input) {
  const { session, scope, action, original, expectedInvocation, invocation, matchesRun, now = Date.now() } = input;
  const fresh = !original || input.fresh === true;
  if (!original && (invocation?.sessionId !== session.sessionId || invocation.agentId)) return;
  if (original?.source && original.source !== 'direct-command') return;
  const index = original ? events.findIndex(({ id }) => id === original.id) : events.findLastIndex(userFactoryEvent);
  const skill = events[index];
  if (!skill?.id || !userFactoryEvent(skill)) return;
  if (fresh && skill.timestamp !== undefined && !recentRequest(Date.parse(skill.timestamp), now)) return;
  if (skill.data.arguments !== undefined) {
    const request = fullRequest(events, input, index);
    if (request && fresh) {
      const command = linkedCommand(events, index);
      const sameTurn = command && factoryMessage(command)[1].trim() === request.invocation.trim() ? command : undefined;
      if ((!recentRequest(Date.parse(skill.timestamp), now) && !recentRequest(Date.parse(sameTurn?.timestamp), now)) ||
          sameTurn?.timestamp !== undefined && !recentRequest(Date.parse(sameTurn.timestamp), now) ||
          events.slice(index + 1).some((row) => rootUserMessage(row) && row !== sameTurn)) return;
    }
    return request;
  }
  if (action !== 'start') return;
  const command = linkedCommand(events, index);
  const text = command && factoryMessage(command)?.[1];
  if (!text || expectedInvocation !== undefined && text.trim() !== expectedInvocation) return;
  const selection = requestSelection(text, scope, Boolean(original) || expectedInvocation !== undefined);
  if (selection?.action !== action || selection.endpoint !== scope.endpoint) return;
  if (factoryStartOptions(text).restart) return; // Retirement has its own authority contract.
  const commandIndex = events.indexOf(command);
  const request = { id: skill.id, invocation: text, sessionId: session.sessionId, action, source: 'direct-command',
    commandId: command.id, anchor: events[Math.min(index, commandIndex)].id, scope: commandScope(scope) };
  if (original && digest(original) !== digest(request)) return;
  checkRequestCurrent(events, Math.min(index, commandIndex), scope, request, undefined, matchesRun);
  if (fresh && (!recentRequest(Date.parse(command.timestamp), now) || command !== events.findLast(rootUserMessage))) return;
  return request;
}

export async function observeV2Request(input) {
  const events = await requestEvents(input.session, input.fresh ? undefined : input.original?.anchor ?? input.original?.id);
  const request = input.batch ? fullRequest(events, input) : directRequest(events, input);
  if (!request) throw new Error('No matching host-verified original Factory request for this endpoint and item.');
  return request;
}

export async function observeV2RestartRequest(input) {
  const events = await requestEvents(input.session);
  const request = fullRequest(events, input);
  const index = events.findLastIndex(userFactoryEvent);
  if (!request || events[index]?.id !== request.id || events.slice(index + 1).some((row) =>
    rootEvent(row) && row.type === 'user.message' && !row.data?.isAutopilotContinuation &&
    factoryMessage(row)?.[1] !== request.invocation)) {
    throw new FactoryAuthorityHold('No current host-verified exact start-over command. Nothing further was changed.');
  }
  return request;
}

function batchRead(text, batch) {
  if (!batch || typeof text !== 'string' || /[\r\n]/.test(text)) return false;
  const tokens = text.trim().split(/\s+/);
  if (tokens.length === 1 && tokens[0] === '--status') return true;
  if (tokens.includes('--force')) {
    try {
      const request = normalizeFactoryStart(text, batch);
      const target = request.issues[0];
      return request.restart === 'force' && target?.host === batch.host &&
        target.repository === batch.repository && batch.issues.some(({ issue }) => issue === target.issue);
    } catch { return false; }
  }
  const alias = continuationSelector(text) || resumeSelector(text);
  let selector = alias;
  if (tokens.length === 2 && ['status', 'resume'].includes(tokens[0])) selector = tokens[1];
  else if (tokens.length === 3 && ['release', 'resume-member'].includes(tokens[0])) {
    const member = issueSelector(tokens[2], batch);
    return tokens[1] === batch.id && member?.host === batch.host && member.repository === batch.repository &&
      batch.issues.some(({ issue }) => issue === member.issue);
  }
  else if (tokens.length === 4 && tokens.includes('--runner') && tokens.includes('--v2') &&
    tokens.filter((token) => ['--resume', '--status'].includes(token)).length === 1) [selector] = tokens;
  if (selector === batch.id) return true;
  const ref = selector && issueSelector(selector, alias && !/^#?\d+$/.test(alias) ? undefined : batch);
  return ref && ref.host === batch.host && ref.repository === batch.repository &&
    batch.issues.some(({ issue }) => issue === ref.issue);
}

export async function observeV2BatchRequest({ session, original, batch, events = undefined }) {
  events ??= await requestEvents(session, original?.id);
  const index = original ? events.findIndex((event) => userFactoryEvent(event) && event.id === original.id) :
    events.findLastIndex(userFactoryEvent);
  const event = events[index];
  if (!event?.id || typeof event.data.arguments !== 'string' || original &&
      (original.invocation !== event.data.arguments || original.sessionId !== session.sessionId || original.source)) {
    throw new BatchHold('No verifiable original Factory batch invocation in this owning session.');
  }
  const request = original ?? { id: event.id, invocation: event.data.arguments, sessionId: session.sessionId, action: 'start' };
  checkRequestCurrent(events, index, batch, request, (text) => batchRead(text, batch));
  return request;
}

export class FactoryAuthorityHold extends Error {}
class FactoryConfirmationMissing extends FactoryAuthorityHold {}

export const factoryCommandName = 'workloom-factory';

export function createV2RequestAuthority(journal, { now = Date.now, confirm = elicitFactoryDecision } = {}) {
  let nativeCommand;
  const supplemental = new Map();
  const recent = (time) => recentRequest(time, now());
  const matches = (request, scope, action, unified) => {
    const selection = requestSelection(request.invocation, scope, unified);
    return selection?.action === action && selection?.endpoint === scope.endpoint;
  };
  const anchorIndex = (events, anchor) => {
    const index = events.findIndex(({ id }) => id === anchor);
    if (index < 0) throw new FactoryAuthorityHold('Factory cannot verify the original command in this session history.');
    return index;
  };
  const scopeIdentity = commandScope;
  const confirmationKey = (request) => `v2:confirmation:${digest([request.sessionId, request.id])}`;
  const matchesRun = (id, scope) => {
    const run = findV2Run(journal, id);
    return run && (scopeIdentity(run.scope) === scopeIdentity(scope) || v2IssueKey(run.scope) !== v2IssueKey(scope));
  };
  const checkCurrent = (events, index, scope, request) => checkRequestCurrent(events, index, scope, request, undefined, matchesRun);
  const replacedByNativeCommand = (events, index, scope, requestId) => {
    if (!nativeCommand || nativeCommand.request.id === requestId ||
        events.findIndex(({ id }) => id === nativeCommand.anchor) < index) return false;
    try {
      const start = normalizeFactoryStart(nativeCommand.request.invocation, { host: githubHost(scope.host), repository: scope.repository });
      return start.issues.some((target) => v2IssueKey(target) === v2IssueKey(scope));
    } catch { return true; }
  };
  function verifyOriginalAnchor(events, session, scope, original) {
    if (original.sessionId !== session.sessionId || !matches(original, scope, original.action, true)) {
      throw new FactoryAuthorityHold('Original Factory endpoint, session or issue does not match this recovery.');
    }
    const pin = journal.read(confirmationKey(original));
    if (pin?.version === 2) {
      if (pin.request !== digest(original) || pin.scope !== scopeIdentity(scope)) {
        throw new FactoryAuthorityHold('Original Factory confirmation scope differs from this admission.');
      }
      return anchorIndex(events, pin.anchor);
    }
    const index = events.findIndex((event) => userFactoryEvent(event) && event.id === original.id);
    const following = index < 0 ? [] : events.slice(index + 1);
    const command = following.find((event) => rootEvent(event) && (event.type === 'user.message' || userFactoryEvent(event)));
    if (pin?.version === 1 && events[index]?.data.arguments === undefined && command?.type === 'user.message' &&
        !command.data?.isAutopilotContinuation && factoryMessage(command)?.[1] === original.invocation) return events.indexOf(command);
    // Older native command callbacks were not persisted. The exact admitted job proves
    // ownership for a new dialog, not consent; require its whole session history to remain current.
    if (pin?.version === 1 && /^[a-f0-9-]{36}$/.test(original.id)) {
      const { record, reservation } = latestV2Attempt(readV2Attempts(journal, v2IssueKey(scope)));
      const start = events.findIndex((event) => rootEvent(event) && event.type === 'session.start');
      if (start >= 0 && [record, reservation].every((row) => row?.admission?.request &&
          digest(row.admission.request) === digest(original) && scopeIdentity(row.scope) === scopeIdentity(scope))) return start;
    }
    throw new FactoryAuthorityHold('The original native Factory command cannot be verified in this session history.');
  }

  return {
    async command(session, context) {
      const input = typeof context.args === 'string' && context.args.trim();
      let options;
      try { options = factoryStartOptions(input); } catch (error) { throw new FactoryAuthorityHold(error.message); }
      const batch = options.selectors.length > 1 || /^#?\d+-/.test(options.selectors[0]);
      if (context.sessionId !== session.sessionId || context.commandName !== factoryCommandName ||
          context.command?.trim() !== `/${factoryCommandName} ${input}` ||
          !['auto', 'native-v2'].includes(options.route) || options.auto ||
          (batch && options.endpoint !== 'merge')) {
        throw new FactoryAuthorityHold('Use /workloom:factory for the exact issue selection and endpoint.');
      }
      const hold = await executionModeHold(session);
      if (hold) throw new FactoryAuthorityHold(hold.reason);
      const history = await requestEvents(session);
      const anchor = history.findLast((event) => rootEvent(event) &&
        authorityEventTypes.includes(event.type) && typeof event.id === 'string') ??
        history.findLast(({ id }) => typeof id === 'string');
      if (!anchor) throw new FactoryAuthorityHold('Factory cannot verify the owning session history.');
      const request = { id: randomUUID(), invocation: input, sessionId: session.sessionId, action: 'start' };
      const offer = { request, anchor: anchor.id, createdAt: now(), batch };
      nativeCommand = offer;
      try {
        const sent = await session.send({ mode: 'enqueue', source: 'system',
          prompt: 'Continue the original Workloom Factory compatibility command through its shared intake. ' +
            `Call workloom_factory_runner with action preflight and request ${JSON.stringify(input)}. ` +
            (options.dryRun ? 'Report the preview without dispatch.' :
              'If the preview selects native v2, call action dispatch once with the unchanged request and intakeFingerprint. ') +
            'Do not create another invocation, retry uncertain admission, or switch backend.' });
        if (typeof sent !== 'string' || !sent) throw new Error('No native message receipt');
      } catch {
        if (nativeCommand === offer) nativeCommand = undefined;
        throw new FactoryAuthorityHold('Factory could not verify kickoff routing. Check status before issuing another command.');
      }
    },
    async observeBatch({ session, original, batch }) {
      const retained = original?.source && journal.read(`${confirmationKey(original)}:batch`);
      const events = await requestEvents(session, retained?.anchor ?? original?.id);
      const explicitIndex = events.findLastIndex(userFactoryEvent);
      const nativeIndex = nativeCommand ? events.findIndex(({ id }) => id === nativeCommand.anchor) : -1;
        if (original?.source) {
          const receipt = retained;
          if (!receipt) {
          throw new BatchHold('Original Factory batch confirmation is no longer verifiable.');
        }
          if (receipt.version !== 1 || receipt.request !== digest(original) || receipt.batch !== digest(batch) ||
              original.sessionId !== session.sessionId) {
            throw new BatchHold('The retained confirmation does not match the exact original Factory batch.');
          }
          const index = anchorIndex(events, receipt.anchor);
          if (nativeCommand && nativeCommand.request.id !== original.id && nativeIndex >= index) {
            throw new BatchHold('A newer native Factory command replaced the batch request.');
          }
          checkRequestCurrent(events, index, batch, original,
          (text) => batchRead(text, batch));
        return original;
      }
      if (original) {
        if (nativeIndex >= 0 && events.findIndex(({ id }) => id === original.id) <= nativeIndex) {
          throw new BatchHold('A newer native Factory command replaced the batch request.');
        }
        return observeV2BatchRequest({ session, original, batch, events });
      }
      if (nativeCommand && nativeIndex >= explicitIndex && nativeIndex >= 0) {
        if (!nativeCommand.batch || !recent(nativeCommand.createdAt)) throw new BatchHold('No current native Factory batch command.');
        checkRequestCurrent(events, nativeIndex, batch, nativeCommand.request, (text) => batchRead(text, batch));
        return { ...nativeCommand.request, source: 'native-confirmation', anchor: nativeCommand.anchor };
      }
      const event = events[explicitIndex];
      if (event?.data.arguments !== undefined) return observeV2BatchRequest({ session, events });
      const command = events.findLast((row) => rootEvent(row) && row.type === 'user.message' && !row.data?.isAutopilotContinuation);
      const args = command && factoryMessage(command)?.[1];
      if (!event?.id || !command?.id || !args || events.indexOf(command) <= explicitIndex || !recent(Date.parse(command.timestamp))) {
        throw new BatchHold('Factory could not verify the exact original batch arguments in this session.');
      }
      const request = { id: event.id, invocation: args, sessionId: session.sessionId, action: 'start',
        source: 'native-confirmation', anchor: command.id };
      checkRequestCurrent(events, explicitIndex, batch, request, (text) => batchRead(text, batch));
      return request;
    },
    async confirmBatch({ session, original, batch, invocation }) {
      if (!original.source) return;
      if (session.capabilities?.ui?.elicitation !== true || typeof session.ui?.elicitation !== 'function') {
        throw new BatchHold('Exact batch arguments require native confirmation on this host.');
      }
      if (!journal.claim(`v2:confirmation:${digest([session.sessionId, original.id])}`, { version: 1 })) {
        throw new BatchHold('This Factory batch already used its native confirmation; inspect its status.');
      }
      const nativeCommandId = nativeCommand?.request.id;
      const answer = await confirm(session, `Start Factory v2 in merge mode as ${batch.actor.login} for ` +
        `${githubRoot(batch)} in this order: ${batch.order.map((issue) => `#${issue}`).join(', ')}? ` +
        'Each issue may be merged only after its own review, validation, proof, and repository gates pass.', [
        { id: 'merge', title: 'Start this batch in merge mode' }, { id: 'hold', title: 'Do not start' },
      ]);
      if (answer.state !== 'answered' || answer.selection !== 'merge' || nativeCommand?.request.id !== nativeCommandId) {
        throw new BatchHold('Factory batch merge was not confirmed. No native run was started.');
      }
      invocation.signal?.throwIfAborted();
      const current = await requestEvents(session);
      checkRequestCurrent(current, anchorIndex(current, original.anchor), batch, batch.request, (text) => batchRead(text, batch));
      invocation.signal?.throwIfAborted();
      if (!journal.claim(`${confirmationKey(batch.request)}:batch`, {
        version: 1, request: digest(batch.request), batch: digest(batch), anchor: original.anchor,
      })) throw new BatchHold('The exact batch confirmation is already reserved; inspect its status.');
    },
    async recoverBatch({ session, batch, action, issue, signal }) {
      if (batch.request.sessionId !== session.sessionId || session.capabilities?.ui?.elicitation !== true ||
          typeof session.ui?.elicitation !== 'function') throw new BatchHold('Native confirmation is unavailable for this exact batch recovery.');
      const events = await requestEvents(session);
      const anchor = events.findLast((event) => rootEvent(event) && typeof event.id === 'string')?.id;
      if (!anchor) throw new BatchHold('Cannot bind recovery to current owning session history.');
      const release = action === 'release';
      if (!release) {
        const original = anchorIndex(events, batch.request.anchor ?? batch.request.id);
        if (events.slice(original + 1).some((row) => revokesRequest(row) ||
            rootEvent(row) && row.type === 'session.snapshot_rewind')) {
          throw new BatchHold('The original batch authority was revoked or rewound; no merge recovery was started.');
        }
        if (!journal.claim(`${confirmationKey(batch.request)}:batch-renewal`, { batch: digest(batch), anchor })) {
          throw new BatchHold('Native confirmation was already requested for this batch; inspect its original recovery.');
        }
      }
      const target = `${githubRoot(batch)} as ${batch.actor.login} (batch ${batch.id})`;
      const message = release
        ? `Remove only the settled #${issue} from the sequence for ${target}? This does not mark it merged or approve any merge.`
        : `Continue ${action === 'resume-member' ? `only released #${issue} under` : ''} the original Factory v2 merge admission for ${target}? ` +
          `Original order: ${batch.order.map((number) => `#${number}`).join(', ')}. Existing scope, checks and budgets are unchanged.`;
      const answer = await confirm(session, message, [
        { id: 'confirm', title: release ? 'Remove this settled member' : 'Continue the original merge admission' },
        { id: 'hold', title: 'Do not continue' },
      ]);
      if (answer.state !== 'answered' || answer.selection !== 'confirm') throw new BatchHold('Factory batch recovery was not confirmed.');
      signal?.throwIfAborted();
      const current = await requestEvents(session);
      checkRequestCurrent(current, anchorIndex(current, anchor), batch, batch.request, (text) => batchRead(text, batch));
      signal?.throwIfAborted();
      if (!release && !journal.claim(`${confirmationKey(batch.request)}:batch`, {
        version: 1, request: digest(batch.request), batch: digest(batch), anchor,
      })) throw new BatchHold('The exact batch recovery confirmation is already reserved; inspect its status.');
    },
    async observe(input) {
      const { session, scope, action, original, expectedInvocation } = input;
      const unified = expectedInvocation !== undefined || Boolean(original);
      const events = await requestEvents(session, input.fresh || original?.source === 'native-confirmation' ?
        undefined : original?.anchor ?? original?.id);
      if (original?.source === 'native-confirmation') {
        const live = supplemental.get(original.id);
        if (!live) {
          const originalIndex = verifyOriginalAnchor(events, session, scope, original);
          if (replacedByNativeCommand(events, originalIndex, scope, original.id)) {
            throw new FactoryAuthorityHold('A newer native Factory command replaced the original request.');
          }
          checkCurrent(events, originalIndex, scope, original);
          throw new FactoryConfirmationMissing('The original Factory confirmation is no longer available; explicit resume needs native confirmation for the original job.');
        }
        if (digest(original) !== digest(live.request) || original.sessionId !== session.sessionId ||
            scopeIdentity(scope) !== live.scope || !matches(original, scope, action, unified)) {
          throw new FactoryAuthorityHold('The original Factory confirmation is no longer available for this scope.');
        }
        const index = anchorIndex(events, live.anchor);
        if (replacedByNativeCommand(events, index, scope, original.id)) {
          throw new FactoryAuthorityHold('A newer native Factory command replaced the original request.');
        }
        checkCurrent(events, index, scope, original);
        return original;
      }
      const request = directRequest(events, { ...input, matchesRun, now: now() });
      if (!request) throw new FactoryAuthorityHold('No matching host-verified original Factory request for this endpoint and item.');
      if (replacedByNativeCommand(events, anchorIndex(events, request.anchor ?? request.id), scope, request.id)) {
        throw new FactoryAuthorityHold('A newer native Factory command replaced the original request.');
      }
      return request;
    },
    async renew({ session, scope, original, native, invocation }) {
        if (original.source !== 'native-confirmation' || invocation.sessionId !== session.sessionId || invocation.agentId ||
          session.capabilities?.ui?.elicitation !== true || typeof session.ui?.elicitation !== 'function') {
        throw new FactoryConfirmationMissing('This host cannot renew native confirmation for the exact original Factory job.');
      }
      const events = await requestEvents(session);
      const index = verifyOriginalAnchor(events, session, scope, original);
      checkCurrent(events, index, scope, original);
      const exactResume = events.slice(index + 1).findLast((row) => {
        if (!rootEvent(row) || row.data?.isAutopilotContinuation) return false;
        const raw = userFactoryEvent(row) ? row.data.arguments : row.type === 'user.message' && factoryMessage(row)?.[1];
        const selector = resumeSelector(raw) || continuationSelector(raw);
        if (!selector) return requestSelection(raw, scope)?.action === 'resume';
        const issue = issueSelector(selector, /^#?\d+$/.test(selector) ? scope : undefined);
        return selector === native.runId || issue && v2IssueKey(issue) === v2IssueKey(scope);
      });
      const key = `v2:resume-confirmation:${digest([original.id, scopeIdentity(scope), native.runId, native.attempt, exactResume?.id ?? null])}`;
      if (!journal.claim(key, { version: 1 })) {
        throw new FactoryConfirmationMissing('Native confirmation was already requested for this attempt; no new work started.');
      }
      const answer = await confirm(session, `Resume Factory v2 run ${native.runId} for ${githubRoot(scope)}/issues/${scope.issue} ` +
        `as ${scope.actor}, with its original ${scope.endpoint} endpoint, checkout, branch and budgets? ` +
        'No scope or gate changes are authorized.', [
        { id: 'confirm', title: `Resume the original ${scope.endpoint} job` }, { id: 'hold', title: 'Do not resume' },
      ]);
      if (answer.state !== 'answered' || answer.selection !== 'confirm') {
        throw new FactoryConfirmationMissing('Factory recovery was not confirmed. No native work was dispatched.');
      }
      invocation.signal?.throwIfAborted();
      const latest = await requestEvents(session);
      const anchor = events[index].id;
      if (replacedByNativeCommand(latest, anchorIndex(latest, anchor), scope, original.id)) {
        throw new FactoryAuthorityHold('A newer native Factory command replaced the original request.');
      }
      checkCurrent(latest, anchorIndex(latest, anchor), scope, original);
      supplemental.set(original.id, { request: original, scope: scopeIdentity(scope), anchor });
    },
  };
}

export async function guardV2Delivery({ ctx, journal, observeRequest = observeV2Request, reality, operation, cleanup = false,
  realityFactory = createReality, observeBatch = (input) => observeV2BatchRequest({ ...input, session: ctx.session }) }) {
  const { admission, scope } = ctx.args;
  const { session } = ctx;
  assert(admission?.request && session?.sessionId === admission.request.sessionId,
    'No verified owning session and original authority for this delivery.');
  const key = v2IssueKey(scope);
  const verifyReservation = () => {
    assert(!resetRunFence(journal, ctx.runId) && !resetBatchFence(journal, admission.request.batchId) &&
      !resetAttemptAbandoned(journal, attemptReservationKey(key, admission.attempt)),
      'Factory reset fenced this delivery owner.');
    const latest = latestV2Attempt(readV2Attempts(journal, key));
    assert(latest.attempt === admission.attempt && latest.record?.runId === ctx.runId &&
      latest.reservation && [latest.reservation, latest.record].every((row) =>
        digest(row.scope) === digest(scope) && digest(row.admission) === digest(admission) &&
        row.batchPolicyPin === ctx.args.batchPolicyPin && row.releasedBatchMember === ctx.args.releasedBatchMember &&
        digest(row.repairItem ?? null) === digest(ctx.args.repairItem ?? null) &&
        digest(row.supersededPr ?? null) === digest(ctx.args.supersededPr ?? null)),
    'Delivery reservation or native receipt is missing, superseded or mismatched.');
  };
  assert(operation === 'execute' && !cleanup && !ctx.args.reconcileOnly ||
    operation !== 'execute' && (scope.endpoint === 'merge' || scope.endpoint === 'ready' && operation === 'ready' ||
    operation === 'restart-link' && ctx.args.supersededPr && !cleanup),
    'Original Factory endpoint does not authorize this effect.');
  verifyReservation();
  const readNative = () => session.workflow.getRun(ctx.runId);
  const before = await readNative();
  assert(before?.runId === ctx.runId && before.status === 'running' && Number.isSafeInteger(before.attempt),
    'The exact native Factory execution attempt is not running.');
  const nativeAttempt = before.attempt;
  if (admission.request.batchId && !cleanup) {
    const batch = verifyBatchMember(journal, scope, admission.request, ctx.args.releasedBatchMember, ctx.args.batchPolicyPin);
    const position = readBatchPosition(journal, batch);
    await checkBatchPrerequisites(batch, scope, position.completed, realityFactory, ctx.signal);
  }
  const singleEffect = !admission.request.batchId && !cleanup;
  const endpointEffect = ['ready', 'merge', 'enqueue'].includes(operation);
  const verifyResetDestination = () =>
    checkFreshV2Admission({ session, journal, scope, signal: ctx.signal, realityFactory: () => reality, onlyReset: true });
  if (singleEffect && endpointEffect) await verifyResetDestination();
  const actor = await reality.readDeliveryActor({ signal: ctx.signal });
  assert(actor.id === admission.actor.id && actor.login.toLowerCase() === scope.actor.toLowerCase(),
    'GitHub account changed from the admitted owner.');
  if (operation === 'restart-link') assert(actor.writeAccess === true, 'The restart writer no longer has repository access.');
  const verifySingleEffect = async () => {
    const observed = await observeRequest({ session, scope, action: admission.request.action, original: admission.request });
    assert(observed && digest(observed) === digest(admission.request), 'Original Factory authority changed before this effect.');
  };
  if (admission.request.batchId) {
    const batch = verifyBatchMember(journal, scope, admission.request, ctx.args.releasedBatchMember);
    assert(actor.writeAccess === true && actor.role === batch.actor.role, 'Batch actor access changed at the delivery boundary.');
    if (!cleanup) {
      await observeBatch({ batch, original: admission.request });
      const authority = batchReplacementAuthority(journal, batch, scope, ctx.args.releasedBatchMember);
      if (authority) await observeV2Request({ session, scope, action: authority.action, original: authority, batch });
    }
  } else if (singleEffect) await verifySingleEffect();
  if (!singleEffect && !cleanup && endpointEffect) await verifyResetDestination();
  const after = await readNative();
  assert(after?.runId === ctx.runId && after.attempt === nativeAttempt && after.status === 'running',
    'Native Factory execution changed or stopped before delivery.');
  if (singleEffect) await verifySingleEffect();
  verifyReservation();
  if (admission.request.batchId) verifyBatchMember(journal, scope, admission.request, ctx.args.releasedBatchMember);
  ctx.signal?.throwIfAborted();
  return { ...actor, nativeAttempt: after.attempt };
}

function defaultModels() {
  try {
    const config = readFactoryConfig();
    return {
      planning: config.phases?.planning,
      implementation: config.phases?.implementation,
      review: config.phases?.review,
      proof: config.phases?.proof,
      delivery: config.phases?.delivery,
    };
  } catch {
    return {};
  }
}

function profileModels(profile) {
  if (!profile?.selections) return;
  return Object.fromEntries(Object.entries(profile.selections).map(([phase, selection]) =>
    [phase, { model: selection.model, reasoningEffort: selection.reasoningEffort }]));
}

const validPhaseNames = new Set(['plan', 'build', 'test', 'review', 'address', 'prove', 'deliver']);
const validEfforts = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

function normalizePhaseOverrides(raw) {
  if (raw === undefined) return undefined;
  assert(raw && typeof raw === 'object' && !Array.isArray(raw), 'Factory v2 phases must be an object');
  const out = {};
  for (const [phase, entry] of Object.entries(raw)) {
    assert(validPhaseNames.has(phase), `Unknown Factory v2 phase override "${phase}"`);
    assert(entry && typeof entry === 'object' && !Array.isArray(entry), `Phase "${phase}" override must be an object`);
    const clean = {};
    if (entry.model !== undefined) {
      assert(typeof entry.model === 'string' && /^[a-z0-9][a-z0-9._-]*$/i.test(entry.model), `Invalid model for phase "${phase}"`);
      clean.model = entry.model;
    }
    if (entry.reasoningEffort !== undefined) {
      assert(validEfforts.has(entry.reasoningEffort), `Invalid reasoningEffort for phase "${phase}"`);
      clean.reasoningEffort = entry.reasoningEffort;
    }
    if (entry.guidance !== undefined) {
      assert(typeof entry.guidance === 'string' && entry.guidance.length <= 2000, `Guidance for phase "${phase}" must be a bounded string`);
      clean.guidance = entry.guidance;
    }
    out[phase] = clean;
  }
  return out;
}

export function formatV2Status(native, record, journal) {
  const scope = record.scope;
  const issueUrl = `${githubRoot(scope)}/issues/${scope.issue}`;
  const res = native.result ?? {};
  const prCell = res.prUrl
    ? `[PR #${res.pr}](${res.prUrl})${res.headSha ? ` (\`${res.headSha.slice(0, 7)}\`)` : ''}`
    : '—';
  const currentPhase = res.planHold ? 'Plan' : native.currentPhase?.title ??
    native.phases?.findLast?.((p) => p.status === 'active' || p.status === 'running' || p.status === 'completed')?.title ??
    (native.status === 'completed' ? 'Settled' : 'Running');
  const statusLabel = native.status === 'completed' ? (res.status ?? 'completed') : native.status;
  const evidence = record.repairItem && journal ? readItemEvidence(journal, record.repairItem.key) : null;
  const progress = evidence ? itemProgress(evidence, record.repairItem.maximum) : res;
  const repairs = progress.repairs;
  const panels = progress.reviewPanels;
  const accounting = repairs ? [
    `Repairs: ${repairs.consumed} consumed, ${repairs.remaining} remaining (maximum ${repairs.maximum}).`,
    `Candidate panels: ${panels.full} full, ${panels.delta} delta${panels.latest ? ` (latest ${panels.latest}${panels.reason ? `: ${panels.reason}` : ''})` : ''}.`,
    ...(res.reviewScope?.reason && res.reviewScope.reason !== panels.reason ? [`Review scope: ${res.reviewScope.mode} — ${res.reviewScope.reason}.`] : []),
  ] : [];
  const iterInfo = !repairs && Number.isSafeInteger(res.iterations) && res.iterations > 0 ? ` (${res.iterations} iter)` : '';
  const outstanding = journal && outstandingDelivery(deliveryLedger(journal, scope).read());
  const detail = outstanding ? `Outstanding native ${outstanding.intent.operation} intent; do not replay.` : res.blocker
    ? sanitizeText(res.blocker).replace(/\r?\n/g, ' ').slice(0, 300)
    : res.mergeCommit
      ? `Merged as ${res.mergeCommit.slice(0, 12)}`
      : native.status === 'running'
        ? `Active phase: ${currentPhase}.`
        : `Status: ${statusLabel}${iterInfo}`;
  const decision = decisionStatus(journal, readDecision(journal, record.runId));
  let ownerAction;
  if (res.planHold && journal && Number.isSafeInteger(res.planHold.round)) {
    const key = `${record.repairItem?.key ?? record.predecessorRunIds?.[0] ?? record.runId}:plan-v3${record.batchPlanRecovery ? ':batch-recovery' : ''}`;
    const round = res.planHold.round - (record.batchPlanRecovery?.rounds ?? 0);
    try {
      const hold = journal.read(`${key}:hold:${round}`);
      const finding = hold?.kind === res.planHold.kind && hold.finding;
      if (finding && finding.id === res.planHold.finding) {
        ownerAction = finding.kind === 'decision'
          ? `${finding.action} Constraint from ${finding.source}: ${finding.requirement}. ` +
            `Conflicting constraint from ${finding.opposingSource}: ${finding.opposingRequirement}.`
          : `${finding.action}${finding.owner ? ` (owner: ${finding.owner})` : ''}`;
      } else if (res.planHold.kind === 'planner' && hold?.kind === 'planner') {
        ownerAction = journal.read(`${key}:planner-impediment:${round}`)?.reason;
      }
    } catch { /* The public summary never substitutes for the private receipt. */ }
  }

  return [
    `Factory v2 status: ${statusLabel}`,
    '',
    '| Issue | PR | Endpoint | Phase | Status | Summary |',
    '| --- | --- | --- | --- | --- | --- |',
    `| [Issue #${scope.issue}](${issueUrl}) | ${prCell} | ${scope.endpoint} | ${currentPhase} | ${statusLabel} | ${detail.replace(/\|/g, '&#124;')} |`,
    ...accounting,
    ...(evidence?.panels.at(-1)?.evidenceVersion !== undefined ? [
      `Recorded candidate findings still open: ${evidence.assessments.at(-1)?.outstanding?.length ?? 0}.`,
      ...(evidence.assessments.at(-1)?.blocker ? ['Retained candidate evidence is incomplete or unverifiable; it cannot authorize delivery.'] : []),
    ] : []),
    ...(res.planProgress ? [planProgressText(res.planProgress)] : []),
    ...(res.planHandoff ? [`Plan handed to Build ${res.planHandoff.reason === 'consolidation' ? 'after one final consolidation' :
      `at its iteration limit (${res.planHandoff.iterations})`}; not independently accepted. Open: ${res.planHandoff.open.join(', ') || 'none'}.`] : []),
    ...(res.planHandoff?.reviewGaps ?? []),
    ...(res.planHold ? [`Plan hold: ${res.planHold.kind}${res.planHold.finding ? ` (${res.planHold.lens}: ${res.planHold.finding})` : ''}.`] : []),
    ...(ownerAction ? [`Private next action: ${sanitizeText(ownerAction).replace(/\s+/g, ' ')}`] : []),
    ...(res.planHold && canContinuePlanHold(res.planHold.kind, res.planHold.round, record.planSettings?.maximum)
      ? ['After supplying the missing evidence or correction, start a same-item continuation to use the remaining Plan rounds.']
      : []),
    ...(record.decisionSuccessor ? [`Continued from developer request ${record.decisionSuccessor.requestId}; finite allowance added: ${record.decisionSuccessor.increment}.`] : []),
    ...(decision ? ['', formatDecisionStatus(decision)] : []),
  ].join('\n');
}

async function admit({ session, journal, workflowV2, baseKey, attempt, workflowArgs, record }) {
  const { scope } = record;
  const admitted = await session.workflow.start(workflowV2 ?? workflowV2Name, {
    args: workflowArgs, notifyOnComplete: true, logPhaseNames: false,
  });
  assert(typeof admitted?.runId === 'string' && admitted.runId, 'Workflow start did not return a verified runId');
  record = { version: 2, engine: 'v2', attempt, ...record, runId: admitted.runId, workflowArgs, createdAt: Date.now() };
  assert(journal.claim(attemptNativeKey(baseKey, attempt), record), 'Native run receipt already claimed');
  return reportRun(admitted, record, journal);
}

function reportRun(native, record, journal) {
  return {
    engine: 'v2', runId: native.runId, nativeStatus: native.status,
    issue: `${githubRoot(record.scope)}/issues/${record.scope.issue}`, endpoint: record.scope.endpoint,
    ...(native.currentPhase?.title && { phase: native.currentPhase.title }),
    reuse: { branch: record.scope.branch, worktree: record.scope.worktree, backend: record.scope.backend },
    result: native.result ?? null,
    ...(record.decisionSuccessor && { continuation: record.decisionSuccessor }),
    ...(readDecision(journal, record.runId) && { decision: decisionStatus(journal, readDecision(journal, record.runId)) }),
    report: formatV2Status(native, record, journal),
  };
}

export async function handleV2Action({ session, journal, workflowV2, args, invocation, models, realityFactory = createReality, boundedPlan = 2,
  observeRequest = observeV2Request,
  verifyActor = (scope, signal) => realityFactory(scope).readDeliveryActor({ signal }),
  batchAdmission, batchPolicyPin, batchRecovery, foreignOwner = () => false,
  renewRequest, observeBatch, automatic = false, selectedRun, listedRevision, restartAdmission, prepareRescue = false, resolveProfile,
  publicReviewSupport, expectedActor,
}) {
  const action = args.action;
  assert(['start', 'status', 'resume', 'adopt-source', 'promote', 'continue'].includes(action), `Unsupported Factory v2 action "${action}"`);
  if (action !== 'continue') assert(args.requestId === undefined, 'Decision request IDs require explicit continuation');

  if (action === 'start' || action === 'promote') {
    const scope = bindV2Scope(args.scope);
    const restartKey = pendingRestart(journal, scope);
    assert(restartAdmission ? restartKey === restartAdmission.operationKey &&
      journal.read(restartKey)?.previous.owners.every(({ runId }) => resetRunRetired(journal, runId)?.restart === scope.authorityRef)
      : !restartKey, 'Factory has an unresolved start-over operation; reconcile it before another admission.');
    assert(!resetBatchFence(journal, batchAdmission?.id), 'Factory reset fenced this batch.');
    assert(!foreignOwner(scope), 'A legacy Factory admission already owns this issue.');
    assert(batchAdmission ? batchForMember(journal, scope) === batchAdmission.id : !batchForMember(journal, scope),
      'This issue belongs to a Factory v2 batch; use its status or resume.');
    const promoting = action === 'promote';
    assert(!promoting || scope.endpoint === 'merge' &&
      [args.phases, args.reviewLenses, args.planReviewLenses, args.maxIterations, args.checkpoint, args.scopes]
        .every((value) => value === undefined), 'Promotion requires only fresh merge authority for the original draft.');
    assert(args.maxIterations === undefined || Number.isSafeInteger(args.maxIterations) &&
      args.maxIterations > 0 && args.maxIterations <= 10, 'Factory v2 maxIterations must be between 1 and 10');
    const normalizedPhases = normalizePhaseOverrides(args.phases);
    const baseKey = v2IssueKey(scope);
    const history = readV2Attempts(journal, baseKey);
    const attempts = history.filter((row) => !retiredAttempt(journal, baseKey, row));
    const latest = latestV2Attempt(attempts);
    assert(!batchAdmission || !latest.attempt || batchRecovery?.runId === latest.record?.runId &&
      latest.record?.batchPolicyPin === batchPolicyPin &&
      digest(latest.record.admission?.request) === digest(batchAdmission.request),
    'Batch recovery must preserve its exact previous owner and trusted policy.');
    let previousNative;

    if (latest.attempt > 0) {
      const uncertain = attempts.findLast(({ record }) => !record);
      if (uncertain) {
        return {
          engine: 'v2',
          status: 'admission-uncertain',
          issue: `${githubRoot(scope)}/issues/${scope.issue}`,
          endpoint: scope.endpoint,
          report: `Factory v2 start attempt ${uncertain.attempt} was reserved without a verified native runId; inspect session runs before retrying.`,
        };
      }
      if (resetRunFence(journal, latest.record.runId)) {
        throw new BatchHold('Factory reset is reconciling the prior run; it cannot continue or be replaced.');
      }
      const native = previousNative = await session.workflow.getRun(latest.record.runId);
      assert(native?.runId === latest.record.runId, 'Native run identity differs from the admission receipt');
      assert(!native.workflowName || native.workflowName === workflowV2Name, 'Native run is not the bound Factory v2 workflow.');
      if (readDecision(journal, native.runId)) return reportRun(native, latest.record, journal);
      const attemptKey = `${baseKey}:attempt-${latest.attempt}`;
      if (latest.record.decisionSuccessor && (!journal.read(`${attemptKey}:decision-boundary-passed`) ||
          uncertainDecisionPublication(journal, attemptKey))) {
        return reportRun(native, latest.record, journal);
      }
      if (latest.record.decisionSuccessor && !latest.record.repairItem &&
          !['verified-draft', 'verified-ready', 'pending-ci', 'merged'].includes(native.result?.status)) {
        return reportRun(native, latest.record, journal);
      }
      const isTerminal = ['completed', 'cancelled'].includes(native.status);
      const alreadyMerged = native.status === 'completed' && native.result?.status === 'merged';
      if (!isTerminal || alreadyMerged) {
        assert(!promoting, 'Promotion requires a settled exact verified draft without an active successor.');
        assert(endpointOf(latest.record.scope) === scope.endpoint &&
          ['authorityRef', 'actor', 'base', 'branch', 'worktree', 'backend', 'mergeConsent'].every((field) =>
            latest.record.scope[field] === scope[field]) &&
          (!latest.record.admission || latest.record.admission.request.sessionId === session.sessionId),
          'Same-item continuation must preserve the original endpoint and authority.');
        return {
          engine: 'v2',
          runId: latest.record.runId,
          nativeStatus: native.status,
          issue: `${githubRoot(scope)}/issues/${scope.issue}`,
          endpoint: latest.record.scope.endpoint,
          result: native.result ?? null,
          report: formatV2Status(native, latest.record, journal),
        };
      }
    }

    const hold = await executionModeHold(session);
    if (hold) return hold;
    invocation?.signal?.throwIfAborted();

    const nextAttempt = latestV2Attempt(history).attempt + 1;
    const pathKey = (path) => {
      if (win32.isAbsolute(path) && /^[a-z]:/i.test(path)) return win32.normalize(path).replace(/\\+$/, '').toLowerCase();
      return normalize(path).replace(/\/+$/, '');
    };
    const sameDestination = (prior) => prior && prior.base === scope.base &&
      prior.branch === scope.branch && pathKey(prior.worktree) === pathKey(scope.worktree);
    const matching = attempts.filter(({ record }) => record && sameDestination(record.scope));
    const predecessor = matching.at(-1)?.record;
    const previousItem = predecessor?.repairItem ? predecessor : null;
    const legacy = predecessor && !previousItem;
    let legacyMaximum;
    let predecessorRunIds;
    let prior;
    if (predecessor) {
      assert(matching.every(({ record, reservation }) => ['actor', 'backend', 'worktree']
        .every((key) => record.scope[key] === scope[key]) &&
        reservation && digest(reservation.scope) === digest(record.scope) &&
        digest(reservation.admission ?? null) === digest(record.admission ?? null) &&
        (!record.admission || record.admission.request.sessionId === session.sessionId)),
        'Same-item continuation must preserve the original actor and execution owner.');
      assert(promoting || endpointOf(predecessor.scope) === scope.endpoint &&
        predecessor.scope.authorityRef === scope.authorityRef &&
        (predecessor.scope.mergeConsent ?? null) === (scope.mergeConsent ?? null),
        'Same-item continuation must preserve the original endpoint and authority.');
      const readSettled = async (record) => {
        const native = record.runId === previousNative?.runId ? previousNative : await session.workflow.getRun(record.runId);
        assert(native?.runId === record.runId && ['completed', 'cancelled'].includes(native.status),
          'Same-item predecessor is not verifiably settled.');
        return native;
      };
      prior = await readSettled(predecessor);
      if (promoting) {
        assert(previousItem && predecessor === latest.record && scope.baseSha === predecessor.scope.baseSha && endpointOf(predecessor.scope) === 'draft' &&
          prior.status === 'completed' && prior.result?.status === 'verified-draft' &&
          prior.result.endpoint === 'draft' &&
          journal.read(`${previousItem.repairItem.key}:draft:${previousItem.runId}`) &&
          !attempts.some(({ record }) => record.scope.authorityRef === scope.authorityRef),
          'Promotion requires the exact settled verified-draft item, retained proof and fresh authority.');
      }
      if (prior.result?.status === 'merged') return {
        engine: 'v2', runId: prior.runId, nativeStatus: prior.status, result: prior.result,
        report: formatV2Status(prior, predecessor, journal),
      };
      const holdLegacy = (reason) => ({
        engine: 'v2', status: 'blocked', runId: predecessor.runId, nativeStatus: prior.status,
        issue: `${githubRoot(scope)}/issues/${scope.issue}`, endpoint: predecessor.scope.endpoint,
        report: `Same-item continuation held: ${reason}.`,
      });
      if (matching.some(({ record }) => Boolean(record.repairItem) !== Boolean(previousItem))) {
        return holdLegacy('retained legacy and repair-batch admissions disagree');
      }
      if (legacy) {
        const maxima = new Set();
        const runIds = new Set(matching.flatMap(({ record }) => [...(record.predecessorRunIds ?? []), record.runId]));
        for (const { record, reservation } of matching) {
          const native = record === predecessor ? prior : await readSettled(record);
          if (native.result?.status === 'merged') return {
            engine: 'v2', runId: native.runId, nativeStatus: native.status, result: native.result,
            report: formatV2Status(native, record, journal),
          };
          const allowance = record.legacyAllowance ?? 0;
          const recorded = [record.legacyMaximum, reservation?.legacyMaximum,
            native.result?.iterationMaximum === undefined ? undefined : native.result.iterationMaximum - allowance,
            native.args?.maxIterations === undefined ? undefined : native.args.maxIterations - allowance].filter((value) => value !== undefined);
          if (!maxima.size && !recorded.length) {
            return holdLegacy('the original legacy iteration maximum is missing, invalid, or inconsistent');
          }
          for (const maximum of recorded) maxima.add(maximum);
        }
        [legacyMaximum] = maxima;
        if (maxima.size !== 1 || !Number.isSafeInteger(legacyMaximum) || legacyMaximum < 1 || legacyMaximum > 10) {
          return holdLegacy('the original legacy iteration maximum is missing, invalid, or inconsistent');
        }
        predecessorRunIds = [...runIds];
      }
    } else {
      assert(!promoting, 'Promotion requires the original verified draft checkout, actor and branch.');
      assert(history.every(({ record, reservation }) => {
        const prior = record?.scope ?? reservation?.scope;
        return prior && prior.authorityRef !== scope.authorityRef && prior.branch !== scope.branch &&
          pathKey(prior.worktree) !== pathKey(scope.worktree);
      }),
      'Separate admission requires distinct authority, branch and worktree.');
      await checkFreshV2Admission({ session, journal, scope, realityFactory, repoDir: args.repoDir, signal: invocation?.signal, history });
    }
    const repairItem = previousItem
      ? { ...previousItem.repairItem, predecessor: previousItem.runId, attempt: nextAttempt }
      : legacy ? undefined : { key: `${baseKey}:item-${nextAttempt}`, maximum: resolveCorrectionBudget(readFactoryConfig(),
        args.maxIterations === undefined ? {} : { maximum: args.maxIterations, consumed: 0 }).maximum,
        admission: nextAttempt, attempt: nextAttempt };
    let request = promoting ? undefined : batchAdmission?.request ?? predecessor?.admission?.request;
    let actor;
    let reconcileOnly = false;
    if (!request && predecessor && !promoting && scope.endpoint !== 'draft') {
      return { engine: 'v2', status: 'blocked', report: 'Legacy delivery continuation has no verified original request.' };
    }
    if (!predecessor || promoting || request) {
      let observed;
      const readActor = async () => {
        const current = await verifyActor(scope, invocation?.signal);
        assert(current?.login?.toLowerCase() === scope.actor.toLowerCase() && Number.isSafeInteger(current.id) &&
          (!expectedActor || current.id === expectedActor.id) &&
          (!predecessor?.admission?.actor || current.id === predecessor.admission.actor.id),
        'GitHub actor does not match the admitted owner.');
        return current;
      };
      try {
        observed = await observeRequest({ session, scope, action: request?.action ?? action, original: request, invocation });
      } catch (error) {
        if (promoting || !predecessor?.admission || !isPausedQueue(scope, journal)) throw error;
        // A stopped queue still needs read-only reconciliation and its narrow cleanup path.
        observed = request;
        reconcileOnly = true;
      }
      assert(observed?.id && observed.sessionId === session.sessionId &&
        (!request || digest(observed) === digest(request)), 'Factory request does not match the owning session.');
      if (!request) assert(!history.some(({ record, reservation }) => (record ?? reservation)?.admission?.request?.id === observed.id),
        'A distinct admission requires a new host-verified request.');
      request = observed;
      actor = await readActor();
      if (request.source === 'native-confirmation' && !reconcileOnly) {
        await observeRequest({ session, scope, action: request.action, original: request });
      }
    }
    invocation?.signal?.throwIfAborted();
    const admission = request ? { attempt: nextAttempt, request, actor } : undefined;
    let profile = predecessor?.profile ?? previousItem?.profile;
    if (resolveProfile && (!predecessor || restartAdmission) && !promoting) {
      try { profile = await resolveProfile(scope, { initializeGlobal: true }); }
      catch (error) {
        invocation?.signal?.throwIfAborted();
        const detail = /^[a-z]+: (?:family|model|configured reasoning)/.test(error?.message)
          ? ` ${error.message}` : '';
        return { engine: 'v2', status: 'blocked', issue: `${githubRoot(scope)}/issues/${scope.issue}`,
          endpoint: endpointOf(scope), reason: `Could not verify the trusted Factory routing source and advertised model/effort selections before admission.${detail}` };
      }
    }
    if (repairItem && !previousItem && profile?.config?.limits) {
      repairItem.maximum = resolveCorrectionBudget(profile.config,
        args.maxIterations === undefined ? {} : { maximum: args.maxIterations, consumed: 0 }).maximum;
    }
    const promotion = promoting ? { runId: predecessor.runId, result: prior.result } : predecessor?.promotion;
    let batchPlanRecovery = predecessor?.batchPlanRecovery;
    if (batchRecovery && !batchPlanRecovery && !predecessor.planSettings?.handoffProtocol &&
        prior?.result?.planHold?.kind === 'invalid' && previousItem) {
      const rounds = prior.result.planHold.round;
      const key = `${previousItem.repairItem.key}:plan-v3`;
      const hold = journal.read(`${key}:hold:${rounds}`);
      const reserved = journal.keysWithPrefix(`${key}:round:`);
      if (Number.isSafeInteger(rounds) && rounds > 0 && rounds < predecessor.planSettings.maximum &&
          reserved.length === rounds && hold?.kind === 'invalid' &&
          Array.from({ length: rounds }, (_, i) => journal.read(`${key}:round:${i + 1}`)).every(Boolean) &&
          journal.read(`${key}:round:${rounds}`)?.runId === prior.runId &&
          !journal.keysWithPrefix(`${previousItem.repairItem.key}:write:`).length) {
        const outstanding = journal.read(`${key}:assessment:${hold.progress?.round}`)?.outstanding ?? [];
        batchPlanRecovery = { runId: prior.runId, rounds, outstanding };
      }
    }
    const validationSettings = predecessor ? predecessor.validationSettings : {
      version: 1, defaults: profile?.config?.validation ?? readFactoryConfig().validation ?? { timeoutMs: 1_800_000 },
    };
    if (validationSettings !== undefined) {
      assert(validationSettings?.version === 1, 'Unsupported admitted validation protocol.');
      validateValidationPolicy(validationSettings.defaults);
      assert(Number.isSafeInteger(validationSettings.defaults.timeoutMs), 'Admitted validation defaults require a finite deadline.');
    }
    assert(!predecessor || matching.every(({ reservation, record }) =>
      digest(reservation.validationSettings ?? null) === digest(validationSettings ?? null) &&
      digest(record.validationSettings ?? null) === digest(validationSettings ?? null) &&
      digest(record.workflowArgs?.validationSettings ?? null) === digest(validationSettings ?? null)),
    'Retained validation settings disagree with the original admission.');
    const publicReview = predecessor ? predecessor.publicReview : publicReviewSupport;
    assert(publicReview === undefined || publicReview === publicReviewVersion && repairItem,
      'Unsupported admitted public review protocol.');
    assert(!predecessor || matching.every(({ reservation, record }) =>
      reservation.publicReview === publicReview && record.publicReview === publicReview &&
      record.workflowArgs?.publicReview === publicReview), 'Retained public review protocol differs from its admission.');
    const supersededPr = restartAdmission?.priorPr ?? predecessor?.supersededPr;
    const binding = {
      scope,
      ...(profile && { profile }),
      ...(validationSettings && { validationSettings }),
      ...(publicReview !== undefined && { publicReview }),
      ...(supersededPr && { supersededPr }),
      ...(admission ? { admission } : {}),
      ...(batchAdmission && { batchPolicyPin }),
      ...(batchRecovery?.released && { releasedBatchMember: batchRecovery.released }),
      ...(batchPlanRecovery && { batchPlanRecovery }),
      ...(promotion ? { promotion } : {}),
      ...(reconcileOnly ? { reconcileOnly } : {}),
      ...(repairItem ? { repairItem } : { legacyMaximum, legacyAllowance: predecessor?.legacyAllowance ?? 0, predecessorRunIds }),
    };
    assert(args.reviewTopology === undefined || ['consolidated', 'separate'].includes(args.reviewTopology),
      'Review topology must be consolidated or separate.');
    const reviewTopology = predecessor ? predecessor.reviewTopology : args.reviewTopology ?? 'consolidated';
    assert(!predecessor || matching.every(({ reservation, record }) =>
      reservation?.reviewTopology === reviewTopology && record.reviewTopology === reviewTopology &&
      (!reviewTopology || Array.isArray(predecessor.reviewLenses) && Array.isArray(reservation.reviewLenses) &&
        Array.isArray(record.reviewLenses) && digest(reservation.reviewLenses) === digest(predecessor.reviewLenses) &&
        digest(record.reviewLenses) === digest(predecessor.reviewLenses))),
    'Retained review topology or candidate lenses disagree with the original admission.');
    assert(!predecessor || args.reviewTopology === undefined || args.reviewTopology === (reviewTopology ?? 'separate'),
      'Same-item continuation must preserve the admitted review topology.');
    const inheritedLenses = previousItem?.reviewLenses ?? (legacy ? prior.args?.reviewLenses : undefined);
    const reviewLenses = args.reviewLenses ?? inheritedLenses ?? (reviewTopology ? defaultReviewLenses : undefined);
    assert(!predecessor || !reviewTopology || digest(reviewLenses) === digest(inheritedLenses),
      'Same-item continuation must preserve the admitted candidate lenses.');
    if (reviewLenses !== undefined) {
      assert(Array.isArray(reviewLenses) && reviewLenses.length > 0 && reviewLenses.length <= 8 &&
        reviewLenses.every((lens) => typeof lens === 'string' && /^[\w-]{1,40}$/.test(lens)) &&
        new Set(reviewLenses).size === reviewLenses.length, 'Review lenses must be distinct nonempty identifiers.');
    }
    const inheritedPlan = predecessor?.planSettings ?? (predecessor ? {
        maximum: prior.args?.maxPlanRounds ?? 3,
        lenses: prior.args?.planReviewLenses ?? prior.args?.reviewLenses ?? defaultReviewLenses,
    } : undefined);
    const planVersion = predecessor ? inheritedPlan?.handoffProtocol : boundedPlan === 2 ? 2 : boundedPlan ? 1 : undefined;
    const planSettings = {
        maximum: args.maxPlanRounds ?? inheritedPlan?.maximum ?? (planVersion === 2 ? 2 : planVersion === 1 ? 5 : 3),
        lenses: args.planReviewLenses ?? inheritedPlan?.lenses ?? reviewLenses ?? defaultReviewLenses,
        ...(!predecessor || inheritedPlan?.contextProtocol === 1 ? { contextProtocol: 1 } : {}),
        ...(planVersion && { handoffProtocol: planVersion }),
    };
    const roundLimit = planVersion === 2 ? 2 : 5;
    assert(Number.isSafeInteger(planSettings.maximum) && planSettings.maximum >= 1 && planSettings.maximum <= roundLimit,
        `Plan rounds must be between 1 and ${roundLimit}.`);
    assert(Array.isArray(planSettings.lenses) && planSettings.lenses.length > 0 && planSettings.lenses.length <= 8 &&
        planSettings.lenses.every((lens) => typeof lens === 'string' && /^[\w-]{1,40}$/.test(lens)) &&
        new Set(planSettings.lenses).size === planSettings.lenses.length, 'Plan lenses must be distinct nonempty identifiers.');
    assert(!inheritedPlan || digest(inheritedPlan) === digest(planSettings),
        'Same-item continuation must preserve the admitted Plan round allowance and lenses.');
    const reserveKey = attemptReservationKey(baseKey, nextAttempt);
    if (request && !batchAdmission && !reconcileOnly) {
      if (resolveProfile && (!predecessor || restartAdmission) && !promoting) {
        const current = await verifyActor(scope, invocation?.signal);
        assert(current?.id === actor.id && current.login?.toLowerCase() === scope.actor.toLowerCase(),
          'GitHub actor changed during Factory admission.');
      }
      const observed = await observeRequest({ session, scope, action: request.action, original: request, invocation,
        fresh: !predecessor || promoting });
      assert(observed && digest(observed) === digest(request), 'Original Factory authority changed before admission.');
    }
    invocation?.signal?.throwIfAborted();
    assert(!resetRunFence(journal, latest.record?.runId) && !resetBatchFence(journal, batchAdmission?.id),
      'Factory reset fenced this owner before admission.');
    assert(!foreignOwner(scope), 'A legacy Factory admission now owns this issue.');
    assert(batchAdmission ? verifyBatchMember(journal, scope, request, batchRecovery?.released) : !batchForMember(journal, scope),
      'Native issue ownership changed before admission.');
    const reserved = journal.claim(reserveKey, {
      version: 2,
      engine: 'v2',
      attempt: nextAttempt,
      ...binding,
      planSettings,
      ...(reviewTopology && { reviewTopology, reviewLenses }),
      reservedAt: Date.now(),
    });
    if (!reserved) {
      return {
        engine: 'v2',
        status: 'admission-conflict',
        issue: `${githubRoot(scope)}/issues/${scope.issue}`,
        endpoint: scope.endpoint,
        report: `A concurrent Factory v2 start already reserved attempt ${nextAttempt}; inspect status instead of starting another run.`,
      };
    }

    const phaseSettings = normalizedPhases ?? previousItem?.phaseSettings;
    const effectiveModels = profileModels(profile) ?? (predecessor?.workflowArgs?.models ?? undefined);
    const workflowArgs = {
      ...binding,
      ...(args.repoDir ? { repoDir: args.repoDir } : {}),
      publishPlan: args.publishPlan === true,
      ...(repairItem ? { repairItem } : {
        maxIterations: legacyMaximum + (predecessor?.legacyAllowance ?? 0),
        predecessorRunIds,
      }),
      maxPlanRounds: planSettings.maximum,
      ...(planSettings.contextProtocol && { planContextProtocol: planSettings.contextProtocol }),
      ...(planSettings.handoffProtocol && { planHandoffProtocol: planSettings.handoffProtocol }),
      ...(reviewTopology && { reviewTopology }),
      ...(reviewLenses !== undefined ? { reviewLenses } : {}),
      planReviewLenses: planSettings.lenses,
      ...(phaseSettings ? { phases: phaseSettings } : {}),
      models: { ...(effectiveModels ?? defaultModels()), ...(models ?? {}) },
      ...(predecessor?.workflowArgs?.productDecisionRunId && { productDecisionRunId: predecessor.workflowArgs.productDecisionRunId }),
    };
    assert(batchAdmission ? verifyBatchMember(journal, scope, request, batchRecovery?.released) : !batchForMember(journal, scope),
      'Concurrent batch ownership changed after issue reservation; no native run was started.');
    return admit({ session, journal, workflowV2, baseKey, attempt: nextAttempt, workflowArgs, record: {
      ...binding, planSettings, ...(reviewTopology && { reviewTopology }),
      ...(repairItem && { ...(reviewLenses && { reviewLenses }), ...(phaseSettings && { phaseSettings }) }),
    } });
  }

  if (action === 'resume') assert(Object.entries(args).every(([key, value]) => value === undefined ||
    ['action', 'engine', 'host', 'repository', 'issue', 'runId'].includes(key)), 'Resume cannot change the original endpoint or execution settings.');
  const selected = args.runId && (selectedRun ?? findV2Run(journal, args.runId));
  if (args.runId && !selected) return null;
  const target = { repository: args.repository, issue: args.issue, host: storedGitHubHost(args.host) };
  assert(isCanonicalGitHubRepository(target.repository) && Number.isSafeInteger(target.issue) && target.issue > 0,
    'Exact repository and issue are required');
  const baseKey = v2IssueKey(target);
  assert(!selected || baseKey === v2IssueKey(selected.scope), 'The selected native run belongs to a different issue or repository.');
  const attempts = readV2Attempts(journal, baseKey);
  const latest = latestV2Attempt(attempts);
  const selectedAttempt = selected && attempts.find(({ record }) => record?.runId === selected.runId);
  const addressed = selectedAttempt ?? latest;
  if (addressed.attempt && retiredAttempt(journal, baseKey, addressed)) {
    return { engine: 'v2', ...(addressed.record && { runId: addressed.record.runId }),
      status: 'reset', reason: 'This Factory attempt was retired and cannot continue.' };
  }
  if (!latest.record) return latest.reservation ? {
    engine: 'v2', status: 'admission-uncertain',
    report: `Factory v2 attempt ${latest.attempt} has no verified native receipt. Inspect session runs; do not retry an uncertain start.`,
  } : null;
  if (selected && selected.runId !== latest.record.runId &&
      (action === 'adopt-source' || automatic || !selected.repairItem || selected.repairItem.key !== latest.record.repairItem?.key || resetRunFence(journal, selected.runId))) {
    return { engine: 'v2', status: 'blocked', runId: selected.runId, reason: 'This run is not the current attempt of the selected Factory job.' };
  }
  if (resetRunFence(journal, latest.record.runId)) {
    const retired = resetRunRetired(journal, latest.record.runId);
    return { engine: 'v2', runId: latest.record.runId, endpoint: latest.record.scope.endpoint,
      status: retired ? 'reset' : 'blocked',
      reason: retired ? 'This Factory run was reset and cannot continue.' : 'Factory reset is reconciling this run; it cannot continue.' };
  }

  let native = await session.workflow.getRun(latest.record.runId);
  assert(native?.runId === latest.record.runId, 'Native run identity differs from the admission receipt');
  if (action === 'status') {
    try { native = await readRecoveryAttempt(session.workflow, native.runId, workflowV2Name); }
    catch { /* Keep status available even when current native detail is unavailable. */ }
  }
  if (action === 'continue') {
    assert(args.engine === 'v2' && typeof args.host === 'string' && /^[a-f0-9]{64}$/.test(args.requestId ?? '') &&
      Object.keys(args).every((key) => ['action', 'engine', 'host', 'repository', 'issue', 'requestId'].includes(key)),
    'Decision continuation accepts only the exact engine, host, issue and request ID, never an answer or execution options.');
    const request = readDecision(journal, native.runId);
    assert(request?.id === args.requestId && digest(request.scope) === digest(latest.record.scope) &&
      request.sessionId && request.sessionId === session.sessionId &&
      invocation?.sessionId === session.sessionId && !invocation.agentId,
    'Decision is stale, mismatched, already continued or not owned by this root session.');
    const originalAdmission = latest.record.admission;
    const verifyOriginalAuthority = async () => {
      assert(latest.reservation && digest(latest.reservation.scope) === digest(request.scope) &&
        digest(latest.reservation.admission ?? null) === digest(originalAdmission ?? null) &&
        !latest.record.reconcileOnly && !latest.record.promotion,
      'The decision predecessor does not have a valid original reservation.');
      if (!originalAdmission) {
        assert(request.scope.endpoint === 'draft', 'Legacy continuation cannot grant ready or merge authority.');
        return;
      }
      const original = originalAdmission.request;
      assert(original.sessionId === session.sessionId, 'Decision predecessor belongs to another owning session.');
      const actor = await verifyActor(request.scope, invocation.signal);
      const observed = await observeRequest({ session, scope: request.scope, action: original.action, original });
      assert(digest(observed) === digest(original) && actor?.id === originalAdmission.actor.id &&
        actor.login.toLowerCase() === request.scope.actor.toLowerCase(),
      'Original request or executing actor changed before decision continuation.');
    };
    await verifyOriginalAuthority();
    const hold = await executionModeHold(session);
    if (hold) return hold;
    const detail = await session.workflow.getRunDetail(native.runId);
    if (resumableStatus(native.status) && detail?.runId === native.runId &&
        detail.status === native.status && detail.liveAgentCount === 0 && detail.canResume === true) {
      const read = () => readRecoveryAttempt(session.workflow, native.runId, workflowV2Name);
      const current = await read();
      const resumed = await resumeNativeAttempt({ session, journal, native: current,
        signal: invocation.signal, verifyCurrent: read });
      const reported = reportRun(resumed.native, latest.record, journal);
      if (resumed.reason) return { ...reported, status: 'blocked', reason: resumed.reason };
      return { ...reported, report: `${reported.report}\n\nReopened only to settle the durable boundary after interruption. Invoke continue again once settled.` };
    }
    assert((native.status === 'completed' && native.result?.decision?.id === request.id ||
      native.status === 'cancelled' && !native.result) &&
      detail?.runId === native.runId && detail.status === native.status && detail.liveAgentCount === 0,
    'Decision predecessor is not verifiably settled.');
    const previousArgs = latest.record.workflowArgs ?? native.args;
    assert(previousArgs && digest(previousArgs.scope) === digest(request.scope), 'Predecessor execution settings are missing or changed.');
    const reality = realityFactory({ ...request.scope, repoDir: previousArgs.repoDir });
    const verify = async () => {
      await verifyOriginalAuthority();
      return verifyDecisionCandidate(request, { reality, scope: request.scope, signal: invocation.signal });
    };
    await askDecision({ session, journal, request, signal: invocation.signal, verify });
    const answer = readDecisionAnswer(journal, request);
    if (!answer || answer.selection === 'hold') return reportRun(native, latest.record, journal);
    try {
      await verifyDecisionCandidate(request, { reality, scope: request.scope, signal: invocation.signal });
      await verifyOriginalAuthority();
      const current = latestV2Attempt(readV2Attempts(journal, baseKey));
      assert(current.attempt === latest.attempt && current.record?.runId === native.runId && !resetRunFence(journal, native.runId),
        'Decision owner changed before continuation.');
    } catch (error) {
      invocation.signal?.throwIfAborted();
      return { ...reportRun(native, latest.record, journal), status: 'stale-decision', reason: sanitizeText(error.message) };
    }
    invocation.signal?.throwIfAborted();
    const attempt = latest.attempt + 1;
    const increment = answer.selection === 'grant-one' && request.kind === 'exhaustion' ? 1 : 0;
    const decisionSuccessor = { fromRunId: native.runId, requestId: request.id, increment, attempt };
    const { scope, repairItem: priorItem, reviewLenses, planSettings, reviewTopology, phaseSettings, publicReview } = latest.record;
    assert((publicReview === undefined || publicReview === publicReviewVersion && priorItem) &&
      latest.reservation?.publicReview === publicReview && previousArgs.publicReview === publicReview,
    'Decision successor public review protocol differs from its admission.');
    const repairItem = priorItem && { ...priorItem, predecessor: native.runId, attempt, maximum: priorItem.maximum + increment };
    const legacyMaximum = repairItem ? undefined : latest.record.legacyMaximum ?? request.budget.maximum;
    const legacyAllowance = repairItem ? undefined : (latest.record.legacyAllowance ?? 0) + increment;
    const predecessorRunIds = repairItem ? undefined : [...new Set([...(previousArgs.predecessorRunIds ?? []), native.runId])];
    assert(request.budget.maximum === (priorItem?.maximum ?? legacyMaximum + legacyAllowance - increment),
      'Decision budget differs from its predecessor admission.');
    const admission = originalAdmission && { ...originalAdmission, attempt };
    const record = { scope, decisionSuccessor, ...(admission && { admission }), planSettings,
      ...(publicReview !== undefined && { publicReview }),
      ...(reviewTopology && { reviewTopology }), ...(phaseSettings && { phaseSettings }),
      ...(repairItem ? { repairItem, reviewLenses }
      : { legacyMaximum, legacyAllowance, predecessorRunIds }) };
    if (!journal.claim(attemptReservationKey(baseKey, attempt), { version: 2, engine: 'v2', attempt,
      ...record, reservedAt: Date.now() })) {
      return { engine: 'v2', status: 'admission-conflict', report: 'This decision already reserved a successor. Inspect exact issue status.' };
    }
    const workflowArgs = { ...previousArgs, scope, decisionSuccessor, ...(admission && { admission }),
      ...(request.kind === 'tradeoff' && { productDecisionRunId: request.runId }),
      ...(repairItem ? { repairItem } : { maxIterations: legacyMaximum + legacyAllowance, predecessorRunIds }) };
    return admit({ session, journal, workflowV2, baseKey, attempt, workflowArgs, record });
  }
  const { record } = latest;
  const { scope, admission } = record;
  const signal = invocation?.signal;
  const recoveryKey = `v2:run:${native.runId}:recovery:${native.attempt}`;
  const retainedMerge = journal.read(`${recoveryKey}:merged`);
  if (retainedMerge) return reportRun({ ...native, status: 'completed', result: retainedMerge }, record, journal);
  const held = (reason, kind = 'held', current = native) => {
    const view = reportRun(current, record, journal);
    return { ...view, status: 'blocked', reason, recovery: kind, report: `${view.report}\n\nRecovery held: ${reason}` };
  };
  const settledHold = native.status === 'completed' && ['blocked', 'pending-ci'].includes(native.result?.status) &&
    native.result.runId === native.runId && native.result.issue === scope.issue &&
    native.result.endpoint === scope.endpoint &&
    (!native.result.planHold || canContinuePlanHold(native.result.planHold.kind, native.result.planHold.round, record.planSettings?.maximum));
  const original = admission?.request;
  const verifyOwner = () => {
    const current = latestV2Attempt(readV2Attempts(journal, baseKey));
    if (!latest.reservation || digest(current) !== digest(latest) || resetRunFence(journal, record.runId) ||
        record.publicReview !== undefined && record.publicReview !== publicReviewVersion ||
        native.args && native.args.publicReview !== record.publicReview ||
        ![latest.reservation, record].every((row) => digest(row.scope) === digest(scope) &&
          digest(row.admission ?? null) === digest(admission ?? null) &&
          digest(row.repairItem ?? null) === digest(record.repairItem ?? null) &&
          row.publicReview === record.workflowArgs?.publicReview &&
          digest(row.validationSettings ?? null) === digest(record.workflowArgs?.validationSettings ?? null)) ||
        original?.sessionId !== session.sessionId || !Number.isSafeInteger(admission.actor?.id)) {
      throw new RecoveryHold('Original Factory reservation, authority or current owner could not be verified.');
    }
    if (original.batchId) {
      if (!automatic && action !== 'adopt-source') throw new RecoveryHold('Use the original Factory batch to resume this member.');
      if (action === 'adopt-source' && record.releasedBatchMember) throw new RecoveryHold('A released member is not eligible for owner adoption.');
      const batch = verifyBatchMember(journal, scope, original, record.releasedBatchMember, record.batchPolicyPin);
      if (action === 'adopt-source' && pendingBatchForce(journal, batch, readBatchPosition(journal, batch).active)) {
        throw new RecoveryHold('A force replacement already owns this batch member.');
      }
      return batch;
    }
    if (batchForMember(journal, scope) || foreignOwner(scope)) throw new RecoveryHold('A different Factory owner now controls this issue.');
  };
  const readAuthority = async (batch) => {
    const observed = batch ? await observeBatch?.({ batch, original }) :
      await observeRequest({ session, scope, action: original.action, original });
    if (!observed || digest(observed) !== digest(original)) throw new RecoveryHold('Original Factory authority does not match this job.');
    const authority = batch && batchReplacementAuthority(journal, batch, scope, record.releasedBatchMember);
    if (authority) await observeV2Request({ session, scope, action: authority.action, original: authority, batch });
  };
  const readActor = async (batch) => {
    const actor = await verifyActor(scope, signal);
    if (actor?.id !== admission.actor.id || actor.login?.toLowerCase() !== scope.actor.toLowerCase() ||
        actor.writeAccess !== true || batch && actor.role !== batch.actor.role) {
      throw new RecoveryHold('GitHub actor or repository access changed from the original Factory job.');
    }
  };
  if (action === 'adopt-source') {
    try {
      if (!selected || !prepareRescue && !isSha(args.sourceHead) || invocation?.sessionId !== session.sessionId || invocation.agentId ||
          !record.repairItem || record.reconcileOnly || readDecision(journal, native.runId)) {
        throw new RecoveryHold('Owner adoption requires this original root session and its exact interrupted source run.');
      }
      const read = () => readRecoveryAttempt(session.workflow, native.runId, workflowV2Name);
      const io = realityFactory({ ...scope, repoDir: record.workflowArgs?.repoDir });
      const key = `${record.repairItem.key}:${ownerSourceAdoptionKey}`;
      const intentKey = `${record.repairItem.key}:${inlineRescueKey}`;
      const observe = async () => {
        const mode = await executionModeHold(session);
        if (mode) throw new RecoveryHold(mode.reason);
        const batch = verifyOwner();
        if (pendingRestart(journal, scope)) throw new RecoveryHold('A replacement already owns this source; adoption is unavailable.');
        const current = await read();
        if (current.status !== 'halted' || current.canResume !== true || current.liveAgentCount !== 0 ||
            current.failureMismatch || !providerDisconnected(current.failure, current.runId) || resumeReceipt(journal, current)) {
          throw new RecoveryHold('Owner adoption requires the original provider halt, settled workers, and no reserved resume.');
        }
        await readActor(batch);
        await readAuthority(batch);
        if (batch) await checkBatchPrerequisites(batch, scope, readBatchPosition(journal, batch).completed, realityFactory, signal);
        const observed = await verifyRecoveryEffects({ journal, record, native: current, reality: realityFactory, signal,
          requestedSourceHead: args.sourceHead, prepareRescue });
        const expected = batch ? record.batchPolicyPin : journal.read(`${record.repairItem.key}:delivery-policy:${original.id}`)?.fingerprint;
        const policy = await io.readPolicyPins({ worktree: scope.worktree, baseSha: observed.target, files: [], signal });
        const prepared = journal.read(intentKey);
        if (!policy?.fingerprint || (batch || scope.endpoint !== 'draft') && policy.fingerprint !== expected ||
            prepared && prepared.policy !== policy.fingerprint) {
          throw new RecoveryHold('Current trusted target policy does not match the original source admission.');
        }
        return { ...observed, policy: policy.fingerprint };
      };
      const before = await observe();
      const { rescuePreview } = before;
      const prior = journal.read(key);
      const intent = journal.read(intentKey);
      const confirm = (message) => elicitFactoryDecision(session, message,
        [{ id: 'adopt', title: 'Adopt this reviewed commit' }, { id: 'hold', title: 'Keep the job held' }]);
      let after = before;
      const guard = () => {
        verifyOwner();
        signal?.throwIfAborted();
        if (pendingRestart(journal, scope)) throw new RecoveryHold('A replacement already owns this source; adoption is unavailable.');
      };
      if (rescuePreview) {
        const answer = await elicitFactoryDecision(session,
          `Continue #${scope.issue} with these saved local changes?\n\n${rescuePreview.paths.join('\n')}` +
          (rescuePreview.fixture ? `\n\nFactory will preserve the generated fixture ${rescuePreview.fixture.name} separately.` : '') +
          '\n\nKeep these changes only if they belong to this issue. Factory will handle recovery and run the usual checks.',
          [{ id: 'adopt', title: 'Keep changes and continue' }, { id: 'hold', title: 'Leave paused' }]);
        if (answer.state !== 'answered' || answer.selection !== 'adopt') {
          throw new RecoveryHold('Source recovery was not confirmed. The original job and checkout remain unchanged.');
        }
        if (!io.withRescueCandidate) throw new RecoveryHold('This host cannot prepare the saved source.');
        try {
          await io.withRescueCandidate({ worktree: scope.worktree, branch: scope.branch, signal,
            baseSha: before.rescuePreview.baseSha, preview: rescuePreview, issue: scope.issue,
            apply: async ({ headSha, tree }) => {
              const rechecked = await observe();
              const current = await read();
              const binding = before.rescueBinding;
              if (before.stamp !== rechecked.stamp || before.policy !== rechecked.policy || !rechecked.rescuePreview ||
                  current.attempt !== binding.attempt || current.revision !== binding.revision || current.status !== 'halted' ||
                  current.liveAgentCount !== 0 || resumeReceipt(journal, current)) {
                throw new RecoveryHold('The checkout or original job changed while awaiting confirmation. Nothing was adopted.');
              }
              guard();
              if (!journal.claim(intentKey, { version: 1, binding, preview: rescuePreview, policy: before.policy, headSha, tree })) {
                throw new RecoveryHold('A competing source recovery is already recorded.');
              }
              return guard;
            },
          });
        } catch (error) {
          signal?.throwIfAborted();
          if (error instanceof RecoveryHold) throw error;
          if (!journal.read(intentKey)) throw new RecoveryHold('The saved changes could not be prepared. The original checkout remains unchanged.');
        }
        after = await observe();
        if (before.policy !== after.policy || !after.ownerProposal ||
            after.ownerProposal.snapshot.headSha !== journal.read(intentKey)?.headSha) {
          throw new RecoveryHold('The prepared source or target policy could not be verified. No write was replayed.');
        }
      } else if (!prior && !intent) {
        const { ownerProposal } = before;
        const answer = await confirm(
          `Adopt the owner-reviewed local commit ${args.sourceHead} (tree ${ownerProposal.snapshot.headTree}) for ` +
          `${scope.repository}#${scope.issue}, native run ${native.runId}, attempt ${ownerProposal.attempt}, original ${scope.endpoint} endpoint? ` +
          'Confirm only after reviewing the complete commit and excluding unrelated files. This records owner provenance, not worker completion, Test, or delivery approval.');
        if (answer.state !== 'answered' || answer.selection !== 'adopt') throw new RecoveryHold('Native owner confirmation was not granted.');
        after = await observe();
        if (before.stamp !== after.stamp || before.policy !== after.policy) {
          throw new RecoveryHold('The native attempt or rescue changed after confirmation; nothing was adopted.');
        }
      }
      const receipt = { ...after.ownerProposal, confirmation: 'native-owner-consent' };
      const current = await read();
      if (!after.ownerProposal || current.attempt !== receipt.attempt ||
          current.revision !== receipt.revision || current.status !== 'halted' || current.liveAgentCount !== 0 ||
          resumeReceipt(journal, current)) throw new RecoveryHold('The native attempt or rescue changed after confirmation; nothing was adopted.');
      guard();
      if (!journal.claim(key, receipt) && digest(journal.read(key)) !== digest(receipt)) {
        throw new RecoveryHold('A competing owner-adoption receipt exists; reconcile without replay.');
      }
      return { engine: 'v2', status: 'adopted', runId: native.runId, issue: scope.issue, headSha: receipt.snapshot.headSha,
        report: `Owner rescue ${receipt.snapshot.headSha} recorded for #${scope.issue}. No worker was launched by adoption.` };
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof RecoveryHold || error instanceof BatchHold || error instanceof FactoryAuthorityHold) {
        return held(error.message, 'owner-adoption-held');
      }
      return held('Factory could not verify the exact rescue, target policy, or original authority. No adoption was inferred.', 'owner-adoption-held');
    }
  }
  if (action === 'status') {
    if (activeStatus(native.status) || readDecision(journal, native.runId)) return reportRun(native, record, journal);
    const observed = journal.read(`${recoveryKey}:auto-hold`);
    const receipt = resumeReceipt(journal, native);
    if (receipt?.reason) return held(receipt.reason, receipt.status);
    if (observed) return held(observed.reason, observed.kind);
    if (resumableStatus(native.status) || settledHold) {
      if (resumableStatus(native.status) && native.canResume !== true) {
        return held('Copilot has not verified that this exact native attempt is resumable.');
      }
      try { await readAuthority(verifyOwner()); }
      catch (error) {
        if (error instanceof FactoryConfirmationMissing) return held(error.message, 'confirmation-required');
        if (error instanceof FactoryAuthorityHold || error instanceof RecoveryHold) return held(error.message);
        return held('Factory could not verify the current original authority.');
      }
      const view = reportRun(native, record, journal);
      const recovery = settledHold ? 'settled-hold' : 'interruption';
      return { ...view, recovery, report: `${view.report}\n\nUse resume for the exact run ID or issue to continue the original ${scope.endpoint} job.` };
    }
  }

  if (action === 'resume') {
    if (readDecision(journal, native.runId) || activeStatus(native.status) || native.result?.status === 'merged') {
      return reportRun(native, record, journal);
    }
    const rememberHold = (reason, kind) => {
      if (automatic) journal.claim(`${recoveryKey}:auto-hold`, { reason, kind });
      return held(reason, kind);
    };
    if (automatic && native.status !== 'halted') return rememberHold('Only a provider-disconnected halt is eligible for automatic recovery.');
    if (!settledHold && !resumableStatus(native.status) && native.result?.status !== 'queued') {
      return reportRun(native, record, journal);
    }
    try {
      const batch = verifyOwner();
      const read = () => readRecoveryAttempt(session.workflow, native.runId, workflowV2Name);
      const current = await read();
      if (current.attempt !== native.attempt || current.status !== native.status) return reportRun(current, record, journal);
      native = current;
      if (automatic && current.revision !== listedRevision) {
        throw new RecoveryHold('The native attempt changed since the provider recovery snapshot.');
      }
      if (automatic && (current.failureMismatch || !providerDisconnected(current.failure, native.runId))) {
        throw new RecoveryHold('Native halt was not attributed to the Factory provider disconnect.');
      }
      if (current.liveAgentCount !== 0) throw new RecoveryHold('Native workers are live or their settlement is unknown.');
      if (automatic && current.canResume !== true) throw new RecoveryHold('Copilot reports that this exact native attempt is not resumable.');
      const effects = (native = current) => verifyRecoveryEffects({ journal, record, native, reality: realityFactory, signal, automatic });
      const observed = await effects();
      if (observed.merged) {
        verifyOwner();
        observed.settle();
        journal.claim(`${recoveryKey}:merged`, observed.merged);
        return reportRun({ ...current, status: 'completed', result: observed.merged }, record, journal);
      }
      if (!settledHold && current.canResume !== true) throw new RecoveryHold('Copilot reports that this exact native attempt is not resumable.');
      const hold = await executionModeHold(session);
      if (hold) throw new RecoveryHold(hold.reason);
      await readActor(batch);
      try { await readAuthority(batch); }
      catch (error) {
        if (!(error instanceof FactoryConfirmationMissing) || automatic || !renewRequest) throw error;
        await renewRequest({ session, scope, original, native: current, invocation });
        const afterConfirmation = await effects();
        if (afterConfirmation.merged) throw new RecoveryHold('Delivery changed during confirmation; inspect the exact current run.');
        await readActor(batch);
      }
      if (batch) {
        const io = realityFactory(batch);
        const baseSha = await io.readRemoteRef(scope.base, signal);
        if (await io.readBatchPolicy({ base: scope.base, baseSha }, signal) !== record.batchPolicyPin) {
          throw new RecoveryHold('Trusted target policy changed from the original Factory batch admission.');
        }
        await checkBatchPrerequisites(batch, scope, readBatchPosition(journal, batch).completed, realityFactory, signal);
      }
      const verifyCurrent = async () => {
        await readActor(batch);
        await readAuthority(batch);
        const detail = await read();
        verifyOwner();
        if (detail.status === current.status && (detail.liveAgentCount !== 0 || !settledHold && detail.canResume !== true) ||
            automatic && detail.status === 'halted' && (detail.failureMismatch || !providerDisconnected(detail.failure, detail.runId))) {
          throw new RecoveryHold('Native attempt activity or halt identity changed during recovery.');
        }
        if (detail.attempt === current.attempt && detail.revision === current.revision && detail.status === current.status) {
          const final = await effects(detail);
          if (final.merged || final.stamp !== observed.stamp) {
            throw new RecoveryHold('Discover evidence changed before native recovery; inspect the exact current run.');
          }
          if (!batch && original) {
            await readActor(batch);
            await readAuthority(batch);
          }
          verifyOwner();
          final.settle();
        }
        return detail;
      };
      if (!settledHold) {
        const outcome = await resumeNativeAttempt({ session, journal, native: current,
          batchId: batch?.id, automatic, signal, verifyCurrent });
        if (outcome.reason) return rememberHold(outcome.reason, outcome.status);
        const view = reportRun({ ...current, ...outcome.native }, record, journal);
        return { ...view, recovery: outcome.status,
          ...(observed.next && { report: `${view.report}\n\nDiscover: ${observed.plan}; ${observed.next}.` }) };
      }
      const previousArgs = record.workflowArgs;
      if (automatic || !record.repairItem || !previousArgs || record.reconcileOnly ||
          digest(previousArgs.scope) !== digest(scope) || digest(previousArgs.admission) !== digest(admission) ||
          digest(previousArgs.repairItem) !== digest(record.repairItem)) {
        throw new RecoveryHold('Settled hold has no verified reusable execution settings; inspect the original job.');
      }
      const beforeStart = await verifyCurrent();
      if (beforeStart.attempt !== current.attempt || beforeStart.revision !== current.revision || beforeStart.status !== current.status) {
        return reportRun(beforeStart, record, journal);
      }
      signal?.throwIfAborted();
      const attempt = latest.attempt + 1;
      const nextAdmission = { ...admission, attempt };
      const repairItem = { ...record.repairItem, attempt, predecessor: native.runId };
      const { runId: _runId, workflowArgs: _args, createdAt: _created, ...prior } = record;
      const next = { ...prior, attempt, admission: nextAdmission, repairItem, recoveredFrom: native.runId };
      if (!journal.claim(attemptReservationKey(baseKey, attempt), { ...next, reservedAt: Date.now() })) {
        const racing = latestV2Attempt(readV2Attempts(journal, baseKey)).record;
        return racing && racing.runId !== native.runId ? reportRun(await session.workflow.getRun(racing.runId), racing, journal) :
          held('A same-item successor is already reserved. Inspect this job; do not dispatch again.', 'uncertain');
      }
      const result = await admit({ session, journal, workflowV2, baseKey, attempt, record: next,
        workflowArgs: { ...previousArgs, admission: nextAdmission, repairItem } });
      return { ...result, recovery: 'successor', recoveredFrom: native.runId,
        report: `${result.report}\n\nReusing ${native.result.pr ? `PR #${native.result.pr}, ` : ''}the original checkout, branch and completed evidence subject to current revisions and gates.` };
    } catch (error) {
      signal?.throwIfAborted();
      const racing = latestV2Attempt(readV2Attempts(journal, baseKey));
      if (racing.attempt > latest.attempt) {
        return racing.record ? reportRun(await session.workflow.getRun(racing.record.runId), racing.record, journal) :
          held('A same-item successor is reserved without a verified native receipt; do not retry.', 'uncertain');
      }
      if (resumableStatus(native.status)) {
        try {
          const now = await session.workflow.getRun(native.runId);
          if (now?.runId === native.runId && (activeStatus(now.status) || now.attempt > native.attempt)) {
            return { ...reportRun(now, record, journal), recovery: 'attached' };
          }
        } catch { /* Keep the more specific recovery hold below. */ }
      }
      const reason = error instanceof RecoveryHold || error instanceof FactoryAuthorityHold || error instanceof BatchHold
        ? sanitizeText(error.message) : 'Factory could not verify current GitHub, checkout or native recovery evidence.';
      return rememberHold(reason, error instanceof FactoryConfirmationMissing ? 'confirmation-required' : error.kind);
    }
  }

  return reportRun(native, latest.record, journal);
}

export function createV2ProviderRecovery(options) {
  let pass;
  return () => pass ??= (async () => {
    const { session, journal, signal } = options;
    const { workflow } = session;
    if (typeof workflow?.getRun !== 'function' || typeof workflow.getRunDetail !== 'function') return [];
    const limit = 16;
    const { entries, incomplete } = journal.scanEntries((key) => v2NativeEntry.test(key));
    if (incomplete) throw new RecoveryHold('Factory journal ownership is incomplete; no automatic recovery was dispatched.');
    const owned = new Map();
    const latest = new Map();
    for (const { key, value } of entries) {
      if (value?.runId && value.scope &&
          key === (key.endsWith(':native') ? attemptNativeKey(v2IssueKey(value.scope), value.attempt) : v2IssueKey(value.scope))) {
        owned.set(value.runId, owned.has(value.runId) ? null : value);
        const scopeKey = v2IssueKey(value.scope);
        if (!latest.has(scopeKey) || (latest.get(scopeKey).attempt ?? 1) < (value.attempt ?? 1)) latest.set(scopeKey, value);
      }
    }
    const page = await Promise.resolve().then(() => workflow.listRuns?.({ limit })).catch(() => undefined);
    signal?.throwIfAborted();
    const hints = new Map((Array.isArray(page?.runs) ? page.runs : []).map((row) => [row?.runId, row]));
    const eligible = (native, request) => native.status === 'halted' ||
      native.status === 'completed' && options.recoverSettled && request.batchId &&
      (!native.result || settledRecoveryKind(native.result.blocker));
    const candidates = [...latest.values()].filter((record) => owned.get(record.runId) === record &&
      record.admission?.request.sessionId === session.sessionId && !resetRunFence(journal, record.runId));
    const order = (record) => {
      const hint = hints.get(record.runId);
      if (hint && eligible(hint, record.admission.request)) return 0;
      if (!hint || activeStatus(hint.status)) return 1;
      return 2;
    };
    const observe = async ({ runId, admission: { request } }) => {
      let failure;
      for (const wait of [0, 350, 1400]) {
        if (wait) await delay(wait, undefined, { signal });
        signal?.throwIfAborted();
        try {
          const row = await workflow.getRun(runId);
          if (row?.runId !== runId || row.workflowName && row.workflowName !== workflowV2Name) {
            throw new RecoveryHold('Exact native Factory attempt could not be verified.');
          }
          failure = undefined;
          if (eligible(row, request)) return await readRecoveryAttempt(workflow, runId, workflowV2Name);
          if (!activeStatus(row.status)) return;
        } catch (error) {
          signal?.throwIfAborted();
          failure = error;
        }
      }
      if (failure) throw new RecoveryHold('Exact native Factory attempt could not be verified.');
    };
    return (await Promise.all(candidates.sort((a, b) => order(a) - order(b)).slice(0, limit)
      .map(async (selectedRun) => {
        const { runId, admission: { request } } = selectedRun;
        const { repository, issue, host } = selectedRun.scope;
        let native;
        try {
          native = await observe(selectedRun);
        } catch (error) {
          signal?.throwIfAborted();
          return { runId, status: 'blocked', reason: error.message };
        }
        if (!native || !eligible(native, request)) return;
        try {
          if (native.status === 'completed') {
            if (native.liveAgentCount !== 0 || native.result?.status !== 'blocked' || !settledRecoveryKind(native.result.blocker)) return;
            const result = await options.recoverSettled(selectedRun, native, signal);
            return result && { ...result, runId };
          }
          const result = await handleV2Action({ ...options, automatic: true, selectedRun, listedRevision: native.revision,
            args: { action: 'resume', runId, repository, issue, host }, invocation: { sessionId: session.sessionId, signal } });
          return { runId, ...result };
        } catch {
          return { runId, status: 'blocked', reason: 'Exact native run or its Factory ownership is unavailable.' };
        }
      }))).filter(Boolean);
  })();
}

export function findV2Record(journal, target) {
  if (!target?.repository || !Number.isSafeInteger(target.issue)) return null;
  const baseKey = v2IssueKey({
    repository: target.repository,
    issue: target.issue,
    host: target.host ? githubHost(target.host) : undefined,
  });
  return latestV2Attempt(readV2Attempts(journal, baseKey)).record;
}

export function hasV2Admission(journal, target) {
  const key = v2IssueKey(target);
  return !!pendingRestart(journal, target) ||
    readV2Attempts(journal, key).some((row) => !retiredAttempt(journal, key, row));
}

export function readV2BatchAdmission(journal, scope, request) {
  const attempts = readV2Attempts(journal, v2IssueKey(scope));
  const { attempt, record, reservation } = latestV2Attempt(attempts);
  if (!record || !reservation) return;
  if (retiredAttempt(journal, v2IssueKey(scope), { attempt, record }) && digest(record.scope) !== digest(scope)) return;
  assert(record.attempt === attempt && reservation.attempt === attempt &&
    [record, reservation].every((row) => digest(row.scope) === digest(scope) &&
      digest(row.admission.request) === digest(request)) && digest(record.admission) === digest(reservation.admission),
  'Native admission receipt does not belong to this batch slot.');
  return { ...record, attempts: attempts.filter(({ record: prior, reservation: pin }) => prior && pin &&
    [prior, pin].every((row) => digest(row.scope) === digest(scope) && digest(row.admission?.request) === digest(request)) &&
    digest(prior.admission) === digest(pin.admission)).map(({ record: prior }) => ({ runId: prior.runId, attempt: prior.attempt })) };
}
