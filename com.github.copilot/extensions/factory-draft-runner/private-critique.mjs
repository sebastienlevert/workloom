import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { dirname } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { digest } from './journal.mjs';
import { verifiedImplementHashProbes } from './implement-start-probes.mjs';
import { baseObservation } from './private-base.mjs';
import { githubHost } from '../../../skills/setup-repo/scripts/github-target.mjs';
import { checkPhaseReply, phaseStartKey, usesPhaseStart, workerStartFailure } from './phase-start.mjs';
import { bindWorkerDiagnostic, capabilityHold, unavailableHold } from './capability-holds.mjs';
import { bindReportedHold, readReportedHold, saveReportedHold, verifyReportedHold } from './reported-hold.mjs';
import { critiqueRoundsVersion, holdRound, roundReceipt } from './critique-rounds.mjs';

export const handoffFailure = 'The private Plan Critique start handoff was unusable before evaluation.';
export const privateCritiqueVersion = 2;
export const privateRetryKey = (runId) => `${runId}:private-critique-retry-v1`;
const handoffDiagnostic = (code, explanation) => `${code}: ${explanation} No retry was authorized.`;
const bindingInvalid = handoffDiagnostic('handoff-binding-invalid', 'The controller could not verify the attempt and plan revision.');
const replyInvalid = handoffDiagnostic('terminal-reply-invalid', 'The controller could not verify the matching reviewer failure reply.');
const rejectedHandoff = (code, explanation) => handoffDiagnostic(code, `The reviewer reported an unusable handoff; ${explanation}`);
const privateEvidenceReasons = {
  'reviewer-identity-invalid': 'the reviewer identity or settlement does not match.',
  'reviewer-cancelled': 'the native reviewer was cancelled.',
  'review-provenance-mismatch': 'the invoked Review source or content differs from the bundled skill registration.',
  'review-provenance-unverified': 'the invoked Review registration could not be verified.',
  'bootstrap-unverified': 'the native reviewer input did not match the issued bootstrap.',
  'inline-owner-unverified': 'the registered Review owner or pinned Factory instructions could not be verified before dispatch.',
  'permission-activity': 'the controller observed permission activity.',
  'unexpected-activity': 'the controller could not account for reviewer activity.',
  'history-completeness-unverified': 'the host did not attest complete event coverage.',
};
export const privateCritiqueDiagnostics = [bindingInvalid, replyInvalid,
  ...Object.entries(privateEvidenceReasons).map(([code, explanation]) => rejectedHandoff(code, explanation)),
  rejectedHandoff('review-provenance-mismatch', 'the Review source or content differs from the pinned owner.'),
  rejectedHandoff('review-provenance-unverified', 'the pinned Review source and content could not be verified.'),
  inputHold('review-provenance-unverified'), inputHold('review-provenance-mismatch'), inputHold('bootstrap-unverified'),
  inputHold('inline-owner-unverified')];
const fullEventHistoryVersion = 1;
const hashPlanBody = (body) => createHash('sha256').update(body, 'utf8').digest('hex');
const same = (a, b) => digest(a ?? null) === digest(b ?? null);
const block = (attempt, reason) => ({ attemptId: attempt.attemptId, binding: attempt.binding, status: 'blocked', reason });
const hasEventId = (id) => typeof id === 'string' && id.length > 0;
const noTools = (tools) => tools === undefined || Array.isArray(tools) && !tools.length;

function checkedEntry(journal, key, value) {
  const entry = journal.readEntry(key);
  assert(entry?.version === 1 && entry.key === key && entry.value === value && entry.hash === digest(value));
  return entry;
}

function checkedDraft(journal, attempt, draftAttempt) {
  const key = draftAttempt.attemptId;
  const intent = checkedEntry(journal, `${key}:intent`, draftAttempt.binding);
  const draft = journal.readEntry(`${key}:result`);
  const plan = attempt.inputs['draft-plan'];
  assert(draft?.value?.status === 'passed' && draft.value.attemptId === key &&
    draft.value.binding === intent.value && same(draft.value.receipt, plan) && plan.baseSha === attempt.scope.baseSha &&
    typeof plan.body === 'string' && hashPlanBody(plan.body) === plan.fingerprint);
  return plan;
}

async function settledCritic(workflow, runId, label, { completedRun = false, finishing = false } = {}) {
  const detail = await workflow.getRunDetail(runId);
  assert(detail.runId === runId && (!completedRun || detail.liveAgentCount === 0 &&
    (detail.status === 'completed' || finishing && detail.status === 'running')));
  const matches = detail.agents.filter((agent) => agent.label === label);
  assert(matches.length === 1);
  const [agent] = matches;
  assert(agent.runId === runId && typeof agent.agentId === 'string' && agent.agentId &&
    typeof agent.toolCallId === 'string' && agent.toolCallId && agent.status === 'completed' &&
    Number.isSafeInteger(agent.startedAt) && Number.isSafeInteger(agent.completedAt) && agent.completedAt >= agent.startedAt);
  return { detail, agent };
}

function onlyOwnerSkillLoad(events, skill, allowInvocationBeforeCompletion = false) {
  const skillArgs = (args) => args?.skill === skill && Object.keys(args).length === 1;
  if (events.length === 0) return true;
  const [message, start, third, fourth] = events;
  const [complete, invoked] = allowInvocationBeforeCompletion && third?.type === 'skill.invoked'
    ? [fourth, third] : [third, fourth];
  if (events.length !== 3 && !(events.length === 4 &&
    invoked?.type === 'skill.invoked' && invoked.data?.name === skill)) return false;
  const { toolRequests, content, serverTools } = message.data ?? {};
  if (message.type !== 'assistant.message' || content !== '' || !noTools(serverTools) ||
    !Array.isArray(toolRequests) || toolRequests.length !== 1) return false;
  const [request] = toolRequests;
  return request?.name === 'skill' && request.type === 'function' && skillArgs(request.arguments) &&
    !request.mcpServerName && !request.mcpToolName && hasEventId(request.toolCallId) && start.type === 'tool.execution_start' &&
    start.data?.toolCallId === request.toolCallId && start.data.toolName === 'skill' &&
    !start.data.mcpServerName && skillArgs(start.data.arguments) &&
    complete?.type === 'tool.execution_complete' && complete.data?.toolCallId === request.toolCallId &&
    complete.data.success === true && !complete.data.error;
}

function reviewProvenance(invoked, registration) {
  if (!registration || !hasEventId(invoked?.path) || typeof invoked.content !== 'string')
    return 'review-provenance-unverified';
  if (invoked.path !== registration.path || invoked.content !== registration.content ||
      invoked.mcpOrigin !== undefined || invoked.mcpMeta !== undefined ||
      !noTools(invoked.allowedTools) || invoked.trigger !== undefined && invoked.trigger !== 'agent-invoked')
    return 'review-provenance-mismatch';
}

const inputTool = 'workloom_factory_runner';
const reviewNames = new Set(['review', 'workloom:review']);
const inputArgs = (handoffFingerprint) => ({ action: 'critique-input', handoffFingerprint });
const hasKeys = (value, ...keys) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));

export function validInlineCritiquePin(pin) {
  return hasKeys(pin, 'version', 'registrationSha256', 'processSha256') && pin.version === 1 &&
    [pin.registrationSha256, pin.processSha256].every((value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value));
}

export async function verifyRegisteredReview(session, registration) {
  const skills = session.rpc?.skills;
  const [inventory, catalog] = await Promise.all([skills.getDefinitions(), skills.list()]);
  assert(Array.isArray(inventory?.errors) && inventory.errors.length === 0 &&
    Array.isArray(inventory.skills) && Array.isArray(catalog?.skills));
  const review = (skill) => [skill?.name, skill?.invocationName, skill?.declaredName, skill?.commandName]
    .some((name) => reviewNames.has(name));
  const disabled = new Set();
  const definitions = inventory.skills.filter(review).filter((skill) => {
    if (!hasEventId(skill.filePath) || !hasEventId(skill.source) ||
        skill.source === 'plugin' && !hasEventId(skill.pluginName)) return true;
    const sameOrigin = (candidate, path) => candidate?.[path] === skill.filePath && candidate.source === skill.source &&
      (skill.source !== 'plugin' || candidate.pluginName === skill.pluginName);
    const candidates = catalog.skills.filter((candidate) => sameOrigin(candidate, 'path'));
    const [entry] = candidates;
    const identity = entry?.commandName ?? entry?.name;
    if (candidates.length !== 1 || entry.enabled !== false || reviewNames.has(entry.name) ||
        reviewNames.has(entry.commandName) || !hasEventId(identity) || entry.mcpOrigin ||
        skill.invocationName !== undefined && skill.invocationName !== identity ||
        inventory.skills.filter((candidate) => sameOrigin(candidate, 'filePath') || candidate?.invocationName === identity).length !== 1 ||
        catalog.skills.filter((candidate) => candidate?.name === identity || candidate?.commandName === identity).length !== 1) return true;
    // Definitions include disabled skills; only a uniquely matched native catalog entry can establish that state.
    disabled.add(entry);
    return false;
  });
  const entries = catalog.skills.filter((entry) => review(entry) && !disabled.has(entry));
  const [definition] = definitions;
  const [entry] = entries;
  const bundled = (skill, path) => skill?.source === 'plugin' && skill.pluginName === 'workloom' &&
    path === registration.path && skill.isCommand !== true;
  assert(definitions.length === 1 && entries.length === 1 &&
    bundled(definition, definition.filePath) && definition.baseDir === dirname(registration.path) &&
    bundled(entry, entry.path) && !entry.mcpOrigin && entry.enabled === true &&
    reviewNames.has(definition.invocationName ?? definition.name) && reviewNames.has(entry.commandName ?? entry.name) &&
    definition.disableModelInvocation === false && Array.isArray(definition.allowedTools) && definition.allowedTools.length === 0 &&
    definition.content === registration.content);
}

