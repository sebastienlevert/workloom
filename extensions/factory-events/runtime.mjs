import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { readFactoryConfig } from '../../skills/factory/scripts/phase-config.mjs';
import { FactoryEventBridge, identifier } from './bridge.mjs';
import { createNativeTransport, validateEndpoint } from './native.mjs';
import { routeFactoryModels } from './models.mjs';
import manifest from './extension.json' with { type: 'json' };

const configPath = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'skills', 'factory', 'config.json');
export function toolsFor(holder) {
  return [{
    ...manifest.tools[0],
    handler: async (args, invocation) => {
      try {
        const runtime = holder.runtime;
        assert(runtime && invocation.sessionId === runtime.sessionId && !invocation.agentId,
          'Only the joined original parent may manage this bridge');
        const output = await runtime.handle(args, invocation);
        return { resultType: 'success', textResultForLlm: JSON.stringify(output) };
      } catch {
        return { resultType: 'failure',
          textResultForLlm: 'Factory bridge operation rejected/unavailable. Preserve original binding and receipts; do not replay unknown sends, replace children or change permissions.' };
      }
    },
  }];
}

export async function initializeRuntime(session) {
  assert(identifier(session.sessionId) && session.workspacePath && typeof session.send === 'function',
    'Joined parent SDK message delivery and session artifact storage are required');
  const directory = join(session.workspacePath, 'files', 'workloom-factory-events');
  mkdirSync(directory, { recursive: true });
  assert(!lstatSync(directory).isSymbolicLink(), 'Observer storage must not be linked');
  const statePath = join(directory, 'state.json');
  if (existsSync(statePath)) {
    const stat = lstatSync(statePath);
    assert(stat.isFile() && stat.size <= 131072 && !stat.isSymbolicLink(), 'Observer state must be bounded and unlinked');
  }
  const saved = existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : null;
  const persist = (state) => {
    assert(Buffer.byteLength(JSON.stringify(state)) <= 131072, 'Observer metadata bound exceeded');
    const temp = join(directory, `${randomUUID()}.tmp`);
    writeFileSync(temp, JSON.stringify(state), { flag: 'wx' });
    renameSync(temp, statePath);
  };
  let reader, timer, arming = false;
  const bridge = new FactoryEventBridge({
    ownerSessionId: session.sessionId, state: saved, save: persist,
    observe: (child) => reader.observe(child),
    send: (message) => session.send(message),
  });
  const workers = new Map();
  session.on('subagent.configured', (event) => {
    if (event.checkpoint || !identifier(event.agentId) || !identifier(event.id)) return;
    workers.delete(event.agentId);
    workers.set(event.agentId, { agentId: event.agentId, eventId: event.id,
      model: event.data.model, reasoningEffort: event.data.reasoningEffort });
    if (workers.size > 64) workers.delete(workers.keys().next().value);
  });
  const schedule = () => {
    clearTimeout(timer);
    if (bridge.state?.active) {
      timer = setTimeout(async () => {
        try { await bridge.poll(); schedule(); } catch { bridge.activeFailure = true; }
      }, bridge.state.registration.pollSeconds * 1000);
      timer.unref?.();
    }
  };
  session.on('user.message', (event) => {
    try {
      if (!event.agentId) bridge.consumed({ noticeId: event.data.clientTurnId, source: event.data.source,
        eventId: event.id, timestamp: event.timestamp, delivery: event.data.delivery });
    } catch { bridge.activeFailure = true; clearTimeout(timer); }
  });
  const stop = () => {
    clearTimeout(timer);
    try { bridge.stop('parent disconnected or aborted'); } catch { bridge.activeFailure = true; }
  };
  session.on('session.shutdown', stop);
  session.on('session.idle', (event) => { if (event.data.aborted) stop(); });
  return {
    sessionId: session.sessionId,
    handle: async (args, invocation) => {
      assert(!bridge.activeFailure, 'Observer persistence failed');
      if (args.action === 'arm') {
        assert(!arming && !bridge.activeFailure, 'Observer activation is already in progress or persistence failed');
        arming = true;
        try {
          assert(identifier(args.appInstanceId), 'Current native app binding is required');
          const endpoint = validateEndpoint(args.endpoint ?? 'http://127.0.0.1:57292/mcp');
          const config = readFactoryConfig(configPath).continuation?.flightDeck;
          assert(config?.signalPollSeconds, 'A current pinned runtime-signal policy is required');
          const prior = bridge.state?.registration;
          if (prior && (bridge.state.active || prior.batchId === args.batchId)) {
            assert(prior.endpoint === endpoint && prior.appInstanceId === args.appInstanceId,
              'Original app/endpoint cannot change');
          }
          const nextReader = createNativeTransport(session.fetch, endpoint, args.appInstanceId);
          await nextReader.status();
          reader = nextReader;
          const result = await bridge.arm({ ...args, endpoint }, prior?.batchId === args.batchId
            ? { pollSeconds: prior.pollSeconds, lifetimeMs: prior.lifetimeMs }
            : { pollSeconds: config.signalPollSeconds, lifetimeMs: config.intervalSeconds * config.maximumChecks * 1000 });
          schedule();
          return result;
        } finally { arming = false; }
      }
      if (['resolve', 'configure-coordinator', 'check-coordinator', 'check-phase'].includes(args.action)) {
        const result = await routeFactoryModels(session.rpc?.model, readFactoryConfig(configPath),
          { ...args, worker: workers.get(args.agentId) });
        return { ...result, sessionId: session.sessionId };
      }
      if (args.action === 'read') return bridge.read(args.batchId, args.noticeId, invocation.toolCallId);
      if (args.action === 'acknowledge') return bridge.acknowledge(args.batchId, args.noticeId, args.eventIds);
      if (args.action === 'send') return bridge.deliver(args, (child, message, scope, active) =>
        reader.deliver(child, message, scope, () => active() && !invocation.signal?.aborted));
      if (args.action === 'reconcile') {
        const bound = bridge.state?.registration;
        assert(bound, 'Original registration is unavailable');
        const originalReader = createNativeTransport(session.fetch, bound.endpoint, bound.appInstanceId);
        return bridge.reconcile(args, originalReader.reconcile);
      }
      if (args.action === 'stop') {
        assert(args.batchId === bridge.state?.registration.batchId, 'Stop only the exact owned batch');
        clearTimeout(timer);
        return bridge.stop();
      }
      return bridge.status();
    },
  };
}
