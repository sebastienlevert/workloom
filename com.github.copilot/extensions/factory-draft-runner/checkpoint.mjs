import assert from 'node:assert/strict';

const sha = (value) => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const positive = (value) => Number.isSafeInteger(value) && value > 0;
const marker = 'workloom:factory-checkpoint:v1';
const fields = ['version', 'repository', 'issue', 'runId', 'plan', 'planHash', 'pr', 'head', 'base', 'branch',
  'phase', 'elapsedMs', 'nanoAiu'];
const runId = (value) => typeof value === 'string' && /^[a-zA-Z0-9-]{1,80}$/.test(value);

export function bindCheckpoint(value, scope) {
  const shape = value?.version === 2 ? [...fields, 'planRunId'] : fields;
  assert(value && Object.keys(value).length === shape.length && shape.every((key) => Object.hasOwn(value, key)) &&
    (value.version === 1 || value.version === 2 && runId(value.planRunId) && value.planRunId !== value.runId) &&
    value.repository === scope.repository && value.issue === scope.issue && runId(value.runId) &&
    positive(value.plan) && /^[a-f0-9]{64}$/.test(value.planHash) && positive(value.pr) && sha(value.head) &&
    value.base === scope.baseSha && value.branch === scope.branch && value.phase === 'proof' &&
    [value.elapsedMs, value.nanoAiu].every((metric) => metric === null || Number.isSafeInteger(metric) && metric >= 0),
  'Checkpoint is not an exact pre-merge proof hold for this scope');
  return Object.fromEntries(shape.map((key) => [key, value[key]]));
}

export function checkpointBody(checkpoint) {
  const root = `https://github.com/${checkpoint.repository}`;
  return `**Factory checkpoint — held at pre-merge proof**\n\n` +
    `[Draft #${checkpoint.pr}](${root}/pull/${checkpoint.pr}) · ` +
    `[Verified plan](${root}/issues/${checkpoint.issue}#issuecomment-${checkpoint.plan})\n\n` +
    `<!-- ${marker}\n${JSON.stringify(checkpoint)}\n-->`;
}
