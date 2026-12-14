import { digest } from '../journal.mjs';

const runKey = (runId) => `v2:reset:run:${digest(runId)}`;
const batchKey = (batchId) => `v2:batch:${batchId}:reset`;
const abandonmentKey = (ordinal) => `v2:reset:abandonment:${ordinal}`;

export function* resetAbandonments(journal) {
  for (let ordinal = 1; ; ordinal++) {
    const row = journal?.read(abandonmentKey(ordinal));
    if (!row) return;
    yield row;
  }
}

function abandoned(journal, collection, id) {
  if (!id) return;
  const key = digest(id);
  for (const row of resetAbandonments(journal)) {
    if (Object.hasOwn(row[collection], key)) return row[collection][key];
  }
}

export const commitResetAbandonment = (journal, ordinal, receipt) => journal.claimAtomic(abandonmentKey(ordinal), receipt);
export const resetReceipt = (journal, sessionId, fingerprint) =>
  [...resetAbandonments(journal)].find((row) => row.sessionId === sessionId && row.fingerprint === fingerprint)?.result;
export const resetRunAbandoned = (journal, runId) => abandoned(journal, 'runs', runId);
export const resetAttemptAbandoned = (journal, reservationKey) => abandoned(journal, 'attempts', reservationKey);
export const resetRestartAbandoned = (journal, operationKey) => abandoned(journal, 'restarts', operationKey);
export const resetRunFence = (journal, runId) => runId && (resetRunAbandoned(journal, runId) ?? journal?.read(`${runKey(runId)}:stop`));
export const resetRunRetired = (journal, runId) => runId && (journal?.read(`${runKey(runId)}:retired`) ?? resetRunAbandoned(journal, runId));
export const resetBatchRetired = (journal, batchId) => batchId && (journal?.read(`${batchKey(batchId)}:retired`) ?? abandoned(journal, 'batches', batchId));
export const resetBatchFence = (journal, batchId) => batchId && (resetBatchRetired(journal, batchId) ?? journal?.read(batchKey(batchId)));

export const fenceResetRun = (journal, runId, value) => journal.claim(`${runKey(runId)}:stop`, value);
export const claimResetCancellation = (journal, runId, attempt) => journal.claim(`${runKey(runId)}:cancel:${attempt}`, { attempt });
export const retireResetRun = (journal, runId, value) => journal.claim(`${runKey(runId)}:retired`, value);
export const fenceResetBatch = (journal, batchId, value) => journal.claim(batchKey(batchId), value);
export const retireResetBatch = (journal, batchId, value) => journal.claim(`${batchKey(batchId)}:retired`, value);
