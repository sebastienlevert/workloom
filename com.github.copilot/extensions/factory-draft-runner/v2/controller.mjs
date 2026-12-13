import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { isAbsolute, normalize, win32 } from 'node:path';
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
import { BatchHold, batchForMember, checkBatchPrerequisites, issueSelector, readBatchPosition, verifyBatchMember } from './batch.mjs';
import { resetBatchFence, resetRunFence, resetRunRetired } from './reset-fence.mjs';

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

function readV2Attempts(journal, baseKey) {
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
  && /^\/(?:workloom:)?factory\s+([^\r\n]+)$/.exec(row.data.content.trim());
const continuationSelector = (text) => typeof text === 'string' && !/[\r\n]/.test(text) &&
  /^[ \t]*(\S+)[ \t]+--continue[ \t]*$/.exec(text)?.[1];
function continuesIssue(text, scope) {
  const selector = continuationSelector(text);
  if (!selector || !scope) return false;
  const target = issueSelector(selector, /^#?\d+$/.test(selector) ? scope : undefined);
  return target?.host === githubHost(scope.host) && target.repository === scope.repository.toLowerCase() && target.issue === scope.issue;
}
const revokesRequest = (row) => rootEvent(row) && row.type === 'user.message' && !row.data?.isAutopilotContinuation &&
  typeof row.data?.content === 'string' &&
  /^(?:(?:please\s+)?(?:do not|don['\u2019]t|never)\s+(?:ready|merge|ship)\b|(?:please\s+)?(?:stop|cancel|abort|pause|hold)(?:\s+(?:(?:this|the|current)\s+)?(?:factory|run|delivery|merge|ship|here)\b|\s*[.!]?$)|\/(?:workloom:)?factory\s+stop\b)/i
    .test(row.data.content.trim());

async function requestEvents(session) {
  if (typeof session?.getEvents !== 'function') throw new FactoryAuthorityHold('Host cannot observe current scoped Factory authority.');
  const events = await session.getEvents();
  if (!Array.isArray(events)) throw new FactoryAuthorityHold('Host did not return verifiable Factory request history.');
  return events;
}

function checkRequestCurrent(events, index, scope, request, readSelection) {
  const isRead = (text) => {
    if (typeof text !== 'string') return false;
    if (text.trim() === '--status' || /^--reset[ \t]+--dry-run$/.test(text.trim())) return true;
    try { if (factoryStartOptions(text).dryRun) return true; } catch { /* Not a fresh start. */ }
    return readSelection ? readSelection(text) :
      continuesIssue(text, scope) || ['resume', 'status'].includes(requestSelection(text, scope)?.action);
  };
  const subsequent = events.slice(index + 1);
  const superseded = subsequent.some((row, position) => {
    if (!rootEvent(row)) return false;
    if (['session.shutdown', 'session.snapshot_rewind', 'abort'].includes(row.type)) return true;
    if (userFactoryEvent(row)) {
      if (row.data.arguments !== undefined) return !isRead(row.data.arguments);
      const next = subsequent.slice(position + 1).find((event) => rootEvent(event) &&
        (event.type === 'user.message' || userFactoryEvent(event)));
      const text = next?.type === 'user.message' && !next.data?.isAutopilotContinuation && factoryMessage(next)?.[1];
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

function fullRequest(events, { session, scope, action, original, expectedInvocation }) {
  const unified = expectedInvocation !== undefined || Boolean(original);
  const index = events.findLastIndex((event) => userFactoryEvent(event) && (original ? event.id === original.id :
    requestSelection(event.data.arguments, scope, unified)?.action === action));
  const event = events[index];
  const request = event && { id: event.id, invocation: event.data.arguments, sessionId: session.sessionId, action };
  const selection = requestSelection(request?.invocation, scope, unified);
  if (!request?.id || (expectedInvocation !== undefined && request.invocation?.trim() !== expectedInvocation) ||
      selection?.endpoint !== scope.endpoint || selection.action !== action ||
      original && digest(request) !== digest(original)) return;
  checkRequestCurrent(events, index, scope, request);
  return request;
}

// Messages can route a proposed scope, but only native evidence can authorize it.
export async function observeV2Request(input) {
  const request = fullRequest(await requestEvents(input.session), input);
  if (!request) throw new Error('No matching host-verified original Factory request for this endpoint and item.');
  return request;
}

function batchRead(text, batch) {
  if (!batch || typeof text !== 'string' || /[\r\n]/.test(text)) return false;
  const tokens = text.trim().split(/\s+/);
  if (tokens.length === 1 && tokens[0] === '--status') return true;
  const alias = continuationSelector(text);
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

export async function observeV2BatchRequest({ session, original, batch }) {
  const events = await requestEvents(session);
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

export const factoryCommandName = 'workloom-factory';

export function createV2RequestAuthority(journal, { now = Date.now, confirm = elicitFactoryDecision } = {}) {
  let nativeCommand, supplemental;
  const batchConfirmations = new Map();
  const recent = (time) => Number.isFinite(time) && now() >= time && now() - time <= 300_000;
  const matches = (request, scope, action, unified) => {
    const selection = requestSelection(request.invocation, scope, unified);
    return selection?.action === action && selection?.endpoint === scope.endpoint;
  };
  const anchorIndex = (events, anchor) => {
    const index = events.findIndex(({ id }) => id === anchor);
    if (index < 0) throw new FactoryAuthorityHold('Factory cannot verify the original command in this session history.');
    return index;
  };
  const scopeIdentity = ({ host, repository, issue, endpoint, actor, base, branch, worktree, backend, authorityRef }) =>
    digest([githubHost(host), repository.toLowerCase(), issue, endpoint, actor.toLowerCase(), base, branch, worktree, backend, authorityRef]);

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
      const anchor = (await requestEvents(session)).findLast(({ id }) => typeof id === 'string');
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
      const events = await requestEvents(session);
      const explicitIndex = events.findLastIndex(userFactoryEvent);
      const nativeIndex = nativeCommand ? events.findIndex(({ id }) => id === nativeCommand.anchor) : -1;
      const batchConfirmation = batchConfirmations.get(original?.batchId);
      if (batchConfirmation?.renewed) {
        if (digest(batchConfirmation.request) !== digest(original) || original.sessionId !== session.sessionId) {
          throw new BatchHold('Renewed authority does not match the original batch.');
        }
        checkRequestCurrent(events, anchorIndex(events, batchConfirmation.anchor), batch, original, (text) => batchRead(text, batch));
        return original;
      }
      if (original?.source) {
        if (!batchConfirmation || digest(batchConfirmation.request) !== digest(original) ||
            original.sessionId !== session.sessionId ||
            nativeCommand?.request.id !== batchConfirmation.nativeCommandId) {
          throw new BatchHold('Original Factory batch confirmation is no longer verifiable.');
        }
        checkRequestCurrent(events, anchorIndex(events, batchConfirmation.anchor), batch, original,
          (text) => batchRead(text, batch));
        return original;
      }
      if (original) {
        if (nativeIndex >= 0 && events.findIndex(({ id }) => id === original.id) <= nativeIndex) {
          throw new BatchHold('A newer native Factory command replaced the batch request.');
        }
        return observeV2BatchRequest({ session, original, batch });
      }
      if (nativeCommand && nativeIndex >= explicitIndex && nativeIndex >= 0) {
        if (!nativeCommand.batch || !recent(nativeCommand.createdAt)) throw new BatchHold('No current native Factory batch command.');
        checkRequestCurrent(events, nativeIndex, batch, nativeCommand.request, (text) => batchRead(text, batch));
        return { ...nativeCommand.request, source: 'native-confirmation', anchor: nativeCommand.anchor };
      }
      const event = events[explicitIndex];
      if (event?.data.arguments !== undefined) return observeV2BatchRequest({ session });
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
      batchConfirmations.set(batch.id, { request: batch.request, anchor: original.anchor, nativeCommandId });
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
      if (!release) batchConfirmations.set(batch.id, { request: batch.request, anchor, renewed: true });
    },
    async observe(input) {
      const { session, scope, action, original, invocation, expectedInvocation } = input;
      const unified = expectedInvocation !== undefined || Boolean(original);
      const events = await requestEvents(session);
      if (original?.source === 'native-confirmation') {
        if (!supplemental || digest(original) !== digest(supplemental.request) ||
            original.sessionId !== session.sessionId || scopeIdentity(scope) !== supplemental.scope ||
            !matches(original, scope, action, unified) ||
            (nativeCommand && nativeCommand.request.id !== supplemental.nativeCommandId)) {
          throw new FactoryAuthorityHold('The original Factory confirmation is no longer available in this extension session.');
        }
        checkRequestCurrent(events, anchorIndex(events, supplemental.anchor), scope, original);
        return original;
      }
      const nativeIndex = nativeCommand && events.findIndex(({ id }) => id === nativeCommand.anchor);
      const explicitIndex = events.findLastIndex(userFactoryEvent);
      if (original || ((!nativeCommand || nativeIndex < explicitIndex) &&
          events[explicitIndex]?.data.arguments !== undefined)) {
        const request = fullRequest(events, input);
        if (request) {
          if (nativeCommand && nativeIndex >= 0 && events.findIndex(({ id }) => id === request.id) <= nativeIndex) {
            throw new FactoryAuthorityHold('A newer native Factory command replaced the original request.');
          }
          return request;
        }
      }
      if (original || action !== 'start' ||
          invocation?.sessionId !== session.sessionId || invocation.agentId) {
        throw new FactoryAuthorityHold('No matching host-verified original Factory request for this endpoint and item.');
      }
      let request, anchor;
      const nativeCommandId = nativeCommand?.request.id;
      if (nativeCommand && nativeIndex >= explicitIndex && nativeIndex >= 0) {
        if (!recent(nativeCommand.createdAt) || !matches(nativeCommand.request, scope, action, unified)) {
          throw new FactoryAuthorityHold('The pending native Factory command is stale or does not match this issue and endpoint.');
        }
        ({ request, anchor } = nativeCommand);
      } else {
        const event = events[explicitIndex];
        const command = events.findLast((row) => rootEvent(row) && row.type === 'user.message' && !row.data?.isAutopilotContinuation);
        const args = command && factoryMessage(command)?.[1];
        if (!event?.id || event.data.arguments !== undefined || !command?.id ||
            events.indexOf(command) <= explicitIndex || !recent(Date.parse(command.timestamp)) ||
            !matches({ invocation: args }, scope, action, unified)) {
          throw new FactoryAuthorityHold('Factory could not verify the exact original command arguments in this session.');
        }
        request = { id: event.id, invocation: args, sessionId: session.sessionId, action };
        anchor = command.id;
        checkRequestCurrent(events, explicitIndex, scope, request);
      }
      if (expectedInvocation !== undefined && request.invocation.trim() !== expectedInvocation) {
        throw new FactoryAuthorityHold('Proposed arguments differ from the original Factory request.');
      }
      checkRequestCurrent(events, anchorIndex(events, anchor), scope, request);
      if (session.capabilities?.ui?.elicitation !== true || typeof session.ui?.elicitation !== 'function') {
        throw new FactoryAuthorityHold('This host did not supply verified Factory arguments or a native confirmation dialog.');
      }
      if (!journal.claim(`v2:confirmation:${digest([session.sessionId, request.id])}`, { version: 1 })) {
        throw new FactoryAuthorityHold('This Factory request already used its confirmation. Check status before issuing a new command.');
      }
      await input.beforeConfirm?.();
      invocation.signal?.throwIfAborted();
      const mode = scope.endpoint === 'merge' ? 'merge' : 'start';
      const answer = await confirm(session, `Start Factory v2 in ${scope.endpoint} mode for ${githubRoot(scope)}/issues/${scope.issue} ` +
        `as ${scope.actor}? Factory may implement this issue and ${mode === 'merge' ? 'merge its PR only after review, proof, validation, and repository gates pass' :
          `deliver a ${scope.endpoint} PR after the applicable gates, without merging`}.`, [
        { id: mode, title: `Start Factory in ${scope.endpoint} mode` },
        { id: 'hold', title: 'Do not start' },
      ]);
      if (answer.state !== 'answered' || answer.selection !== mode) {
        throw new FactoryAuthorityHold('Factory delivery was not confirmed. No native run was started.');
      }
      const confirmed = { ...request, source: 'native-confirmation' };
      invocation.signal?.throwIfAborted();
      const current = await requestEvents(session);
      checkRequestCurrent(current, anchorIndex(current, anchor), scope, confirmed);
      if (nativeCommand?.request.id !== nativeCommandId) {
        throw new FactoryAuthorityHold('A newer native Factory command replaced the original request.');
      }
      supplemental = { request: confirmed, scope: scopeIdentity(scope), anchor, nativeCommandId };
      return confirmed;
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
    assert(!resetRunFence(journal, ctx.runId) && !resetBatchFence(journal, admission.request.batchId),
      'Factory reset fenced this delivery owner.');
    const latest = latestV2Attempt(readV2Attempts(journal, key));
    assert(latest.attempt === admission.attempt && latest.record?.runId === ctx.runId &&
      latest.reservation && [latest.reservation, latest.record].every((row) =>
        digest(row.scope) === digest(scope) && digest(row.admission) === digest(admission) &&
        row.batchPolicyPin === ctx.args.batchPolicyPin && row.releasedBatchMember === ctx.args.releasedBatchMember &&
        digest(row.repairItem ?? null) === digest(ctx.args.repairItem ?? null)),
    'Delivery reservation or native receipt is missing, superseded or mismatched.');
  };
  assert(scope.endpoint === 'merge' || scope.endpoint === 'ready' && operation === 'ready',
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
  const actor = await reality.readDeliveryActor({ signal: ctx.signal });
  assert(actor.id === admission.actor.id && actor.login.toLowerCase() === scope.actor.toLowerCase(),
    'GitHub account changed from the admitted owner.');
  if (admission.request.batchId) {
    const batch = verifyBatchMember(journal, scope, admission.request, ctx.args.releasedBatchMember);
    assert(actor.writeAccess === true && actor.role === batch.actor.role, 'Batch actor access changed at the delivery boundary.');
    if (!cleanup) await observeBatch({ batch, original: admission.request });
  } else if (!cleanup) await observeRequest({ session, scope, action: admission.request.action, original: admission.request });
  const after = await readNative();
  assert(after?.runId === ctx.runId && after.attempt === nativeAttempt && after.status === 'running',
    'Native Factory execution changed or stopped before delivery.');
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
    result: native.result ?? null,
    ...(record.decisionSuccessor && { continuation: record.decisionSuccessor }),
    ...(readDecision(journal, record.runId) && { decision: decisionStatus(journal, readDecision(journal, record.runId)) }),
    report: formatV2Status(native, record, journal),
  };
}

export async function handleV2Action({ session, journal, workflowV2, args, invocation, models, realityFactory = createReality, boundedPlan = 2,
  observeRequest = observeV2Request,
  verifyActor = (scope, signal) => createReality(scope).readDeliveryActor({ signal }),
  batchAdmission, batchPolicyPin, batchRecovery, resumeAlias, foreignOwner = () => false,
}) {
  const action = args.action;
  assert(['start', 'status', 'resume', 'promote', 'continue'].includes(action), `Unsupported Factory v2 action "${action}"`);
  if (action !== 'continue') assert(args.requestId === undefined, 'Decision request IDs require explicit continuation');

  if (action === 'start' || action === 'promote') {
    const scope = bindV2Scope(args.scope);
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
    const attempts = history.filter(({ record }) => !resetRunRetired(journal, record?.runId));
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
      assert(history.every(({ record: { scope: prior } }) => prior.authorityRef !== scope.authorityRef &&
        prior.branch !== scope.branch && pathKey(prior.worktree) !== pathKey(scope.worktree)),
      'Separate admission requires distinct authority, branch and worktree.');
      const retired = history.filter(({ record }) => resetRunRetired(journal, record?.runId));
      if (retired.length) {
        const io = realityFactory({ ...scope, repoDir: args.repoDir });
        for (const branch of new Set(retired.map(({ record }) => record.scope.branch))) {
          const pr = await io.findPrByBranch(branch, invocation.signal);
          if (pr?.state === 'open') throw new BatchHold(`Reset preserved existing PR #${pr.number}; reconcile it before starting again.`);
        }
      }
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
          (!predecessor?.admission?.actor || current.id === predecessor.admission.actor.id),
        'GitHub actor does not match the admitted owner.');
        return current;
      };
      let confirmingActor;
      try {
        observed = await observeRequest({ session, scope, action: request?.action ?? action, original: request, invocation,
          beforeConfirm: async () => { confirmingActor = await readActor(); } });
      } catch (error) {
        if (promoting || !predecessor?.admission || !isPausedQueue(scope, journal)) throw error;
        // A stopped queue still needs read-only reconciliation and its narrow cleanup path.
        observed = request;
        reconcileOnly = true;
      }
      assert(observed?.id && observed.sessionId === session.sessionId &&
        (!request || digest(observed) === digest(request)), 'Factory request does not match the owning session.');
      if (!request) assert(!history.some(({ record }) => record.admission?.request?.id === observed.id),
        'A distinct admission requires a new host-verified request.');
      request = observed;
      actor = await readActor();
      assert(!confirmingActor || confirmingActor.id === actor.id, 'GitHub actor changed during Factory confirmation.');
      if (request.source === 'native-confirmation' && !reconcileOnly) {
        await observeRequest({ session, scope, action: request.action, original: request });
      }
    }
    invocation?.signal?.throwIfAborted();
    const admission = request ? { attempt: nextAttempt, request, actor } : undefined;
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
      version: 1, defaults: readFactoryConfig().validation ?? { timeoutMs: 1_800_000 },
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
    const correctionThreshold = predecessor ? predecessor.correctionThreshold
      : readFactoryConfig().process?.replanAfterRelatedCorrections;
    assert(!predecessor || matching.every(({ reservation, record }) =>
      reservation.correctionThreshold === correctionThreshold && record.correctionThreshold === correctionThreshold &&
      record.workflowArgs?.correctionThreshold === correctionThreshold),
    'Retained correction threshold disagrees with the original admission.');
    const binding = {
      scope,
      ...(validationSettings && { validationSettings }),
      ...(correctionThreshold !== undefined && { correctionThreshold }),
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
      models: models ?? defaultModels(),
      ...(predecessor?.workflowArgs?.productDecisionRunId && { productDecisionRunId: predecessor.workflowArgs.productDecisionRunId }),
    };
    assert(batchAdmission ? verifyBatchMember(journal, scope, request, batchRecovery?.released) : !batchForMember(journal, scope),
      'Concurrent batch ownership changed after issue reservation; no native run was started.');
    return admit({ session, journal, workflowV2, baseKey, attempt: nextAttempt, workflowArgs, record: {
      ...binding, planSettings, ...(reviewTopology && { reviewTopology }),
      ...(repairItem && { ...(reviewLenses && { reviewLenses }), ...(phaseSettings && { phaseSettings }) }),
    } });
  }

  const target = { repository: args.repository, issue: args.issue, host: storedGitHubHost(args.host) };
  assert(isCanonicalGitHubRepository(target.repository) && Number.isSafeInteger(target.issue) && target.issue > 0,
    'Exact repository and issue are required');
  const baseKey = v2IssueKey(target);
  const attempts = readV2Attempts(journal, baseKey);
  const latest = latestV2Attempt(attempts);
  if (!latest.record) return latest.reservation ? {
    engine: 'v2', status: 'admission-uncertain',
    report: `Factory v2 attempt ${latest.attempt} has no verified native receipt. Inspect session runs; do not retry an uncertain start.`,
  } : null;
  if (resetRunFence(journal, latest.record.runId)) {
    const retired = resetRunRetired(journal, latest.record.runId);
    return { engine: 'v2', runId: latest.record.runId, endpoint: latest.record.scope.endpoint,
      status: retired ? 'reset' : 'blocked',
      reason: retired ? 'This Factory run was reset and cannot continue.' : 'Factory reset is reconciling this run; it cannot continue.' };
  }

  const native = await session.workflow.getRun(latest.record.runId);
  assert(native?.runId === latest.record.runId, 'Native run identity differs from the admission receipt');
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
      const observed = await observeRequest({ session, scope: request.scope, action: original.action, original });
      const actor = await verifyActor(request.scope, invocation.signal);
      assert(digest(observed) === digest(original) && actor?.id === originalAdmission.actor.id &&
        actor.login.toLowerCase() === request.scope.actor.toLowerCase(),
      'Original request or executing actor changed before decision continuation.');
    };
    await verifyOriginalAuthority();
    const hold = await executionModeHold(session);
    if (hold) return hold;
    const detail = await session.workflow.getRunDetail(native.runId);
    if (['paused', 'halted', 'error'].includes(native.status) && detail?.runId === native.runId &&
        detail.status === native.status && detail.liveAgentCount === 0) {
      invocation.signal?.throwIfAborted();
      const resumed = await session.workflow.resume(native.runId, { notifyOnComplete: true, logPhaseNames: false });
      assert(resumed?.runId === native.runId, 'Resumed decision boundary differs from the original run.');
      const reported = reportRun(resumed, latest.record, journal);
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
    try { await verify(); } catch (error) {
      invocation.signal?.throwIfAborted();
      return { ...reportRun(native, latest.record, journal), status: 'stale-decision', reason: sanitizeText(error.message) };
    }
    invocation.signal?.throwIfAborted();
    const attempt = latest.attempt + 1;
    const increment = answer.selection === 'grant-one' && request.kind === 'exhaustion' ? 1 : 0;
    const decisionSuccessor = { fromRunId: native.runId, requestId: request.id, increment, attempt };
    const { scope, repairItem: priorItem, reviewLenses, planSettings, reviewTopology, phaseSettings } = latest.record;
    const repairItem = priorItem && { ...priorItem, predecessor: native.runId, attempt, maximum: priorItem.maximum + increment };
    const legacyMaximum = repairItem ? undefined : latest.record.legacyMaximum ?? request.budget.maximum;
    const legacyAllowance = repairItem ? undefined : (latest.record.legacyAllowance ?? 0) + increment;
    const predecessorRunIds = repairItem ? undefined : [...new Set([...(previousArgs.predecessorRunIds ?? []), native.runId])];
    assert(request.budget.maximum === (priorItem?.maximum ?? legacyMaximum + legacyAllowance - increment),
      'Decision budget differs from its predecessor admission.');
    const admission = originalAdmission && { ...originalAdmission, attempt };
    const record = { scope, decisionSuccessor, ...(admission && { admission }), planSettings,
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
  if (action === 'resume') {
    if (readDecision(journal, native.runId)) return reportRun(native, latest.record, journal);
    const resumable = ['paused', 'halted', 'error'].includes(native.status);
    if (resumeAlias && !resumable) return reportRun(native, latest.record, journal);
    assert(resumable, `Factory v2 run ${latest.record.runId} is ${native.status}, not resumable`);
    const { scope, admission } = latest.record;
    assert(latest.reservation && digest(latest.reservation.scope) === digest(scope) &&
      digest(latest.reservation.admission ?? null) === digest(admission ?? null) &&
      (!admission || admission.request.sessionId === session.sessionId),
      'Original Factory reservation or owner could not be verified.');
    const hold = await executionModeHold(session);
    if (hold) return hold;
    invocation?.signal?.throwIfAborted();
    const resumed = await session.workflow.resume(latest.record.runId, { notifyOnComplete: true, logPhaseNames: false });
    assert(resumed?.runId === latest.record.runId, 'Resumed native run differs from the admission receipt');
    return {
      engine: 'v2',
      runId: resumed.runId,
      nativeStatus: resumed.status,
      issue: `${githubRoot(latest.record.scope)}/issues/${latest.record.scope.issue}`,
      endpoint: latest.record.scope.endpoint,
      result: resumed.result ?? null,
      report: formatV2Status(resumed, latest.record, journal),
    };
  }

  return reportRun(native, latest.record, journal);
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
  return readV2Attempts(journal, v2IssueKey(target)).some(({ record }) => !resetRunRetired(journal, record?.runId));
}

export function readV2BatchAdmission(journal, scope, request) {
  const attempts = readV2Attempts(journal, v2IssueKey(scope));
  const { attempt, record, reservation } = latestV2Attempt(attempts);
  if (!record || !reservation) return;
  assert(record.attempt === attempt && reservation.attempt === attempt &&
    [record, reservation].every((row) => digest(row.scope) === digest(scope) &&
      digest(row.admission.request) === digest(request)) && digest(record.admission) === digest(reservation.admission),
  'Native admission receipt does not belong to this batch slot.');
  return { ...record, attempts: attempts.filter(({ record: prior, reservation: pin }) => prior && pin &&
    [prior, pin].every((row) => digest(row.scope) === digest(scope) && digest(row.admission?.request) === digest(request)) &&
    digest(prior.admission) === digest(pin.admission)).map(({ record: prior }) => ({ runId: prior.runId, attempt: prior.attempt })) };
}
