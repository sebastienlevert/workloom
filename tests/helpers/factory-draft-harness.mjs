import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, readFileSync } from 'node:fs';
import { createController, defineDraftWorkflow, pinProfile } from '../../com.github.copilot/extensions/factory-draft-runner/adapter.mjs';
import { digest, openJournal } from '../../com.github.copilot/extensions/factory-draft-runner/journal.mjs';
import { readFactoryConfig } from '../../skills/factory/scripts/phase-config.mjs';
import { reviewPanelPolicy } from '../../skills/factory/scripts/review-panel.mjs';
import { fileURLToPath } from 'node:url';

export const scope = {
  repository: 'test-owner/project', issue: 7, actor: 'maintainer', authorityRef: 'user-turn-1',
  base: 'main', baseSha: 'a'.repeat(40), branch: 'feat/7-example', worktree: 'E:\\project\\7-example',
  endpoint: 'draft', backend: 'subagent',
};
export const select = { repository: scope.repository, issue: scope.issue };
export const invoker = { sessionId: 'parent' };
export const target = { baseSha: scope.baseSha, pr: 12, head: 'b'.repeat(40) };
export const planHash = 'c'.repeat(64);
export const mergeScope = { ...scope, endpoint: 'merge', mergeConsent: '--runner --merge' };
export const mergeCommit = 'd'.repeat(40);
export const hashBody = (text) => createHash('sha256').update(text, 'utf8').digest('hex');

export function passed(attempt, risky) {
  const { scope } = attempt;
  const root = `https://${scope.host ?? 'github.com'}/${scope.repository}`;
  const pr = scope.issue + 5;
  const candidate = { ...target, baseSha: scope.baseSha, pr };
  const current = { ...candidate, head: attempt.inputs.correct?.head ?? candidate.head };
  const id = attempt.attemptId ?? attempt.phase;
  const body = `<!-- workloom:plan:${id.replace(/:draft-plan(?:-\d+)?$/, ':plan')} -->\n## Full plan\nRevision ${id}`;
  const draftPlan = attempt.inputs['draft-plan'];
  const receipts = {
    triage: { ready: true, title: `Clarify issue ${scope.issue} workflow choices`,
      ...(attempt.validationProtocol ? { validationMode: 'inline' } : {}),
      ...(attempt.panelProtocol ? { panelPolicy: reviewPanelPolicy(scope.baseSha, null) } : {}),
      ...(scope.deliveryPolicy ? { deliveryPolicy: scope.deliveryPolicy } : {}) },
    'draft-plan': { body, fingerprint: hashBody(body), riskSignals: risky ? ['lifecycle'] : [] },
    'draft-critique': { planFingerprint: draftPlan?.fingerprint, accepted: true, source: 'observed draft critique' },
    plan: { commentId: 9, url: `${root}/issues/${scope.issue}#issuecomment-9`,
      fingerprint: draftPlan?.fingerprint ?? planHash, riskSignals: draftPlan?.riskSignals ?? (risky ? ['lifecycle'] : []) },
    critique: { planFingerprint: planHash, accepted: true, source: 'observed plan review' },
    implement: { ...candidate, planFingerprint: attempt.inputs.plan?.fingerprint ?? planHash, branch: scope.branch, draft: true,
      url: `${root}/pull/${pr}`, validation: 'bound check receipt',
      summary: 'Added a README table to help readers choose the right workflow.' },
    validate: { ...current, exitCode: 0, terminalReceipt: 'Verified initial terminal receipt',
      validationPolicySha256: attempt.inputs.triage?.validationPolicySha256 },
    revalidate: { ...current, exitCode: 0, terminalReceipt: 'Verified corrected terminal receipt',
      validationPolicySha256: attempt.inputs.triage?.validationPolicySha256 },
    review: { ...candidate, clean: true, source: 'observed diff review' },
    correct: { ...candidate, head: id.endsWith(':correct') ? 'e'.repeat(40) : hashBody(id).slice(0, 40),
      previousHead: current.head, branch: scope.branch,
      draft: true, url: `${root}/pull/${pr}`, validation: 'correction checks passed' },
    're-review': { ...current, clean: true, source: 'corrected diff review' },
    ...Object.fromEntries(['publish-review', 'publish-re-review'].map((phase, index) => {
      const observed = attempt.inputs[phase === 'publish-review' ? 'review' : 're-review']?.panel;
      const id = index + 41;
      return [phase, { ...current, publication: { version: 1, candidate: observed?.candidate, actor: scope.actor,
        bodySha256: observed?.bodySha256, state: 'COMMENTED', id,
        url: `${root}/pull/${pr}#pullrequestreview-${id}` } }];
    })),
    proof: { ...current, commentId: 19, url: `${root}/pull/${pr}#issuecomment-19`, result: 'proven' },
    assess: { ...current, draft: true, planFingerprint: attempt.inputs.plan?.fingerprint ?? planHash,
      proofCommentId: 19, closingIssue: scope.issue, verified: true },
    'ready-check': { ...current, checksPassed: true, reviewVerified: true, proofCommentId: 19,
      policyVerified: true, source: 'bound ready eligibility' },
    ready: { ...current, open: true, draft: false, merged: false },
    'verify-ready': { ...current, open: true, draft: false, merged: false, closingIssue: scope.issue,
      issueOpen: true, queued: false, autoMerge: false },
    'merge-check': { ...current, checksPassed: true, reviewVerified: true, proofCommentId: 19,
      policyVerified: true, source: 'bound merge-readiness receipt' },
    ship: { ...current, mergeCommit, merged: true },
    'verify-merge': { ...current, mergeCommit, merged: true, closedIssue: 7, issueClosed: true },
  };
  return { attemptId: attempt.attemptId, binding: attempt.binding, status: 'passed',
    receipt: { baseSha: scope.baseSha, ...receipts[attempt.phase],
      ...(['implement', 'correct'].includes(attempt.phase) && attempt.inputs.triage?.validationMode === 'separate'
        ? { validationState: 'pending' } : {}) } };
}

