import { phases } from './runner.mjs';

const nextStep = {
  triage: 'Resolve missing issue details, ownership, or dependencies on the original issue.',
  plan: 'Verify access to the original issue and settle any open planning decision.',
  critique: 'Resolve the reported design or coverage concern before implementation.',
  implement: 'Resolve the reported permission, checkout, or validation problem. Keep any existing branch or draft.',
  correct: 'Resolve the reported correction or validation problem on the same draft.',
  review: 'Resolve the named review finding or recover the evidence for the exact candidate.',
  're-review': 'Resolve the named remaining finding; this runner will not repeat a correction automatically.',
  proof: 'Recover proof for this exact head or resolve the reported verification problem.',
  assess: 'Verify the existing draft and reconcile the missing delivery evidence.',
  'merge-check': 'Obtain the required review, policy decision, or passing checks on the current candidate.',
  ship: 'Check the existing PR, required approvals, and queue. Do not submit another merge.',
  'verify-merge': 'Check the existing PR merge commit and linked issue closure on GitHub.',
};
const requestKey = (runId, kind) => `${runId}:human-input:${kind}`;

export function pendingInput(journal, runId) {
  return ['blocked', 'reconcile'].some((kind) => {
    const key = requestKey(runId, kind);
    return journal.read(key) && !journal.read(`${key}:settled`);
  });
}

async function ask(session, message, choices) {
  if (session?.capabilities?.ui?.elicitation !== true) return 'unavailable';
  try {
    const answer = await session.ui.elicitation({
      message,
      requestedSchema: { type: 'object', required: ['decision'], properties: {
        decision: { type: 'string', title: 'What would you like to do?',
          oneOf: choices.map(([value, title]) => ({ const: value, title })) },
      } },
    });
    const decision = answer.content?.decision;
    return answer.action === 'accept' && choices.some(([value]) => value === decision) ? decision : 'cancelled';
  } catch { return 'unavailable'; }
}

export async function confirmKickoff(session, scopes) {
  let mode;
  try { mode = await session.rpc?.mode?.get(); } catch { /* Unknown mode cannot authorize an unattended start. */ }
  if (mode === 'plan') return { status: 'blocked', reason: 'Leave Plan mode and explicitly start Factory again.' };
  if (mode === 'autopilot') return null;
  const list = scopes.map(({ repository, issue }) => `${repository}#${issue}`).join(', ');
  const endpoint = scopes[0].endpoint === 'merge' ? 'guarded merge' : 'verified draft';
  const decision = await ask(session,
    `Factory input required: start ${list} through ${endpoint}?\n` +
    'Autopilot is not active. Starting continues the exact scope you already selected; it does not approve tools or waive any delivery gate.',
    [['start', 'Start this Factory run'], ['hold', 'Do not start']]);
  if (decision === 'start') return null;
  return decision === 'unavailable'
    ? { status: 'input-required', reason: 'Native input is unavailable. Start in an interactive host that supports input forms, or explicitly use Autopilot.' }
    : { status: 'cancelled', reason: 'Factory did not start; no workers were admitted.' };
}

export async function escalateHold({ session, journal, runId, items, signal }) {
  signal?.throwIfAborted();
  const interrupted = items.some((item) => item.status === 'interrupted');
  const key = requestKey(runId, interrupted ? 'reconcile' : 'blocked');
  if (!journal.claim(key, { version: 1 })) return 'hold';
  const details = items.map(({ scope, phase, reason }) => {
    const title = phases.find(({ id }) => id === phase)?.title ?? 'current phase';
    const issue = `https://github.com/${scope.repository}/issues/${scope.issue}`;
    const detail = `${scope.repository}#${scope.issue} (${issue}) — ${title}: ${reason ?? 'No verified result was recorded.'}`;
    return interrupted ? detail : `${detail}\nNext: ${nextStep[phase] ?? 'Verify the original run and its existing effects.'}`;
  }).join('\n');
  const action = interrupted
    ? 'Check the existing result read-only now, or leave the run paused. Factory will never repeat a write whose outcome is unknown.'
    : 'Keep the run on hold while you resolve the prerequisite. This form cannot clear the blocker, retry the phase, or grant approval.';
  const decision = await ask(session, `Factory input required\n\n${details}\n\n${action}`,
    interrupted ? [['reconcile', 'Check the existing result (read-only)'], ['hold', 'Leave paused']]
      : [['hold', 'Keep on hold']]);
  journal.claim(`${key}:settled`, { version: 1 });
  signal?.throwIfAborted();
  return decision;
}
