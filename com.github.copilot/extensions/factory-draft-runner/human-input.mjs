import { phases } from './runner.mjs';
import { displayHoldReason } from './progress.mjs';
import { githubRoot } from '../../../skills/setup-repo/scripts/github-target.mjs';

const requestKey = (runId, kind) => `${runId}:human-input:${kind}`;

export async function chooseCoordinationAction(session, snapshot, reserve) {
  const choices = snapshot.actions.filter(({ kind }) => ['repair', 'retry-lens'].includes(kind));
  if (!choices.length || session?.capabilities?.ui?.elicitation !== true || !await reserve()) return;
  let answer;
  try {
    answer = await session.ui.elicitation({
      message: `Factory needs a choice for ${snapshot.scope.repository}#${snapshot.scope.issue} ` +
        `(PR #${snapshot.candidate.pr}, head ${snapshot.candidate.head.slice(0, 12)}). ` +
        'The coordinator could not choose. Select a verified action to take first, or leave the run paused. ' +
        'This choice does not grant approval or change delivery requirements.',
      requestedSchema: { type: 'object', required: ['action'], properties: {
        action: { type: 'string', title: 'Next verified action', oneOf: [
          ...choices.map(({ id, kind, title }, index) => ({ const: id, title: kind === 'retry-lens'
            ? `Repeat the ${id.slice('retry-'.length)} review lens`
            : `Repair ${index + 1}: ${title ?? id}` })),
          { const: 'hold', title: 'Leave paused' },
        ] },
      } },
    });
  } catch { return; }
  if (answer?.action === 'accept' && Object.keys(answer.content ?? {}).length === 1 &&
    choices.some(({ id }) => id === answer.content?.action)) return answer.content.action;
}

export function pendingInput(journal, runId) {
  return ['blocked', 'reconcile'].some((kind) => {
    const key = requestKey(runId, kind);
    return journal.read(key) && !journal.read(`${key}:settled`);
  });
}

const isV1InputMarker = (record) => record?.version === 1 && Object.keys(record).length === 1;

export function legacyAcknowledgementSettled(journal, runId) {
  const key = requestKey(runId, 'blocked');
  if (!isV1InputMarker(journal.read(key)) || !isV1InputMarker(journal.read(`${key}:settled`))) return false;
  const reconcile = requestKey(runId, 'reconcile');
  const claim = journal.read(reconcile);
  const settled = journal.read(`${reconcile}:settled`);
  return claim === undefined && settled === undefined || isV1InputMarker(claim) && isV1InputMarker(settled);
}

export function settleLegacyBlockedInput(journal, runId, verifyHold) {
  const key = requestKey(runId, 'blocked');
  if (isV1InputMarker(journal.read(key)) &&
    journal.read(`${key}:settled`) === undefined && verifyHold()) {
    journal.claim(`${key}:settled`, { version: 1 });
  }
}

async function ask(session, message, choices) {
  if (new Set(choices.map(([value]) => value)).size < 2) return { decision: 'hold' };
  if (session?.capabilities?.ui?.elicitation !== true) return { decision: 'unavailable' };
  try {
    const answer = await session.ui.elicitation({
      message,
      requestedSchema: { type: 'object', required: ['decision'], properties: {
        decision: { type: 'string', title: 'What would you like to do?',
          oneOf: choices.map(([value, title]) => ({ const: value, title })) },
        comment: { type: 'string', title: 'Follow-up for this Copilot CLI session (optional)', maxLength: 4000 },
      } },
    });
    const decision = answer.content?.decision;
    if (answer.action !== 'accept') return { decision: 'cancelled' };
    const selected = choices.some(([value]) => value === decision);
    const comment = [answer.content?.comment, selected ? undefined : decision]
      .filter((text) => typeof text === 'string' && text.trim()).map((text) => text.trim()).join('\n');
    return { decision: selected ? decision : 'hold', comment };
  } catch { return { decision: 'unavailable' }; }
}

export async function executionModeHold(session) {
  let mode;
  try { mode = await session.rpc?.mode?.get(); } catch { /* Unknown mode cannot authorize an unattended start. */ }
  if (mode === 'interactive' || mode === 'autopilot') return null;
  return { status: 'blocked', reason: mode === 'plan'
    ? 'Leave Plan mode before starting or resuming Factory.'
    : 'Factory could not verify that the host is in Interactive or Autopilot mode.' };
}

export async function elicitFactoryDecision(session, message, options) {
  if (options.length < 2 || session?.capabilities?.ui?.elicitation !== true ||
      typeof session.ui?.elicitation !== 'function') return { state: 'unavailable' };
  try {
    const answer = await session.ui.elicitation({
      message,
      requestedSchema: { type: 'object', additionalProperties: false, required: ['decision'], properties: {
        decision: { type: 'string', title: 'What would you like to do?', oneOf: options.map(({ id, title }) => ({
          const: id, title,
        })) },
      } },
    });
    if (answer?.action !== 'accept') return { state: 'cancelled' };
    if (Object.keys(answer.content ?? {}).length !== 1 ||
        !options.some(({ id }) => id === answer.content.decision)) return { state: 'invalid' };
    return { state: 'answered', selection: answer.content.decision };
  } catch { return { state: 'unavailable' }; }
}

export async function escalateHold({ session, journal, runId, items, signal }) {
  signal?.throwIfAborted();
  if (!items.length || !items.every((item) => item.status === 'interrupted')) return 'hold';
  const key = requestKey(runId, 'reconcile');
  if (!journal.claim(key, { version: 1 })) return 'hold';
  const details = items.map(({ scope, phase, reason }) => {
    const title = phases.find(({ id }) => id === phase)?.title ?? 'current phase';
    const issue = `${githubRoot(scope)}/issues/${scope.issue}`;
    return `${scope.repository}#${scope.issue} (${issue}) — ${title}: ${displayHoldReason(phase, reason)}`;
  }).join('\n');
  const action = 'Check the existing result read-only now, or leave the run paused. Factory will never repeat a write whose outcome is unknown.';
  const { decision, comment } = await ask(session, `Factory input required\n\n${details}\n\n${action}\n` +
    'An optional comment is queued as a follow-up in this Copilot CLI session; it does not retry the held phase.',
    [['reconcile', 'Check the existing result (read-only)'], ['hold', 'Leave paused']]);
  journal.claim(`${key}:settled`, { version: 1 });
  signal?.throwIfAborted();
  if (comment) {
    let delivery = 'unavailable';
    if (comment.length <= 4000 && typeof session.send === 'function') {
      const issues = items.map(({ scope, phase }) => `${scope.repository}#${scope.issue} (${phase})`).join(', ');
      try {
        const messageId = await session.send({ mode: 'enqueue',
          prompt: `Factory hold follow-up for ${issues}, run ${runId}. Verify the settled state before acting. ` +
            `Do not replay uncertain writes or infer approval from the hold form.\n\nUser comment:\n${comment}` });
        delivery = typeof messageId === 'string' && messageId ? 'queued' : 'unknown';
      } catch { delivery = 'unknown'; }
    }
    try { await session.log(delivery === 'queued'
      ? 'Factory queued your hold comment as a CLI follow-up.'
      : `Factory could not confirm CLI follow-up delivery (${delivery}). It will not resend automatically.`); }
    catch { /* Reporting must not change the hold decision. */ }
  }
  return decision;
}