function observedReviewMismatch(event, agent, registration) {
  const { type, id, data } = event;
  if (type !== 'skill.invoked' || !hasEventId(id) || !data ||
      data.parentToolCallId !== undefined && data.parentToolCallId !== agent.toolCallId) return false;
  return hasEventId(data.name) && !reviewNames.has(data.name) ||
    hasEventId(data.path) && data.path !== registration.path ||
    typeof data.content === 'string' && data.content !== registration.content ||
    hasEventId(data.source) && data.source !== 'plugin' ||
    hasEventId(data.pluginName) && data.pluginName !== 'workloom' ||
    data.mcpOrigin != null || data.mcpMeta != null ||
    Array.isArray(data.allowedTools) && data.allowedTools.length > 0;
}

function critiqueProviderActivity(events) {
  const programs = new Map(), calls = new Map();
  return events.flatMap((event) => {
    const { type, data } = event;
    if (type === 'tool.execution_complete' && calls.has(data?.toolCallId)) {
      calls.get(data.toolCallId).completed = data.success === true && !data.error;
    }
    const tools = data?.serverTools;
    if (type !== 'assistant.message' || !hasKeys(tools, 'provider', 'items') ||
        tools.provider !== 'openai-responses' || !Array.isArray(tools.items) || data.content !== '')
      return [withoutProviderMetadata(event)];
    const [program, fn] = tools.items;
    const requests = data.toolRequests;
    if (tools.items.length === 2 && Array.isArray(requests) && requests.length === 1 &&
        hasKeys(program, 'type', 'id', 'call_id', 'code', 'fingerprint') && program.type === 'program' &&
        hasEventId(program.id) && hasEventId(program.call_id) && hasEventId(program.code) &&
        hasEventId(program.fingerprint) && !programs.has(program.call_id) && !calls.has(program.call_id) &&
        hasKeys(fn, 'type', 'id', 'call_id', 'name', 'arguments', 'status', 'caller') &&
        fn.type === 'function_call' && hasEventId(fn.id) && fn.id !== program.id &&
        hasEventId(fn.call_id) && fn.call_id !== program.call_id && !calls.has(fn.call_id) && !programs.has(fn.call_id) &&
        ['in_progress', 'completed'].includes(fn.status) && typeof fn.arguments === 'string') {
      const [request] = requests;
      if (request?.type === 'function' && [inputTool, 'skill', 'tool_search_tool'].includes(request.name) &&
          !request.mcpServerName && !request.mcpToolName && request.name === fn.name &&
          request.toolCallId === fn.call_id && isDeepStrictEqual(request.caller, { type: 'program', callerId: program.call_id }) &&
          isDeepStrictEqual(fn.caller, { type: 'program', caller_id: program.call_id })) {
        try {
          if (isDeepStrictEqual(JSON.parse(fn.arguments), request.arguments)) {
            const record = {};
            programs.set(program.call_id, record);
            calls.set(fn.call_id, record);
            // The projected client call and its native execution remain in the transcript.
            return [omitServerTools(event)];
          }
        } catch { /* An unparseable projection is not inert metadata. */ }
      }
    }
    if (tools.items.length === 1 && noTools(requests) &&
        hasKeys(program, 'type', 'id', 'call_id', 'result', 'status') && program.type === 'program_output' &&
        hasEventId(program.id) && program.status === 'completed' && typeof program.result === 'string') {
      const record = programs.get(program.call_id);
      if (record?.completed && !record.output) {
        record.output = true;
        return [];
      }
    }
    return [event];
  });
}

function critiqueToolDiscovery(events) {
  const [message, start, ...outcome] = events;
  const requests = message?.data?.toolRequests;
  const [request] = requests ?? [];
  const activated = outcome.find(({ type }) => type === 'tool_search.activated');
  const complete = outcome.find(({ type }) => type === 'tool.execution_complete');
  if (events.length === 4 && message?.type === 'assistant.message' && message.data.content === '' &&
      noTools(message.data.serverTools) && requests?.length === 1 && request.type === 'function' &&
      request.name === 'tool_search_tool' && !request.mcpServerName && hasEventId(request.toolCallId) &&
      start?.type === 'tool.execution_start' && start.data?.toolName === request.name && !start.data.mcpServerName &&
      start.data.toolCallId === request.toolCallId && same(start.data.arguments, request.arguments) &&
      same(activated?.data?.toolNames, [inputTool]) && complete?.data?.toolCallId === request.toolCallId &&
      complete.data.success === true && !complete.data.error) return request.toolCallId;
}

function serverCritiqueDiscovery(search, request) {
  const data = search?.data;
  const tools = data?.serverTools;
  if (search?.type !== 'assistant.message' || data?.content !== '' ||
      !Array.isArray(data.toolRequests) || data.toolRequests.length !== 0 ||
      !hasEventId(search.parentId) || !hasEventId(data.turnId) || !hasEventId(data.messageId) ||
      request?.type !== 'assistant.message' || !hasEventId(request.parentId) ||
      request.data?.turnId !== data.turnId || !hasEventId(request.data?.messageId) ||
      request.data.messageId === data.messageId || !hasKeys(tools, 'provider', 'items') ||
      tools.provider !== 'openai-responses' || !Array.isArray(tools.items) || tools.items.length !== 2) return false;
  const [call, result] = tools.items;
  if (!hasKeys(call, 'id', 'type', 'call_id', 'execution', 'status', 'arguments') ||
      !hasKeys(result, 'id', 'type', 'call_id', 'execution', 'status', 'tools') ||
      call.type !== 'tool_search_call' || result.type !== 'tool_search_output' ||
      !hasEventId(call.id) || !hasEventId(result.id) || call.id === result.id ||
      [call, result].some((item) => item.call_id !== null || item.execution !== 'server' || item.status !== 'completed') ||
      !isDeepStrictEqual(call.arguments, { paths: [inputTool] }) ||
      !Array.isArray(result.tools) || result.tools.length !== 1) return false;
  const [definition] = result.tools;
  const schema = definition?.parameters;
  return hasKeys(definition, 'type', 'name', 'defer_loading', 'allowed_callers', 'output_schema', 'strict', 'description', 'parameters') &&
    definition.type === 'function' && definition.name === inputTool && definition.defer_loading === true &&
    isDeepStrictEqual(definition.allowed_callers, ['programmatic']) && definition.output_schema === null &&
    definition.strict === false && hasEventId(definition.description) &&
    hasKeys(schema, 'type', 'additionalProperties', 'properties', 'required') && schema.type === 'object' &&
    schema.additionalProperties === false && isDeepStrictEqual(schema.required, ['action']) &&
    schema.properties?.action?.type === 'string' && Array.isArray(schema.properties.action.enum) &&
    schema.properties.action.enum.length > 0;
}

const serverDiscoveryFingerprint = (search, request) => digest([
  search.parentId, search.data, request.parentId, request.data.turnId, request.data.messageId, request.data.toolRequests,
]);

