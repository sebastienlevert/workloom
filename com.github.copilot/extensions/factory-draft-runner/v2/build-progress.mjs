import { boundedReportRead } from '../reporting-budget.mjs';
import { activeStatus } from './recovery.mjs';

const intervalMs = 5 * 60_000;
const id = (value) => typeof value === 'string' && value.length > 0;
const toolKinds = new Map([
  ['view', 'read'], ['glob', 'read'], ['rg', 'read'],
  ['apply_patch', 'edit'], ['edit', 'edit'], ['create', 'edit'],
  ['powershell', 'command'], ['bash', 'command'],
]);
const steps = {
  read: { done: 'read', current: 'reading files' },
  edit: { done: 'edited', current: 'editing files' },
  command: { done: 'ran commands', current: 'running command' },
};

function optionalRead(read) {
  let pending = false;
  return async (...args) => {
    if (pending) return;
    try {
      return await boundedReportRead(async (signal) => {
        pending = true;
        try { return await read(signal, ...args); }
        finally { pending = false; }
      });
    } catch { /* Unavailable evidence is not a Build failure. */ }
  };
}

async function readActivity(eventLog, agentId, previous, since, now, signal) {
  let { cursor } = previous;
  const pending = new Map(previous.pending);
  const completed = new Set();
  let last = previous.last;
  const cursors = new Set([cursor]);
  for (let page = 0; page < 10; page++) {
    const next = await eventLog.read({ agentIds: [agentId], includeEphemeral: true, max: 100,
      ...(cursor && { cursor }) });
    if (signal.aborted || next?.cursorStatus !== 'ok' || typeof next.hasMore !== 'boolean' ||
        !Array.isArray(next.events) || next.events.length > 100 ||
        next.events.some((event) => event?.agentId !== agentId || event.checkpoint)) return;
    if (next.hasMore && (!id(next.cursor) || cursors.has(next.cursor) || !next.events.length)) return;
    if (next.events.length && id(next.cursor) && next.cursor !== cursor) {
      if (cursors.has(next.cursor)) return;
      cursor = next.cursor;
      cursors.add(cursor);
    }
    for (const { type, data, timestamp } of next.events) {
      const { toolCallId, toolName, mcpServerName, success, error } = data ?? {};
      if (!id(toolCallId)) continue;
      if (type === 'tool.execution_start') {
        const kind = !mcpServerName && toolKinds.get(toolName);
        if (kind && pending.size < 64) pending.set(toolCallId, kind);
      } else if (type === 'tool.execution_complete') {
        const kind = pending.get(toolCallId);
        pending.delete(toolCallId);
        if (!kind || success !== true || error) continue;
        const at = typeof timestamp === 'string' ? Date.parse(timestamp) : timestamp;
        if (!Number.isFinite(at) || at <= since || at > now()) continue;
        completed.add(kind);
        last = kind;
      }
    }
    if (!next.hasMore) return { cursor, pending, completed, last };
  }
}

function progressStatus(sample, last) {
  const current = sample && [...sample.pending.values()].at(-1);
  const next = current ? `now ${steps[current].current}` : 'awaiting Builder result';
  if (sample?.completed.size) {
    const done = [...sample.completed].map((kind) => steps[kind].done).join(', ');
    return `${done[0].toUpperCase()}${done.slice(1)}; ${current ? next : 'awaiting result'}`;
  }
  if (current) return `No new action verified; ${next}`;
  if (last) return `No new action verified; last: ${last}; waiting`;
  return `No new action verified; ${next}`;
}

