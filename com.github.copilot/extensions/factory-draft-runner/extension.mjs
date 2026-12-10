import { defineWorkflow, joinSession } from '@github/copilot-sdk/extension';
import { openJournal } from './journal.mjs';
import { createController, defineDraftWorkflow } from './adapter.mjs';
import { nativeAssessmentVersion } from './phase-start.mjs';
import manifest from './extension.json' with { type: 'json' };

let journal, handle;
const journalAccess = {
  read: (...args) => journal.read(...args),
  readEntry: (...args) => journal.readEntry(...args),
  keysWithPrefix: (...args) => journal.keysWithPrefix(...args),
  claim: (...args) => journal.claim(...args),
  pathFor: (...args) => journal.pathFor(...args),
};
const nativeAssessmentSupport = nativeAssessmentVersion;
const workflow = defineWorkflow(defineDraftWorkflow(journalAccess, () => session.rpc?.model, { nativeAssessmentSupport }));
const session = await joinSession({
  workflows: [workflow],
  tools: [{
    ...manifest.tools[0],
    async handler(args, invocation) {
      try {
        const result = await handle(args, invocation);
        return { resultType: 'success', textResultForLlm: JSON.stringify(result) };
      } catch {
        return { resultType: 'failure',
          textResultForLlm: 'Factory runner unavailable, blocked, or admission uncertain. Read the same original scope, not a new start. Do not change permissions or retry unknown work.' };
      }
    },
  }],
});
if (!session.workspacePath) throw new Error('Session-local durable Factory storage is unavailable');
journal = openJournal(session.workspacePath);
handle = createController({ session, journal, workflow, nativeAssessmentSupport });