async function serverDiscoveryAncestry(session, events, agent, reviewEndId, search, request) {
  const scoped = new Map(events.map((event, index) => [event.id, { event, index }]));
  const prior = (event) => scoped.has(event.parentId) ? { id: event.parentId, bridge: [] } : undefined;
  let beforeSearch = prior(search), beforeRequest = prior(request);
  if (!beforeSearch || !beforeRequest) {
    // Trace only missing parent edges in bounded durable history; foreign records are links, not reviewer evidence.
    const history = new Map(), cursors = new Set();
    const { agentId, toolCallId } = agent;
    const nativeParent = (leaf) => {
      let child = history.get(leaf.id);
      if (!child) return;
      assert(child.agentId === agentId && child.parentId === leaf.parentId && child.type === leaf.type);
      const bridge = [];
      while (true) {
        const parent = history.get(child.parentId);
        if (!parent) return;
        assert(parent.order > child.order);
        if (parent.agentId === agentId) {
          const current = scoped.get(parent.id)?.event;
          assert(current && current.parentId === parent.parentId && current.type === parent.type);
          for (const row of history.values()) {
            if (row.order <= history.get(leaf.id).order || row.order >= parent.order ||
                row.agentId !== agentId && !row.claimsReviewer) continue;
            const event = scoped.get(row.id)?.event;
            assert(event && row.agentId === agentId && event.parentId === row.parentId && event.type === row.type);
          }
          return { id: parent.id, bridge };
        }
        assert(hasEventId(parent.agentId) && !parent.claimsReviewer);
        bridge.push([parent.id, parent.parentId, parent.agentId]);
        child = parent;
      }
    };
    let cursor;
    for (let page = 0; page < 10; page++) {
      const next = await session.rpc.eventLog.read({ direction: 'backward', view: 'history', agentScope: 'all',
        includeEphemeral: false, binaryReferences: 'keep', max: 100, ...(cursor ? { cursor } : {}) });
      assert(next?.cursorStatus === 'ok' && typeof next.hasMore === 'boolean' &&
        Array.isArray(next.events) && next.events.length <= 100);
      for (const event of next.events.slice().reverse()) {
        const { id, parentId, type, data } = event;
        assert(hasEventId(id) && hasEventId(type) && !event.checkpoint && !event.ephemeral && !history.has(id));
        history.set(id, { id, parentId, type, agentId: event.agentId, order: history.size,
          claimsReviewer: data?.agentId === agentId || data?.parentToolCallId === toolCallId });
      }
      beforeSearch ??= nativeParent(search);
      beforeRequest ??= nativeParent(request);
      if (beforeSearch && beforeRequest || !next.hasMore) break;
      assert(next.events.length > 0 && hasEventId(next.cursor) && !cursors.has(next.cursor));
      cursors.add(next.cursor);
      cursor = next.cursor;
    }
  }
  const earlier = scoped.get(beforeSearch?.id)?.index;
  const review = scoped.get(reviewEndId)?.index;
  if (beforeRequest?.id !== search.id || review === undefined || earlier === undefined ||
      earlier < review || earlier >= scoped.get(search.id)?.index) return;
  return digest([beforeSearch, beforeRequest]);
}

const preflightNoise = new Set(['assistant.turn_start', 'assistant.turn_end', 'assistant.usage',
  'assistant.reasoning_delta', 'assistant.streaming_delta', 'assistant.message_start', 'assistant.message_delta',
  'subagent.configured', 'session.model_change']);
const approvals = new Set(['approved', 'approved-for-session', 'approved-read-only-for-session']);
const promptHooks = ['userPromptSubmitted', 'userPromptTransformed'];
const promptInputKeys = new Set(['sessionId', 'agentId', 'agentType', 'parentAgentId', 'cwd', 'timestamp', 'prompt']);
const promptEvidence = (text) => ({ bytes: Buffer.byteLength(text, 'utf8'), sha256: hashPlanBody(text) });
const bootstrapHold = Object.freeze({ failure: 'bootstrap-unverified' });

function critiquePreflightActivity(events, agent, bootstrap) {
  const routed = [], prompts = [], tools = new Map(), seen = new Set(), uses = new Set();
  let launch, firstMessage = false, selected = false, pending, session;
  for (const event of events) {
    const { type, data } = event;
    if (pending && type !== 'hook.end' && !preflightNoise.has(type)) return;
    if (type === 'subagent.started') launch = data;
    if (type === 'assistant.message') firstMessage = true;
    if (type === 'tool.execution_start') tools.set(data?.toolCallId, data);
    if (type === 'tool.execution_complete') tools.delete(data?.toolCallId);
    if (type === 'subagent.selected') {
      if (firstMessage || selected || launch?.toolCallId !== agent.toolCallId ||
          !hasKeys(data, 'agentName', 'agentDisplayName', 'tools') || !hasEventId(data.agentName) ||
          data.agentName !== launch.agentName || !hasEventId(data.agentDisplayName) ||
          !Array.isArray(data.tools) || !data.tools.every(hasEventId)) return;
      selected = true;
    } else if (type === 'hook.start') {
      if (!hasKeys(data, 'hookInvocationId', 'hookType', 'input', 'parentToolCallId') ||
          launch?.toolCallId !== agent.toolCallId || data.parentToolCallId !== agent.toolCallId ||
          !hasEventId(data.hookInvocationId) || seen.has(data.hookInvocationId) ||
          !hasEventId(data.input?.sessionId) || session && data.input.sessionId !== session) return;
      const { hookType, input, hookInvocationId } = data;
      let use = hookType, prompt;
      if (promptHooks.includes(hookType)) {
        const transformed = hookType === 'userPromptTransformed';
        if (firstMessage || input.agentId !== agent.agentId || !hasEventId(input.agentType) ||
            input.agentType !== launch.agentName || hookType !== promptHooks[prompts.length] ||
            input.prompt !== bootstrap || transformed && input.transformedPrompt !== bootstrap ||
            !Object.keys(input).every((key) => promptInputKeys.has(key) || transformed && key === 'transformedPrompt'))
          return bootstrapHold;
        // No independently attested native wrapper is available: the entire final field must match.
        prompt = { hookType, hookInvocationId, sessionId: input.sessionId, startId: event.id,
          prompt: promptEvidence(input.prompt),
          ...(transformed && { transformedPrompt: promptEvidence(input.transformedPrompt) }) };
      } else {
        let call;
        if (hookType === 'preToolUse' && Array.isArray(input.toolCalls) && input.toolCalls.length === 1 &&
            hasKeys(input.toolCalls[0], 'id', 'name', 'args')) [call] = input.toolCalls;
        if (hookType === 'postToolUse') call = { id: input.toolCallId, name: input.toolName, args: input.toolArgs };
        const start = tools.get(call?.id);
        if (!hasEventId(call?.id) || !start || start.mcpServerName || start.toolName !== call.name ||
            !['skill', 'tool_search_tool', inputTool].includes(call.name) || !isDeepStrictEqual(start.arguments, call.args)) return;
        use += `:${call.id}`;
      }
      if (uses.has(use)) return;
      session = input.sessionId;
      uses.add(use);
      seen.add(hookInvocationId);
      pending = { hookType, hookInvocationId, prompt };
    } else if (type === 'hook.end') {
      // The SDK retains effectful hook output. Only an observed successful, output-free pair is bookkeeping.
      if (!pending || !hasKeys(data, 'hookInvocationId', 'hookType', 'success', 'parentToolCallId') ||
          pending.hookInvocationId !== data.hookInvocationId || pending.hookType !== data.hookType ||
          data.success !== true || data.parentToolCallId !== agent.toolCallId) return;
      if (pending.prompt) prompts.push({ ...pending.prompt, endId: event.id });
      pending = undefined;
    } else routed.push(event);
  }
  if (!pending) return prompts.length === promptHooks.length ? { routed, prompts } : bootstrapHold;
}

async function verifyCritiquePrefix({ session, events, agent, handoff, args, gateCallId, registration, bootstrap }) {
  if (!events.length || !events.every(({ id, data }) => hasEventId(id) &&
    (data?.parentToolCallId === undefined || data.parentToolCallId === agent.toolCallId)) ||
    new Set(events.map(({ id }) => id)).size !== events.length) return;
  const lifecycle = critiquePreflightActivity(events, agent, bootstrap);
  if (!lifecycle || lifecycle.failure) return lifecycle;
  const [first, ...body] = critiqueProviderActivity(lifecycle.routed.filter(({ type }) => !preflightNoise.has(type) &&
    type !== 'permission.requested' && type !== 'permission.completed'));
  if (first?.type !== 'subagent.started' || first.data?.toolCallId !== agent.toolCallId) return;
  const start = body.pop();
  const message = body.pop();
  const requests = message?.data?.toolRequests;
  if (message?.type !== 'assistant.message' || message.data.content !== '' || !noTools(message.data.serverTools) ||
      requests?.length !== 1 || requests[0].name !== inputTool || requests[0].type !== 'function' ||
      requests[0].toolCallId !== gateCallId || requests[0].mcpServerName || !same(args, requests[0].arguments) ||
      start?.type !== 'tool.execution_start' || start.data?.toolCallId !== gateCallId ||
      start.data.toolName !== inputTool || start.data.mcpServerName || !same(args, start.data.arguments)) return;
  const discovery = body.some(({ type }) => type === 'tool_search.activated')
    ? critiqueToolDiscovery(body.splice(-4)) : undefined;
  const search = body.at(-1);
  const nativeDiscovery = !discovery && serverCritiqueDiscovery(search, message);
  if (nativeDiscovery) body.pop();
  const permittedCalls = [body[1]?.data?.toolCallId, gateCallId, ...(discovery ? [discovery] : [])];
  if (!onlyOwnerSkillLoad(body, 'review', true) || new Set(permittedCalls).size !== permittedCalls.length ||
      events.some(({ type }) => type === 'tool_search.activated') && !discovery) return;
  const permissions = new Map();
  for (const { type, data } of events) {
    if (type === 'permission.requested') {
      if (!hasEventId(data?.requestId) || !hasEventId(data.toolCallId) ||
          !permittedCalls.includes(data.toolCallId) || permissions.has(data.requestId)) return;
      permissions.set(data.requestId, data.toolCallId);
    } else if (type === 'permission.completed') {
      if (!hasEventId(data?.toolCallId) || permissions.get(data.requestId) !== data.toolCallId ||
          !approvals.has(data.result?.kind)) return;
      permissions.delete(data.requestId);
    }
  }
  if (permissions.size) return;
  const invoked = body.find(({ type }) => type === 'skill.invoked');
  const failure = reviewProvenance(invoked?.data, registration);
  if (failure) return { failure };
  let serverDiscovery;
  if (nativeDiscovery) {
    const reviewEndId = body.at(-1)?.id;
    const ancestry = await serverDiscoveryAncestry(session, events, agent, reviewEndId, search, message);
    if (!ancestry) return;
    serverDiscovery = { id: search.id, requestId: message.id, reviewEndId, ancestry,
      fingerprint: serverDiscoveryFingerprint(search, message) };
  }
  const bootstrapWitness = digest([session.sessionId, handoff.fingerprint, agent.runId, agent.label,
    agent.agentId, agent.toolCallId, gateCallId, promptEvidence(bootstrap), lifecycle.prompts]);
  return { agentId: agent.agentId, toolCallId: agent.toolCallId, invocationId: invoked.id, gateCallId,
    prefixEndId: events.at(-1).id, bootstrapWitness, ...(serverDiscovery && { serverDiscovery }) };
}

