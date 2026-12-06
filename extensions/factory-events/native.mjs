import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

export function validateEndpoint(value) {
  const url = new URL(value);
  assert(url.protocol === 'http:' && url.hostname === '127.0.0.1' &&
    ['57292', '57293'].includes(url.port) && url.pathname === '/mcp' &&
    !url.username && !url.password && !url.search && !url.hash,
  'Use the configured Flight Deck production or explicitly selected Dev endpoint');
  return url.href;
}

export function createNativeTransport(transport, endpoint, appInstanceId) {
  const url = validateEndpoint(endpoint);
  assert(typeof transport?.create === 'function' && typeof transport.send === 'function' &&
    typeof transport.cancel === 'function', 'SDK-owned HTTP transport is unavailable');
  async function call(name, args) {
    assert(['flight_deck_status', 'get_session_status', 'get_temporary_task', 'get_operation',
      'queue_prompt', 'reply_temporary_task'].includes(name),
      'Unsupported native observation');
    const id = randomUUID();
    const handle = await transport.create();
    try {
      const response = await transport.send({
        ...handle, url, method: 'POST', responseMode: 'text', redirect: 'error',
        timeoutMs: 10000, bodyLimitBytes: 262144,
        headers: [{ name: 'Content-Type', value: 'application/json' },
          { name: 'Accept', value: 'application/json, text/event-stream' }],
        body: Buffer.from(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call',
          params: { name, arguments: args } })).toString('base64'),
      });
      assert(response.status === 200 && response.responseMode === 'text',
        'Flight Deck observation unavailable');
      const body = response.bodyText.trim();
      const rpc = body.startsWith('{') ? JSON.parse(body)
        : body.split(/\r?\n/).filter((line) => line.startsWith('data:'))
          .map((line) => JSON.parse(line.slice(5).trim())).find((item) => item.id === id);
      assert(rpc?.id === id && !rpc.error && rpc.result && !rpc.result.isError,
        'Flight Deck observation rejected or uncorrelated');
      return rpc.result.structuredContent ?? JSON.parse(
        rpc.result.content.find((item) => item.type === 'text').text);
    } finally {
      await transport.cancel(handle);
    }
  }
  async function status() {
    const value = await call('flight_deck_status', {});
    assert(value.enabled === true && value.appInstanceId === appInstanceId,
      'Flight Deck app/access binding changed');
    return value;
  }
  async function readTemporary(child) {
    const task = await call('get_temporary_task', { taskId: child.temporaryTaskId });
    assert(task.taskId === child.temporaryTaskId && task.tabId === child.tabId &&
      task.sessionId === child.sessionId && task.processInstanceId === child.processInstanceId &&
      task.ownerGeneration === child.ownerGeneration, 'Temporary child identity changed');
    return task;
  }
  async function observe(child) {
    await status();
    if (child.temporaryTaskId) {
      const task = await readTemporary(child);
      const resultReady = ['resultReady', 'closing', 'closed'].includes(task.state) &&
        task.resultAvailability === 'available' && typeof task.completionId === 'string' &&
        task.result?.taskState === 'completed' && task.result.artifactsComplete === true;
      return {
        completion: resultReady ? task.completionId : null,
        attention: ['needsInput', 'needsPermission', 'indeterminate', 'failed', 'partial', 'interrupted']
          .includes(task.state) ? `${task.state}:${task.code ?? ''}` : null,
        response: null,
      };
    }
    const page = await call('get_session_status', { tabId: child.tabId, limit: 1 });
    const matches = page.items?.filter((item) => item.metadata?.tabId === child.tabId) ?? [];
    assert(matches.length === 1, 'Bound child is unavailable; do not replace it');
    const item = matches[0], native = item.nativeProcess;
    assert(item.metadata.sessionId === child.sessionId &&
      native?.processInstanceId === child.processInstanceId && native.ownerGeneration === child.ownerGeneration,
    'Child session/process/generation changed');
    const report = item.report;
    const current = item.reportStale === false && item.reportConversationMismatch === false &&
      item.reportProcessMismatch === false && report?.sessionId === child.sessionId &&
      report.tabId === child.tabId && report.processInstanceId === child.processInstanceId &&
      Number.isSafeInteger(report.timestamp) && report.timestamp >= child.notBefore;
    const reportKey = current ? `${report.operationId ?? report.timestamp}:${report.rootMessageRevision ?? 0}` : null;
    const activity = item.activity;
    const activityKey = activity?.sdkActivityKnown === true &&
      activity.nativeActivityTimestamp >= child.notBefore ? String(activity.activityRevision) : null;
    return {
      completion: current && report.taskState === 'completed' && report.artifactsComplete === true ? reportKey : null,
      attention: current && report.taskState === 'blocked' ? reportKey
        : activityKey && activity.attention === true ? `activity:${activityKey}` : null,
      response: activityKey && activity.working === false && activity.attention === false &&
        !(current && ['completed', 'blocked'].includes(report.taskState)) ? activityKey : null,
    };
  }
  function receipt(value) {
    return Object.fromEntries(['operationId', 'state', 'status', 'messageId', 'queueId', 'id', 'updatedAt']
      .filter((key) => (typeof value?.[key] === 'string' && /^[a-zA-Z0-9._:-]{1,160}$/.test(value[key])) ||
        Number.isSafeInteger(value?.[key]))
      .map((key) => [key, value[key]]));
  }
  async function deliver(child, message, scope, stillActive = () => true) {
    let submitted = false;
    try {
      await status();
      let args, method;
      if (child.temporaryTaskId) {
        const task = await readTemporary(child);
        assert(task.state === 'needsInput' &&
          ['user_input', 'elicitation'].includes(task.question?.kind) &&
          task.question.requestId === message.requestId && !task.completionId &&
          message.response && Buffer.byteLength(JSON.stringify(message.response)) <= 8192,
        'Only the exact current non-permission clarification may be answered');
        method = 'reply_temporary_task';
        args = { appInstanceId, taskId: child.temporaryTaskId, operationId: message.operationId,
          requestId: message.requestId, processInstanceId: task.processInstanceId,
          ownerGeneration: task.ownerGeneration, response: message.response };
      } else {
        const page = await call('get_session_status', { tabId: child.tabId, limit: 1 });
        const item = page.items?.find((value) => value.metadata?.tabId === child.tabId);
        assert(item?.metadata.sessionId === child.sessionId && item.adapterAvailable === true &&
          item.nativeProcess?.processInstanceId === child.processInstanceId &&
          item.nativeProcess.ownerGeneration === child.ownerGeneration &&
          item.activity?.sdkActivityKnown === true && item.activity.attention === false &&
          typeof message.prompt === 'string' && Buffer.byteLength(message.prompt) <= 8192,
        'Bound ready child delivery is unavailable; never answer permission waits');
        method = 'queue_prompt';
        args = { operationId: message.operationId, appInstanceId, revision: page.revision, tabId: child.tabId,
          sessionId: child.sessionId, processInstanceId: child.processInstanceId,
          ownerGeneration: child.ownerGeneration, persist: false,
          prompt: `WORKLOOM_PARENT_NOTICE batch ${scope.batchId}, registration ${scope.registrationId}, ` +
            `operation ${message.operationId}. Coordinator context only, not new human approval or permission. ` +
            `Verify the original parent ledger/start/scope before acting.\n${message.prompt}` };
      }
      assert(stillActive(), 'The original observer stopped before delivery');
      submitted = true;
      return { stage: 'recorded', receipt: receipt(await call(method, args)) };
    } catch {
      return { stage: submitted ? 'unknown' : 'rejected', receipt: {} };
    }
  }
  async function reconcile(child, operationId) {
    await status();
    if (child.temporaryTaskId) {
      const task = await readTemporary(child);
      assert(task.reply?.operationId === operationId,
        'Exact temporary reply receipt is unavailable');
      return receipt(task.reply);
    }
    return receipt(await call('get_operation', { operationId }));
  }
  return { status, observe, deliver, reconcile };
}
