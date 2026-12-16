import { githubHost, isCanonicalGitHubRepository } from '../../setup-repo/scripts/github-target.mjs';
import { digest } from './session-records.mjs';

const hash = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const identity = (value) => typeof value === 'string' && /^[a-z\d][\w.-]{0,159}$/i.test(value);
const issue = (value) => Number.isSafeInteger(value) && value > 0;
const limit = 16;
const held = (reason, extra) => ({ status: 'blocked', reason, ...extra });

function inventory(value, sessionId) {
  if (value?.sessionId !== sessionId || value.complete !== true || !hash(value.receipt) ||
      !Array.isArray(value.jobs) || !Array.isArray(value.batches) ||
      value.jobs.length + value.batches.length > limit) return;
  const jobs = value.jobs.map(({ host, repository, issue: number, runId }) => ({
    host: githubHost(host), repository, issue: number, runId: runId ?? null,
  }));
  const batches = value.batches.map(({ batchId, pending }) => ({ batchId, pending }));
  const effects = (value.effects ?? []).map(({ issue: number, runId, batchId, pr, state }) => ({
    issue: number, runId: runId ?? null, ...(batchId && { batchId }), ...(pr && { pr }), state,
  }));
  if (!jobs.every((job) => isCanonicalGitHubRepository(job.repository) && issue(job.issue) &&
      (job.runId === null || identity(job.runId))) ||
      !batches.every((batch) => hash(batch.batchId) && Array.isArray(batch.pending) && batch.pending.every(issue)) ||
      effects.length > limit || !effects.every((effect) => issue(effect.issue) &&
        (effect.runId === null || identity(effect.runId)) && (!effect.batchId || hash(effect.batchId)) &&
        (!effect.pr || issue(effect.pr)) && ['preserved', 'unresolved'].includes(effect.state))) return;
  if ((jobs.length || batches.length) && value.owner !== 'native-compatibility') return;
  if (!jobs.length && !batches.length && effects.length) return;
  return { kind: jobs.length || batches.length ? 'owned' : 'empty', receipt: value.receipt, jobs, batches, effects };
}

export function createParentReset({ sessionId, host, inspectSelection, readReceipt, commit }) {
  return async (input = {}) => {
    const { action = 'preflight', request = '--reset', intakeFingerprint } = input;
    if (Object.keys(input).some((key) => !['action', 'request', 'intakeFingerprint'].includes(key)) ||
        !['preflight', 'dispatch'].includes(action) || !/^--reset(?:[ \t]+--dry-run)?$/.test(request) ||
        (action === 'preflight' ? intakeFingerprint !== undefined : !hash(intakeFingerprint) || request !== '--reset')) {
      return held('Use an exact reset preview or dispatch its fingerprint; caller-supplied confirmation is not accepted.');
    }
    let selection;
    try {
      if (action === 'dispatch') {
        const recorded = readReceipt(intakeFingerprint);
        if (recorded) return recorded;
      }
      selection = inspectSelection();
    } catch { return held('Subagent ownership or reset receipts cannot be verified in the original session.'); }
    if (selection.status !== 'clear') return selection;
    let native;
    async function readNative() {
      return inventory(await host?.readNativeOwnership?.({ sessionId }), sessionId);
    }
    try { native = await readNative(); } catch { /* Denied or incomplete inventory is not empty. */ }
    if (!native) return held('A complete independent native inventory is unavailable; inspect the original session without switching routes.',
      { selection });
    const preview = { sessionId, operation: 'factory-reset', selection, native };
    if (selection.tail.length + selection.blockers.length + native.jobs.length + native.batches.length > limit ||
        Buffer.byteLength(JSON.stringify(preview)) > 24 * 1024) return held('Reset preview exceeds the exact confirmation bound.');
    const fingerprint = digest(preview);
    if (action === 'preflight') return { status: 'preview', intakeFingerprint: fingerprint, ...preview };
    if (fingerprint !== intakeFingerprint) return held('Reset ownership or candidate changed after preview; no records were changed.');
    if (!selection.tail.length) {
      return native.kind === 'empty' ? { status: 'empty', stopped: [], retired: [] } :
        held('This is a native-only reset; use its recorded compatibility owner.');
    }
    if (native.kind === 'owned' && typeof host?.retireNative !== 'function') {
      return held('Mixed reset needs its verified native owner and one confirmation of both rosters; neither roster was changed.');
    }
    if (typeof host?.requestHuman !== 'function' || typeof host?.readHumanResult !== 'function') {
      return held('An independently verifiable interactive human result is unavailable; inspect this preview in the original parent session.');
    }
    let requestId, result;
    try {
      const asked = await host.requestHuman({ sessionId, operation: preview.operation, fingerprint, preview,
        choices: ['stop', 'hold'], preserve: 'Admitted work, PRs, branches, worktrees, history and delivery accounting' });
      if (asked?.sessionId === sessionId && asked.fingerprint === fingerprint && identity(asked.requestId)) {
        requestId = asked.requestId;
        result = await host.readHumanResult({ sessionId, requestId, fingerprint });
      }
    } catch { /* Uncertain human operations are not retried. */ }
    if (!requestId || result?.sessionId !== sessionId || result.requestId !== requestId || result.fingerprint !== fingerprint ||
        result.operation !== preview.operation || result.origin !== 'human' || !identity(result.resultId) || result.selection !== 'stop') {
      return held('No exact affirmative human receipt was verified. No stop was recorded; inspect the original confirmation rather than replaying it.');
    }
    try {
      if (digest(await readNative() ?? null) !== digest(native)) return held('Native ownership changed after confirmation; no stop was recorded.');
    } catch { return held('Native ownership cannot be reverified after confirmation; no stop was recorded.'); }
    return commit({ preview, fingerprint, confirmation: { requestId, resultId: result.resultId, origin: 'human', selection: 'stop' },
      readNative, retireNative: host.retireNative });
  };
}