export async function harness(owner, { risky = false, respond, failAdmission, projectUsage = (agents) => agents,
  mode = 'autopilot', answer, supportsInput = true, recoverCheckpoint, sendFollowUp, recoverPromotion, afterClaim,
  panel = false, lensResponse, loop = false, correctionLimit } = {}) {
  const path = fileURLToPath(new URL(`../../.workloom-draft-runner-${randomUUID()}`, import.meta.url));
  mkdirSync(path);
  owner.after(() => rmSync(path, { recursive: true, force: true }));
  let journal, workflow;
  const config = readFactoryConfig();
  if (correctionLimit !== undefined) config.limits.correctionCycles = correctionLimit;
  const models = [...new Set(Object.values(config.phases).map((phase) => phase.model))].map((modelId) => ({
    modelId, needsEnablement: false, reasoningEfforts: Object.values(config.phases)
      .filter((phase) => phase.model === modelId).flatMap(({ reasoningEffort, escalationEffort }) =>
        [reasoningEffort, escalationEffort].filter(Boolean)),
  }));
  const model = {
    list: async () => ({ list: models.map(({ modelId: id }) => ({
      id, name: ({ 'gpt-6.2-astra': 'GPT-6.2 Astra', 'gpt-6.2-sol': 'GPT-6.2 Sol' })[id],
    })) }),
    getSelectionPolicy: async () => ({ ready: true, models }),
  };
  const profile = await pinProfile(model, config);
  const calls = [], logs = [], finishReports = [], promotions = [], publications = new Map(), lenses = [];
  const questions = [];
  const human = { capabilities: { ui: { elicitation: supportsInput } }, ui: {
    async elicitation(form) {
      questions.push(form);
      return answer ? answer(form) : { action: 'accept', content: { decision: 'hold' } };
    },
  } };
  const agents = [];
  const getRunDetail = async (runId) => ({ runId, agents: projectUsage(agents) });
  let ctx, native, limits, starts = 0;
  const nativeRuns = new Map();
  const nativePhases = [];
  async function settle() {
    try {
      native = { runId: ctx.runId, status: 'completed', result: await workflow.run(ctx) };
    } catch (error) {
      native = { runId: ctx.runId, status: error.code === 'paused' ? 'paused' : 'halted' };
    }
    nativeRuns.set(native.runId, native);
    return native;
  }
  const session = {
    ...human, sessionId: invoker.sessionId, rpc: { model, mode: { get: async () => mode } },
    workflow: {
      start: async (definition, options) => {
        assert.equal(definition, workflow);
        assert.equal(options.logPhaseNames, false);
        starts++;
        limits = options.limits;
        if (failAdmission === true || failAdmission?.(starts)) throw new Error('SDK admission reply lost');
        ctx = {
          args: options.args, runId: starts === 1 ? 'native-run' : `native-run-${starts}`,
          phase(title) {
            assert(workflow.meta.phases.some((phase) => phase.title === title));
            nativePhases.push(title);
          },
          log(line) { logs.push(line); },
          session: { ...human, workflow: { getRunDetail }, send: sendFollowUp,
            log: async (message) => { finishReports.push(message); } },
          pause: async () => { throw Object.assign(new Error('Paused'), { code: 'paused' }); },
          agent: async (prompt, opts) => {
            if (opts.label.includes(':lens:')) {
              const subject = JSON.parse(prompt.split('\n').find((line) => line.startsWith('Bound review lens: '))
                .slice('Bound review lens: '.length));
              assert.equal(opts.model, profile.selections.review.model);
              lenses.push({ subject, prompt, label: opts.label });
              const result = { version: 1, lens: subject.lens.id, binding: subject.binding, candidate: subject.candidate,
                summary: 'The trace covered restart and state ownership.' };
              return lensResponse ? lensResponse(subject, result, opts.label.split(':').at(-1)) : result;
            }
            if (opts.label.endsWith(':checkpoint-recovery')) return recoverCheckpoint(prompt);
            if (opts.label.endsWith(':promotion-recovery-v1')) {
              const data = JSON.parse(prompt.split('\n').find((line) => line.startsWith('Bound promotion data: '))
                .slice('Bound promotion data: '.length));
              const { scope, promotion, binding, recovery } = data;
              assert.deepEqual(JSON.parse(readFileSync(recovery.path, 'utf8')),
                { version: 1, key: recovery.key, hash: recovery.hash, value: binding });
              assert.equal(opts.model, profile.selections.planning.model);
              promotions.push({ data, prompt });
              const receipt = { binding, actor: scope.actor, issue: scope.issue, baseSha: scope.baseSha, branch: scope.branch,
                pr: promotion.candidate.pr, head: promotion.candidate.head, planCommentId: promotion.plan.commentId,
                planFingerprint: promotion.plan.fingerprint, proofCommentId: promotion.proof.commentId,
                proofFingerprint: 'f'.repeat(64), verified: true };
              return recoverPromotion ? recoverPromotion(receipt) : receipt;
            }
            const attempt = JSON.parse(prompt.split('\n').find((line) => line.startsWith('Bound input (data): '))
              .slice('Bound input (data): '.length));
            const mode = opts.label.split(':').at(-1);
            assert.equal(journal.read(`${attempt.attemptId}:intent`), attempt.binding);
            const start = JSON.parse(prompt.split('\n').find((line) => line.startsWith('Read-only start receipt (data): '))
              .slice('Read-only start receipt (data): '.length));
            const entry = JSON.parse(readFileSync(start.path, 'utf8'));
            assert.deepEqual(entry, { version: 1, key: start.key, hash: start.sha256, value: attempt.binding });
            assert.equal(start.sha256, digest(attempt.binding));
            assert.equal(start.key, `${attempt.attemptId}:${mode === 'execute' ? 'intent' : 'reconcile'}`);
            const profileKey = { triage: 'planning', plan: 'planning', critique: 'review', 'draft-plan': 'planning', 'draft-critique': 'review',
              'verify-recovered-plan': 'planning',
              implement: 'implementation', review: 'review', proof: 'proof', assess: 'delivery',
              correct: 'implementation', 're-review': 'review',
              'publish-review': 'delivery', 'publish-re-review': 'delivery',
              validate: 'delivery', revalidate: 'delivery',
              'ready-check': 'review', ready: 'delivery', 'verify-ready': 'proof',
              'merge-check': 'review', ship: 'delivery', 'verify-merge': 'proof' }[attempt.phase];
            assert.equal(opts.model, profile.selections[profileKey].model);
            assert.equal(opts.reasoningEffort, attempt.selection.reasoningEffort);
            calls.push({ attempt, mode, prompt });
            const result = passed(attempt, risky);
            const observation = { label: opts.label, runId: ctx.runId,
              startedAt: Date.UTC(2026, 11, 6, 18, 0, calls.length),
              model: { resolved: opts.model }, reasoningEffort: { resolved: opts.reasoningEffort },
              consumedNanoAiu: attempt.phase === 'triage' ? 0 : attempt.scope.issue * 100_000_000 };
            agents.push(observation);
            try { return respond ? await respond({ attempt, mode, prompt, result, publications }) : result; }
            finally { observation.completedAt = observation.startedAt + 500; }
          },
        };
        native = { runId: ctx.runId, status: 'running' };
        nativeRuns.set(native.runId, native);
        return native;
      },
      getRun: async (id) => { assert(nativeRuns.has(id)); return nativeRuns.get(id); },
      getRunDetail,
      resume: async (id, options) => {
        assert.equal(id, native.runId);
        assert.equal(options.logPhaseNames, false);
        return settle();
      },
    },
  };
  let controller;
  const connect = () => {
    const storage = openJournal(path);
    journal = afterClaim ? { ...storage, claim(key, value) {
      const claimed = storage.claim(key, value);
      if (claimed) afterClaim(key, value);
      return claimed;
    } } : storage;
    workflow = defineDraftWorkflow(journal);
    controller = createController({ session, journal, workflow, feedbackProtocol: loop ? 1 : 0, panelProtocol: panel ? 1 : 0,
      ...(correctionLimit === undefined ? {} : { resolveProfile: async () => profile }) });
  };
  connect();
  return { invoke: (args, owner = invoker) => controller(args, owner), settle, connect, lenses,
    setMode: (next) => { mode = next; },
    async recordPreHostKickoff(owners) {
      const key = 'kickoff:test-owner/project#7';
      const binding = { scope, profile, feedback: true, humanInput: true, reportClock: true,
        validationProtocol: 1, requiredChecksOnly: true, owners };
      const fingerprint = digest(binding);
      assert(journal.claim(key, { version: 1, fingerprint, binding }));
      const run = await session.workflow.start(workflow, {
        args: { scope, fingerprint }, notifyOnComplete: true, logPhaseNames: false,
      });
      assert(journal.claim(`${key}:native`, { runId: run.runId, fingerprint }));
    },
    read: (key) => journal.read(key),
    claim: (key, value) => journal.claim(key, value),
    reviseNative(id, update) { nativeRuns.set(id, update(nativeRuns.get(id))); },
    recordLegacyCritique(item, { phaseRecords = [], nativeStatus = 'completed', nativeResult = {}, plan = {} } = {}) {
      const runId = 'legacy-critique';
      const key = `kickoff:${item.repository}#${item.issue}`;
      const binding = { scope: item, profile, feedback: true };
      const fingerprint = digest(binding);
      journal.claim(key, { version: 1, fingerprint, binding });
      journal.claim(`${key}:native`, { fingerprint, runId });
      const inputs = {};
      const reason = 'Verification does not cover the retry race';
      for (const phase of ['triage', 'plan', 'critique']) {
        const attempt = { attemptId: `${runId}:${phase}`, phase, scope: item,
          configFingerprint: profile.configFingerprint, inputs: { ...inputs },
          selection: profile.selections[phase === 'critique' ? 'review' : 'planning'] };
        attempt.binding = digest(attempt);
        const result = phase === 'critique' ? { attemptId: attempt.attemptId, binding: attempt.binding,
          status: 'blocked', reason } : passed(attempt, true);
        if (phase === 'plan') Object.assign(result.receipt, plan);
        if (result.receipt) inputs[phase] = result.receipt;
        journal.claim(`${attempt.attemptId}:intent`, attempt.binding);
        journal.claim(`${attempt.attemptId}:result`, result);
      }
      for (const [suffix, value] of phaseRecords) journal.claim(`${runId}:${suffix}`, value);
      nativeRuns.set(runId, { runId, status: nativeStatus, result: { status: 'blocked', phase: 'critique', reason, ...nativeResult } });
      return { runId, saved: () => [key, `${key}:native`, ...['triage', 'plan', 'critique'].flatMap((phase) =>
        ['intent', 'result'].map((suffix) => `${runId}:${phase}:${suffix}`))].map((key) => journal.read(key)) };
    },
    recordLegacyContinuation(binding, result, status = 'completed') {
      const key = `kickoff:${binding.scope.repository}#${binding.scope.issue}:continue`;
      const fingerprint = digest(binding);
      const runId = 'legacy-continuation';
      journal.claim(key, { version: 1, fingerprint, binding });
      journal.claim(`${key}:native`, { fingerprint, runId });
      nativeRuns.set(runId, { runId, status, result });
    },
    calls, logs, nativePhases, finishReports, questions, promotions, publications, workflow: () => workflow,
    get starts() { return starts; }, get limits() { return limits; } };
}