// This observer belongs to the live dispatch, not to a durable write claim or a status/resume call.
export function observeBuildProgress({ ctx, label, startedAt, now, resetFenced, report, observeUsage,
  timers = { set: setTimeout, clear: clearTimeout } }) {
  const { session, runId, signal } = ctx;
  let timer, stopped = false;
  let worker, attempt;
  let start = startedAt;
  let since = start;
  let lastInterval = 0;
  let evidence = { pending: new Map() };
  const readDetail = optionalRead(() => session?.workflow?.getRunDetail?.(runId));
  const readEvents = optionalRead((budget, agentId) => {
    const eventLog = session?.rpc?.eventLog;
    if (typeof eventLog?.read === 'function') return readActivity(eventLog, agentId, evidence, since, now, budget);
  });

  function stop() {
    if (stopped) return;
    stopped = true;
    try { timers.clear(timer); } catch { /* Only local observation is affected. */ }
    signal?.removeEventListener?.('abort', stop);
  }

  function ownsDispatch() {
    if (stopped || signal?.aborted || resetFenced()) {
      stop();
      return false;
    }
    return true;
  }

  function currentWorker(detail) {
    if (id(detail?.runId) && detail.runId !== runId) return stop();
    if (detail?.runId !== runId) return;
    const phase = detail.currentPhase ?? detail.phases?.findLast?.((phase) => ['active', 'running'].includes(phase?.status));
    if ((id(detail.status) && !activeStatus(detail.status)) || (id(phase?.title) && phase.title !== 'Build') ||
        (attempt !== undefined && detail.attempt !== undefined && detail.attempt !== attempt)) return stop();
    if (Number.isSafeInteger(detail.attempt)) attempt ??= detail.attempt;
    if (!activeStatus(detail.status) || !Array.isArray(detail.agents)) return;
    const matches = detail.agents.filter((agent) => agent?.runId === runId && agent.label === label &&
      Number.isSafeInteger(agent.startedAt) && agent.startedAt >= startedAt);
    const [active] = matches;
    if (matches.length > 1 || (worker && (!active || active.agentId !== worker.agentId ||
        active.startedAt !== worker.startedAt || active.toolCallId !== worker.toolCallId))) return stop();
    if (!active) return;
    if (active.completedAt >= active.startedAt || ['completed', 'failed', 'cancelled'].includes(active.status)) return stop();
    if (active.status !== 'running' || !id(active.agentId) ||
        detail.agents.filter((agent) => agent?.agentId === active.agentId).length !== 1) return;
    worker ??= { agentId: active.agentId, startedAt: active.startedAt, toolCallId: active.toolCallId };
    if (lastInterval === 0) {
      start = worker.startedAt;
      since = start;
    }
    return active;
  }

  function schedule() {
    if (!ownsDispatch()) return;
    const clock = now();
    const boundary = start + (Math.max(lastInterval, Math.floor((clock - start) / intervalMs)) + 1) * intervalMs;
    timer = timers.set(() => { void tick(boundary); }, boundary - clock);
    timer?.unref?.();
  }

  async function tick(boundary) {
    try {
      if (!ownsDispatch() || now() < boundary || now() >= boundary + intervalMs) return;
      const detail = await readDetail();
      if (!ownsDispatch()) return;
      const active = currentWorker(detail);
      if (active) observeUsage?.(detail);
      if (!ownsDispatch() || now() < start + intervalMs) return;
      let sample;
      if (active) {
        sample = await readEvents(active.agentId);
        if (!ownsDispatch()) return;
        const confirmed = await readDetail();
        if (!ownsDispatch()) return;
        if (!currentWorker(confirmed)) sample = undefined;
        else observeUsage?.(confirmed);
      }
      const clock = now();
      const interval = Math.floor((clock - start) / intervalMs);
      if (!ownsDispatch() || interval <= lastInterval || clock >= boundary + intervalMs) return;
      if (sample) evidence = sample;
      since = clock;
      lastInterval = interval;
      report(progressStatus(sample, evidence.last), clock - start);
    } catch { /* Progress must not change source execution. */ }
    finally {
      try { schedule(); } catch { stop(); }
    }
  }

  try {
    signal?.addEventListener?.('abort', stop, { once: true });
    schedule();
  } catch { stop(); }
  return stop;
}
