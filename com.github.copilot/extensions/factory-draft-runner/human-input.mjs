import { phases } from './runner.mjs';
import { displayHoldReason } from './progress.mjs';
import { githubRoot } from '../../../skills/setup-repo/scripts/github-target.mjs';

const nextStep = {
  triage: 'Resolve missing issue details, ownership, or dependencies on the original issue.',
  plan: 'Verify access to the original issue and settle any open planning decision.',
  critique: 'Resolve the reported design or coverage concern before implementation.',
  'verify-recovered-plan': 'Reconcile the recovered plan and destination; do not start another attempt.',
  implement: 'Resolve the reported permission, checkout, or validation problem. Keep any existing branch or draft.',
  validate: 'Check the repository validator and its terminal receipt for this exact draft before continuing.',
  correct: 'Resolve the reported correction or validation problem on the same draft.',
  revalidate: 'Check the repository validator and its terminal receipt for the corrected head before continuing.',
  review: 'Resolve the named review finding or recover the evidence for the exact candidate.',
  're-review': 'Resolve the named remaining finding; this runner will not repeat a correction automatically.',
  proof: 'Recover proof for this exact head or resolve the reported verification problem.',
  assess: 'Verify the existing draft and reconcile the missing delivery evidence.',
  'merge-check': 'Obtain the required review, policy decision, or passing checks on the current candidate.',
  ship: 'Check the existing PR, required approvals, and queue. Do not submit another merge.',
  'verify-merge': 'Check the existing PR merge commit and linked issue closure on GitHub.',
};
const requestKey = (runId, kind) => `${runId}:human-input:${kind}`;

export async function chooseCoordinationAction(session, snapshot, reserve) {
  if (session?.capabilities?.ui?.elicitation !== true || !await reserve()) return;
  const choices = snapshot.actions.filter(({ kind }) => ['repair', 'retry-lens'].includes(kind));
  let answer;
  try {
    answer = await session.ui.elicitation({
      message: `Factory needs a choice for ${snapshot.scope.repository}#${snapshot.scope.issue} ` +
        `(PR #${snapshot.candidate.pr}, head ${snapshot.candidate.head.slice(0, 12)}). ` +
        'The model route is unavailable. Choose which verified action to take first, or leave the run paused. ' +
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

async function ask(session, message, choices) {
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

export async function escalateHold({ session, journal, runId, items, signal }) {
  signal?.throwIfAborted();
  const interrupted = items.some((item) => item.status === 'interrupted');
  const key = requestKey(runId, interrupted ? 'reconcile' : 'blocked');
  if (!journal.claim(key, { version: 1 })) return 'hold';
  const details = items.map(({ scope, phase, reason, diagnostic }) => {
    const title = phases.find(({ id }) => id === phase)?.title ?? 'current phase';
    const issue = `${githubRoot(scope)}/issues/${scope.issue}`;
    const explanation = !interrupted && diagnostic
      ? `${diagnostic.message} Ref: ${diagnostic.reference.slice(0, 12)}.` : displayHoldReason(phase, reason);
    const detail = `${scope.repository}#${scope.issue} (${issue}) — ${title}: ${explanation}`;
    return interrupted ? detail : `${detail}\nNext: ${diagnostic?.action ?? nextStep[phase] ?? 'Verify the original run and its existing effects.'}`;
  }).join('\n');
  const action = interrupted
    ? 'Check the existing result read-only now, or leave the run paused. Factory will never repeat a write whose outcome is unknown.'
    : 'Keep the run on hold while you resolve the prerequisite. This form cannot clear the blocker, retry the phase, or grant approval.';
  const { decision, comment } = await ask(session, `Factory input required\n\n${details}\n\n${action}\n` +
    'An optional comment is queued as a follow-up in this Copilot CLI session; it does not retry the held phase.',
    interrupted ? [['reconcile', 'Check the existing result (read-only)'], ['hold', 'Leave paused']]
      : [['hold', 'Keep on hold']]);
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
