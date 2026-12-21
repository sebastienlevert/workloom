import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createController, defineDraftWorkflow, pinProfile } from '../../com.github.copilot/extensions/factory-draft-runner/adapter.mjs';
import { digest, openJournal } from '../../com.github.copilot/extensions/factory-draft-runner/journal.mjs';
import { scopeAtBase } from '../../com.github.copilot/extensions/factory-draft-runner/private-base.mjs';
import { createCritiqueInputGate, handoffFailure } from '../../com.github.copilot/extensions/factory-draft-runner/private-critique.mjs';
import { issueKey } from '../../com.github.copilot/extensions/factory-draft-runner/runner.mjs';
import { readFactoryConfig } from '../../skills/factory/scripts/phase-config.mjs';
import { reviewPanelPolicy } from '../../skills/factory/scripts/review-panel.mjs';

export const hashBody = (text) => createHash('sha256').update(text, 'utf8').digest('hex');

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
export const privateEvidence = { issueBodySha256: 'a'.repeat(64), issueCreatedAt: '2026-12-05T18:00:00Z', issueLastEditedAt: null };
export const baseBaseline = {
  acceptance: privateEvidence.issueBodySha256, dependencies: 'b'.repeat(64), access: 'c'.repeat(64),
  destination: 'd'.repeat(64), policy: 'e'.repeat(64),
};

