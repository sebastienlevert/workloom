import { randomUUID } from 'node:crypto';

const id = (value) => typeof value === 'string' && /^[a-z\d][\w.-]{0,159}$/i.test(value);
const original = (event) => !event.agentId && !event.checkpoint && !event.occurredAt;
const onlyStop = (value) => value && Object.keys(value).length === 1 && value.decision === 'stop';
const schema = { type: 'object', additionalProperties: false, required: ['decision'], properties: {
  decision: { type: 'string', title: 'What should Factory do?', oneOf: [
    { const: 'stop', title: 'Stop the listed selections and retire any listed native tracking' },
    { const: 'hold', title: 'Keep everything unchanged' },
  ] },
} };

function sameChoices(value) {
  return value?.type === 'object' && value.required?.length === 1 && value.required[0] === 'decision' &&
    Object.keys(value.properties ?? {}).length === 1 && value.properties?.decision?.type === 'string' &&
    JSON.stringify(value.properties?.decision?.oneOf?.map(({ const: choice }) => choice)) === '["stop","hold"]';
}

function resetMessage({ preview, fingerprint, preserve }, nonce) {
  const ref = ({ host, repository, issue }) => `${host}/${repository}#${issue}`;
  const tail = preview.selection.tail.map((entry) => `${ref(entry)} (run ${entry.runId}, ordinal ${entry.ordinal})`);
  const already = preview.selection.blockers.map((entry) => `${ref(entry)} (head ${entry.headSha}, base ${entry.baseSha})`);
  const jobs = preview.native.jobs.map((entry) => `${ref(entry)} (${entry.runId ?? 'unacknowledged start'})`);
  const batches = preview.native.batches.map(({ batchId, pending }) => `${batchId} (pending: ${pending.join(', ') || 'none'})`);
  const effects = preview.native.effects.map(({ issue, state, pr }) => `Issue ${issue}: ${state}${pr ? `; PR ${pr}` : ''}`);
  return `Factory reset ${fingerprint}\nConfirmation: ${nonce}\n` +
    `Unadmitted selections to stop: ${tail.join('; ') || 'none'}\n` +
    `Admitted blockers preserved: ${already.join('; ') || 'none'}\n` +
    `Native jobs to retire: ${jobs.join('; ') || 'none'}\n` +
    `Native batches to retire: ${batches.join('; ') || 'none'}\n` +
    `Native effects: ${effects.join('; ') || 'none'}\nPreserve: ${preserve}.`;
}

export function createResetFormHost(session) {
  const sessionId = session?.sessionId;
  let recorded, prompting = false;
  return {
    async requestHuman(input) {
      if (prompting || recorded || !id(sessionId) || input.sessionId !== sessionId || input.operation !== 'factory-reset' ||
          session.capabilities?.ui?.elicitation !== true || typeof session.ui?.elicitation !== 'function' ||
          typeof session.on !== 'function') return;
      prompting = true;
      const requested = [], answered = [], listeners = [];
      try {
        if (await session.rpc?.mode?.get?.() !== 'interactive') return;
        const message = resetMessage(input, randomUUID());
        listeners.push(session.on('elicitation.requested', (event) => {
          if (requested.length < 2 && original(event) && event.data?.message === message &&
              (event.data.mode === undefined || event.data.mode === 'form') &&
              id(event.data.requestId) && sameChoices(event.data.requestedSchema)) {
            requested.push({ requestId: event.data.requestId, toolCallId: event.data.toolCallId });
          }
        }));
        listeners.push(session.on('human_response.recorded', (event) => {
          const response = event.data?.response;
          if (answered.length < 2 && original(event) && !event.ephemeral &&
              response?.responseKind === 'ask_user' && response.message === message) {
            answered.push({ requestId: event.data.requestId, toolCallId: event.data.toolCallId, resultId: event.id,
              human: event.data.actor === 'human_response' && event.data.predicted !== true,
              stop: response.action === undefined && sameChoices(response.requestedSchema) && onlyStop(response.content) });
          }
        }));
        if (listeners.some((remove) => typeof remove !== 'function')) return;
        const answer = await session.ui.elicitation({ message, requestedSchema: schema });
        if (answer?.action !== 'accept' || !onlyStop(answer.content) ||
            await session.rpc?.mode?.get?.() !== 'interactive' || requested.length !== 1 || answered.length !== 1) return;
        const [request] = requested, [response] = answered;
        if (!response.human || !response.stop || !id(response.resultId) || response.requestId !== request.requestId ||
            (request.toolCallId && response.toolCallId && request.toolCallId !== response.toolCallId)) return;
        const { operation, fingerprint } = input;
        recorded = { requestId: request.requestId, resultId: response.resultId, sessionId, operation, fingerprint,
          origin: 'human', selection: 'stop' };
        return { requestId: request.requestId, sessionId, fingerprint };
      } finally {
        try { for (const remove of listeners) if (typeof remove === 'function') remove(); }
        finally { prompting = false; }
      }
    },
    readHumanResult({ sessionId, requestId, fingerprint }) {
      if (!recorded || recorded.sessionId !== sessionId || recorded.requestId !== requestId || recorded.fingerprint !== fingerprint) return;
      const result = recorded;
      recorded = undefined;
      return result;
    },
  };
}