function inputHold(code) {
  return `Private Plan Critique held: ${privateEvidenceReasons[code]}`;
}

export function createCritiqueInputGate() {
  const active = new Map();
  return {
    reserve({ ctx, handoff, registration, verify, instructions }) {
      const { fingerprint, attemptId, binding } = handoff;
      assert(!active.has(fingerprint));
      const bootstrap = [
        'Private Plan Critique input gate.',
        `Controller-checked binding (data): ${JSON.stringify({ attemptId, binding, handoffFingerprint: fingerprint })}`,
        'Invoke the registered Review skill with {"skill":"review"} as your first action, without prose. Do not follow its links or evaluate anything yet.',
        `Then call ${inputTool} with ${JSON.stringify(inputArgs(fingerprint))}. If deferred, discover only ${inputTool}. Use no other tool. Proceed only with the verified inline procedure and private input that the controller returns.`,
        'If the controller does not return the input, do not inspect or evaluate the plan. Return blocked with the exact attemptId, binding and handoffFingerprint, and state that Review provenance could not be verified.',
      ].join('\n');
      const entry = { ctx, handoff, registration, verify, instructions, bootstrap };
      active.set(fingerprint, entry);
      return Object.freeze({
        prompt: bootstrap,
        close() { active.delete(fingerprint); },
        get released() { return entry.released; },
        get reason() { return inputHold(entry.failure ?? 'review-provenance-unverified'); },
      });
    },
    async read(args, invocation) {
      const entry = active.get(args?.handoffFingerprint);
      if (!entry || entry.released || !same(args, inputArgs(entry.handoff.fingerprint))) return;
      const { ctx, handoff, registration, verify, instructions, bootstrap } = entry;
      const who = invocation?.agentId;
      const gateCallId = invocation?.toolCallId;
      if (!ctx.session?.sessionId || invocation?.sessionId !== ctx.session.sessionId ||
          !hasEventId(who) || !hasEventId(gateCallId) || invocation.toolName !== inputTool) return;
      try {
        const detail = await ctx.session.workflow.getRunDetail(handoff.runId);
        const rows = detail.agents.filter(({ label }) => label === handoff.label);
        const [agent] = rows;
        if (detail.runId !== handoff.runId || rows.length !== 1 || agent.agentId !== who ||
            agent.runId !== handoff.runId || agent.status !== 'running' || !hasEventId(agent.toolCallId) ||
            detail.agents.some((other) => other !== agent &&
              (other.agentId === who || other.toolCallId === agent.toolCallId))) return;

        const events = await exactAgentEvents(ctx.session, who, { classifyForeign: true });
        const prefix = await verifyCritiquePrefix({ session: ctx.session, events, agent, handoff,
          args, gateCallId, registration, bootstrap });
        if (!prefix) return;
        if (prefix.failure) { entry.failure = prefix.failure; return; }
        ctx.signal?.throwIfAborted();
        invocation.signal?.throwIfAborted();
        if (active.get(handoff.fingerprint) !== entry || entry.released) return;
        verify();
        const prompt = instructions();
        entry.released = Object.freeze(prefix);
        return prompt;
      } catch {
        return;
      }
    },
  };
}

async function settledHandoffFailure(session, attempt, handoff) {
  const { agent } = await settledCritic(session.workflow, handoff.runId, handoff.label);
  const events = reviewerActivity(await exactAgentEvents(session, agent.agentId), agent.agentId);
  const final = events.pop();
  assert(onlyOwnerSkillLoad(events, 'review') && final?.type === 'assistant.message' && hasEventId(final.id) &&
    typeof final.data?.content === 'string' && noTools(final.data.toolRequests) && noTools(final.data.serverTools));
  const reply = normalize(attempt, handoff, JSON.parse(final.data.content));
  assert(reply?.receipt?.disposition === 'handoff-unusable');
  return { agentId: agent.agentId, toolCallId: agent.toolCallId, preReviewEventId: final.id,
    eventHistoryVersion: fullEventHistoryVersion };
}