export function passed(attempt, risky) {
  const { scope } = attempt;
  const root = `https://${scope.host ?? 'github.com'}/${scope.repository}`;
  const pr = scope.issue + 5;
  const candidate = { ...target, baseSha: scope.baseSha, pr };
  const current = { ...candidate, head: attempt.inputs.correct?.head ?? candidate.head };
  const id = attempt.attemptId ?? attempt.phase;
  const marker = attempt.planMarker ?? (attempt.privateRecovery ? `${attempt.privateRecovery.runId}:plan` : id.replace(/:draft-plan(?:-\d+)?$/, ':plan'));
  const body = `<!-- workloom:plan:${marker} -->\n## Full plan\nRevision ${id}`;
  const draftPlan = attempt.inputs['draft-plan'];
  const receipts = {
    triage: { ready: true, title: `Clarify issue ${scope.issue} workflow choices`,
      ...(attempt.validationProtocol ? { validationMode: 'inline' } : {}),
      ...(attempt.panelProtocol ? { panelPolicy: reviewPanelPolicy(scope.baseSha, null) } : {}),
      ...(attempt.baseMovement ? { privateBase: { ...baseBaseline } } : {}),
      ...(scope.deliveryPolicy ? { deliveryPolicy: scope.deliveryPolicy } : {}) },
    'draft-plan': { body, fingerprint: hashBody(body), riskSignals: risky ? ['lifecycle'] : [] },
    'draft-critique': { planFingerprint: draftPlan?.fingerprint, accepted: true, source: 'observed draft critique',
      ...(attempt.privateRecovery ? { acceptanceSha256: attempt.privateRecovery.issueBodySha256 } : {}) },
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
  if (attempt.phase === 'revalidate-base') {
    const observedSha = attempt.inputs.movement.observation.observedSha;
    receipts['revalidate-base'] = { observedSha, mergeBaseSha: scope.baseSha, source: 'Independent native provider reads',
      triage: passed({ ...attempt, phase: 'triage', scope: scopeAtBase(scope, observedSha) }).receipt };
  }
  return { attemptId: attempt.attemptId, binding: attempt.binding, status: 'passed',
    receipt: { baseSha: scope.baseSha, ...receipts[attempt.phase],
      ...(['implement', 'correct'].includes(attempt.phase) && attempt.inputs.triage?.validationMode === 'separate'
        ? { validationState: 'pending' } : {}) } };
}

export async function harness(t, { risky = false, respond, failAdmission, projectUsage = (agents) => agents,
  mode = 'autopilot', answer, supportsInput = true, recoverCheckpoint, sendFollowUp, recoverPromotion, afterClaim,
  panel = false, lensResponse, observePanelCapacity = false, panelApproval, loop = false, correctionLimit, privateCritique = false,
  legacyReadFailure, rejectHandoff,
  typedEvents = (final) => [final], legacyEvents = (events) => events, eventPageSize = 100, journalReads,
  projectEvents = (events) => events, readEventPage = (page) => page, observeDetail = (detail) => detail,
  movement = false, legacyDrift, phaseStart = false, rejectPhaseStart, profileReaders, projectProfile = (profile) => profile,
  workerRecovery = false, recoveryEvents = (final) => [final], capability = false,
  agentic = false, decideAction, coordinatorAvailable = true, observeDecisionRoute, candidateEvidence, observeLens,
  nativeAssessmentSupport, now, rejectBeforeCritiqueInput = false, critiqueInputObservation,
  inlineCritiqueBaseline = false, skills, recordInlineCritiqueHistory = false } = {}) {
  const path = mkdtempSync(join(process.cwd(), '.workloom-draft-runner-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  let journal, workflow;
  const config = readFactoryConfig();
  if (correctionLimit !== undefined) config.limits.correctionCycles = correctionLimit;
  const models = [...new Set(Object.values(config.phases).map((phase) => phase.model))].map((modelId) => ({
    modelId, needsEnablement: false, reasoningEfforts: [...new Set([
      ...Object.values(config.phases).filter((phase) => phase.model === modelId)
        .flatMap(({ reasoningEffort, escalationEffort }) => [reasoningEffort, escalationEffort].filter(Boolean)),
      ...(modelId === 'gpt-6.2-sol' ? ['xhigh'] : []),
    ])],
  }));
  let unavailable;
  const model = {
    list: async () => ({ list: models.map(({ modelId: id }) => ({
      id, name: ({ 'gpt-6.2-astra': 'GPT-6.2 Astra', 'gpt-6.2-sol': 'GPT-6.2 Sol' })[id],
    })) }),
    getSelectionPolicy: async () => ({ ready: true, models: models.flatMap((entry) => {
      if (entry.modelId !== unavailable?.modelId) return [entry];
      return unavailable.effort === undefined ? [] : [{ ...entry,
        reasoningEfforts: entry.reasoningEfforts.filter((effort) => effort !== unavailable.effort) }];
    }) }),
  };
  const profile = await pinProfile(model, config);
  const calls = [], logs = [], finishReports = [], promotions = [], publications = new Map(), lenses = [], decisions = [];
  const questions = [];
  const human = { capabilities: { ui: { elicitation: supportsInput } }, ui: {
    async elicitation(form) {
      questions.push(form);
      return answer ? answer(form) : { action: 'accept', content: { decision: 'hold' } };
    },
  } };
  const agents = [], agentEvents = [];
  const critiqueInputGate = createCritiqueInputGate();
  let peak = 0;
  const live = (runId) => agents.filter((agent) => agent.runId === runId && agent.status === 'running');
  const enter = (agent) => {
    if (observePanelCapacity) assert(live(agent.runId).length < (limits?.maxConcurrentSubagents ?? 1),
      'Controller dispatched above native capacity');
    agents.push(agent);
    peak = Math.max(peak, live(agent.runId).length);
  };
  const getRunDetail = async (runId) => observeDetail({ runId, status: nativeRuns.get(runId)?.status,
    terminal: nativeRuns.get(runId)?.terminal,
    startedAt: Date.UTC(2026, 11, 6, 18),
    ...(observePanelCapacity && { approved: panelApproval ?? { maxConcurrentSubagents: limits?.maxConcurrentSubagents ?? 1 } }),
    liveAgentCount: workerRecovery || observePanelCapacity ? live(runId).length : 0,
    agents: projectUsage(agents.filter((agent) => agent.runId === runId)) });
  const eventLog = { async read({ agentIds, includeEphemeral, types, cursor, direction }) {
    const matching = projectEvents(agentEvents).filter(({ agentId, ephemeral, type }) =>
      (!agentIds || agentIds.includes(agentId)) && (includeEphemeral || !ephemeral) && (!types || types.includes(type)));
    const offset = Number(cursor ?? 0);
    const next = offset + eventPageSize;
    const page = direction === 'backward'
      ? matching.slice(Math.max(0, matching.length - next), Math.max(0, matching.length - offset))
      : matching.slice(offset, next);
    return readEventPage({ cursorStatus: 'ok', hasMore: next < matching.length, cursor: String(next), events: page });
  } };
  const getRun = async (id) => { assert(nativeRuns.has(id)); return nativeRuns.get(id); };
  let ctx, native, limits, starts = 0;
  const observeWorker = (opts, attempt) => ({
    label: opts.label, runId: ctx.runId, agentId: `agent-${calls.length + 1}`,
    toolCallId: `native-tool-${calls.length + 1}`, status: 'running',
    startedAt: Date.UTC(2026, 11, 6, 18, 0, calls.length + 1),
    model: { resolved: opts.model }, reasoningEffort: { resolved: opts.reasoningEffort },
    consumedNanoAiu: attempt?.phase === 'triage' ? 0 : (attempt?.scope.issue ?? scope.issue) * 100_000_000,
  });
  const completeWorker = (observation) => {
    observation.completedAt = observation.startedAt + 500;
    observation.status = 'completed';
  };
  const nativeRuns = new Map();
  const nativePhases = [];
  async function settle() {
    try {
      native = { runId: ctx.runId, attempt: native.attempt, status: 'completed', result: await workflow.run(ctx) };
    } catch (error) {
      native = { runId: ctx.runId, attempt: native.attempt, status: error.code === 'paused' ? 'paused' : 'halted',
        ...(error.checkpoint && { terminal: { pauseInfo: { type: 'checkpoint', key: error.checkpoint } } }) };
    }

    nativeRuns.set(native.runId, native);
    return native;
  }

  const session = {
    ...human, sessionId: invoker.sessionId, rpc: { model, mode: { get: async () => mode }, eventLog, skills },
    workflow: {
      start: async (definition, options) => {
        assert.equal(definition, workflow);
        assert.equal(options.notifyOnComplete, true);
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
          session: { ...human, sessionId: invoker.sessionId, rpc: { eventLog, model, skills }, workflow: { getRunDetail, getRun }, send: sendFollowUp,
            log: async (message) => { finishReports.push(message); } },
          pause: async (checkpoint) => { throw Object.assign(new Error('Paused'), { code: 'paused', checkpoint }); },
          agents: coordinatorAvailable ? { 'workloom-coordinator-v1': { id: 'workflow-restricted-coordinator' } } : {},
          agent: async (prompt, opts) => {
            if (opts.agent) {
              assert.equal(opts.agent, ctx.agents['workloom-coordinator-v1']);
              assert.equal(opts.model, profile.selections.coordinator.model);
              assert.equal(opts.reasoningEffort, profile.selections.coordinator.reasoningEffort);
              const snapshot = JSON.parse(prompt.split('\n').find((line) => line.startsWith('Verified snapshot: '))
                .slice('Verified snapshot: '.length));
              decisions.push(snapshot);
              const observation = { runId: ctx.runId, label: opts.label, agentId: `decision-${agents.length}`,
                toolCallId: `decision-call-${agents.length}`, status: 'running', startedAt: Date.UTC(2026, 11, 6, 18, 0),
                model: { resolved: opts.model }, reasoningEffort: { resolved: opts.reasoningEffort } };
              enter(observation);
              try {
                const proposal = await decideAction?.(snapshot, { prompt, schema: opts.schema });
                const { agentId, toolCallId } = observation;
                agentEvents.push({ agentId, id: `${agentId}-start`, type: 'subagent.started', data: { toolCallId } });
                if (proposal != null) agentEvents.push({ agentId, id: `${agentId}-reply`, type: 'assistant.message',
                  data: { content: JSON.stringify(proposal) } });
                agentEvents.push({ agentId, id: `${agentId}-end`, type: 'subagent.completed', data: { toolCallId, totalToolCalls: 0 } });
                return proposal;
              }
              finally {
                observation.status = 'completed';
                observation.completedAt = observation.startedAt + 500;
              }
            }
            if (opts.label.includes(':lens:')) {
              const subject = JSON.parse(prompt.split('\n').find((line) => line.startsWith('Bound review lens: '))
                .slice('Bound review lens: '.length));
              assert.equal(opts.model, profile.selections.review.model);
              const observation = { runId: ctx.runId, label: opts.label, agentId: `lens-${agents.length}`,
                toolCallId: `lens-call-${agents.length}`, status: 'running', startedAt: Date.UTC(2026, 11, 6, 18, 0),
                consumedNanoAiu: 200_000_000, model: { resolved: opts.model },
                reasoningEffort: { resolved: opts.reasoningEffort } };
              enter(observation);
              lenses.push({ subject, prompt, label: opts.label, observation });
              const result = { version: 1, lens: subject.lens.id, binding: subject.binding, candidate: subject.candidate,
                summary: 'The trace covered restart and state ownership.',
                ...(subject.intakeVersion === 3 && { verdict: 'clean', coverage: 'Traced restart through the retained owner.',
                  assessment: 'Resume retained the original owner.', checks: 'Fixture observed restart; production behavior untested.' }) };
              try {
                if (subject.priorFindings && subject.lens.id === 'architecture') result.dispositions = subject.priorFindings.map(({ id }) =>
                  ({ id, state: 'resolved', evidence: 'Verified on corrected fixture head.' }));
                const reply = lensResponse ? await lensResponse(subject, result, observation) : result;
                return subject.intakeVersion === 3 && reply?.finding
                  ? { ...reply, verdict: 'changes_requested', finding: { severity: 'P1', ...reply.finding } } : reply;
              } finally {
                observation.status = 'completed';
                observation.completedAt = observation.startedAt + 500;
              }
            }
            if (opts.label.endsWith(':checkpoint-recovery')) return recoverCheckpoint(prompt);
            if (opts.label.endsWith(':promotion-recovery-v1')) {
              const data = JSON.parse(prompt.split('\n').find((line) => line.startsWith('Bound promotion data: '))
                .slice('Bound promotion data: '.length));
              const { scope, promotion, binding, recovery } = data;
              if (recovery.path) assert.deepEqual(JSON.parse(readFileSync(recovery.path, 'utf8')),
                { version: 1, key: recovery.key, hash: recovery.hash, value: binding });
              else {
                assert(!prompt.includes(path));
                const { fingerprint, ...payload } = recovery;
                assert.equal(fingerprint, digest(payload));
                assert.equal(payload.mode, 'observe');
                assert.equal(payload.label, opts.label);
                assert.equal(payload.runId, ctx.runId);
                assert.equal(payload.predecessorFingerprint, digest(promotion));
              }
              const selection = data.selection ?? profile.selections.planning;
              assert.equal(opts.model, selection.model);
              assert.equal(opts.reasoningEffort, selection.reasoningEffort);
              promotions.push({ data, prompt });
              const receipt = { binding, actor: scope.actor, issue: scope.issue, baseSha: scope.baseSha, branch: scope.branch,
                pr: promotion.candidate.pr, head: promotion.candidate.head, planCommentId: promotion.plan.commentId,
                planFingerprint: promotion.plan.fingerprint, proofCommentId: promotion.proof.commentId,
                ...(promotion.plan.acceptanceSha256 && { acceptanceSha256: promotion.plan.acceptanceSha256 }),
                proofFingerprint: 'f'.repeat(64), verified: true };
              const result = recoverPromotion ? await recoverPromotion(receipt) : receipt;
              return result && recovery.fingerprint ? { phaseStartFingerprint: recovery.fingerprint, ...result } : result;
            }
            let gatedWorker;
            if (prompt.startsWith('Private Plan Critique input gate.')) {
              const label = 'Controller-checked binding (data): ';
              const binding = JSON.parse(prompt.split('\n').find((line) => line.startsWith(label)).slice(label.length));
              const { handoffFingerprint, ...ids } = binding;
              const attempt = { ...ids, phase: 'draft-critique',
                selection: { model: opts.model, reasoningEffort: opts.reasoningEffort } };
              const { agentId, toolCallId } = gatedWorker = observeWorker(opts);
              enter(gatedWorker);
              const event = (id, type, data) => ({ agentId, id: `${agentId}-${id}`, type, data });
              const final = (reply) => event('reply', 'assistant.message', { content: JSON.stringify(reply) });
              const settled = (reply) => {
                calls.push({ attempt, mode: 'execute', prompt });
                completeWorker(gatedWorker);
                return reply;
              };
              if (rejectBeforeCritiqueInput) {
                const reply = { ...binding, handoffFingerprint: rejectHandoff?.(binding) ?? handoffFingerprint,
                  status: 'blocked', disposition: 'handoff-unusable', reason: handoffFailure };
                agentEvents.push(...typedEvents(final(reply), { attempt, observation: gatedWorker }));
                return settled(reply);
              }
              const args = { action: 'critique-input', handoffFingerprint };
              const invocation = { sessionId: invoker.sessionId, agentId,
                toolName: 'workloom_factory_runner', toolCallId: `input-${agentId}` };
              const skillArgs = { skill: 'review' };
              const skillCall = { toolCallId: `skill-${agentId}`, toolName: 'skill', arguments: skillArgs };
              const registration = new URL('../../skills/review/SKILL.md', import.meta.url);
              const request = (call) => ({ content: '', toolRequests: [{ name: call.toolName, type: 'function',
                toolCallId: call.toolCallId, arguments: call.arguments }] });
              const inputCall = { toolCallId: invocation.toolCallId, toolName: invocation.toolName, arguments: args };
              const bootstrap = { sessionId: 'child-logical-session', agentId, agentType: 'code-review',
                parentAgentId: 'coordinator', cwd: scope.worktree, timestamp: 'fixture-time', prompt };
              const promptHook = (hookType, input) => {
                const data = { hookType, hookInvocationId: `${agentId}-${hookType}`, parentToolCallId: toolCallId };
                return [event(`${hookType}-start`, 'hook.start', { ...data, input }),
                  event(`${hookType}-end`, 'hook.end', { ...data, success: true })];
              };
              const events = [
                event('start', 'subagent.started', { toolCallId, agentName: bootstrap.agentType }),
                ...promptHook('userPromptSubmitted', bootstrap),
                ...promptHook('userPromptTransformed', { ...bootstrap, transformedPrompt: prompt }),
                event('skill-request', 'assistant.message', request(skillCall)),
                event('skill-start', 'tool.execution_start', skillCall),
                event('skill-invoked', 'skill.invoked', { name: 'review', path: fileURLToPath(registration),
                  content: readFileSync(registration, 'utf8') }),
                event('skill-complete', 'tool.execution_complete', { toolCallId: skillCall.toolCallId, success: true }),
                event('input-request', 'assistant.message', request(inputCall)),
                event('input-start', 'tool.execution_start', inputCall),
              ];
              const observed = critiqueInputObservation?.({ prompt, attempt, args, invocation, events }) ?? {};
              agentEvents.push(...(observed.events ?? events));
              const input = await critiqueInputGate.read(args, observed.invocation ?? invocation);
              await observed.check?.(input, () => critiqueInputGate.read(args, invocation));
              agentEvents.push(event('input-complete', 'tool.execution_complete', { toolCallId: inputCall.toolCallId, success: Boolean(input) }));
              if (!input) {
                const reply = observed.reply ?? { ...binding, status: 'blocked', reason: 'No verified Review procedure.' };
                agentEvents.push(final(reply), event('end', 'subagent.completed', { toolCallId, totalToolCalls: 2 }));
                return settled(reply);
              }
              prompt = input;
            }
            const attempt = JSON.parse(prompt.split('\n').find((line) => line.startsWith('Bound input (data): '))
              .slice('Bound input (data): '.length));
            const mode = opts.label.split(':').at(-1);
            const tokenLabel = 'Controller-checked reply token: ';
            const token = prompt.split('\n').find((line) => line.startsWith(tokenLabel))?.slice(tokenLabel.length);
            const inline = 'Controller-verified private critique start (data): ';
            const startLine = prompt.split('\n').find((line) => line.startsWith(inline));
            const phaseStartLabel = 'Controller-verified phase start (data): ';
            const packetLine = prompt.split('\n').find((line) => line.startsWith(phaseStartLabel));
            const startLabel = 'Read-only start receipt (data): ';
            const nativeAssessment = opts.schema.required.length === 1 && opts.schema.required[0] === 'status';
            let handoff, start, packet;
            if (nativeAssessment) {
              assert.equal(attempt.phase, 'assess');
              assert.equal(mode, 'execute');
              assert(!token && !packetLine && !prompt.includes(startLabel) && !prompt.includes(path));
              assert.match(prompt, /Omit attemptId, binding and phaseStartFingerprint/);
              packet = journal.read(`${attempt.attemptId}:phase-start:execute`);
            } else if (token) {
              assert(!packetLine && !prompt.includes(startLabel) && !prompt.includes(path));
              assert(!Object.hasOwn(attempt, 'configFingerprint') && !Object.hasOwn(attempt, 'selection'));
              assert.equal(token, journal.read(opts.label.includes(':worker-recovery:')
                ? opts.label : `${attempt.attemptId}:phase-start:${mode}`).fingerprint);
              Object.assign(attempt, { workerRecoveryProtocol: 1, validationProtocol: 1,
                ...(panel && { panelProtocol: 1 }), ...(movement && { baseMovement: 1 }) });
            } else if (startLine) {
              assert.equal(attempt.phase, 'draft-critique');
              assert(!prompt.includes(startLabel));
              handoff = JSON.parse(startLine.slice(inline.length));
              const { fingerprint, ...payload } = handoff;
              assert.equal(fingerprint, digest(payload));
              assert.deepEqual(payload, { version: 1, runId: ctx.runId, label: opts.label, mode: 'execute',
                attemptId: attempt.attemptId, binding: attempt.binding, baseSha: attempt.scope.baseSha,
                planFingerprint: hashBody(attempt.inputs['draft-plan'].body),
                start: { version: 1, key: `${attempt.attemptId}:intent`, hash: digest(attempt.binding), value: attempt.binding } });
            } else if (packetLine) {
              assert(!prompt.includes(startLabel));
              assert(!prompt.includes(path));
              packet = JSON.parse(packetLine.slice(phaseStartLabel.length));
              const { fingerprint, ...payload } = packet;
              assert.equal(fingerprint, digest(payload));
              assert.equal(payload.runId, ctx.runId);
              assert.equal(payload.attemptId, attempt.attemptId);
              assert.equal(payload.label, opts.label);
              assert.equal(payload.mode, mode);
              assert.equal(payload.inputsFingerprint, digest(attempt.inputs));
              assert.equal(payload.intentHash, digest(attempt.binding));
              assert.equal(payload.reservationHash, digest(attempt.binding));
            } else {
              assert.equal(journal.read(`${attempt.attemptId}:intent`), attempt.binding);
              start = JSON.parse(prompt.split('\n').find((line) => line.startsWith(startLabel)).slice(startLabel.length));
              journalReads?.push(attempt.phase);
              const entry = JSON.parse(readFileSync(start.path, 'utf8'));
              assert.deepEqual(entry, { version: 1, key: start.key, hash: start.sha256, value: attempt.binding });
              assert.equal(start.key, `${attempt.attemptId}:${mode === 'execute' ? 'intent' : 'reconcile'}`);
            }
            const profileKey = { triage: 'planning', plan: 'planning', critique: 'review', 'draft-plan': 'planning', 'draft-critique': 'review',
              'revalidate-base': 'planning',
              'verify-recovered-plan': 'planning',
              implement: 'implementation', review: 'review', proof: 'proof', assess: 'delivery',
              correct: 'implementation', 're-review': 'review',
              'publish-review': 'delivery', 'publish-re-review': 'delivery',
              validate: 'delivery', revalidate: 'delivery',
              'ready-check': 'review', ready: 'delivery', 'verify-ready': 'proof',
              'merge-check': 'review', ship: 'delivery', 'verify-merge': 'proof' }[attempt.phase];
            if (attempt.selection?.profileSource) assert.equal(attempt.selection.phase, profileKey);
            else assert.equal(opts.model, profile.selections[profileKey].model);
            if (!token) {
              const selection = attempt.selection ?? profile.selections[profileKey];
              assert.equal(opts.model, selection.model);
              assert.equal(opts.reasoningEffort, selection.reasoningEffort);
            }
            const observation = gatedWorker ?? observeWorker(opts, attempt);
            if (!gatedWorker) enter(observation);
            calls.push({ attempt, mode, prompt, handoff, packet, ...(nativeAssessment && { nativeAssessment: true }) });
            const result = passed(attempt, risky);
            try {
              const response = respond ? await respond({ attempt, mode, prompt, result, publications, handoff, packet }) : result;
              if (nativeAssessment) return response;
              if (token) {
                const reply = response && { phaseStartFingerprint: token, ...response };
                const final = { agentId: observation.agentId, type: 'assistant.message',
                  id: `reply-${observation.agentId}`, data: { content: JSON.stringify(reply ?? null) } };
                agentEvents.push(...recoveryEvents(final, { attempt, mode, result: { phaseStartFingerprint: token, ...result } }));
                return reply;
              }
              if (start && ['draft-critique', 'implement'].includes(attempt.phase) && response?.status === 'blocked' && legacyReadFailure) {
                const { agentId } = observation;
                const data = { toolCallId: 'view-start', toolName: 'view', readOnly: true, arguments: { path: start.path } };
                agentEvents.push(...legacyEvents([
                  { agentId, id: `request-${agentId}`, type: 'assistant.message', data: { content: '', toolRequests: [
                    { toolCallId: data.toolCallId, name: 'view', type: 'function', arguments: data.arguments },
                  ] } },
                  { agentId, id: `start-${agentId}`, type: 'tool.execution_start', data },
                  { agentId, id: `failed-${agentId}`, type: 'tool.execution_complete', data: {
                    toolCallId: data.toolCallId, success: false, error: { code: legacyReadFailure } } },
                  { agentId, id: `reply-${agentId}`, type: 'assistant.message', data: { content: JSON.stringify(response) } },
                ]));
              }
              if (start && !attempt.baseMovement && ['draft-plan', 'draft-critique'].includes(attempt.phase) &&
                response?.status === 'blocked' && legacyDrift) {
                const { agentId } = observation;
                const read = { toolCallId: 'view-intent', toolName: 'view', readOnly: true, arguments: { path: start.path } };
                const base = { toolCallId: 'read-base', toolName: 'powershell', readOnly: true, arguments: {
                  command: `gh api --hostname ${attempt.scope.host ?? 'github.com'} repos/${attempt.scope.repository}/branches/${attempt.scope.base} --jq .commit.sha`,
                } };
                agentEvents.push(...legacyEvents([
                  ...[read, base].flatMap((data) => [
                    { agentId, id: `request-${data.toolCallId}`, type: 'assistant.message', data: { content: '', toolRequests: [
                      { toolCallId: data.toolCallId, name: data.toolName, type: 'function', arguments: data.arguments },
                    ] } },
                    { agentId, id: `start-${data.toolCallId}`, type: 'tool.execution_start', data },
                    { agentId, id: `finish-${data.toolCallId}`, type: 'tool.execution_complete', data: {
                      toolCallId: data.toolCallId, success: true, result: { content: data === base ? legacyDrift : 'Verified intent' },
                    } },
                  ]),
                  { agentId, id: `reply-${agentId}`, type: 'assistant.message', data: { content: JSON.stringify(response) } },
                ]));
              }
              if (packet && response) {
                const reply = { phaseStartFingerprint: rejectPhaseStart?.(packet) ?? packet.fingerprint, ...response };
                if (reply.disposition === 'start-unusable' || response.status === 'blocked' && attempt.baseMovement &&
                  (attempt.phase === 'revalidate-base' || response.receipt?.disposition === 'base-moved')) {
                  agentEvents.push(...typedEvents({ agentId: observation.agentId, type: 'assistant.message',
                    id: `reply-${observation.agentId}`, data: { content: JSON.stringify(reply) } }, { attempt, packet, observation }));
                }
                return reply;
              }
              if (!handoff && response?.status === 'blocked' && attempt.baseMovement &&
                (attempt.phase === 'revalidate-base' || response.receipt?.disposition === 'base-moved')) {
                const { agentId } = observation;
                agentEvents.push({ agentId, id: `reply-${agentId}`, type: 'assistant.message',
                  data: { content: JSON.stringify(response) } });
              }
              if (!handoff || !response) return response;
              const reply = { handoffFingerprint: rejectHandoff?.(handoff) ?? handoff.fingerprint, ...response };
              const recordInline = recordInlineCritiqueHistory && attempt.privateCritiqueInline !== undefined;
              if (gatedWorker || recordInline || attempt.privateCritiqueProtocol === 3 || response.disposition === 'handoff-unusable' ||
                  response.receipt?.disposition === 'base-moved') {
                const { agentId, toolCallId } = observation;
                const final = { agentId, type: 'assistant.message',
                  id: `reply-${agentId}`, data: { content: JSON.stringify(reply) } };
                const events = typedEvents(final, { attempt, observation });
                if (gatedWorker || (recordInline || attempt.privateCritiqueProtocol === 3) &&
                    !response.disposition && !response.receipt?.disposition) {
                  const starterCalls = agentEvents.filter((event) => event.agentId === agentId &&
                    event.type === 'tool.execution_start').length;
                  agentEvents.push(...(gatedWorker ? [] :
                    [{ agentId, id: `start-${agentId}`, type: 'subagent.started', data: { toolCallId } }]),
                    ...events, { agentId, id: `end-${agentId}`, type: 'subagent.completed',
                      data: { toolCallId, totalToolCalls: starterCalls +
                        events.filter(({ type }) => type === 'tool.execution_start').length } });
                } else agentEvents.push(...events);
              }
              return reply;
            } finally { completeWorker(observation); }
          },
        };
        native = { runId: ctx.runId, attempt: 1, status: 'running' };
        nativeRuns.set(native.runId, native);
        return native;
      },
      getRun,
      getRunDetail,
      resume: async (id, options) => {
        assert.equal(id, native.runId);
        assert.equal(options.logPhaseNames, false);
        native = { runId: id, status: 'running', attempt: (native.attempt ?? 1) + 1 };
        nativeRuns.set(id, native);
        return settle();
      },
    },
  };
  let controller;
  const connect = (privateProtocol = privateCritique === 'current' ? undefined : privateCritique === 'default' ? 2 : privateCritique ? 1 : 0,
    assessmentSupport = nativeAssessmentSupport, preferInline = inlineCritiqueBaseline) => {
    const storage = openJournal(path);
    journal = afterClaim ? { ...storage, claim(key, value) {
      const claimed = storage.claim(key, value);
      if (claimed) afterClaim(key, value, storage.pathFor(key));
      return claimed;
    } } : storage;
    workflow = defineDraftWorkflow(journal, undefined, {
      observeDecisionRoute, candidateEvidence: candidateEvidence ?? (async () => 'a'.repeat(64)), observeLens, now,
      nativeAssessmentSupport: assessmentSupport, critiqueInputGate,
    });
    controller = createController({ session, journal, workflow, feedbackProtocol: loop ? 1 : 0, panelProtocol: panel ? 1 : 0,
      schedulePanels: observePanelCapacity, coordinationEnabled: agentic,
      privateCritiqueProtocol: privateProtocol,
      phaseStartProtocol: phaseStart ? 1 : 0,
      baseMovement: movement ? 1 : 0, workerRecoveryProtocol: workerRecovery ? 1 : 0,
      capabilityProtocol: capability ? 1 : 0,
      nativeAssessmentSupport: assessmentSupport,
      inlineCritiqueBaseline: preferInline,
      ...(profileReaders ? { profileReaders: { homeDirectory: () => path, ...profileReaders } }
        : { resolveProfile: async () => projectProfile(profile) }) });
  };
  connect();
  return { invoke: (args, owner = invoker) => controller(args, owner), settle, connect, lenses, decisions,
    setUnavailable: (modelId, effort) => { unavailable = { modelId, effort }; },
    setMode: (next) => { mode = next; },
    patchResult: (fields) => Object.assign(native.result, fields),
    async recordPinnedKickoff(item, owners, protocols) {
      const key = issueKey(item);
      const binding = { scope: item, profile, feedback: true, humanInput: true, reportClock: true,
        validationProtocol: 1, requiredChecksOnly: true, owners, ...protocols };
      const fingerprint = digest(binding);
      assert(journal.claim(key, { version: 1, fingerprint, binding }));
      const run = await session.workflow.start(workflow, {
        args: { scope: item, fingerprint }, notifyOnComplete: true, logPhaseNames: false,
      });
      assert(journal.claim(`${key}:native`, { runId: run.runId, fingerprint }));
    },
    read: (key) => journal.read(key),
    claim: (key, value) => journal.claim(key, value),
    keys: (prefix) => journal.keysWithPrefix(prefix),
    reviseNative(id, update) { nativeRuns.set(id, update(nativeRuns.get(id))); },
    recordLegacyCritique(item, { phaseRecords = [], nativeStatus = 'completed', nativeResult = {}, plan = {}, humanInput } = {}) {
      const runId = 'legacy-critique';
      const key = `kickoff:${item.repository}#${item.issue}`;
      const binding = { scope: item, profile, feedback: true, ...(humanInput && { humanInput }) };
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
    profile, path, journal: () => journal,
    get starts() { return starts; }, get limits() { return limits; }, get peak() { return peak; } };
}
