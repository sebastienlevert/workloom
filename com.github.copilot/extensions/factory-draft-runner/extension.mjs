import { defineWorkflow, joinSession } from '@github/copilot-sdk/extension';
import { openJournal } from './journal.mjs';
import { createController, defineDraftWorkflow, pinProfile } from './adapter.mjs';
import { nativeAssessmentVersion } from './phase-start.mjs';
import { createCritiqueInputGate } from './private-critique.mjs';
import { defineAutonomousWorkflow } from './v2/workflow.mjs';
import { checkFreshV2Admission, createV2RequestAuthority, FactoryAuthorityHold, guardV2Delivery } from './v2/controller.mjs';
import { BatchHold } from './v2/batch.mjs';
import { publicReviewVersion } from './v2/review-publication.mjs';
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
const critiqueInputGate = createCritiqueInputGate();
const authority = createV2RequestAuthority(journalAccess);
const workflow = defineWorkflow(defineDraftWorkflow(journalAccess, () => session.rpc?.model,
  { nativeAssessmentSupport, critiqueInputGate }));
const workflowV2 = defineWorkflow(defineAutonomousWorkflow({
  journal: journalAccess,
  checkResetConflicts: ({ ctx, reality }) => checkFreshV2Admission({ session, journal: journalAccess, scope: ctx.args.scope,
    signal: ctx.signal, realityFactory: () => reality, onlyReset: true }),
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
        if (args.action === 'critique-input') {
          const input = await critiqueInputGate.read(args, invocation);
          return input ? { resultType: 'success', textResultForLlm: input } : { resultType: 'failure',
            textResultForLlm: 'The controller could not verify the exact active reviewer and Review procedure. Do not evaluate the plan.' };
        }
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
handle = createController({ session, journal, workflow, workflowV2, nativeAssessmentSupport, inlineCritiqueBaseline: true,
  v2PublicReviewSupport: publicReviewVersion,
  v2ResolveProfile: (target, options = {}) => pinProfile(session.rpc?.model, undefined, { target, ...options }),
  v2RequestObserver: authority.observe, v2BatchObserver: authority.observeBatch, v2ConfirmBatch: authority.confirmBatch,
  v2RecoverBatch: authority.recoverBatch, v2RenewRequest: authority.renew,
  v2BatchSignal: batchObservation.signal });

// joinSession() resolves after the host has registered this provider's workflows.
void handle.recoverProvider().then(async (runs) => {
  for (const run of runs) {
    const next = run.reason ? `held: ${run.reason}` :
      run.result?.status === 'merged' ? 'delivery reconciled as merged.' :
        run.recovery === 'review-successor' ? 'continued the same batch slot at Review.' :
        run.recovery === 'focused-repair-successor' ? 'continued the same batch slot at focused behavior verification.' :
        run.recovery === 'base-successor' ? 'continued the same batch slot to integrate the verified target.' :
        run.recovery === 'conflict-successor' ? 'continued the same batch slot with the verified existing merge conflict.' :
        run.recovery === 'inspection-successor' ? 'continued the same batch slot to inspect unclassified review findings.' :
        run.recovery === 'publication-read-successor' ? 'continued the same batch slot after a pre-publication read timeout.' :
        run.recovery === 'resumed' ? 'resumed the same native run.' : 'kept the current native state; no replacement was started.';
    await session.log(`Factory v2 recovery (${run.runId}): ${next}`);
  }
}).catch(async () => {
  if (!batchObservation.signal.aborted) {
    await session.log('Factory v2 automatic recovery could not verify its session-local runs. Use exact run status or explicit resume.');
  }
}).catch(() => {});
