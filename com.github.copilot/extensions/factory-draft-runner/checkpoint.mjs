import assert from 'node:assert/strict';
import { githubRoot, storedGitHubHost } from '../../../skills/setup-repo/scripts/github-target.mjs';

const sha = (value) => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const positive = (value) => Number.isSafeInteger(value) && value > 0;
const marker = 'workloom:factory-checkpoint:v1';
const fields = ['version', 'repository', 'issue', 'runId', 'plan', 'planHash', 'pr', 'head', 'base', 'branch',
  'phase', 'elapsedMs', 'nanoAiu'];
const runId = (value) => typeof value === 'string' && /^[a-zA-Z0-9-]{1,80}$/.test(value);

export const privateRecoveryCheckpointVersion = 4;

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
