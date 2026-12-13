import { digest } from '../journal.mjs';

const runKey = (runId) => `v2:reset:run:${digest(runId)}`;
const batchKey = (batchId) => `v2:batch:${batchId}:reset`;

export const resetRunFence = (journal, runId) => runId && journal?.read(`${runKey(runId)}:stop`);
export const resetRunRetired = (journal, runId) => runId && journal?.read(`${runKey(runId)}:retired`);
export const resetBatchFence = (journal, batchId) => batchId && journal?.read(batchKey(batchId));
export const resetBatchRetired = (journal, batchId) => batchId && journal?.read(`${batchKey(batchId)}:retired`);

export const fenceResetRun = (journal, runId, value) => journal.claim(`${runKey(runId)}:stop`, value);
export const claimResetCancellation = (journal, runId, attempt) => journal.claim(`${runKey(runId)}:cancel:${attempt}`, { attempt });
export const retireResetRun = (journal, runId, value) => journal.claim(`${runKey(runId)}:retired`, value);
export const fenceResetBatch = (journal, batchId, value) => journal.claim(batchKey(batchId), value);
export const retireResetBatch = (journal, batchId, value) => journal.claim(`${batchKey(batchId)}:retired`, value);
