import { defineWorkflow, joinSession } from '@github/copilot-sdk/extension';
import { openJournal } from './journal.mjs';
import { createController, defineDraftWorkflow } from './adapter.mjs';
import { nativeAssessmentVersion } from './phase-start.mjs';
import { defineAutonomousWorkflow } from './v2/workflow.mjs';
import { createV2RequestAuthority, FactoryAuthorityHold, guardV2Delivery } from './v2/controller.mjs';
import { BatchHold } from './v2/batch.mjs';
import manifest from './extension.json' with { type: 'json' };

let journal, handle;
const journalAccess = {
  read: (...args) => journal.read(...args),
  readEntry: (...args) => journal.readEntry(...args),
  keysWithPrefix: (...args) => journal.keysWithPrefix(...args),
  claim: (...args) => journal.claim(...args),
  pathFor: (...args) => journal.pathFor(...args),
  scanEntries: (...args) => journal.scanEntries(...args),
  candidateEvidence: {
    read: (...args) => journal.candidateEvidence.read(...args),
    claim: (...args) => journal.candidateEvidence.claim(...args),
    checkpoint: (...args) => journal.candidateEvidence.checkpoint(...args),
  },
};
const nativeAssessmentSupport = nativeAssessmentVersion;
const authority = createV2RequestAuthority(journalAccess);
const workflow = defineWorkflow(defineDraftWorkflow(journalAccess, () => session.rpc?.model, { nativeAssessmentSupport }));
const workflowV2 = defineWorkflow(defineAutonomousWorkflow({
  journal: journalAccess,
  authorizeDelivery: (inputs) => guardV2Delivery({ ...inputs, journal: journalAccess, observeRequest: authority.observe,
    observeBatch: (input) => authority.observeBatch({ session, ...input }) }),
}));
const session = await joinSession({
  workflows: [workflow, workflowV2],
  interaction: { commands: [{
    ...manifest.commands[0],
    async handler(context) {
      try { await authority.command(session, context); }
      catch (error) {
        await session.log(error instanceof FactoryAuthorityHold ? error.message : 'Factory could not verify this native command.');
      }
    },
  }] },
  tools: [{
    ...manifest.tools[0],
    async handler(args, invocation) {
      try {
        const result = await handle(args, invocation);
        return { resultType: 'success', textResultForLlm: JSON.stringify(result) };
      } catch (error) {
        if (error instanceof FactoryAuthorityHold || error instanceof BatchHold) {
          return { resultType: 'success', textResultForLlm: JSON.stringify({ status: 'blocked', reason: error.message }) };
        }
        return { resultType: 'failure',
          textResultForLlm: 'Factory runner unavailable, blocked, or admission uncertain. Read the same original scope, not a new start. Do not change permissions or retry unknown work.' };
      }
    },
  }],
});
if (!session.workspacePath) throw new Error('Session-local durable Factory storage is unavailable');
journal = openJournal(session.workspacePath);
const batchObservation = new AbortController();
session.on('session.shutdown', () => batchObservation.abort());
handle = createController({ session, journal, workflow, workflowV2, nativeAssessmentSupport,
  v2RequestObserver: authority.observe, v2BatchObserver: authority.observeBatch, v2ConfirmBatch: authority.confirmBatch,
  v2RecoverBatch: authority.recoverBatch,
  v2BatchSignal: batchObservation.signal });