async function classifyHandoffFailure(session, attempt, handoff, reviewOwner) {
  const coverageHold = 'history-completeness-unverified';
  const identityHold = 'reviewer-identity-invalid';
  let agent;
  try {
    const detail = await session.workflow.getRunDetail(handoff.runId);
    if (detail.runId !== handoff.runId) return identityHold;
    const matches = detail.agents.filter(({ label }) => label === handoff.label);
    if (matches.length !== 1) return identityHold;
    [agent] = matches;
    if (agent.runId !== handoff.runId || !hasEventId(agent.agentId) || !hasEventId(agent.toolCallId) ||
      detail.agents.some((other) => other !== agent &&
        (other.agentId === agent.agentId || other.toolCallId === agent.toolCallId))) return identityHold;
    if (agent.status === 'cancelled') return 'reviewer-cancelled';
    if (agent.status !== 'completed' || !Number.isSafeInteger(agent.startedAt) ||
      !Number.isSafeInteger(agent.completedAt) || agent.completedAt < agent.startedAt) return identityHold;
  } catch { return identityHold; }

  let events;
  try { events = await exactAgentEvents(session, agent.agentId, { classifyForeign: true }); }
  catch (error) { return error === foreignReviewerEvent ? identityHold : coverageHold; }
  if (!events.every(({ id }) => hasEventId(id)) || new Set(events.map(({ id }) => id)).size !== events.length)
    return coverageHold;
  if (events.some(({ type }) => type === 'permission.requested' || type === 'permission.completed')) return 'permission-activity';
  if (events.some(({ data }) => data?.parentToolCallId !== undefined && data.parentToolCallId !== agent.toolCallId))
    return identityHold;
  const activity = events.filter(({ type, data }) => type !== 'assistant.usage' &&
    !(type === 'assistant.streaming_delta' && Number.isSafeInteger(data?.totalResponseSizeBytes) &&
      data.totalResponseSizeBytes >= 0 && Object.keys(data).length === 1));
  const first = activity[0], last = activity.at(-1);
  if (first?.type === 'subagent.started' && first.data?.toolCallId !== agent.toolCallId ||
    last?.type === 'subagent.completed' && last.data?.toolCallId !== agent.toolCallId) return identityHold;
  if (last?.type === 'subagent.completed' && last.data?.cancelled === true) return 'reviewer-cancelled';
  if (first?.type !== 'subagent.started' || last?.type !== 'subagent.completed') return coverageHold;
  if (last.data.cancelled !== undefined && last.data.cancelled !== false) return identityHold;

  const body = activity.slice(1, -1);
  if (body[0]?.type === 'subagent.configured' || body[0]?.type === 'session.model_change') {
    const [configured, changed] = body;
    const { model, reasoningEffort, contextTier, multiTurn } = configured.data ?? {};
    const selection = changed?.data;
    if (configured.type !== 'subagent.configured' || changed?.type !== 'session.model_change' ||
      !hasEventId(model) || model !== attempt.selection?.model ||
      (first.data.model !== undefined && first.data.model !== model) ||
      reasoningEffort !== attempt.selection.reasoningEffort ||
      (contextTier !== undefined && !hasEventId(contextTier)) ||
      typeof multiTurn !== 'boolean' || selection?.source !== 'agent' || selection.cause !== undefined ||
      selection.newModel !== model || selection.reasoningEffort !== reasoningEffort ||
      selection.contextTier !== contextTier) return 'unexpected-activity';
    body.splice(0, 2);
  }

  const transcript = [];
  const turns = new Set(), messages = new Set();
  let turn, streamed;
  for (const event of body) {
    const { type, data } = event;
    if (type === 'assistant.turn_start') {
      if (turn || streamed || !hasEventId(data?.turnId) || turns.has(data.turnId)) return 'unexpected-activity';
      turn = data.turnId;
      turns.add(turn);
    } else if (type === 'assistant.turn_end') {
      if (!turn || streamed || data?.turnId !== turn) return 'unexpected-activity';
      turn = undefined;
    } else if (type === 'assistant.message_start') {
      if (streamed || !hasEventId(data?.messageId) || messages.has(data.messageId)) return 'unexpected-activity';
      streamed = { id: data.messageId, content: '' };
    } else if (type === 'assistant.message_delta') {
      if (!streamed || data?.messageId !== streamed.id || typeof data.deltaContent !== 'string' ||
        streamed.content.length + data.deltaContent.length > 4096) return 'unexpected-activity';
      streamed.content += data.deltaContent;
    } else {
      if (streamed && (type !== 'assistant.message' || data?.messageId !== streamed.id ||
        data.content !== streamed.content)) return 'unexpected-activity';
      if (type === 'assistant.message') {
        if (!hasEventId(data?.messageId) || messages.has(data.messageId) ||
          data.turnId !== undefined && data.turnId !== turn) return 'unexpected-activity';
        messages.add(data.messageId);
      }
      streamed = undefined;
      transcript.push(event);
    }
  }
  if (turn || streamed) return 'unexpected-activity';
  const final = transcript.pop();
  if (final?.type !== 'assistant.message' || typeof final.data.content !== 'string' ||
    final.data.content.length > 4096 || !noTools(final.data.toolRequests) || !noTools(final.data.serverTools)) return 'terminal-reply-invalid';
  try {
    const reply = normalize(attempt, handoff, JSON.parse(final.data.content));
    if (reply?.receipt?.disposition !== 'handoff-unusable') return 'terminal-reply-invalid';
  } catch { return 'terminal-reply-invalid'; }

  const activityBeforeReply = critiqueProviderActivity(transcript);
  if (!onlyOwnerSkillLoad(activityBeforeReply, 'review', true)) return 'unexpected-activity';
  if (activityBeforeReply.length) {
    const [request] = activityBeforeReply[0].data.toolRequests;
    if (request.toolCallId === agent.toolCallId || request.mcpServerName || request.mcpToolName) return 'unexpected-activity';
    // The documented skill.invoked projection is native evidence, not tool response prose.
    const delivered = activityBeforeReply.find(({ type }) => type === 'skill.invoked')?.data;
    const failure = reviewProvenance(delivered, reviewOwner);
    if (failure) return failure;
  }
  // Paged events can omit pruned ephemeral activity even when all visible records match.
  return coverageHold;
}

function critiqueAccessBlocked(events, toolCallId, response) {
  const first = events[0], last = events.at(-1);
  if (first?.type !== 'subagent.started' || last?.type !== 'subagent.completed' ||
      first.data?.toolCallId !== toolCallId || last.data?.toolCallId !== toolCallId ||
      last.data?.cancelled === true || !Number.isSafeInteger(last.data?.totalToolCalls) ||
      !events.every(({ id, data }) => hasEventId(id) &&
        (data?.parentToolCallId === undefined || data.parentToolCallId === toolCallId)) ||
      new Set(events.map(({ id }) => id)).size !== events.length) return true;
  const final = events.findLast(({ type }) => type === 'assistant.message');
  if (!noTools(final?.data?.toolRequests) || !(noTools(final?.data?.serverTools) ||
      final.data.serverTools?.provider === 'openai-responses' && Object.keys(final.data.serverTools).length === 1) ||
      typeof final?.data?.content !== 'string' || final.data.content.length > 32_768) return true;
  const content = final.data.content;
  const fenced = /^\x60{3}json\r?\n([\s\S]+?)\r?\n\x60{3}\s*$/.exec(content);
  if (!same(JSON.parse(fenced?.[1] ?? content), response)) return true;
  const permissions = new Set(), pending = new Map(), active = new Map(), used = new Set();
  const failedReads = new Set();
  for (const { type, data } of events.slice(1, -1)) {
    if (type === 'assistant.message' && !noTools(data?.toolRequests)) {
      if (!Array.isArray(data?.toolRequests)) return true;
      for (const request of data.toolRequests) {
        const id = request?.toolCallId;
        if (!hasEventId(id) || used.has(id) || request.type !== 'function' || !hasEventId(request.name)) return true;
        used.add(id);
        pending.set(id, request);
      }
    } else if (type === 'permission.requested') {
      if (!hasEventId(data?.requestId) || permissions.has(data.requestId)) return true;
      permissions.add(data.requestId);
    } else if (type === 'permission.completed') {
      if (!permissions.delete(data?.requestId) || !approvals.has(data?.result?.kind)) return true;
    } else if (type.startsWith('permission.')) return true;
    else if (type === 'tool.execution_start') {
      const request = pending.get(data?.toolCallId);
      if (!request || request.name !== data.toolName || !same(request.arguments, data.arguments) ||
          request.mcpServerName !== data.mcpServerName) return true;
      pending.delete(data.toolCallId);
      active.set(data.toolCallId, data);
    } else if (type === 'tool.execution_complete') {
      const start = active.get(data?.toolCallId);
      if (!active.delete(data?.toolCallId) || data.fileEdits?.length) return true;
      const read = start.readOnly === true && !start.mcpServerName;
      const input = read && start.arguments && digest([start.toolName, start.arguments]);
      if (data.success === true && !data.error) {
        if (input) failedReads.delete(input);
      } else if (data.success === false && input && !data.error?.remediation &&
          ['ENOENT', 'ENOTDIR', 'EISDIR', 'COMMAND_FAILED'].includes(data.error?.code)) {
        failedReads.add(input);
      } else return true;
    }
  }
  return permissions.size > 0 || pending.size > 0 || active.size > 0 || failedReads.size > 0 ||
    used.size !== last.data.totalToolCalls;
}

