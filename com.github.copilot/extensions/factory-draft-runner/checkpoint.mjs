import assert from 'node:assert/strict';
import { githubRoot, storedGitHubHost } from '../../../skills/setup-repo/scripts/github-target.mjs';

const sha = (value) => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const positive = (value) => Number.isSafeInteger(value) && value > 0;
const marker = 'workloom:factory-checkpoint:v1';
const fields = ['version', 'repository', 'issue', 'runId', 'plan', 'planHash', 'pr', 'head', 'base', 'branch',
  'phase', 'elapsedMs', 'nanoAiu'];
const runId = (value) => typeof value === 'string' && /^[a-zA-Z0-9-]{1,80}$/.test(value);

export const privateRecoveryCheckpointVersion = 4;
export const checkpointPhase = { id: 'checkpoint', title: 'Recover shared checkpoint' };
export const checkpointWorkerBlockers = ['ownership', 'candidate', 'checkout', 'validation', 'prior-effects', 'unavailable'];

const checkpointHolds = {
  uncertain: ['Checkpoint recovery is uncertain; do not replay',
    'Reconcile the existing recovery reservation read-only. Do not start another continuation.'],
  'ship-effects': ['Prior Ship effects could not be ruled out; no new submission was started.',
    'Reconcile the exact PR and its queue, auto-merge and merge state read-only. Do not submit another operation.'],
  acceptance: ['The original issue acceptance fingerprint no longer matches or could not be verified.',
    'Verify the original issue against the saved acceptance fingerprint. Do not adopt a checkpoint under changed acceptance.'],
  ownership: ['The authenticated account or checkpoint authorship could not be verified.',
    'Verify the original account, both comment authors and current repository write access.', true],
  candidate: ['The issue, plan or exact draft candidate could not be verified.',
    'Recheck the original issue, saved plan and exact open draft before seeking continuation.', true],
  checkout: ['The clean checkout at the exact draft revision could not be verified.',
    'Preserve local changes and verify a clean reserved checkout on the existing draft branch at its exact head.', true],
  validation: ['Current candidate validation could not be verified.',
    'Verify passing validation evidence for the exact saved draft.', true],
  'prior-effects': ['Prior proof or competing work could not be reconciled.',
    'Reconcile the saved proof and any competing work read-only before seeking continuation.'],
  unavailable: ['A required read-only verification capability was unavailable.',
    'Restore the required read-only capability and verify the checkpoint evidence.', true],
  invalid: ['Checkpoint recovery did not return a usable verification receipt.',
    'Independently verify the saved checkpoint and draft before seeking another continuation.', true],
};
const unverifiedAcceptance = ' Original issue acceptance remains unverified.';
const unverifiedShip = ' Prior Ship effects remain unverified; no new submission was started.';
export const checkpointBlock = (code, { acceptanceUnverified = false, shipUnverified = false } = {}) => ({
  status: 'blocked', phase: checkpointPhase.id,
  reason: checkpointHolds[code][0] + (acceptanceUnverified ? unverifiedAcceptance : '') + (shipUnverified ? unverifiedShip : ''),
});

export function checkpointHold(reason) {
  if (typeof reason !== 'string') return;
  const shipUnverified = reason.endsWith(unverifiedShip);
  const prefix = shipUnverified ? reason.slice(0, -unverifiedShip.length) : reason;
  const acceptanceUnverified = prefix.endsWith(unverifiedAcceptance);
  const blocker = acceptanceUnverified ? prefix.slice(0, -unverifiedAcceptance.length) : prefix;
  const hold = Object.values(checkpointHolds).find(([text]) => text === blocker);
  if (!hold) return;
  const [, action, canContinue] = hold;
  return { reason, action: action + (acceptanceUnverified ? ' Verify unchanged issue acceptance before any advancement.' : '') +
    (shipUnverified ? ' ' + checkpointHolds['ship-effects'][1] : ''), canContinue: !shipUnverified && canContinue };
}

export function checkpointAcceptance(checkpoint, localReceipts, { required = true } = {}) {
  if (!checkpoint?.planRunId) return undefined;
  const hash = localReceipts?.plan?.acceptanceSha256;
  if (typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash)) return hash;
  assert(!required || checkpoint.version !== privateRecoveryCheckpointVersion,
    'A private recovery checkpoint requires the original verified acceptance fingerprint in this session');
  return undefined;
}

export function bindCheckpoint(value, scope) {
  const host = storedGitHubHost(scope.host);
  const privateRecovery = value?.version === privateRecoveryCheckpointVersion;
  const bound = value?.version === 3 || privateRecovery && Boolean(host);
  const revised = value?.version === 2 || privateRecovery || bound && value.planRunId !== undefined;
  const shape = [...fields, ...(revised ? ['planRunId'] : []), ...(bound ? ['host'] : [])];
  assert(value && Object.keys(value).length === shape.length && shape.every((key) => Object.hasOwn(value, key)) &&
    (host ? bound && value.host === host : privateRecovery || value.version === 1 || value.version === 2) &&
    (!revised || runId(value.planRunId) && value.planRunId !== value.runId) &&
    value.repository === scope.repository && value.issue === scope.issue && runId(value.runId) &&
    positive(value.plan) && /^[a-f0-9]{64}$/.test(value.planHash) && positive(value.pr) && sha(value.head) &&
    value.base === scope.baseSha && value.branch === scope.branch && value.phase === 'proof' &&
    [value.elapsedMs, value.nanoAiu].every((metric) => metric === null || Number.isSafeInteger(metric) && metric >= 0),
  'Checkpoint is not an exact pre-merge proof hold for this scope');
  return Object.fromEntries(shape.map((key) => [key, value[key]]));
}

export function checkpointBody(checkpoint) {
  const root = githubRoot(checkpoint);
  return `**Factory checkpoint — held at pre-merge proof**\n\n` +
    `[Draft #${checkpoint.pr}](${root}/pull/${checkpoint.pr}) · ` +
    `[Verified plan](${root}/issues/${checkpoint.issue}#issuecomment-${checkpoint.plan})\n\n` +
    `<!-- ${marker}\n${JSON.stringify(checkpoint)}\n-->`;
}
