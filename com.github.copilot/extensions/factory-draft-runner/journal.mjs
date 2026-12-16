import { openRecords } from '../../../skills/factory/scripts/session-records.mjs';
export { digest, journalRecordFits } from '../../../skills/factory/scripts/session-records.mjs';

export function openJournal(workspacePath) {
  const { claim, read, checkpoint, pathFor } = openRecords(workspacePath, 'workloom-candidate-evidence-v1');
  return { ...openRecords(workspacePath, 'workloom-draft-runner-v1'),
    holdReports: openRecords(workspacePath, 'workloom-draft-runner-reports-v1'),
    candidateEvidence: { claim, read, checkpoint, pathFor } };
}