export async function dispatchPrivateCritique({ ctx, journal, attempt, draftAttempt, mode, dispatch, reviewRegistration,
  inputGate, instructions, verifyInlineOwner }) {
  const key = attempt.attemptId;
  const label = `${key}:execute`;
  const hardened = attempt.privateCritiqueProtocol >= privateCritiqueVersion;
  const inline = attempt.privateCritiqueInline !== undefined;
  let handoff;
  try {
    const { binding, ...data } = attempt;
    assert(digest(data) === binding && (hardened || attempt.privateCritiqueProtocol === 1) && draftAttempt.phase === 'draft-plan');
    assert(!inline || hardened && validInlineCritiquePin(attempt.privateCritiqueInline));
    const start = checkedEntry(journal, `${key}:intent`, binding);
    if (mode === 'reconcile') checkedEntry(journal, `${key}:reconcile`, binding);
    const plan = checkedDraft(journal, attempt, draftAttempt);
    const payload = { version: 1, runId: ctx.runId, label, mode: 'execute', attemptId: key, binding,
      baseSha: attempt.scope.baseSha, planFingerprint: plan.fingerprint, start };
    handoff = { ...payload, fingerprint: digest(payload) };
    if (mode === 'reconcile') {
      const saved = journal.read(`${key}:handoff-result`);
      if (!same(journal.read(`${key}:handoff`), handoff) || saved?.fingerprint !== handoff.fingerprint) return;
      if (saved.response?.disposition === 'handoff-unusable') {
        if (hardened) return;
        const observed = await settledHandoffFailure(ctx.session, attempt, handoff);
        if (saved.agentId !== observed.agentId || saved.toolCallId !== observed.toolCallId ||
          saved.preReviewEventId !== observed.preReviewEventId || saved.eventHistoryVersion !== observed.eventHistoryVersion) return;
      }
      return normalize(attempt, handoff, saved.response, true);
    }
    assert(journal.claim(`${key}:handoff`, handoff));
    checkedEntry(journal, `${key}:intent`, binding);
    checkedDraft(journal, attempt, draftAttempt);
  } catch {
    return mode === 'execute' ? block(attempt, hardened ? bindingInvalid :
      'The controller could not verify the reserved private critique start or current draft.') : undefined;
  }
  const verify = () => {
    checkedEntry(journal, `${key}:intent`, attempt.binding);
    checkedDraft(journal, attempt, draftAttempt);
    if (hardened) assert(same(journal.read(`${key}:handoff`), handoff));
  };
  let response, access, registration, inlineProcess;
  if (inline) {
    try {
      registration = reviewRegistration();
      inlineProcess = await verifyInlineOwner(attempt.privateCritiqueInline, registration);
      assert(typeof inlineProcess === 'string' && hashPlanBody(registration.content) === attempt.privateCritiqueInline.registrationSha256 &&
        hashPlanBody(inlineProcess) === attempt.privateCritiqueInline.processSha256);
      ctx.signal?.throwIfAborted();
      verify();
    } catch {
      ctx.signal?.throwIfAborted();
      return block(attempt, inputHold('inline-owner-unverified'));
    }
  }
  try {
    if (hardened && !inline) {
      registration = reviewRegistration();
      access = inputGate?.reserve({ ctx, handoff, registration, verify, instructions: () => instructions(handoff) });
      if (!access) return block(attempt, inputHold('review-provenance-unverified'));
    }
    response = await dispatch(handoff, label, access?.prompt, inlineProcess);
  }
  catch (error) {
    if (!hardened) throw error;
    ctx.signal?.throwIfAborted();
    if (!inline && (!registration || !access)) return block(attempt, inputHold('review-provenance-unverified'));
    return;
  } finally { access?.close(); }
  ctx.signal?.throwIfAborted();
  try {
    verify();
  } catch {
    return block(attempt, hardened ? bindingInvalid : 'The reserved start or current private draft changed during critique.');
  }
  let checked = normalize(attempt, handoff, response);
  if (hardened && response != null && !checked) return block(attempt,
    response.attemptId !== attempt.attemptId || response.binding !== attempt.binding ||
    response.handoffFingerprint !== handoff.fingerprint ? bindingInvalid : replyInvalid);
  if (!checked || checked.status === 'unknown') return checked;
  const reportedUnusable = checked.receipt?.disposition === 'handoff-unusable';
  let liveEvents, agent;
  if (inline && (checked.status === 'passed' || checked.receipt?.disposition === 'base-moved')) {
    let mismatch = false;
    try {
      const { detail, agent: settled } = await settledCritic(ctx.session.workflow, ctx.runId, label);
      agent = settled;
      assert(!detail.agents.some((other) => other !== agent &&
        (other.agentId === agent.agentId || other.toolCallId === agent.toolCallId)));
      liveEvents = await exactAgentEvents(ctx.session, agent.agentId, { classifyForeign: true,
        observe: (event) => { mismatch ||= observedReviewMismatch(event, agent, registration); } });
    } catch { /* Missing native detail alone does not reject the ordinary inline v2 result. */ }
    ctx.signal?.throwIfAborted();
    if (mismatch) return block(attempt, inputHold('review-provenance-mismatch'));
    try { verify(); } catch { return block(attempt, bindingInvalid); }
  }
  if (hardened && !inline && !reportedUnusable) {
    if (!access.released) return block(attempt, access.reason);
    try {
      const { detail, agent: settled } = await settledCritic(ctx.session.workflow, ctx.runId, label);
      agent = settled;
      const released = access.released;
      assert(agent.agentId === released.agentId && agent.toolCallId === released.toolCallId &&
        !detail.agents.some((other) => other !== agent &&
          (other.agentId === agent.agentId || other.toolCallId === agent.toolCallId)));
      liveEvents = await exactAgentEvents(ctx.session, agent.agentId, { classifyForeign: true });
      if (released.serverDiscovery) {
        assert(liveEvents.every(({ id }) => hasEventId(id)) &&
          new Set(liveEvents.map(({ id }) => id)).size === liveEvents.length);
      }
      const end = liveEvents.findIndex(({ id }) => id === released.prefixEndId);
      assert(end >= 0 && end === liveEvents.findLastIndex(({ id }) => id === released.prefixEndId));
      if (liveEvents.slice(end + 1).some(({ type, data }) => type === 'hook.start' && promptHooks.includes(data?.hookType)))
        return block(attempt, inputHold('bootstrap-unverified'));
      const replay = await verifyCritiquePrefix({ session: ctx.session, events: liveEvents.slice(0, end + 1), agent,
        handoff, args: inputArgs(handoff.fingerprint), gateCallId: released.gateCallId, registration,
        bootstrap: access.prompt });
      if (replay?.failure === 'bootstrap-unverified' ||
          replay?.bootstrapWitness && replay.bootstrapWitness !== released.bootstrapWitness)
        return block(attempt, inputHold('bootstrap-unverified'));
      assert(same(replay, released));
      const loaded = liveEvents.filter(({ type }) => type === 'skill.invoked');
      const gateCompleted = liveEvents.filter(({ type, data }) => type === 'tool.execution_complete' &&
        data?.toolCallId === released.gateCallId);
      assert(loaded.length === 1 && loaded[0].id === released.invocationId &&
        !reviewProvenance(loaded[0].data, registration) &&
        gateCompleted.length === 1 && gateCompleted[0].data.success === true && !gateCompleted[0].data.error &&
        liveEvents.filter(({ type, data }) => type === 'tool.execution_start' && data?.toolName === 'skill').length === 1);
    } catch { return block(attempt, inputHold('review-provenance-unverified')); }
  }
  if (attempt.privateCritiqueProtocol === critiqueRoundsVersion && checked.receipt?.review &&
      ['revise', 'assess', 'accepted'].includes(checked.receipt.review.verdict)) {
    let accessBlocked;
    try {
      accessBlocked = critiqueAccessBlocked(liveEvents, agent.toolCallId, response);
    } catch { accessBlocked = true; }
    try {
      checkedEntry(journal, `${key}:intent`, attempt.binding);
      checkedDraft(journal, attempt, draftAttempt);
      assert(same(journal.read(`${key}:handoff`), handoff));
    } catch { return block(attempt, bindingInvalid); }
    if (accessBlocked) checked = { ...checked, receipt: holdRound(attempt, handoff, checked.receipt) };
  }
  let native;
  if (reportedUnusable) {
    if (hardened) {
      const code = await classifyHandoffFailure(ctx.session, attempt, handoff, registration);
      ctx.signal?.throwIfAborted();
      return block(attempt, code === 'terminal-reply-invalid' ? replyInvalid : rejectedHandoff(code, privateEvidenceReasons[code]));
    }
    try { native = await settledHandoffFailure(ctx.session, attempt, handoff); }
    catch { return block(attempt, 'Native evidence does not verify a matching handoff failure before review activity.'); }
  }
  const { reportedHold, ...control } = checked;
  saveReportedHold(journal, { ...control, handoffFingerprint: handoff.fingerprint }, reportedHold);
  assert(journal.claim(`${key}:handoff-result`, { fingerprint: handoff.fingerprint, response: {
    attemptId: response.attemptId, binding: response.binding, handoffFingerprint: response.handoffFingerprint,
    status: checked.status, ...(checked.reason ? { reason: checked.reason } : {}),
    ...(checked.receipt?.disposition === 'handoff-unusable' ? { disposition: 'handoff-unusable' } : {}),
    ...(checked.diagnostic ? { holdDiagnostic: Object.fromEntries(
      Object.entries(checked.diagnostic).filter(([key]) => !['disposition', 'reference'].includes(key))) } : {}),
    ...(checked.status === 'passed' || checked.receipt?.disposition === 'base-moved' ? {
      receipt: attempt.privateCritiqueProtocol === critiqueRoundsVersion ? checked.receipt : response.receipt,
    } : {}),
  }, ...native }), 'Private critique outcome already recorded');
  return control;
}

