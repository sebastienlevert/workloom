import { joinSession } from '@github/copilot-sdk/extension';
import { initializeRuntime, toolsFor } from './runtime.mjs';

const holder = { runtime: null };
const session = await joinSession({ tools: { definitions: toolsFor(holder) } });
holder.runtime = await initializeRuntime(session);