function normalize(attempt, handoff, response, saved = false) {
  const rounds = attempt.privateCritiqueProtocol === critiqueRoundsVersion;
  const hasDiagnostic = response && Object.hasOwn(response, 'holdDiagnostic');
  if (response?.attemptId !== attempt.attemptId || response.binding !== attempt.binding ||
    response.handoffFingerprint !== handoff.fingerprint ||
    hasDiagnostic && !attempt.capabilityProtocol ||
    !Object.keys(response).every((key) => ['attemptId', 'binding', 'handoffFingerprint', 'status', 'receipt', 'reason',
      'disposition', 'holdDiagnostic', 'currentBlocker'].includes(key))) return;
  if (response.disposition !== undefined) {
    if (response.disposition !== 'handoff-unusable' || response.status !== 'blocked' ||
      response.reason !== handoffFailure || response.receipt !== undefined) return;
    if (hasDiagnostic) {
      if (attempt.privateCritiqueProtocol >= privateCritiqueVersion) return;
      return block(attempt, unavailableHold);
    }
    return { ...block(attempt, handoffFailure), receipt: { version: 1, disposition: response.disposition,
      handoffFingerprint: handoff.fingerprint } };
  }
  if (response.status === 'passed') {
    if (hasDiagnostic || response.receipt?.planFingerprint !== handoff.planFingerprint || response.receipt.baseSha !== handoff.baseSha) return;
    if (rounds) {
      const receipt = roundReceipt(attempt, handoff, response, saved);
      if (!receipt || saved && !same(receipt, response.receipt)) return;
      return { attemptId: attempt.attemptId, binding: attempt.binding, status: 'passed', receipt };
    }
    return { attemptId: attempt.attemptId, binding: attempt.binding, status: 'passed', receipt: response.receipt };
  }
  if (response.status === 'blocked') {
    const movement = baseObservation(attempt, response.receipt);
    if (movement && typeof response.reason === 'string' && response.reason.trim() &&
      response.reason.length <= 1024 && !/[\x00-\x1f]/.test(response.reason)) {
      return { ...block(attempt, response.reason), receipt: movement };
    }
    if (rounds && !saved && !hasDiagnostic) {
      const receipt = roundReceipt(attempt, handoff, response);
      if (receipt) return { attemptId: attempt.attemptId, binding: attempt.binding, status: 'passed', receipt };
    }
    const diagnostic = attempt.capabilityProtocol && !response.receipt ? ['gate-blocked', 'scope-changed', 'candidate-changed']
        .map((disposition) => bindWorkerDiagnostic(attempt, handoff.fingerprint, response.holdDiagnostic, disposition))
        .find(Boolean) : undefined;
    const reason = diagnostic ? capabilityHold : attempt.capabilityProtocol ? unavailableHold
      : 'Private Plan Critique reported a blocker, not a verified handoff failure.';
    const detail = !saved && response.receipt === undefined && (!hasDiagnostic || diagnostic)
      ? bindReportedHold(attempt, handoff.fingerprint, response.reason, diagnostic, response.currentBlocker) : undefined;
    return { ...block(attempt, reason), ...(diagnostic ? { diagnostic } : {}), ...(detail ? { reportedHold: detail } : {}) };
  }
  if (response.status === 'unknown') return { ...block(attempt, 'The original private critique outcome could not be verified.'), status: 'unknown' };
}

export function verifyPrivateOutcome(journal, attempt, result, { displayOnly = false, legacyDetail } = {}) {
  if (attempt.privateCritiqueProtocol >= privateCritiqueVersion && result.receipt?.disposition === 'handoff-unusable') return;
  const key = attempt.attemptId;
  const handoff = journal.read(`${key}:handoff`);
  const saved = journal.read(`${key}:handoff-result`);
  const { fingerprint, ...payload } = handoff ?? {};
  const runId = key.slice(0, key.lastIndexOf(':')).replace(/:item-[1-9]\d*$/, '');
  const observed = fingerprint && saved?.fingerprint === fingerprint ? normalize(attempt, handoff, saved.response, true) : undefined;
  const { reportedHold: _stored, ...storedControl } = result;
  assert(fingerprint && fingerprint === digest(payload) && handoff.version === 1 &&
    handoff.runId === runId && handoff.binding === attempt.binding &&
    handoff.attemptId === key && handoff.label === `${key}:execute` && handoff.mode === 'execute' &&
    same(handoff.start, checkedEntry(journal, `${key}:intent`, attempt.binding)) &&
    handoff.planFingerprint === attempt.inputs['draft-plan'].fingerprint && handoff.baseSha === attempt.scope.baseSha &&
    saved?.fingerprint === fingerprint &&
    (result.status === 'passed' || baseObservation(attempt, result.receipt) ||
      result.diagnostic || saved.agentId && saved.toolCallId ||
      displayOnly && result.status === 'blocked' && result.receipt === undefined) &&
    same(observed, storedControl), 'The native private critique result does not match its controller-verified handoff.');
  if (displayOnly) {
    return readReportedHold(journal, attempt, { ...storedControl, handoffFingerprint: fingerprint }, fingerprint) ??
      (legacyDetail && same(saved.reportedHold, legacyDetail)
        ? verifyReportedHold(attempt, legacyDetail, result.diagnostic, fingerprint) : undefined);
  }
  if (result.status === 'blocked' && result.receipt?.disposition === 'handoff-unusable' &&
    (saved.eventHistoryVersion !== fullEventHistoryVersion || !hasEventId(saved.preReviewEventId))) return;
  return { attemptId: key, binding: attempt.binding, handoffFingerprint: fingerprint,
    planFingerprint: handoff.planFingerprint };
}

const foreignReviewerEvent = Symbol('foreign reviewer event');
export async function exactAgentEvents(session, agentId, { classifyForeign = false, observe } = {}) {
  const read = (query) => session.rpc.eventLog.read(query);
  const events = [];
  const cursors = new Set();
  let cursor;
  for (let page = 0; page < 10; page++) {
    const next = await read({ agentIds: [agentId], includeEphemeral: true, max: 100,
      ...(cursor ? { cursor } : {}) });
    if (classifyForeign && Array.isArray(next?.events) && next.events.some((event) => event &&
      hasEventId(event.agentId) && event.agentId !== agentId)) throw foreignReviewerEvent;
    assert(next.cursorStatus === 'ok' && typeof next.hasMore === 'boolean' && Array.isArray(next.events) &&
      next.events.every((event) => event.agentId === agentId && !event.checkpoint));
    if (classifyForeign) assert(next.events.length <= 100);
    if (observe) next.events.forEach(observe);
    events.push(...next.events);
    if (!next.hasMore) return events;
    assert(next.cursor && next.cursor !== cursor);
    if (classifyForeign) {
      assert(hasEventId(next.cursor) && next.events.length > 0 && !cursors.has(next.cursor));
      cursors.add(next.cursor);
    }
    cursor = next.cursor;
  }
  throw new Error('The exact reviewer evidence exceeded the bounded native read.');
}

export function reviewerActivity(events, agentId) {
  assert(events.every(({ id }) => hasEventId(id)) && new Set(events.map(({ id }) => id)).size === events.length);
  const activity = events.filter(({ type }) =>
    !['assistant.usage', 'assistant.reasoning_delta', 'assistant.streaming_delta'].includes(type));
  if (activity[0]?.type === 'subagent.started') assert(activity.shift().data?.toolCallId === agentId);
  if (activity.at(-1)?.type === 'subagent.completed') assert(activity.pop().data?.toolCallId === agentId);
  const transcript = [];
  let streamed;
  for (const event of activity) {
    if (event.type === 'assistant.message_start' || event.type === 'assistant.message_delta') {
      const { messageId, deltaContent } = event.data ?? {};
      assert(hasEventId(messageId));
      if (event.type === 'assistant.message_start') assert(!streamed);
      streamed ??= { messageId, content: '' };
      assert(streamed.messageId === messageId);
      if (event.type === 'assistant.message_delta') {
        assert(typeof deltaContent === 'string');
        streamed.content += deltaContent;
      }
      continue;
    }
    if (streamed) {
      // Stream copies are not separate output only if the next message accounts for them.
      assert(event.type === 'assistant.message' && event.data?.content === streamed.content);
      streamed = undefined;
    }
    transcript.push(event);
  }
  assert(!streamed);
  return transcript;
}

export async function verifyLegacyPrivateFailure(session, journal, native, hold) {
  return verifySettledStartFailure(session, journal, native, hold, 'review');
}

export async function verifyImplementStartFailure(session, journal, native, hold) {
  return verifySettledStartFailure(session, journal, native, hold, 'implement');
}

export async function inspectFinishingImplementStartFailure(session, journal, native, hold) {
  return verifySettledStartFailure(session, journal, native, hold, 'implement', true);
}

function withoutProviderMetadata(event) {
  const tools = event.data?.serverTools;
  if (event.type !== 'assistant.message' || tools?.provider !== 'openai-responses' ||
    Object.keys(tools).length !== 1) return event;
  return omitServerTools(event);
}

function omitServerTools(event) {
  const { serverTools, ...data } = event.data;
  return { ...event, data };
}

async function verifySettledStartFailure(session, journal, native, hold, skill, finishing = false) {
  const { attempt } = hold;
  if (usesPhaseStart(attempt)) assert(skill === 'implement' && hold.reason === workerStartFailure);
  const label = `${attempt.attemptId}:execute`;
  const { detail, agent } = await settledCritic(session.workflow, native.runId, label, { completedRun: true, finishing });
  assert(detail.agents.every((other) => other === agent || other.runId === native.runId &&
    Number.isSafeInteger(other.completedAt) && other.completedAt <= agent.startedAt));
  const activity = reviewerActivity(await exactAgentEvents(session, agent.agentId), agent.agentId);
  const events = skill === 'implement' && usesPhaseStart(attempt) ? activity.map(withoutProviderMetadata) : activity;
  const final = events.pop();
  assert(final?.type === 'assistant.message' && typeof final.data?.content === 'string' &&
    noTools(final.data.toolRequests) && noTools(final.data.serverTools));
  const reply = JSON.parse(final.data.content);
  assert(reply?.attemptId === attempt.attemptId && reply.binding === attempt.binding &&
    reply.status === 'blocked' && reply.reason === hold.reason);
  checkedEntry(journal, `${attempt.attemptId}:intent`, attempt.binding);
  if (usesPhaseStart(attempt)) {
    const packet = journal.read(phaseStartKey(attempt.attemptId, 'execute'));
    const checks = events.filter(({ type, data }) => !(type === 'assistant.message' &&
      data?.content === '' && noTools(data.toolRequests) && noTools(data.serverTools)));
    const beforeProbes = checks.slice(0, -6);
    const probes = skill === 'implement' && packet && onlyOwnerSkillLoad(beforeProbes, skill)
      ? verifiedImplementHashProbes(checks.slice(-6), attempt, packet) : undefined;
    assert((onlyOwnerSkillLoad(events, skill) || probes) &&
      reply.disposition === 'start-unusable' && reply.phaseStartFingerprint === packet.fingerprint &&
      reply.phaseStartFingerprint === hold.stored.phaseStartFingerprint && Object.keys(reply).length === 6);
    return { agentId: agent.agentId, toolCallId: agent.toolCallId, startEventId: final.id, startedAt: detail.startedAt,
      ...probes };
  }
  assert(Object.keys(reply).length === 4);
  assert(events.length >= 3);
  const [message, start, failed] = events.slice(-3);
  const earlier = events.slice(0, -3);
  const path = journal.pathFor(`${attempt.attemptId}:intent`);
  const readsEntry = (args) => args?.path === path && Object.keys(args).length === 1;
  const { content, toolRequests, serverTools } = message.data ?? {};
  assert(onlyOwnerSkillLoad(earlier, skill) && message.type === 'assistant.message' && content === '' &&
    noTools(serverTools) && Array.isArray(toolRequests) && toolRequests.length === 1,
  'No exact native start-entry read before evaluation.');
  const [request] = toolRequests;
  assert(request?.name === 'view' && request.type === 'function' && readsEntry(request.arguments) &&
    hasEventId(request.toolCallId) && request.toolCallId !== earlier[1]?.data?.toolCallId &&
    start.type === 'tool.execution_start' && start.data?.toolCallId === request.toolCallId &&
    start.data.toolName === 'view' && start.data.readOnly === true && !start.data.mcpServerName &&
    readsEntry(start.data.arguments), 'No exact native start-entry read before evaluation.');
  assert(failed.type === 'tool.execution_complete' &&
    failed.data.toolCallId === start.data.toolCallId && failed.data.success === false &&
    failed.data.error?.code === 'ENOENT' && !failed.data.error.remediation,
  'The start-entry read did not record a narrow non-permission failure.');
  return { agentId: agent.agentId, toolCallId: agent.toolCallId, readEventId: failed.id, startedAt: detail.startedAt };
}

export async function verifySettledBaseMovement(session, journal, native, observed, typed) {
  const { attempt } = observed;
  const { scope } = attempt;
  const label = `${attempt.attemptId}:execute`;
  const { detail, agent } = await settledCritic(session.workflow, native.runId, label, { completedRun: true });
  const checkedReply = (step, reply) => {
    const subject = step.attempt;
    if (!usesPhaseStart(subject)) return reply;
    const packet = journal.read(phaseStartKey(subject.attemptId, 'execute'));
    assert(packet && packet.fingerprint === step.stored?.phaseStartFingerprint);
    return checkPhaseReply(subject, packet, reply);
  };
  let verifiedBy;
  if (typed) {
    const verification = typed.attempt;
    const { agent: verifier } = await settledCritic(session.workflow, native.runId,
      `${verification.attemptId}:execute`, { completedRun: true });
    assert(verifier.startedAt >= agent.completedAt);
    checkedEntry(journal, `${verification.attemptId}:intent`, verification.binding);
    const reply = reviewerActivity(await exactAgentEvents(session, verifier.agentId), verifier.agentId).at(-1);
    assert(reply?.type === 'assistant.message' && typeof reply.data?.content === 'string' &&
      noTools(reply.data.toolRequests) && noTools(reply.data.serverTools));
    const response = checkedReply(typed, JSON.parse(reply.data.content));
    assert(response?.attemptId === verification.attemptId && response.binding === verification.binding &&
      response.status === 'blocked' && response.reason === typed.reason,
    'The settled verification worker did not corroborate this recoverable hold.');
    verifiedBy = { agentId: verifier.agentId, toolCallId: verifier.toolCallId, replyEventId: reply.id };
  }
  assert(detail.agents.every((other) => other === agent || other.runId === native.runId &&
    Number.isSafeInteger(other.completedAt) && (other.completedAt <= agent.startedAt || other.agentId === verifiedBy?.agentId)),
  'The native frontier has later or unexplained workers.');
  const events = reviewerActivity(await exactAgentEvents(session, agent.agentId), agent.agentId);
  const final = events.pop();
  assert(final?.type === 'assistant.message' && typeof final.data?.content === 'string' &&
    noTools(final.data.toolRequests) && noTools(final.data.serverTools));
  const reply = checkedReply(observed, JSON.parse(final.data.content));
  assert(reply?.attemptId === attempt.attemptId && reply.binding === attempt.binding &&
    reply.status === 'blocked', 'The private hold has no matching native terminal reply.');
  checkedEntry(journal, `${attempt.attemptId}:intent`, attempt.binding);
  if (typed) {
    assert(reply.reason === observed.reason && same(baseObservation(attempt, reply.receipt), observed.receipt),
      'The native base observation does not match the journal.');
    return { agentId: agent.agentId, toolCallId: agent.toolCallId, replyEventId: final.id,
      observedSha: observed.receipt.observedSha, startedAt: detail.startedAt, verifiedBy };
  }

  assert(reply.reason === observed.reason && Object.keys(reply).length === 4,
    'The legacy native blocker differs from the journal.');
  const endpoint = `gh api --hostname ${githubHost(scope.host)} repos/${scope.repository}`;
  const commands = new Set([
    [`${endpoint}/branches/${scope.base}`, '.commit.sha'],
    [`${endpoint}/git/ref/heads/${scope.base}`, '.object.sha'],
  ].flatMap(([ref, filter]) => [ref, `${ref} --jq ${filter}`, `${ref} --jq '${filter}'`]));
  const observations = [];
  const requested = new Map(), active = new Map(), completed = new Set();
  let verifiedStart = false;
  const path = journal.pathFor(`${attempt.attemptId}:intent`);
  const skill = attempt.phase === 'draft-plan' ? 'plan-issue' : 'review';
  for (const event of events) {
    const { type, data } = event;
    if (type === 'tool.execution_start') {
      const request = requested.get(data?.toolCallId);
      assert(request && request.name === data.toolName && same(request.arguments, data.arguments) && !data.mcpServerName &&
        (data.readOnly === true || data.toolName === 'skill' && data.arguments?.skill === skill),
      'Legacy tool activity was not verified read-only.');
      requested.delete(data.toolCallId);
      active.set(data.toolCallId, data);
    } else if (type === 'tool.execution_complete') {
      const start = active.get(data?.toolCallId);
      assert(start && data.success === true && !data.error, 'Legacy read failed or was not paired.');
      active.delete(data.toolCallId);
      completed.add(data.toolCallId);
      if (start.toolName === 'view' && start.arguments?.path === path) verifiedStart = true;
      if (start.toolName !== 'powershell' || !commands.has(start.arguments?.command?.trim())) continue;
      const output = data.result?.content ?? data.result;
      assert(typeof output === 'string' && output.length <= 64 * 1024 && verifiedStart);
      const trimmed = output.trim();
      const parsed = /^[a-f0-9]{40}$/.test(trimmed) ? undefined : JSON.parse(trimmed);
      const observedSha = parsed ? parsed.commit?.sha ?? parsed.object?.sha : trimmed;
      assert(typeof observedSha === 'string' && /^[a-f0-9]{40}$/.test(observedSha));
      observations.push({ readEventId: event.id, observedSha });
    } else if (type === 'assistant.message') {
      assert(data.content === '' && noTools(data.serverTools) && Array.isArray(data.toolRequests) && data.toolRequests.length,
        'Legacy activity includes an unexplained reply.');
      for (const request of data.toolRequests) {
        const key = request.toolCallId;
        assert(request.type === 'function' && hasEventId(key) && !requested.has(key) && !active.has(key) && !completed.has(key));
        requested.set(key, request);
      }
    } else {
      assert(type === 'skill.invoked' && data?.name === skill, 'Legacy activity is not fully verified.');
    }
  }
  assert(requested.size === 0 && active.size === 0 && verifiedStart && observations.length > 0 &&
    observations.every(({ observedSha }) => observedSha === observations[0].observedSha) &&
    observations[0].observedSha !== scope.baseSha, 'No exact independent native read corroborates legacy base drift.');
  return { agentId: agent.agentId, toolCallId: agent.toolCallId, replyEventId: final.id,
    ...observations.at(-1), startedAt: detail.startedAt };
}
