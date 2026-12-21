import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import MarkdownIt from 'markdown-it';
import { createController, defineDraftWorkflow, factoryPostOwner, legacySourceOwner, pinnedOwnerInstructions } from '../com.github.copilot/extensions/factory-draft-runner/adapter.mjs';
import { observeHoldCheckout } from '../com.github.copilot/extensions/factory-draft-runner/hold-checkout.mjs';
import { digest, openJournal } from '../com.github.copilot/extensions/factory-draft-runner/journal.mjs';
import { handoffFailure } from '../com.github.copilot/extensions/factory-draft-runner/private-critique.mjs';
import { phaseStartFailure, phaseResultFailure, workerStartFailure } from '../com.github.copilot/extensions/factory-draft-runner/phase-start.mjs';
import { scopeAtBase } from '../com.github.copilot/extensions/factory-draft-runner/private-base.mjs';
import { describeProgress, formatOverview, localTimestamp } from '../com.github.copilot/extensions/factory-draft-runner/progress.mjs';
import { issueKey, repairIdentity, runFactory } from '../com.github.copilot/extensions/factory-draft-runner/runner.mjs';
import { batchItemId, bindBatch } from '../com.github.copilot/extensions/factory-draft-runner/batch.mjs';
import { readDeliveryPolicy } from '../skills/factory/scripts/delivery-policy.mjs';
import { reviewPanelPolicy } from '../skills/factory/scripts/review-panel.mjs';
import { routingGit } from './helpers/factory-routing.mjs';
import { scope, select, invoker, target, planHash, mergeScope, mergeCommit, privateEvidence, baseBaseline,
  hashBody, passed, harness } from './helpers/factory-draft-harness.mjs';

const privateFinding = { cause: 'journal-owner', observation: 'The reviewer owns a controller-side file read.',
  expected: 'The controller verifies its own journal.', correction: 'Pass the checked receipt to the reviewer.',
  source: 'Controller dispatch and native reviewer trace' };

function nativeProgramCall(message) {
  const [request] = message.data.toolRequests;
  const callId = `program-${request.toolCallId}`;
  request.caller = { type: 'program', callerId: callId };
  const fn = { type: 'function_call', id: `function-item-${request.toolCallId}`, call_id: request.toolCallId,
    name: request.name, arguments: JSON.stringify(request.arguments), status: 'in_progress',
    caller: { caller_id: callId, type: 'program' } };
  message.data.serverTools = { provider: 'openai-responses', items: [
    { type: 'program', id: `program-item-${request.toolCallId}`, call_id: callId, code: 'opaque program',
      fingerprint: 'opaque fingerprint' }, fn,
  ] };
  return { fn, output: { ...message, id: `output-${message.id}`, data: { content: '',
    messageId: `output-${message.data.messageId ?? message.id}`,
    serverTools: { provider: 'openai-responses', items: [
      { type: 'program_output', id: `output-item-${request.toolCallId}`, call_id: callId,
        result: 'opaque output', status: 'completed' },
    ] } } } };
}
const freshPrivateRetry = { action: 'retry', scope: { ...scope, authorityRef: 'user-turn-2' }, retryEvidence: privateEvidence };
const baseB = '2'.repeat(40);
const baseC = '3'.repeat(40);

function baseMoved(attempt, observedSha) {
  return { attemptId: attempt.attemptId, binding: attempt.binding, status: 'blocked',
    reason: 'The verified target tip advanced before a write.', receipt: { version: 1, disposition: 'base-moved',
      baseSha: attempt.scope.baseSha, observedSha, noWriteAttempted: true, source: 'Verified bound ref read' } };
}

function privateRejection(result) {
  return { ...result, receipt: { ...result.receipt, accepted: false, feedback: privateFinding } };
}

function privateBlock({ attemptId, binding }, reason, typed = false) {
  return { attemptId, binding, status: 'blocked', reason, ...(typed ? { disposition: 'handoff-unusable' } : {}) };
}

async function testPrivateCritique(suite) {
  const reviewSkillLoad = ({ agentId }) => {
    const toolCallId = `skill-${agentId}`;
    const args = { skill: 'review' };
    return [
      { agentId, id: `request-${toolCallId}`, type: 'assistant.message',
        data: { content: '', toolRequests: [{ toolCallId, name: 'skill', type: 'function', arguments: args }] } },
      { agentId, id: `start-${toolCallId}`, type: 'tool.execution_start', ephemeral: true,
        data: { toolCallId, toolName: 'skill', arguments: args } },
      { agentId, id: `finish-${toolCallId}`, type: 'tool.execution_complete', data: { toolCallId, success: true } },
    ];
  };

  await suite.test('fresh v2 handoff failures diagnose observed evidence but cannot authorize retry', async (t) => {
    const path = fileURLToPath(new URL('../skills/review/SKILL.md', import.meta.url));
    const content = readFileSync(path, 'utf8');
    const canary = 'private-142-evidence-canary';
    const observed = new Map();
    const cases = {
      'matching': 'history-completeness-unverified',
      'matching native program': 'history-completeness-unverified',
      'hidden denial': 'history-completeness-unverified',
      'mismatched startup': 'unexpected-activity',
      'incomplete startup': 'unexpected-activity',
      'late configuration': 'unexpected-activity',
      'cancelled suffix': 'reviewer-cancelled',
      'wrong launch call': 'reviewer-identity-invalid',
      'foreign event owner': 'reviewer-identity-invalid',
      'wrong Review source': 'review-provenance-mismatch',
      'wrong Review bytes': 'review-provenance-mismatch',
      'inline owner sent as registered Review': 'review-provenance-mismatch',
      'name-only Review': 'review-provenance-unverified',
      'unmatched stream': 'unexpected-activity',
      'unmatched turn': 'unexpected-activity',
      'visible denial': 'permission-activity',
      'unknown activity': 'unexpected-activity',
      'malformed page': 'history-completeness-unverified',
      'missing settlement': 'history-completeness-unverified',
      'malformed reply': 'terminal-reply-invalid',
      'foreign handoff': 'handoff-binding-invalid',
      'changed draft': 'handoff-binding-invalid',
    };
    for (const [name, expected] of Object.entries(cases)) await t.test(name, async (t) => {
      const pages = [];
      observed.set(name, pages);
      const h = await harness(t, { loop: true, risky: true, privateCritique: 'default', eventPageSize: 2,
        rejectBeforeCritiqueInput: true,
        rejectHandoff: name === 'foreign handoff' ? () => 'f'.repeat(64) : undefined,
        afterClaim(key, _value, entryPath) {
          if (name !== 'changed draft' || key !== 'native-run:draft-critique:handoff') return;
          const draftPath = join(dirname(entryPath), `${digest('native-run:draft-plan:result')}.json`);
          const entry = JSON.parse(readFileSync(draftPath, 'utf8'));
          entry.value.receipt.body += `\n${canary}`;
          writeFileSync(draftPath, JSON.stringify({ ...entry, hash: digest(entry.value) }));
        },
        projectEvents: (events) => name === 'hidden denial'
          ? events.filter((event) => event.type !== 'permission.completed') : events,
        readEventPage(page) {
          pages.push(JSON.stringify(page));
          if (name === 'malformed page') return { ...page, cursorStatus: 'expired' };
          if (name === 'foreign event owner') return { ...page,
            events: page.events.map((event) => ({ ...event, agentId: canary })) };
          return page;
        },
        typedEvents(final, { attempt, observation }) {
          const event = (id, type, data, ephemeral = false) => ({ ...final, id, type, data, ...(ephemeral && { ephemeral }) });
          const callId = observation.toolCallId;
          assert.notEqual(callId, final.agentId);
          const first = event('start', 'subagent.started', { toolCallId: callId });
          const last = event('settled', 'subagent.completed', {
            toolCallId: name === 'wrong launch call' ? final.agentId : callId,
            ...(name === 'cancelled suffix' && { cancelled: true }),
          });
          const reply = { ...final, data: { ...final.data, messageId: 'reply', turnId: 'critique', parentToolCallId: callId } };
          if (name === 'malformed reply') reply.data.content = canary;
          const [request, ...skill] = reviewSkillLoad(final);
          request.data.messageId = 'load-review';
          const output = name === 'matching native program' ? nativeProgramCall(request).output : undefined;
          const invocation = event('invoked', 'skill.invoked', { name: 'review', ...(
            name === 'name-only Review' ? {} : {
              path: name === 'wrong Review source' ? `${path}.${canary}` : path,
              content: name === 'wrong Review bytes' ? `${content}\n${canary}` :
                name === 'inline owner sent as registered Review'
                  ? readFileSync(new URL('../skills/review/exact-factory-owner.md', import.meta.url), 'utf8') : content,
            }) });
          const extra = name.endsWith('denial')
            ? [event('denied', 'permission.completed', { requestId: canary, result: { kind: 'denied' } }, true)]
            : name === 'unknown activity' ? [event('unknown', 'host.unrecognized', { content: canary })] : [];
          const { model, reasoningEffort } = attempt.selection;
          const startup = [
            event('configured', 'subagent.configured', { model, reasoningEffort, multiTurn: true }),
            ...(name === 'incomplete startup' ? [] : [
              event('model-change', 'session.model_change', { newModel: model, source: 'agent',
                reasoningEffort: name === 'mismatched startup' ? 'low' : reasoningEffort }),
            ]),
          ];
          const turn = event('turn-start', 'assistant.turn_start', { turnId: 'critique' });
          return [first, ...(name === 'late configuration' ? [turn, ...startup] : [...startup, turn]),
            request, ...skill, invocation, ...(output ? [output] : []), ...extra,
            event('reply-start', 'assistant.message_start', { messageId: 'reply' }, true),
            event('reply-delta', 'assistant.message_delta', {
              messageId: name === 'unmatched stream' ? 'other-message' : 'reply', deltaContent: reply.data.content,
            }, true), reply,
            event('turn-end', 'assistant.turn_end', { turnId: name === 'unmatched turn' ? 'foreign' : 'critique' }),
            ...(name === 'missing settlement' ? [] : [last])];
        } });
      const { runId } = await h.invoke({ action: 'start', scope });
      assert.equal(h.read(issueKey(scope)).binding.privateCritiqueProtocol, 2);
      const settled = await h.settle();
      assert.equal(settled.result.status, 'blocked');
      assert.match(settled.result.reason, new RegExp(`^${expected}:`));
      h.connect();
      const status = await h.invoke({ action: 'status', ...select });
      if (name !== 'changed draft') assert.equal(status.timeline.at(-1).status, 'blocked');
      assert.equal(h.questions.length, 0);
      for (const output of [status, h.logs, h.finishReports]) {
        const displayed = JSON.stringify(output);
        assert(displayed.includes(expected));
        assert(!displayed.includes(canary) && !displayed.includes('## Full plan'));
      }
      assert.equal((await h.invoke(freshPrivateRetry)).status, 'blocked');
      await assert.rejects(h.invoke({ action: 'resume', ...select }), /not settled and resumable/);
      assert.equal(h.starts, 1);
      assert.equal(h.calls.filter(({ attempt }) => attempt.phase === 'draft-critique').length, name === 'changed draft' ? 0 : 1);
      for (const suffix of ['private-critique-retry-v1', 'draft-plan-2:intent', 'draft-critique:handoff-result',
        'plan:intent', 'implement:intent']) assert.equal(h.read(`${runId}:${suffix}`), undefined);
    });
    assert(observed.get('matching').length > 1);
    assert.deepEqual(observed.get('matching'), observed.get('hidden denial'));
  });

  await suite.test('fresh v2 does not replay a lost result or treat a cached v1 failure as retrying', async (t) => {
    for (const lost of [true, false]) await t.test(lost ? 'lost dispatch' : 'foreign cached receipt', async (t) => {
      const privateError = 'private-142-dispatch-exception';
      const h = await harness(t, { loop: true, risky: true, privateCritique: 'default',
        rejectBeforeCritiqueInput: !lost,
        respond({ attempt, result }) {
          if (attempt.phase !== 'draft-critique') return result;
          if (lost) throw new Error(privateError);
        },
        afterClaim(key, value, entryPath) {
          if (lost || key !== 'native-run:draft-critique:result') return;
          const forged = { ...value, reason: handoffFailure, receipt: { version: 1, disposition: 'handoff-unusable',
            handoffFingerprint: 'a'.repeat(64) } };
          writeFileSync(entryPath, JSON.stringify({ version: 1, key, hash: digest(forged), value: forged }));
        } });
      await h.invoke({ action: 'start', scope });
      await h.settle();
      h.connect();
      const status = await h.invoke({ action: 'status', ...select });
      assert(!status.timeline.some(({ status }) => status === 'retrying'));
      assert(!JSON.stringify([status, h.logs, h.finishReports, h.questions]).includes(privateError));
      if (lost) await h.invoke({ action: 'resume', ...select });
      assert.equal(h.calls.filter(({ attempt }) => attempt.phase === 'draft-critique').length, 1);
      assert.equal(h.read('native-run:private-critique-retry-v1'), undefined);
      assert.equal(h.read('native-run:plan:intent'), undefined);
      assert.equal(h.read('native-run:implement:intent'), undefined);
    });
  });

  await suite.test('a fresh batch pins v2 and accepts only the corrected plan revision', async (t) => {
    const scopes = [scope, { ...scope, issue: 8, branch: 'feat/8-example', worktree: 'E:\\project\\8-example' }];
    const h = await harness(t, { loop: true, risky: true, privateCritique: 'default',
      respond: ({ attempt, result }) => attempt.attemptId === 'native-run:item-1:draft-critique'
        ? privateRejection(result) : result });
    await h.invoke({ action: 'start', scopes, mode: 'sequential' });
    assert.equal(h.read(`batch:${issueKey(scope)}`).binding.privateCritiqueProtocol, 2);
    const settled = await h.settle();
    assert.deepEqual(settled.result.items.map(({ status }) => status), ['verified-draft', 'verified-draft']);
    assert.equal(h.read('native-run:item-1:plan:result').receipt.fingerprint,
      h.read('native-run:item-1:draft-plan-2:result').receipt.fingerprint);
    assert(h.calls.filter(({ attempt }) => attempt.phase === 'draft-critique')
      .every(({ attempt }) => attempt.privateCritiqueProtocol === 2));
  });

  await suite.test('a Triage successor inherits v2 or the original absence, not the running default', async (t) => {
    for (const pin of [2, undefined]) await t.test(pin === 2 ? 'pinned v2' : 'original non-inline', async (t) => {
      const h = await harness(t, { loop: true, risky: true, privateCritique: pin === 2 ? 'default' : false,
        respond: ({ attempt, result }) => attempt.phase === 'triage' && attempt.scope.authorityRef === scope.authorityRef
          ? privateBlock(attempt, 'Prerequisite pending') : result });
      const { runId } = await h.invoke({ action: 'start', scope });
      assert.equal((await h.settle()).result.phase, 'triage');
      h.connect(pin === 2 ? 1 : 2);
      const successor = await h.invoke({ action: 'retry', scope: { ...scope, authorityRef: 'user-turn-2' } });
      assert.equal(successor.retryOf, runId);
      assert.equal((await h.settle()).result.status, 'verified-draft');
      const critic = h.calls.find(({ attempt }) => attempt.attemptId === `${successor.runId}:draft-critique`);
      assert(critic);
      assert.equal(critic.attempt.privateCritiqueProtocol, pin);
      assert.equal(Boolean(critic.handoff), pin === 2);
    });
  });

  await suite.test('initial and revised private critics use only the checked inline handoff; publication uses the final exact bytes', async (t) => {
    const journalReads = [];
    const h = await harness(t, { loop: true, risky: true, privateCritique: true, journalReads,
      respond({ attempt, result, handoff }) {
        if (attempt.attemptId === 'native-run:draft-critique') return privateRejection(result);
        if (attempt.attemptId === 'native-run:draft-plan-2') result.receipt.riskSignals = [];
        if (attempt.attemptId === 'native-run:draft-critique-2') assert(handoff);
        return result;
      } });
    await h.invoke({ action: 'start', scope });
    assert.equal((await h.settle()).result.status, 'verified-draft');
    const dispatched = h.calls.map(({ attempt }) => attempt.attemptId);
    assert.deepEqual(dispatched.slice(0, 7), ['native-run:triage', 'native-run:draft-plan', 'native-run:draft-critique',
      'native-run:draft-plan-2', 'native-run:draft-critique-2', 'native-run:plan', 'native-run:implement']);
    assert(!journalReads.includes('draft-critique'));
    assert(journalReads.includes('plan') && journalReads.includes('implement'));
    const revised = h.read('native-run:draft-plan-2:result').receipt;
    assert.equal(h.read('native-run:plan:result').receipt.fingerprint, revised.fingerprint);
    assert.equal(h.read('native-run:implement:result').receipt.planFingerprint, revised.fingerprint);
    const status = await h.invoke({ action: 'status', ...select });
    for (const output of [h.logs.join('\n'), h.finishReports[0], JSON.stringify(status)]) {
      assert.match(output, /Actionable critique returned the private plan/);
      assert.match(output, new RegExp(`Published and verified plan revision ${revised.fingerprint.slice(0, 7)}`));
      assert(!output.includes(privateFinding.observation));
      assert(!output.includes('## Full plan'));
    }
  });

  await suite.test('one settled handoff retry keeps the revision and correction budget; a second failure holds', async (t) => {
    for (const outcome of ['accept', 'finding', 'handoff', 'generic', 'wrong-native', 'typed-denial']) await t.test(outcome, async (t) => {
      const h = await harness(t, { loop: true, risky: true, privateCritique: true, correctionLimit: 1, eventPageSize: 2,
        typedEvents: (final) => outcome === 'typed-denial' ? [
          { agentId: final.agentId, type: 'tool.execution_complete',
            data: { toolCallId: 'denied-tool', success: false, error: { code: 'EACCES' } } }, final,
        ] : outcome === 'accept' ? [
          { ...final, id: 'reviewer-started', type: 'subagent.started', data: { toolCallId: final.agentId } },
          ...reviewSkillLoad(final), { ...final, id: 'skill-invoked', type: 'skill.invoked', data: { name: 'review' } },
          { ...final, id: 'reply-start', type: 'assistant.message_start', ephemeral: true, data: { messageId: 'reply' } },
          { ...final, id: 'reply-delta-1', type: 'assistant.message_delta', ephemeral: true,
            data: { messageId: 'reply', deltaContent: final.data.content.slice(0, 20) } },
          { ...final, id: 'reply-delta-2', type: 'assistant.message_delta', ephemeral: true,
            data: { messageId: 'reply', deltaContent: final.data.content.slice(20) } },
          final, { ...final, id: 'reviewer-completed', type: 'subagent.completed', data: { toolCallId: final.agentId } },
        ] : [final],
        projectUsage: (agents) => outcome === 'wrong-native'
          ? agents.map((agent) => agent.label === 'native-run:draft-critique-2:execute' ? { ...agent, runId: 'foreign-run' } : agent)
          : agents,
        respond({ attempt, result }) {
          if (attempt.attemptId === 'native-run:draft-critique') return privateRejection(result);
          if (attempt.attemptId === 'native-run:draft-critique-2') return outcome === 'generic'
            ? privateBlock(attempt, handoffFailure) : privateBlock(attempt, handoffFailure, true);
          if (attempt.attemptId === 'native-run:draft-critique-retry-2') {
            if (outcome === 'handoff') return privateBlock(attempt, handoffFailure, true);
            if (outcome === 'finding') return privateRejection(result);
          }
          return result;
        } });
      await h.invoke({ action: 'start', scope });
      const done = await h.settle();
      const retries = h.calls.filter(({ attempt }) => attempt.attemptId.includes(':draft-critique-retry-'));
      assert.equal(retries.length, ['generic', 'wrong-native', 'typed-denial'].includes(outcome) ? 0 : 1);
      if (retries.length) {
        assert(h.logs.some((line) => line.includes('Private plan handoff could not be used')));
        assert(h.logs.some((line) => line.includes('Retry the same private plan revision after an unusable handoff')));
        assert.equal(retries[0].handoff.planFingerprint, h.read('native-run:draft-plan-2:result').receipt.fingerprint);
        assert.equal((await h.invoke({ action: 'status', ...select })).timeline
          .filter(({ status }) => status === 'retrying').length, 1);
      }
      assert.equal(done.result.status, outcome === 'accept' ? 'verified-draft' : 'blocked');
      assert.equal(h.calls.filter(({ attempt }) => attempt.phase === 'plan').length, outcome === 'accept' ? 1 : 0);
      assert.equal(h.calls.filter(({ attempt }) => attempt.phase === 'draft-plan').length, 2);
      if (outcome === 'handoff') assert.equal((await h.invoke(freshPrivateRetry)).status, 'blocked');
    });
  });

  await suite.test('a typed hold without exact pre-review native evidence cannot retry or publish', async (t) => {
    const cases = {
      'incomplete Review skill load': (final) => [...reviewSkillLoad(final).slice(0, -1), final],
      'failed Review skill load': (final) => {
        const [request, start, complete] = reviewSkillLoad(final);
        return [request, start, { ...complete, data: { ...complete.data, success: false } }, final];
      },
      'unmatched Review skill completion': (final) => {
        const [request, start, complete] = reviewSkillLoad(final);
        return [request, start, { ...complete, data: { ...complete.data, toolCallId: 'different-call' } }, final];
      },
      'review text alongside the skill request': (final) => {
        const [request, ...execution] = reviewSkillLoad(final);
        return [{ ...request, data: { ...request.data, content: 'I assessed the plan.' } }, ...execution, final];
      },
      'skill load followed by prior review output': (final) => [
        ...reviewSkillLoad(final), { ...final, id: 'prior', data: { content: 'I assessed the plan.' } }, final,
      ],
      'successful read': (final) => [
        { agentId: final.agentId, type: 'tool.execution_start', ephemeral: true,
          data: { toolCallId: 'read', toolName: 'view', readOnly: true } },
        { agentId: final.agentId, type: 'tool.execution_complete', data: { toolCallId: 'read', success: true } }, final,
      ],
      'unsettled call': (final) => [
        { agentId: final.agentId, type: 'tool.execution_start', ephemeral: true,
          data: { toolCallId: 'pending', toolName: 'view', readOnly: true } }, final,
      ],
      'prior review output': (final) => [{ ...final, id: 'prior', data: { content: 'I assessed the plan.' } }, final],
      'unmatched streamed assessment': (final) => [
        ...reviewSkillLoad(final),
        { ...final, id: 'assessment-delta', type: 'assistant.message_delta', ephemeral: true,
          data: { messageId: 'assessment', deltaContent: 'I assessed the plan.' } }, final,
      ],
      'ephemeral permission denial': (final) => [
        { ...final, id: 'permission', type: 'permission.completed', ephemeral: true,
          data: { requestId: 'denied', result: { kind: 'denied' } } }, final,
      ],
      'missing reply': () => [],
      'mismatched reply': (final) => [{ ...final, data: { content: JSON.stringify({
        ...JSON.parse(final.data.content), handoffFingerprint: 'f'.repeat(64),
      }) } }],
      'older partial transcript receipt': (final) => [final],
    };
    for (const [name, typedEvents] of Object.entries(cases)) await t.test(name, async (t) => {
      const h = await harness(t, { loop: true, risky: true, privateCritique: true, typedEvents,
        afterClaim(key, value, path) {
          if (name !== 'older partial transcript receipt' || key !== 'native-run:draft-critique:handoff-result') return;
          const { eventHistoryVersion, ...legacy } = value;
          writeFileSync(path, JSON.stringify({ version: 1, key, hash: digest(legacy), value: legacy }));
        },
        respond: ({ attempt, result }) => attempt.attemptId === 'native-run:draft-critique'
          ? privateBlock(attempt, handoffFailure, true) : result });
      await h.invoke({ action: 'start', scope });
      assert.equal((await h.settle()).result.status, 'blocked');
      assert.equal(h.read('native-run:private-critique-retry-v1'), undefined);
      assert.equal(h.read('native-run:plan:intent'), undefined);
      assert.equal(h.read('native-run:implement:intent'), undefined);
    });
  });

  await suite.test('private critique holds on bad parent entries or foreign replies without replaying the native reviewer', async (t) => {
    for (const variant of ['wrong-key', 'corrupt', 'missing', 'changed-draft', 'no-handoff-record', 'lost', 'foreign']) await t.test(variant, async (t) => {
      const h = await harness(t, { loop: true, risky: true, privateCritique: true,
        afterClaim(key, value, path) {
          if (key === 'native-run:draft-critique:handoff' && variant === 'changed-draft') {
            const draftPath = join(dirname(path), `${digest('native-run:draft-plan:result')}.json`);
            const entry = JSON.parse(readFileSync(draftPath, 'utf8'));
            entry.value.receipt.body += '\nUnplanned change';
            writeFileSync(draftPath, JSON.stringify({ ...entry, hash: digest(entry.value) }));
          }
          if (key === 'native-run:draft-critique:result' && variant === 'no-handoff-record') {
            rmSync(join(dirname(path), `${digest('native-run:draft-critique:handoff-result')}.json`));
          }
          if (key !== 'native-run:draft-critique:intent') return;
          if (variant === 'wrong-key') writeFileSync(path, JSON.stringify({ version: 1, key: 'foreign:intent', hash: digest(value), value }));
          if (variant === 'corrupt') writeFileSync(path, '{');
          if (variant === 'missing') rmSync(path);
        },
        respond: ({ attempt, result }) => attempt.phase === 'draft-critique' && variant === 'lost' ? null : result,
        rejectHandoff: variant === 'foreign' ? () => 'f'.repeat(64) : undefined });
      await h.invoke({ action: 'start', scope });
      await h.settle();
      const nativeCritics = () => h.calls.filter(({ attempt }) => attempt.phase === 'draft-critique').length;
      assert.equal(nativeCritics(), ['lost', 'foreign', 'no-handoff-record'].includes(variant) ? 1 : 0);
      assert.equal(h.read('native-run:plan:intent'), undefined);
      if (['lost', 'foreign'].includes(variant)) {
        h.connect();
        await h.invoke({ action: 'resume', ...select });
        assert.equal(nativeCritics(), 1);
        assert.equal(h.read('native-run:implement:intent'), undefined);
      }
    });
  });

  await suite.test('explicit private retry reuses a proven legacy revision and never redrafts or publishes before fresh acceptance', async (t) => {
    const h = await harness(t, { loop: true, risky: true, legacyReadFailure: 'ENOENT', eventPageSize: 2,
      legacyEvents: ([request, start, failed, final]) => [
        { ...final, id: 'reviewer-started', type: 'subagent.started', data: { toolCallId: final.agentId } },
        ...reviewSkillLoad(final), { ...final, id: 'skill-invoked', type: 'skill.invoked', data: { name: 'review' } },
        request, start, failed,
        { ...final, id: 'streamed-reply', type: 'assistant.message_delta', ephemeral: true,
          data: { messageId: 'reply-stream', deltaContent: final.data.content } }, final,
        { ...final, id: 'reviewer-completed', type: 'subagent.completed', data: { toolCallId: final.agentId } },
      ],
      respond({ attempt, mode, result, publications }) {
        if (attempt.attemptId === 'native-run:draft-critique') return privateRejection(result);
        if (attempt.attemptId === 'native-run:draft-plan-2') result.receipt.riskSignals = [];
        if (attempt.attemptId === 'native-run:draft-critique-2') return privateBlock(attempt, 'Could not verify the start entry.');
        if (attempt.attemptId === 'native-run-2:plan') {
          const key = 'native-run:plan';
          if (mode === 'execute') {
            assert(!publications.has(key));
            publications.set(key, result);
            return null;
          }
          return publications.get(key);
        }
        return result;
      } });
    await h.invoke({ action: 'start', scope });
    const original = await h.settle();
    assert.equal(original.result.phase, 'draft-critique');
    const saved = h.read('native-run:draft-critique-2:result');
    const originalDraft = h.read('native-run:draft-plan-2:result').receipt;
    const [retry, duplicate] = await Promise.allSettled([h.invoke(freshPrivateRetry), h.invoke(freshPrivateRetry)]);
    assert([retry, duplicate].some(({ value }) => value?.retryOf === original.runId));
    assert.equal(h.calls.filter(({ attempt }) => attempt.attemptId.startsWith('native-run-2:')).length, 0);
    h.connect();
    assert.equal((await h.settle()).status, 'paused');
    assert.equal(h.read('native-run-2:implement:intent'), undefined);
    h.connect();
    const successor = await h.invoke({ action: 'resume', ...select });
    assert.equal(successor.result.status, 'verified-draft');
    const resumed = h.calls.filter(({ attempt }) => attempt.attemptId.startsWith('native-run-2:'));
    assert.deepEqual(resumed.slice(0, 4).map(({ attempt, mode }) => [attempt.phase, mode]),
      [['draft-critique', 'execute'], ['plan', 'execute'], ['plan', 'reconcile'], ['implement', 'execute']]);
    assert.equal(resumed[0].handoff.planFingerprint, originalDraft.fingerprint);
    assert.equal(resumed[1].attempt.inputs['draft-plan'].body, originalDraft.body);
    assert(resumed[1].prompt.includes('<!-- workloom:plan:native-run:plan -->'));
    assert.deepEqual(h.read('native-run:draft-critique-2:result'), saved);
    assert.equal(h.read('native-run:plan:intent'), undefined);
    assert.equal(h.publications.size, 1);
    assert.equal((await h.invoke({ action: 'status', ...select })).retryKind, 'private-critique');
  });

  await suite.test('legacy private retry requires an ordered native transcript that stops before evaluation', async (t) => {
    const cases = {
      'earlier assessment': ([request, ...rest]) => [
        { ...request, id: 'assessment', data: { content: 'I assessed the plan.' } }, request, ...rest,
      ],
      'assessment alongside the read request': ([request, ...rest]) => [
        { ...request, data: { ...request.data, content: 'I assessed the plan.' } }, ...rest,
      ],
      'unmatched streamed output': ([request, ...rest]) => [
        { ...request, id: 'assessment-delta', type: 'assistant.message_delta', ephemeral: true,
          data: { messageId: 'assessment', deltaContent: 'I assessed the plan.' } }, request, ...rest,
      ],
      'unmatched ephemeral activity': ([request, ...rest]) => [
        { ...request, id: 'other-start', type: 'tool.execution_start', ephemeral: true,
          data: { toolCallId: 'unmatched', toolName: 'skill', arguments: { skill: 'review' } } }, request, ...rest,
      ],
      'ephemeral permission event': ([request, ...rest]) => [
        { ...request, id: 'permission', type: 'permission.completed', ephemeral: true,
          data: { requestId: 'denied', result: { kind: 'denied' } } }, request, ...rest,
      ],
      'failed read before the request': ([request, start, failed, final]) => [start, failed, request, final],
      'additional activity in the blocked reply': ([request, start, failed, final]) => [
        request, start, failed, { ...final, data: { ...final.data, toolRequests: request.data.toolRequests } },
      ],
    };
    for (const [name, legacyEvents] of Object.entries(cases)) await t.test(name, async (t) => {
      const h = await harness(t, { loop: true, risky: true, legacyReadFailure: 'ENOENT', legacyEvents,
        respond: ({ attempt, result }) => attempt.phase === 'draft-critique'
          ? privateBlock(attempt, 'Could not verify the start entry.') : result });
      await h.invoke({ action: 'start', scope });
      await h.settle();
      assert.equal((await h.invoke(freshPrivateRetry)).status, 'blocked');
      assert(!h.calls.some(({ attempt }) => attempt.attemptId.startsWith('native-run-2:')));
    });
  });

  await suite.test('legacy private retry holds without native proof, unchanged acceptance, fresh authority or a clean frontier', async (t) => {
    for (const variant of ['deny', 'no-proof', 'acceptance', 'authority', 'destination', 'later-intent', 'pending-input', 'lost-admission']) {
      await t.test(variant, async (t) => {
        const h = await harness(t, { loop: true, risky: true,
          legacyReadFailure: variant === 'deny' ? 'EACCES' : variant === 'no-proof' ? undefined : 'ENOENT',
          failAdmission: variant === 'lost-admission' ? (starts) => starts === 2 : undefined,
          respond: ({ attempt, result }) => attempt.phase === 'draft-critique'
            ? privateBlock(attempt, 'Could not verify the start entry.') : result });
        await h.invoke({ action: 'start', scope });
        await h.settle();
        const request = structuredClone(freshPrivateRetry);
        if (variant === 'authority') request.scope.authorityRef = scope.authorityRef;
        if (variant === 'acceptance') request.retryEvidence.issueLastEditedAt = '2026-12-06T18:30:00Z';
        if (variant === 'destination') request.scope.branch = 'feat/7-other';
        if (variant === 'later-intent') h.claim('native-run:implement-91:intent', 'x');
        if (variant === 'pending-input') h.claim('native-run:human-input:reconcile', { version: 1 });
        if (variant === 'lost-admission') {
          await assert.rejects(h.invoke(request), /admission reply lost/);
          h.connect();
          assert.equal((await h.invoke({ action: 'status', ...select })).status, 'admission-unknown');
          assert.equal((await h.invoke(request)).status, 'admission-unknown');
        } else assert.equal((await h.invoke(request)).status, 'blocked');
        assert(!h.calls.some(({ attempt }) => attempt.phase === 'plan' || attempt.phase === 'implement'));
      });
    }
  });
}

test('runner uses verified serial dispatch when only total native approval is reported', async (t) => {
  const h = await harness(t, { panel: true, observePanelCapacity: true, panelApproval: { maxTotalSubagents: 100 },
    async lensResponse(_subject, receipt) { return receipt; } });
  const scopes = [scope, ...[8, 9].map((issue) =>
    ({ ...scope, issue, branch: `feat/${issue}-example`, worktree: `E:\\project\\${issue}-example` }))];
  await h.invoke({ action: 'start', scopes, mode: 'parallel', maxAgents: 3, reviewLensConcurrency: 3 });
  const { result } = await h.settle();
  assert.deepEqual(result.items.map(({ status }) => status), Array(3).fill('verified-draft'));
  assert.equal(h.lenses.length, 9);
  assert.equal(h.peak, 1);
  assert.match(h.logs.join('\n'), /requested 3, effective ceiling 1, aggregate 1.+serial only/);
});

test('parallel runner opens and drains three real lens calls before touching the exact candidate again', async (t) => {
  for (const gap of [false, true]) await t.test(gap ? 'missing required receipt' : 'verified join', async (t) => {
    const twoEntered = Promise.withResolvers(), allEntered = Promise.withResolvers(), otherRelease = Promise.withResolvers();
    let otherActive = false;
    const ids = ['architecture', 'engineering', 'security'];
    const releases = new Map(ids.map((id) => [id, Promise.withResolvers()]));
    const left = new Map(ids.map((id) => [id, Promise.withResolvers()]));
    const active = new Set(), exits = [], writes = [];
    const h = await harness(t, { panel: true, observePanelCapacity: true, async lensResponse(subject, result, native) {
      if (subject.candidate.pr !== target.pr) return result;
      active.add(native.agentId);
      if (active.size === 2) twoEntered.resolve();
      if (active.size === 3) allEntered.resolve();
      await releases.get(subject.lens.id).promise;
      active.delete(native.agentId);
      exits.push(subject.lens.id);
      left.get(subject.lens.id).resolve();
      return gap && subject.lens.id === 'security' ? null : result;
    }, async respond({ attempt, result }) {
      if (attempt.scope.issue === 8 && attempt.phase === 'triage') {
        otherActive = true;
        await otherRelease.promise;
        otherActive = false;
      }
      if (attempt.scope.issue === scope.issue &&
        ['publish-review', 'correct', 'proof', 'assess'].includes(attempt.phase)) {
        assert.equal(active.size, 0);
        if (attempt.phase === 'publish-review') writes.push(result.receipt.publication.bodySha256);
      }
      return result;
    } });
    const scopes = [scope, ...[8, 9].map((issue) =>
      ({ ...scope, issue, branch: `feat/${issue}-example`, worktree: `E:\\project\\${issue}-example` }))];
    await h.invoke({ action: 'start', scopes, mode: 'parallel', maxAgents: 3, reviewLensConcurrency: 3 });
    const running = h.settle();
    let watch;
    const watchdog = new Promise((_, reject) => {
      watch = setTimeout(() => reject(new Error('The three lens calls never overlapped')), 2500);
    });
    try {
      await Promise.race([twoEntered.promise, watchdog]);
      assert.equal(otherActive, true);
      otherRelease.resolve();
      await Promise.race([allEntered.promise, watchdog]);
      assert.equal(h.peak, 3);
      const native = h.lenses.filter(({ subject }) => subject.candidate.pr === target.pr).map(({ observation }) => observation);
      assert.equal(new Set(native.map(({ toolCallId }) => toolCallId)).size, 3);
      assert(native.every(({ status }) => status === 'running'));
      for (const id of ids.toReversed()) {
        assert.deepEqual(writes, []);
        releases.get(id).resolve();
        await left.get(id).promise;
      }
    } finally {
      clearTimeout(watch);
      otherRelease.resolve();
      for (const release of releases.values()) release.resolve();
      await running;
    }
    assert.deepEqual(exits, ids.toReversed());
    const { result } = await running;
    assert.equal(result.items[0].status, gap ? 'blocked' : 'verified-draft');
    assert.equal(writes.length, gap ? 0 : 1);
  });

  await t.test('fresh runner retains peer receipts and does not replace a lens with unknown native settlement', async (t) => {
    let visible = false;
    const h = await harness(t, { panel: true, observePanelCapacity: true,
      projectUsage: (agents) => agents.filter(({ label }) => visible || !label.includes(':lens:engineering:')) });
    await assert.rejects(h.invoke({ action: 'start', scope, reviewLensConcurrency: 7 }), /from 1 to 6/);
    assert.equal(h.starts, 0);
    const started = await h.invoke({ action: 'start', scope });
    assert.deepEqual(started.reviewScheduling, { requested: 3, effective: 1, aggregateLimit: 1, fallback: 'existing native worker ceiling' });
    assert.equal((await h.settle()).status, 'paused');
    const ids = () => h.lenses.map(({ subject }) => subject.lens.id);
    assert.deepEqual(ids(), ['architecture', 'engineering']);
    const first = h.read('native-run:review:lens:architecture:result');
    assert.equal(h.read('native-run:publish-review:intent'), undefined);
    visible = true;
    assert.equal((await h.invoke({ action: 'resume', ...select })).result.status, 'verified-draft');
    assert.deepEqual(ids(), ['architecture', 'engineering', 'security']);
    assert.deepEqual(h.read('native-run:review:lens:architecture:result'), first);
  });

  await t.test('fresh runner joins and publishes once per validated head across two corrections', async (t) => {
    const heads = new Map();
    const publication = new Map();
    const h = await harness(t, { panel: true, observePanelCapacity: true, loop: true, correctionLimit: 2,
      lensResponse(subject, result) {
        const lenses = heads.get(subject.candidate.head) ?? [];
        lenses.push(subject.lens.id);
        heads.set(subject.candidate.head, lenses);
        if (heads.size <= 2 && subject.lens.id === 'architecture') result.finding = {
          invariant: `Invariant ${heads.size}`, trigger: 'Candidate advances', impact: 'State not reconciled',
          correction: 'Reconcile the expected state', evidence: 'Bound fixture observation',
        };
        return result;
      }, respond({ attempt, mode, result }) {
        if (['publish-review', 'publish-re-review'].includes(attempt.phase) && mode === 'execute') {
          const receipt = result.receipt.publication;
          assert(!publication.has(receipt.candidate.head));
          receipt.id = 41 + publication.size;
          receipt.url = `https://github.com/${scope.repository}/pull/${target.pr}#pullrequestreview-${receipt.id}`;
          publication.set(receipt.candidate.head, receipt.bodySha256);
        }
        return result;
      } });
    await h.invoke({ action: 'start', scope, reviewLensConcurrency: 1 });
    const done = await h.settle();
    assert.equal(done.result.status, 'verified-draft');
    assert.equal(h.calls.filter(({ attempt }) => attempt.phase === 'correct').length, 2);
    assert.deepEqual([...heads.values()], Array.from({ length: 3 }, () => ['architecture', 'engineering', 'security']));
    assert.deepEqual([...publication.keys()], [...heads.keys()]);
    assert.equal(new Set(publication.values()).size, 3);
    assert.equal(h.peak, 1);
  });
});

test('Factory registers a decision-only coordinator with the workflow agent SDK fields', () => {
  const { agents } = defineDraftWorkflow({});
  assert.deepEqual(Object.keys(agents), ['workloom-coordinator-v1']);
  const coordinator = agents['workloom-coordinator-v1'];
  const { prompt, ...registration } = coordinator;
  assert.equal(typeof prompt, 'string');
  assert(prompt.trim());
  assert.deepEqual(registration, { name: 'workloom-coordinator-v1', tools: [], infer: false });
});

const agentic = { agentic: true, loop: true, panel: true, observePanelCapacity: true };
const selectAction = (snapshot, action) => ({ snapshot: snapshot.fingerprint, action,
  reason: 'Address the selected verified defect first.', evidenceNeeded: 'Independent review of the corrected head.' });
const twoFindings = (subject, receipt) => subject.candidate.head === target.head && subject.lens.id !== 'security'
  ? { ...receipt, finding: { ...panelFinding, invariant: `Keep ${subject.lens.id} evidence current` } } : receipt;
const decisionKey = 'native-run:coordination:repair-1';
const boundedNotice = 'Coordinator explanation exceeded the display limit.';

test('agentic runner bounds the observed explanation without changing the selected repair', async (t) => {
  let loseRepairReply = true;
  const h = await harness(t, { ...agentic, lensResponse: twoFindings,
    decideAction(snapshot, call) {
      assert.match(call.prompt, /240 Unicode code points.*1024 per field/);
      for (const field of ['reason', 'evidenceNeeded']) {
        assert.equal(call.schema.properties[field].maxLength, 1024);
        assert.equal(call.schema.properties[field].minLength, 1);
      }
      assert.deepEqual(call.schema.required, ['snapshot', 'action', 'reason', 'evidenceNeeded']);
      assert.equal(call.schema.additionalProperties, false);
      return { ...selectAction(snapshot, snapshot.actions[1].id), reason: 'r'.repeat(234), evidenceNeeded: 'e'.repeat(247) };
    },
    respond({ attempt, mode, result }) {
      if (attempt.phase === 'correct' && mode === 'execute' && loseRepairReply) {
        loseRepairReply = false;
        return;
      }
      return result;
    },
  });
  await h.invoke({ action: 'start', scope });
  const kickoff = h.read(issueKey(scope)).binding;
  const { feedbackProtocol, panelProtocol, panelScheduling, owners } = kickoff;
  const legacyFixture = { feedbackProtocol, panelProtocol, panelScheduling, coordination: { version: 3, decisions: 8, lensRepeats: 3 } };
  assert.equal(kickoff.coordination.version, 4);
  assert.equal((await h.settle()).status, 'paused');
  const [snapshot] = h.decisions;
  assert.equal(snapshot.candidate.head, target.head);
  assert.equal(snapshot.actions.filter(({ kind }) => kind === 'repair').length, 2);
  const action = snapshot.actions[1].id;
  const saved = h.read(`${decisionKey}:verdict`);
  assert.deepEqual(saved.proposal, { snapshot: snapshot.fingerprint, action, reason: 'r'.repeat(234), evidenceNeeded: boundedNotice });
  assert.deepEqual(saved.verdict, { disposition: 'dispatch', action, reason: 'r'.repeat(234), evidenceNeeded: boundedNotice });
  assert.equal(h.read('native-run:coordination-budget:1'), snapshot.fingerprint);
  const repairs = () => h.calls.filter(({ attempt, mode }) => attempt.phase === 'correct' && mode === 'execute');
  assert.equal(repairs()[0].attempt.inputs.correction.feedback.cause, snapshot.actions[1].invariant);
  assert.equal((await h.invoke({ action: 'resume', ...select })).result.status, 'verified-draft');
  assert.deepEqual(h.read(`${decisionKey}:verdict`), saved);
  assert.equal(h.decisions.length, 1);
  assert.equal(repairs().length, 1);
  assert.equal(h.read('native-run:coordination-budget:2'), undefined);
  assert.equal(h.questions.filter(({ requestedSchema }) => Object.hasOwn(requestedSchema.properties, 'action')).length, 0);

  for (const accepted of [false, true]) await t.test(`pinned v3 ${accepted ? 'accepted' : 'rejected'} reply`, async (t) => {
    const old = await harness(t, { ...agentic, lensResponse: twoFindings,
      decideAction(snapshot, { prompt, schema }) {
        assert.doesNotMatch(prompt, /1024 per field/);
        assert.deepEqual(schema.properties.evidenceNeeded, { type: 'string' });
        return { ...selectAction(snapshot, snapshot.actions[1].id), evidenceNeeded: 'e'.repeat(accepted ? 240 : 247) };
      },
    });
    await old.recordPinnedKickoff(scope, owners, legacyFixture);
    assert.equal((await old.settle()).result.status, accepted ? 'verified-draft' : 'blocked');
    const original = old.read(`${decisionKey}:verdict`);
    assert.equal(original.verdict.reason, accepted ? 'Address the selected verified defect first.' : 'invalid-proposal');
    old.connect();
    assert.equal((await old.invoke({ action: 'status', ...select })).result.status, accepted ? 'verified-draft' : 'blocked');
    assert.deepEqual(old.read(`${decisionKey}:verdict`), original);
    assert.equal(old.calls.filter(({ attempt }) => attempt.phase === 'correct').length, accepted ? 1 : 0);
  });
  await t.test('unknown pin does not fall back to a known contract', async (t) => {
    const future = await harness(t, agentic);
    await future.recordPinnedKickoff(scope, owners, { ...legacyFixture, coordination: { ...legacyFixture.coordination, version: 5 } });
    assert.equal((await future.settle()).status, 'halted');
    assert.equal(future.calls.length, 0);
  });
});

test('agentic runner validates both entire explanation lines before shortening', async (t) => {
  const exact = '😀'.repeat(240), over = '😀'.repeat(241), max = '😀'.repeat(1024);
  const invalidText = 'private-fixture-note'.repeat(15);
  const cases = [
    ['both at display limit', { reason: exact, evidenceNeeded: exact }, [exact, exact]],
    ['reason above display limit', { reason: over }, [boundedNotice]],
    ['evidence at input limit', { evidenceNeeded: max }, [undefined, boundedNotice]],
    ['both fields over display limit', { reason: max, evidenceNeeded: over }, [boundedNotice, boundedNotice]],
    ['reason too large', { reason: max + 'x' }, /accepted input limit/],
    ['evidence too large', { evidenceNeeded: 'x'.repeat(1025) }, /accepted input limit/],
    ['absolute size guard', { evidenceNeeded: 'x'.repeat(2049) }, /accepted input limit/],
    ['unsafe after display limit', { evidenceNeeded: invalidText + '<>' }, /safe single lines/],
    ['Unicode line separator', { reason: invalidText + '\u2028x' }, /safe single lines/],
    ['lone surrogate', { evidenceNeeded: invalidText + '\ud800' }, /safe single lines/],
    ['surrounding whitespace', { reason: invalidText + ' ' }, /safe single lines/],
    ['empty explanation', { reason: '' }, /safe single lines/],
    ['wrong field type', { reason: false }, /four required string fields/],
    ['extra field', { extra: invalidText }, /four required string fields/],
    ['missing field', { evidenceNeeded: undefined }, /four required string fields/],
    ['foreign snapshot', { snapshot: 'd'.repeat(64) }, /verified decision snapshot/],
    ['ineligible action', { action: 'repair-no-longer-eligible' }, /outside the eligible set/],
  ];
  for (const [name, patch, expected] of cases) await t.test(name, async (t) => {
    const h = await harness(t, { ...agentic, lensResponse: twoFindings, decideAction(snapshot) {
      const reply = { ...selectAction(snapshot, snapshot.actions[1].id), ...patch };
      if (Object.hasOwn(patch, 'evidenceNeeded') && patch.evidenceNeeded === undefined) delete reply.evidenceNeeded;
      return reply;
    } });
    await h.invoke({ action: 'start', scope });
    const { result } = await h.settle();
    const status = await h.invoke({ action: 'status', ...select });
    const saved = h.read(`${decisionKey}:verdict`);
    const valid = Array.isArray(expected);
    assert.equal(result.status, valid ? 'verified-draft' : 'blocked');
    assert.equal(h.calls.filter(({ attempt }) => attempt.phase === 'correct').length, valid ? 1 : 0);
    assert.equal(h.questions.length, 0);
    assert.equal(h.decisions.length, 1);
    assert.equal(h.read('native-run:coordination-budget:2'), undefined);
    if (valid) {
      const original = selectAction(h.decisions[0], h.decisions[0].actions[1].id);
      assert.deepEqual(saved.proposal, { ...original, reason: expected[0] ?? original.reason,
        evidenceNeeded: expected[1] ?? original.evidenceNeeded });
    } else {
      assert.equal(saved.proposal, undefined);
      assert.match(result.reason, expected);
      assert.equal(status.result.reason, result.reason);
      assert.equal(status.current.reason, result.reason);
      assert(!JSON.stringify([saved, status]).includes('private-fixture-note'));
    }
  });
});

test('agentic runner makes only evidence-bound choices at real forks', async (t) => {
  for (const selection of [0, 1]) await t.test(`repair choice ${selection + 1}`, async (t) => {
    const h = await harness(t, { ...agentic, lensResponse: twoFindings,
      decideAction: (snapshot) => selectAction(snapshot, snapshot.actions[selection].id),
    });
    await h.invoke({ action: 'start', scope });
    assert.equal((await h.settle()).result.status, 'verified-draft');
    const [snapshot] = h.decisions;
    assert.equal(h.decisions.length, 1);
    assert.equal(h.questions.length, 0);
    assert.equal(snapshot.candidate.head, target.head);
    assert.equal(h.read('native-run:coordination:repair-1:verdict').native.status, 'completed');
    assert(snapshot.actions.filter(({ kind }) => kind === 'repair').every(({ title, impact, correction }) => title && impact && correction));
    const [repair] = h.calls.filter(({ attempt }) => attempt.phase === 'correct');
    assert.equal(repair.attempt.inputs.correction.feedback.cause, snapshot.actions[selection].invariant);
    assert.equal(h.calls.filter(({ attempt }) => attempt.phase === 'publish-review').length, 1);
    const status = await h.invoke({ action: 'status', ...select });
    assert.equal(status.result.status, 'verified-draft');
    assert.equal(status.coordination.action, snapshot.actions[selection].id);
    assert.equal(status.coordination.remaining, snapshot.remaining.decisions - 1);
  });
  for (const scenario of ['forged', 'policy-drift', 'unknown-settlement', 'deterministic', 'routine']) {
    await t.test(scenario, async (t) => {
      let live = 'a'.repeat(64);
      const h = await harness(t, { ...agentic, lensResponse: scenario === 'routine' ? undefined : twoFindings,
        ...(scenario === 'unknown-settlement' && { projectUsage: (agents) => agents.filter(({ label }) => !label.includes(':coordination:')) }),
        candidateEvidence: async () => live,
        decideAction(snapshot) {
          if (scenario === 'policy-drift') live = 'b'.repeat(64);
          return selectAction(snapshot, scenario === 'forged' ? 'skip-to-ship' : snapshot.actions[0].id);
        },
      });
      await h.invoke({ action: 'start', scope, ...(scenario === 'deterministic' ? { coordination: 'deterministic' } : {}) });
      const { status, result } = await h.settle();
      if (scenario === 'unknown-settlement') {
        assert.equal(status, 'paused');
        assert.equal(h.decisions.length, 1);
        assert(!h.questions.some(({ requestedSchema }) => Object.hasOwn(requestedSchema.properties, 'action')));
        assert(!h.calls.some(({ attempt }) => ['correct', 'proof'].includes(attempt.phase)));
        return;
      }
      const passes = ['deterministic', 'routine'].includes(scenario);
      assert.equal(result.status, passes ? 'verified-draft' : 'blocked');
      assert.equal(h.decisions.length, ['forged', 'policy-drift'].includes(scenario) ? 1 : 0);
      assert.equal(h.calls.filter(({ attempt }) => attempt.phase === 'correct').length, scenario === 'deterministic' ? 1 : 0);
      assert.equal(h.calls.some(({ attempt }) => attempt.phase === 'proof'), passes);
    });
  }
  await t.test('resume after a recorded verdict does not ask again or repeat publication', async (t) => {
    let loseReply = true;
    const h = await harness(t, { ...agentic, lensResponse: twoFindings,
      observeDecisionRoute: async () => true,
      decideAction: (snapshot) => ({ ...selectAction(snapshot, snapshot.actions[1].id), reason: 'r'.repeat(247) }),
      afterClaim(key) {
        if (loseReply && key.endsWith(':coordination:repair-1:verdict')) {
          loseReply = false;
          throw new Error('Simulated interruption after the durable verdict');
        }
      },
    });
    await h.invoke({ action: 'start', scope });
    assert.equal((await h.settle()).status, 'halted');
    const resumed = await h.invoke({ action: 'resume', ...select });
    assert.equal(resumed.result.status, 'verified-draft');
    assert.equal(h.decisions.length, 1);
    assert.equal(h.calls.filter(({ attempt }) => attempt.phase === 'publish-review').length, 1);
    assert.equal(h.calls.filter(({ attempt }) => attempt.phase === 'correct').length, 1);
    assert.equal(h.read(`${decisionKey}:verdict`).proposal.reason, boundedNotice);
    assert.equal(h.read('native-run:coordination-budget:2'), undefined);
  });
  await t.test('an interrupted coordinator reservation is never replayed', async (t) => {
    const h = await harness(t, { ...agentic, lensResponse: twoFindings,
      observeDecisionRoute: async () => true, decideAction: (snapshot) => selectAction(snapshot, snapshot.actions[0].id),
      afterClaim(key) {
        if (key === 'native-run:coordination-budget:1') throw new Error('Simulated loss before native dispatch');
      },
    });
    await h.invoke({ action: 'start', scope });
    assert.equal((await h.settle()).status, 'halted');
    const resumed = await h.invoke({ action: 'resume', ...select });
    assert.equal(resumed.nativeStatus, 'paused');
    assert.equal(h.decisions.length, 0);
    assert.equal(h.calls.filter(({ attempt }) => attempt.phase === 'publish-review').length, 1);
    assert.equal(h.calls.filter(({ attempt }) => attempt.phase === 'correct').length, 0);
    assert.equal(h.read('native-run:coordination-budget:2'), undefined);
  });
});

test('agentic runner requires explicit re-review disposition before proof', async (t) => {
  for (const assessment of ['omitted', 'conflicting', 'resolved']) await t.test(assessment, async (t) => {
    const h = await harness(t, { agentic: true, loop: true, panel: true, observePanelCapacity: true,
      lensResponse(subject, receipt) {
        if (subject.candidate.head === target.head && subject.lens.id === 'engineering') {
          return { ...receipt, finding: panelFinding };
        }
        if (subject.priorFindings && assessment === 'omitted') delete receipt.dispositions;
        if (subject.priorFindings && assessment === 'conflicting' && subject.lens.id === 'engineering') {
          receipt.dispositions = subject.priorFindings.map(({ id }) => ({ id, state: 'open', evidence: 'Trigger remains.' }));
        }
        return receipt;
      },
    });
    await h.invoke({ action: 'start', scope });
    const { result } = await h.settle();
    assert.equal(result.status, assessment === 'resolved' ? 'verified-draft' : 'blocked');
    assert.equal(h.calls.some(({ attempt }) => attempt.phase === 'proof'), assessment === 'resolved');
    if (assessment !== 'resolved') assert.match(result.reason, /explicit current-head disposition/);
    else {
      const publication = h.calls.find(({ attempt }) => attempt.phase === 'publish-re-review');
      assert.match(publication.attempt.inputs['re-review'].panel.body, /Prior finding dispositions:/);
    }
  });
});

test('agentic runner keeps distinct co-grouped repairs and follows explicit open finding links', async (t) => {
  let originalId;
  const h = await harness(t, { agentic: true, loop: true, panel: true, observePanelCapacity: true,
    decideAction: (snapshot) => ({ snapshot: snapshot.fingerprint, action: snapshot.actions[0].id,
      reason: 'Repair the first defect.', evidenceNeeded: 'Independent re-review.' }),
    lensResponse(subject, receipt) {
      const second = { ...panelFinding, impact: 'A second defect remains.', correction: 'Repair the second defect.' };
      if (subject.candidate.head === target.head && subject.lens.id !== 'security')
        return { ...receipt, finding: subject.lens.id === 'architecture' ? panelFinding : second };
      if (subject.attempt.endsWith(':re-review-2') && subject.lens.id === 'engineering') {
        const prior = subject.priorFindings.find(({ correction }) => correction === second.correction);
        originalId = prior.id;
        return { ...receipt, finding: { ...second, invariant: 'A refined name for the same second invariant', trigger: 'Updated trigger' },
          replacesFindingId: prior.id, dispositions: [{ id: prior.id, state: 'open', evidence: 'Still affects this candidate.' }] };
      }
      return receipt;
    },
  });
  await h.invoke({ action: 'start', scope });
  const { result } = await h.settle();
  assert.equal(result.status, 'verified-draft');
  assert.equal(h.decisions.length, 1);
  assert.equal(h.decisions[0].actions.filter(({ kind }) => kind === 'repair').length, 2);
  const repairs = h.calls.filter(({ attempt }) => attempt.phase === 'correct');
  assert.deepEqual(repairs.map(({ attempt }) => attempt.inputs.correction.feedback.correction),
    [panelFinding.correction, 'Repair the second defect.']);
  const replacement = repairIdentity(repairs[1].attempt.inputs.correction.feedback);
  assert.notEqual(replacement, originalId);
  const revised = h.calls.find(({ attempt }) => attempt.phase === 'publish-re-review' && attempt.attemptId.endsWith('-2'));
  assert.equal(revised.attempt.inputs['re-review'].findingLinks[replacement], originalId);
  assert.equal(h.keys('native-run:finding-disposition:2:').length, 1);
  const corrected = h.calls.find(({ attempt }) => attempt.phase === 'publish-re-review' && attempt.attemptId.endsWith('-3'));
  assert.match(corrected.attempt.inputs['re-review'].panel.body, new RegExp(`${originalId.slice(0, 12)} resolved`));
  assert.deepEqual(h.keys('native-run:finding-disposition:3:'), [`native-run:finding-disposition:3:${originalId}`]);
});

test('agentic runner preserves correction groups when reviewers reuse a prior cause label', async (t) => {
  const h = await harness(t, { agentic: true, loop: true, panel: true, observePanelCapacity: true,
    decideAction: (snapshot) => ({ snapshot: snapshot.fingerprint, action: snapshot.actions[0].id,
      reason: 'Repair the leading issue.', evidenceNeeded: 'Independent re-review.' }),
    lensResponse(subject, receipt) {
      if (subject.lens.id === 'security') return receipt;
      const architecture = subject.lens.id === 'architecture';
      if (subject.candidate.head === target.head) return { ...receipt, finding: { ...panelFinding,
        invariant: architecture ? 'First invariant' : 'Second invariant', correction: architecture ? 'First fix' : 'Second fix' } };
      if (!subject.attempt.endsWith(':re-review-2')) return receipt;
      const prior = subject.priorFindings.find(({ correction }) => correction === (architecture ? 'First fix' : 'Second fix'));
      return { ...receipt, finding: { ...panelFinding, invariant: architecture ? 'Second invariant' : 'Refined second invariant',
        trigger: architecture ? 'Refined first trigger' : 'Refined second trigger', correction: prior.correction },
        replacesFindingId: prior.id, dispositions: [{ id: prior.id, state: 'open', evidence: 'Still applies on this head.' }] };
    },
  });
  await h.invoke({ action: 'start', scope });
  assert.equal((await h.settle()).result.status, 'verified-draft');
  const [, rereview] = h.decisions;
  const repairs = rereview.actions.filter(({ kind }) => kind === 'repair');
  assert.deepEqual(repairs.map(({ priorCorrections }) => priorCorrections), [1, 0]);
  assert.equal(h.calls.filter(({ attempt }) => attempt.phase === 'correct').length, 2);
});

test('agentic runner reconciles a late coordinator settlement without replay or double charge', async (t) => {
  const lifecycle = ['lifecycle', 'startup-model', 'wrong-startup-model', 'late-model-change', 'mismatched-turn', 'wrong-reply-turn'];
  const safe = ['proposal', 'fallback', 'lifecycle', 'startup-model', 'failed'];
  const rejected = ['oversized-reply', 'malformed-reply'];
  for (const scenario of [...safe, ...rejected, ...lifecycle.filter((name) => !safe.includes(name)), 'wrong-native-model',
    'permission', 'nested-agent', 'cancelled', 'tool-count', 'unknown-count']) await t.test(scenario, async (t) => {
    const usable = !['fallback', 'failed'].includes(scenario);
    const unsafe = !safe.includes(scenario) && !rejected.includes(scenario);
    let visible = false;
    const h = await harness(t, { agentic: true, loop: true, panel: true, observePanelCapacity: true,
      projectUsage: (agents) => agents.flatMap((agent) => !agent.label.includes(':coordination:') ? [agent] : !visible ? [] :
        [{ ...agent, status: scenario === 'failed' ? 'failed' : agent.status,
          ...(scenario === 'wrong-native-model' && { model: { resolved: 'foreign-model' } }) }]),
      projectEvents(events) {
        return events.flatMap((event) => {
          if (rejected.includes(scenario) && event.type === 'assistant.message' && event.agentId.startsWith('decision-')) {
            const content = scenario === 'oversized-reply' ? 'private-fixture-note'.repeat(2000) : '{private-fixture-note';
            return [{ ...event, data: { ...event.data, content } }];
          }
          if (lifecycle.includes(scenario) && event.type === 'assistant.message' && event.agentId.startsWith('decision-')) {
            const { model, reasoningEffort } = h.profile.selections.coordinator;
            const entry = (type, data) => ({ ...event, id: type, type, data });
            const modelChange = entry('session.model_change', { source: 'agent',
              newModel: scenario === 'wrong-startup-model' ? 'foreign-model' : model, reasoningEffort, contextTier: 'default' });
            return [entry('subagent.configured', { model, reasoningEffort, contextTier: 'default', multiTurn: false }),
              ...(['startup-model', 'wrong-startup-model'].includes(scenario) ? [modelChange] : []),
              entry('assistant.turn_start', { turnId: '0', model }),
              ...(scenario === 'late-model-change' ? [modelChange] : []),
              { ...event, data: { ...event.data, turnId: scenario === 'wrong-reply-turn' ? '1' : '0' } },
              entry('assistant.turn_end', { turnId: scenario === 'mismatched-turn' ? '1' : '0', model })];
          }
          if (event.type !== 'subagent.completed' || !event.agentId.startsWith('decision-')) return [event];
          if (scenario === 'failed') return [{ ...event, type: 'subagent.failed', data: { ...event.data, error: 'fixture failure' } }];
          if (['tool-count', 'unknown-count'].includes(scenario))
            return [{ ...event, data: { ...event.data, totalToolCalls: scenario === 'tool-count' ? 1 : undefined } }];
          if (scenario === 'cancelled') return [{ ...event, data: { ...event.data, cancelled: true } }];
          if (!['permission', 'nested-agent'].includes(scenario)) return [event];
          const type = scenario === 'permission' ? 'permission.requested' : 'subagent.started';
          return [{ ...event, id: 'unexpected-native-activity', type }, event];
        });
      },
      decideAction: (snapshot) => usable ? { snapshot: snapshot.fingerprint, action: snapshot.actions[1].id,
        reason: 'Address the second defect first.', evidenceNeeded: 'e'.repeat(247) } : undefined,
      lensResponse: (subject, receipt) => subject.candidate.head === target.head && subject.lens.id !== 'security'
        ? { ...receipt, finding: { ...panelFinding, invariant: 'Verify ' + subject.lens.id } } : receipt,
      answer(form) {
        const choice = form.requestedSchema.properties.action?.oneOf[1];
        return { action: 'accept', content: choice ? { action: choice.const } : { decision: 'hold' } };
      },
    });
    await h.invoke({ action: 'start', scope });
    assert.equal((await h.settle()).status, 'paused');
    assert(!h.questions.some(({ requestedSchema }) => Object.hasOwn(requestedSchema.properties, 'action')));
    visible = true;
    const resumed = await h.invoke({ action: 'resume', ...select });
    if (rejected.includes(scenario)) {
      assert.equal(resumed.result.status, 'blocked');
      assert.match(resumed.result.reason, scenario === 'oversized-reply' ? /accepted input limit/ : /four required string fields/);
      assert.equal(h.read(`${decisionKey}:verdict`).proposal, undefined);
      assert(!JSON.stringify(resumed).includes('private-fixture-note'));
      assert(!h.questions.some(({ requestedSchema }) => Object.hasOwn(requestedSchema.properties, 'action')));
      assert.equal(h.decisions.length, 1);
      assert.equal(h.read('native-run:coordination-budget:2'), undefined);
      assert(!h.calls.some(({ attempt }) => ['correct', 'proof'].includes(attempt.phase)));
      return;
    }
    if (unsafe) {
      assert.equal(resumed.nativeStatus, 'paused');
      assert(!h.calls.some(({ attempt }) => ['correct', 'proof'].includes(attempt.phase)));
      assert(!h.questions.some(({ requestedSchema }) => Object.hasOwn(requestedSchema.properties, 'action')));
      assert.equal(h.decisions.length, 1);
      assert.equal(h.read('native-run:coordination-budget:2'), undefined);
      return;
    }
    assert.equal(resumed.result.status, 'verified-draft');
    assert.equal(h.decisions.length, 1);
    assert.equal(h.calls.filter(({ attempt }) => attempt.phase === 'correct').length, 1);
    if (usable) assert.equal(h.read(`${decisionKey}:verdict`).proposal.evidenceNeeded, boundedNotice);
    assert.equal(h.questions.filter(({ requestedSchema }) => Object.hasOwn(requestedSchema.properties, 'action')).length, usable ? 0 : 1);
    assert.equal(h.read('native-run:coordination-budget:2'), undefined);
  });
});

test('agentic runner resumes a saved lens repeat after out-of-order peer completion', async (t) => {
  const engineering = Promise.withResolvers();
  let interrupted = false;
  const h = await harness(t, { agentic: true, loop: true, panel: true, observePanelCapacity: true,
    async lensResponse(subject, receipt, native) {
      if (subject.candidate.pr !== target.pr) return receipt;
      if (subject.lens.id === 'architecture') await engineering.promise;
      if (subject.lens.id === 'engineering') engineering.resolve();
      if (subject.lens.id !== 'security' || native.label.includes(':repeat:')) return receipt;
    },
    async observeLens(_session, { observed }) {
      return { ...observed, complete: true, readOnly: true, unusable: true, identity: 'c'.repeat(64) };
    },
    afterClaim(key) {
      if (key.endsWith(':lens:security:repeat:result') && !interrupted) {
        interrupted = true;
        throw new Error('Interrupted after saving the repeat');
      }
    },
  });
  const second = { ...scope, issue: 8, branch: 'feat/8-example', worktree: 'E:\\project\\8-example' };
  await h.invoke({ action: 'start', scopes: [scope, second], mode: 'parallel', maxAgents: 2 });
  assert.equal((await h.settle()).status, 'paused');
  assert(interrupted);
  const resumed = await h.invoke({ action: 'resume', ...select });
  assert.equal(resumed.result.status, 'verified-drafts');
  assert.equal(h.lenses.filter(({ label }) => label.includes(':repeat:')).length, 1);
  assert.equal(h.calls.filter(({ attempt }) => attempt.scope.issue === scope.issue && attempt.phase === 'publish-review').length, 1);
});

test('agentic runner resumes a declined or interrupted developer choice and charges it once', async (t) => {
  for (const scenario of ['decline', 'lost-reply', 'stale', 'no-ui', 'foreign-selection', 'unsupported-route', 'model-hold', 'no-model-reply']) await t.test(scenario, async (t) => {
    let live = 'a'.repeat(64), asked = 0, action;
    const modelTried = ['model-hold', 'no-model-reply'].includes(scenario);
    const h = await harness(t, { agentic: true, loop: true, panel: true, observePanelCapacity: true,
      supportsInput: scenario !== 'no-ui', candidateEvidence: async () => live,
      coordinatorAvailable: modelTried,
      decideAction(snapshot) {
        if (scenario === 'model-hold') return { snapshot: snapshot.fingerprint, action: 'hold',
          reason: 'The two fixes have competing priorities.', evidenceNeeded: 'e'.repeat(247) };
      },
      lensResponse(subject, receipt) {
        return subject.candidate.head === target.head && subject.lens.id !== 'security'
          ? { ...receipt, finding: { ...panelFinding, invariant: 'Preserve ' + subject.lens.id + ' evidence' } } : receipt;
      },
      answer(form) {
        assert.match(form.message, /does not grant approval/);
        const choices = form.requestedSchema.properties.action.oneOf;
        assert.match(choices[1].title, /Preserve engineering evidence/);
        action = choices[1].const;
        if (++asked === 1) {
          if (scenario === 'lost-reply') return Promise.reject(new Error('Dialog reply lost'));
          if (scenario === 'decline' || scenario === 'model-hold') return { action: 'decline' };
          if (scenario === 'foreign-selection') return { action: 'accept', content: { action: 'skip-to-merge' } };
        }
        if (scenario === 'stale') live = 'b'.repeat(64);
        return { action: 'accept', content: { action } };
      },
    });
    const { runId } = await h.invoke({ action: 'start', scope });
    const first = await h.settle();
    const checkCount = (name) => h.calls.filter(({ attempt }) => attempt.phase === name).length;
    assert.equal(h.decisions.length, modelTried ? 1 : 0);
    if (scenario === 'stale') {
      assert.equal(first.result.status, 'blocked');
      assert.equal(checkCount('correct'), 0);
      return;
    }
    if (['unsupported-route', 'no-model-reply'].includes(scenario)) {
      assert.equal(first.result.status, 'verified-draft');
      assert.equal(h.questions.length, 1);
      assert.equal(checkCount('correct'), 1);
      assert.equal(h.starts, 1);
      assert(h.read('native-run:coordination-budget:1'));
      assert.equal(h.read('native-run:coordination-budget:2'), undefined);
      return;
    }
    assert.equal(first.status, 'paused');
    if (scenario === 'model-hold') assert.equal(h.read(`${decisionKey}:escalation`).proposal.evidenceNeeded, boundedNotice);
    const waiting = await h.invoke({ action: 'status', ...select });
    assert.equal(waiting.coordination.state, 'input-required');
    assert.equal(waiting.attention, 'input-required');
    assert.match(waiting.report, /A developer choice is needed/);
    assert.equal(checkCount('correct'), 0);
    h.connect();
    const resumed = await h.invoke({ action: 'resume', ...select });
    assert.equal(resumed.runId, runId);
    assert.equal(h.decisions.length, modelTried ? 1 : 0);
    assert.equal(checkCount('plan'), 1);
    assert.equal(checkCount('implement'), 1);
    if (scenario === 'no-ui') {
      assert.equal(resumed.nativeStatus, 'paused');
      assert.equal(checkCount('correct'), 0);
      assert.equal(h.questions.length, 0);
    } else {
      assert.equal(resumed.result.status, 'verified-draft');
      assert.equal(resumed.coordination.source, 'developer');
      assert.equal(resumed.coordination.action, action);
      assert.equal(resumed.coordination.remaining, 7);
      assert.equal(checkCount('correct'), 1);
      assert.equal(h.questions.length, 2);
    }
    assert(h.read('native-run:coordination-budget:1'));
    assert.equal(h.read('native-run:coordination-budget:2'), undefined);
  });
});

test('agentic runner offers one repair for corroborated findings while retaining both reports', async (t) => {
  const h = await harness(t, {
    agentic: true, loop: true, panel: true, observePanelCapacity: true,
    lensResponse(subject, receipt) {
      return subject.candidate.head === target.head && subject.lens.id !== 'security'
        ? { ...receipt, finding: { ...panelFinding, evidence: 'Corroboration from ' + subject.lens.id } }
        : receipt;
    },
  });
  await h.invoke({ action: 'start', scope });
  const { status, result } = await h.settle();
  assert.equal(status, 'completed');
  assert.equal(result.status, 'verified-draft');
  assert.equal(h.decisions.length, 0);
  assert.equal(h.calls.filter(({ attempt }) => attempt.phase === 'correct').length, 1);
  const [publication] = h.calls.filter(({ attempt }) => attempt.phase === 'publish-review');
  assert.match(publication.attempt.inputs.review.panel.body, /Corroboration from architecture/);
  assert.match(publication.attempt.inputs.review.panel.body, /Corroboration from engineering/);
});

test('agentic runner selectively recovers one settled review lens and preserves its peers', async (t) => {
  for (const scenario of ['repeat', 'recover', 'unknown', 'native-unavailable', 'substantive-hold']) await t.test(scenario, async (t) => {
    const blocked = ['unknown', 'native-unavailable', 'substantive-hold'].includes(scenario);
    const h = await harness(t, { agentic: true, loop: true, panel: true, observePanelCapacity: true,
      observeDecisionRoute: async () => true,
      observeLens: scenario === 'native-unavailable' ? undefined : async (_session, { subject, observed }) => ({
        ...observed, complete: scenario !== 'unknown', readOnly: true, identity: 'c'.repeat(64),
        ...(scenario === 'recover' ? { reply: { version: 1, binding: subject.binding, candidate: subject.candidate,
          lens: subject.lens.id, summary: 'Recovered exact native review.', verdict: 'clean',
          coverage: 'Traced the recovered ownership evidence.', assessment: 'The native worker held the read-only scope.',
          checks: 'Recovery fixture verified ownership.' } } : { unusable: true }),
        ...(scenario === 'substantive-hold' ? { reply: { status: 'blocked' } } : {}),
      }),
      decideAction(snapshot) {
        assert.equal(snapshot.receipts.find(({ name }) => name === 'lens-architecture')?.name, 'lens-architecture');
        assert.equal(snapshot.receipts.find(({ name }) => name === 'lens-engineering')?.name, 'lens-engineering');
        return { snapshot: snapshot.fingerprint, action: 'retry-security',
          reason: 'Only the settled Security receipt is missing.', evidenceNeeded: 'Exact Security review receipt.' };
      },
      lensResponse: (subject, receipt, native) => subject.lens.id === 'security' && !native.label.includes(':repeat:')
        ? undefined : receipt,
    });
    await h.invoke({ action: 'start', scope });
    const { result } = await h.settle();
    assert.equal(result.status, blocked ? 'blocked' : 'verified-draft');
    assert.deepEqual(h.lenses.map(({ subject }) => subject.lens.id),
      ['architecture', 'engineering', 'security', ...(scenario === 'repeat' ? ['security'] : [])]);
    assert.equal(h.decisions.length, 0);
    assert(!h.questions.some(({ requestedSchema }) => Object.hasOwn(requestedSchema.properties, 'action')));
    assert.equal(h.calls.filter(({ attempt }) => attempt.phase === 'publish-review').length, blocked ? 0 : 1);
  });
});

test('native panel keeps the full 185-unit finding through restart, Address, and corrected-head review', async (t) => {
  let visible = false;
  const source = ' skills/factory/scripts/review-panel.mjs:74';
  const evidence = 'The bound fixture demonstrates the state mismatch. '.padEnd(185 - source.length) + source;
  const h = await harness(t, { ...agentic,
    projectUsage: (agents) => agents.filter(({ label }) => visible || label !== 'native-run:review:lens:engineering:execute'),
    respond({ attempt, result }) {
      if (attempt.phase === 'triage') Object.assign(result.receipt, separateGate);
      if (['publish-re-review', 'proof'].includes(attempt.phase)) assert.equal(attempt.inputs.revalidate.head, 'e'.repeat(40));
      return result;
    },
    lensResponse(subject, receipt) {
      return subject.candidate.head === target.head && subject.lens.id === 'engineering'
        ? { ...receipt, finding: { ...panelFinding, evidence } } : receipt;
    },
  });
  await h.invoke({ action: 'start', scope, reviewLensConcurrency: 1 });
  assert.equal((await h.settle()).status, 'paused');
  const peer = h.read('native-run:review:lens:architecture:result');
  assert(peer);
  assert.equal(h.read('native-run:publish-review:intent'), undefined);
  visible = true;
  h.connect();
  assert.equal((await h.invoke({ action: 'resume', ...select })).result.status, 'verified-draft');
  assert.deepEqual(h.read('native-run:review:lens:architecture:result'), peer);
  assert.deepEqual(h.lenses.map(({ subject }) => [subject.candidate.head, subject.lens.id]),
    [target.head, 'e'.repeat(40)].flatMap((head) => ['architecture', 'engineering', 'security'].map((id) => [head, id])));
  assert(h.lenses.every(({ prompt }) => /Finding evidence: aim for 160, hard limit 256/.test(prompt)));
  const phases = h.calls.map(({ attempt }) => attempt.phase);
  assert.equal(h.peak, 1);
  assert.deepEqual(phases.filter((phase) => ['publish-review', 'correct', 'revalidate', 'publish-re-review', 'proof'].includes(phase)),
    ['publish-review', 'correct', 'revalidate', 'publish-re-review', 'proof']);
  const { attempt: initial } = h.calls.find(({ attempt }) => attempt.phase === 'publish-review');
  assert.equal(initial.inputs.review.clean, false);
  assert(initial.inputs.review.panel.body.includes(`Evidence: ${evidence}.`));
  const { attempt: address } = h.calls.find(({ attempt }) => attempt.phase === 'correct');
  assert.equal(address.inputs.correction.feedback.source, evidence);
  const { attempt: proof } = h.calls.find(({ attempt }) => attempt.phase === 'proof');
  assert.equal(proof.inputs['publish-re-review'].publication.candidate.head, 'e'.repeat(40));
  assert.equal(proof.inputs['publish-re-review'].publication.candidate.baseSha, scope.baseSha);
});

test('native panel holds on format only with attributable evidence and never leaks rejected values', async (t) => {
  const sentinel = 'fixture-private-sentinel';
  for (const [kind, problem] of [['missing', 'missing'], ['unsafe', 'unsafe'], ['oversized', 'over hard limit'],
    ['foreign'], ['stale'], ['incomplete history']]) await t.test(kind, async (t) => {
    const h = await harness(t, { ...agentic,
      readEventPage: kind === 'incomplete history' ? (page) => ({ ...page, hasMore: true }) : undefined,
      lensResponse(subject, receipt) {
        if (subject.lens.id !== 'engineering') return receipt;
        if (kind === 'incomplete history') return;
        receipt.finding = { ...panelFinding, evidence: kind === 'missing' ? undefined : kind === 'unsafe'
          ? `credential: ${sentinel}` : `${sentinel} `.padEnd(257, 'x') };
        if (kind === 'foreign') receipt.binding = 'f'.repeat(64);
        if (kind === 'stale') receipt.candidate = { ...subject.candidate, head: 'd'.repeat(40) };
        return receipt;
      },
    });
    await h.invoke({ action: 'start', scope, reviewLensConcurrency: 1 });
    const { result } = await h.settle();
    assert.equal(result.status, 'blocked');
    const key = 'native-run:review:lens:engineering';
    assert.equal(h.read(`${key}:result`), undefined);
    assert.equal(h.read(`${key}:format`)?.reason, problem ? result.reason : undefined);
    const peer = h.read('native-run:review:lens:architecture:result');
    assert(peer);
    h.connect();
    const status = await h.invoke({ action: 'status', ...select });
    assert.deepEqual(h.read('native-run:review:lens:architecture:result'), peer);
    const expected = problem ? `Review lens engineering: evidence is ${problem}` : 'native history could not be verified';
    for (const value of [status.current.reason, result.report, JSON.stringify(h.logs), JSON.stringify(h.questions)]) {
      assert(!value.includes(sentinel));
    }
    assert(status.current.reason.includes(expected));
    assert(result.report.includes(expected));
    assert(!h.lenses.some(({ label }) => label.includes(':repeat:')));
    assert(!h.calls.some(({ attempt }) => ['publish-review', 'correct', 'proof'].includes(attempt.phase)));
  });
});

test('agentic runner does not add a decision turn to required ready and merge gates', async (t) => {
  for (const endpoint of ['ready', 'merge']) await t.test(endpoint, async (t) => {
    const item = endpoint === 'merge' ? mergeScope : { ...scope, endpoint,
      deliveryPolicy: { baseSha: scope.baseSha, sha256: null, defaultEndpoint: 'draft', selection: 'explicit' } };
    const h = await harness(t, { agentic: true, loop: true, panel: true, observePanelCapacity: true });
    await h.invoke({ action: 'start', scope: item });
    const { result } = await h.settle();
    assert.equal(result.status, `verified-${endpoint}`);
    assert.equal(h.decisions.length, 0);
    const phases = h.calls.map(({ attempt }) => attempt.phase);
    assert.deepEqual(phases.slice(-3), endpoint === 'merge' ? ['merge-check', 'ship', 'verify-merge'] :
      ['ready-check', 'ready', 'verify-ready']);
  });
});

test('private planning revalidates target movement without discarding the draft or shared charges', async (t) => {
  for (const identical of [true, false]) {
    await t.test(identical ? 'identical bytes' : 'revised bytes', async (t) => {
      const h = await harness(t, { loop: true, movement: true, phaseStart: identical, privateCritique: true, panel: true, risky: true,
        correctionLimit: 2, respond({ attempt, result, publications }) {
          const { attemptId, phase, inputs, scope: bound } = attempt;
          if (attemptId === 'native-run:draft-critique') return privateRejection(result);
          if (attemptId === 'native-run:draft-critique-2') {
            return { ...result, receipt: { ...result.receipt, accepted: false, feedback: actionableFinding('second-invariant') } };
          }
          if (attemptId === 'native-run:draft-plan-3') return baseMoved(attempt, baseB);
          if (attemptId === 'native-run:draft-plan-4') {
            assert.equal(bound.baseSha, baseB);
            const planning = inputs.privatePlanning;
            assert.deepEqual(planning.findings.map(({ cause }) => cause), ['journal-owner', 'second-invariant']);
            assert.equal(planning.charge, 'native-run:draft-plan-3');
            assert.equal(planning.consumed, 2);
            assert.equal(planning.transition.carried, true);
            assert.equal(planning.transition.nextAttempt, attemptId);
            const previous = inputs['draft-plan'];
            assert.equal(previous.baseSha, scope.baseSha);
            const revision = identical ? { body: previous.body, fingerprint: previous.fingerprint } : {};
            return { ...result, receipt: { ...result.receipt, ...revision, riskSignals: [] } };
          }
          if (phase === 'plan') {
            assert.equal(bound.baseSha, baseB);
            assert.equal(inputs['draft-critique'].baseSha, baseB);
            assert.equal(inputs['draft-critique'].planFingerprint, inputs['draft-plan'].fingerprint);
            assert.equal(inputs.triage.panelPolicy.baseSha, baseB);
            assert.equal(attempt.planMarker, 'native-run:plan');
            publications.set(attempt.planMarker, result);
          }
          return result;
        } });
      await h.invoke({ action: 'start', scope });
      const { result } = await h.settle();
      assert.equal(result.status, 'verified-draft');
      assert.equal(result.base, baseB);
      const initial = h.calls.find(({ attempt }) => attempt.phase === 'triage');
      const revalidation = h.calls.find(({ attempt }) => attempt.phase === 'revalidate-base');
      assert.match(initial.prompt, /ready: boolean, required title: the exact issue title \(one line, at most 180 characters\)/);
      assert.match(revalidation.prompt, /triage: fresh complete Triage receipt at observedSha including required title: the exact issue title \(one line, at most 180 characters\)/);
      const observed = h.calls.find(({ attempt }) => attempt.attemptId === 'native-run:draft-critique-4');
      assert.equal(observed.handoff.baseSha, baseB);
      assert.deepEqual(observed.attempt.inputs['draft-plan'].riskSignals, []);
      assert.equal(h.publications.size, 1);
      assert.equal(h.keys('native-run:base-transition:').length, 1);
      assert.equal((await h.invoke({ action: 'status', ...select })).baseSha, baseB);
      assert.equal(h.read(issueKey(scope)).binding.scope.baseSha, scope.baseSha);
    });
  }
});

test('private movement fences the only publication and preserves a frozen published plan', async (t) => {
  for (const mode of ['twice', 'exhausted', 'after-post', 'unknown-post']) {
    await t.test(mode, async (t) => {
      let published = 0, sourceWrites = 0;
      const h = await harness(t, { loop: true, movement: true, correctionLimit: mode === 'twice' ? 2 : 1,
        respond({ attempt, mode: dispatchMode, result }) {
          const { attemptId, phase, scope: bound, inputs } = attempt;
          if (attemptId === 'native-run:draft-plan' && !mode.endsWith('post')) return baseMoved(attempt, baseB);
          if (phase === 'plan' && dispatchMode === 'reconcile') return baseMoved(attempt, baseB);
          if (phase === 'plan' && bound.baseSha === baseB) return baseMoved(attempt, baseC);
          if (phase === 'plan') {
            if (mode === 'unknown-post') {
              return { attemptId, binding: attempt.binding, status: 'unknown', reason: 'No verified POST reply.' };
            }
            published++;
          }
          if (phase === 'implement') {
            if (mode === 'after-post') {
              assert.match(h.calls.at(-1).prompt, /before the first effect and again immediately before the first source write/);
              return privateBlock(attempt, 'The target moved after the verified plan POST.');
            }
            assert.equal(inputs.plan.baseSha, baseC);
            sourceWrites++;
          }
          return result;
        } });
      await h.invoke({ action: 'start', scope });
      const { result } = await h.settle();
      assert.equal(result.status, mode === 'twice' ? 'verified-draft' : 'blocked');
      assert.equal(published, ['twice', 'after-post'].includes(mode) ? 1 : 0);
      assert.equal(sourceWrites, mode === 'twice' ? 1 : 0);
      assert.equal(h.keys('native-run:base-transition:').length, mode === 'twice' ? 2 : mode === 'exhausted' ? 1 : 0);
      if (mode === 'exhausted') assert.match(result.reason, /budget is exhausted/);
      if (mode === 'unknown-post') assert.deepEqual(h.calls.filter(({ attempt }) => attempt.phase === 'plan').map(({ mode }) => mode),
        ['execute', 'reconcile']);
    });
  }
});

test('independent base checks reject diverged, stale and changed requirements before a writer', async (t) => {
  const changes = {
    'not-fast-forward': (r) => { r.mergeBaseSha = baseC; },
    'stale-observation': (r) => { r.observedSha = baseC; },
    'changed-title': (r) => { r.triage.title = 'A different issue title'; },
    ...Object.fromEntries(Object.keys(baseBaseline).map((key) => [key, (r) => { r.triage.privateBase[key] = 'f'.repeat(64); }])),
  };
  for (const [name, alter] of Object.entries(changes)) {
    await t.test(name, async (t) => {
      const h = await harness(t, { loop: true, movement: true, respond({ attempt, result }) {
        if (attempt.phase === 'draft-plan') return baseMoved(attempt, baseB);
        if (attempt.phase === 'revalidate-base') alter(result.receipt);
        return result;
      } });
      await h.invoke({ action: 'start', scope });
      const { result } = await h.settle();
      assert.equal(result.status, 'blocked');
      assert.equal(result.phase, 'revalidate-base');
      assert.match(result.reason, /fast-forward|observed target tip|original issue title changed|changed verified private-planning evidence/);
      assert.equal(h.keys('native-run:base-transition:').length, 0);
      assert.deepEqual(h.calls.map(({ attempt }) => attempt.phase), ['triage', 'draft-plan', 'revalidate-base']);
    });
  }
});

test('base transition reservations reconcile exact records and hold on conflicting or truncated records', async (t) => {
  for (const scenario of ['lost-record-reply', 'reserved-successor', 'competing', 'truncated']) {
    await t.test(scenario, async (t) => {
      let savedDraft;
      const h = await harness(t, { loop: true, movement: true, correctionLimit: 1,
        afterClaim(key, value, path) {
          if (key.startsWith('native-run:base-transition:')) {
            if (scenario === 'lost-record-reply') throw new Error('Transition claim reply lost');
            if (scenario === 'truncated') writeFileSync(path, '{');
          }
        },
        respond({ attempt, result, mode }) {
          if (attempt.attemptId === 'native-run:draft-plan') return baseMoved(attempt, baseB);
          if (attempt.attemptId === 'native-run:draft-plan-2' && scenario === 'reserved-successor') {
            if (mode === 'reconcile') return savedDraft;
            savedDraft = result;
            throw new Error('Native result lost after drafting');
          }
          if (attempt.phase === 'revalidate-base' && scenario === 'competing') {
            const key = `native-run:base-transition:${digest(attempt.inputs.movement.predecessor)}`;
            h.claim(key, { version: 1, to: baseC });
          }
          return result;
        } });
      await h.invoke({ action: 'start', scope });
      let settled = await h.settle();
      if (scenario === 'reserved-successor') {
        assert.equal(settled.status, 'halted');
        const read = await h.invoke({ action: 'status', ...select });
        assert.equal(read.baseSha, baseB);
        assert.equal(read.current.status, 'awaiting-evidence');
        settled = await h.invoke({ action: 'resume', ...select });
        const resumed = h.calls.filter(({ attempt }) => attempt.attemptId === 'native-run:draft-plan-2');
        assert.deepEqual(resumed.map(({ mode }) => mode), ['execute', 'reconcile']);
        assert.equal(resumed[1].attempt.inputs.privatePlanning.consumed, 1);
      }
      assert.equal(settled.result.status, ['competing', 'truncated'].includes(scenario) ? 'blocked' : 'verified-draft');
      assert.equal(h.calls.filter(({ attempt }) => attempt.phase === 'plan').length,
        ['competing', 'truncated'].includes(scenario) ? 0 : 1);
    });
  }
});

test('one explicit retry recovers a native legacy Draft Plan hold without replenishing its charge', async (t) => {
  for (const scenario of ['eligible', 'eligible-without-title', 'unproven-title', 'changed-title',
    'unverified-ref', 'later-effect', 'live', 'lost-admission']) {
    await t.test(scenario, async (t) => {
      const missingTitle = ['eligible-without-title', 'unproven-title', 'changed-title'].includes(scenario);
      const proposed = scopeAtBase({ ...scope, authorityRef: 'base-retry-consent' }, baseB);
      const retry = { action: 'retry', scope: proposed, movementEvidence: privateEvidence };
      const h = await harness(t, { loop: true, risky: true, correctionLimit: 1, legacyDrift: baseB,
        failAdmission: (number) => scenario === 'lost-admission' && number === 2,
        legacyEvents: (events) => scenario === 'unverified-ref' ? events.filter(({ id }) => id !== 'finish-read-base') : events,
        respond({ attempt, prompt, result }) {
          if (attempt.phase === 'triage' && missingTitle) delete result.receipt.title;
          if (attempt.attemptId === 'native-run:draft-critique') return privateRejection(result);
          if (attempt.attemptId === 'native-run:draft-plan-2') return privateBlock(attempt, 'Base moved before authoring.');
          if (attempt.phase === 'revalidate-base' && missingTitle) {
            assert.equal(attempt.inputs.triage.title, undefined);
            assert.equal(attempt.inputs.movement.legacy.originalRunStartedAt, Date.UTC(2026, 11, 6, 18));
            assert.match(prompt, /RENAMED_TITLE_EVENT/);
            assert.match(prompt, /historicalIssueTitle: the exact corroborated original title/);
            if (scenario !== 'unproven-title') {
              result.receipt.historicalIssueTitle = scenario === 'changed-title' ? 'The different original title' : result.receipt.triage.title;
            }
          }
          if (attempt.phase === 'draft-plan' && attempt.baseMovement) {
            assert.equal(attempt.planMarker, 'native-run:plan');
            assert.equal(attempt.scope.authorityRef, scope.authorityRef);
            assert.equal(attempt.scope.baseSha, baseB);
            assert.equal(attempt.inputs.privatePlanning.consumed, 1);
            assert.equal(attempt.inputs.privatePlanning.charge, 'native-run:draft-plan-2');
            assert.deepEqual(attempt.inputs.privatePlanning.findings, [privateFinding]);
            assert.equal(attempt.inputs['draft-plan'].baseSha, scope.baseSha);
          }
          return result;
        } });
      await h.invoke({ action: 'start', scope });
      assert.equal((await h.settle()).result.status, 'blocked');
      if (scenario === 'later-effect') h.claim('native-run:implement:intent', 'later');
      if (scenario === 'live') h.reviseNative('native-run', (run) => ({ ...run, status: 'running' }));
      if (scenario === 'eligible' || missingTitle) {
        const admitted = await h.invoke(retry);
        assert.equal(admitted.retryOf, 'native-run');
        assert.equal(admitted.retryKind, 'private-base-movement');
        const { result } = await h.settle();
        const eligible = ['eligible', 'eligible-without-title'].includes(scenario);
        if (eligible) {
          assert.equal(result.status, 'verified-draft');
          assert.equal((await h.invoke({ action: 'status', ...select })).baseSha, baseB);
        } else {
          assert.equal(result.status, 'blocked');
          assert.equal(result.phase, 'revalidate-base');
          assert.match(result.reason, scenario === 'unproven-title' ? /could not be corroborated/ : /title changed/);
          assert.equal(h.keys('native-run-2:base-transition:').length, 0);
          assert.equal(h.calls.some(({ attempt }) => ['plan', 'implement'].includes(attempt.phase)), false);
        }
        await h.invoke(retry);
        assert.equal(h.starts, 2);
      } else if (scenario === 'lost-admission') {
        await assert.rejects(h.invoke(retry), /admission reply lost/);
        assert.equal((await h.invoke({ action: 'status', ...select })).status, 'admission-unknown');
        assert.equal((await h.invoke(retry)).status, 'admission-unknown');
        assert.equal(h.starts, 2);
      } else {
        assert.equal((await h.invoke(retry)).status, 'blocked');
        assert.equal(h.starts, 1);
      }
    });
  }
});

test('a typed Critique drift hold can recover once, but only with budget and native corroboration', async (t) => {
  for (const variant of ['eligible', 'changed-policy', 'exhausted']) {
    await t.test(variant, async (t) => {
      const h = await harness(t, { loop: true, movement: true, phaseStart: variant === 'eligible', risky: true, privateCritique: true,
        correctionLimit: variant === 'exhausted' ? 1 : 2,
        respond({ attempt, result }) {
          if (attempt.attemptId === 'native-run:draft-critique') return privateRejection(result);
          if (attempt.attemptId === 'native-run:draft-critique-2') return baseMoved(attempt, baseB);
          if (attempt.attemptId === 'native-run:revalidate-base') {
            if (variant === 'eligible') return privateBlock(attempt, 'Original repository rules could not be read.');
            result.receipt.triage.privateBase.policy = 'f'.repeat(64);
          }
          if (attempt.attemptId === 'native-run-2:draft-plan-3') {
            assert.equal(attempt.inputs.privatePlanning.consumed, 2);
            assert.equal(attempt.inputs.privatePlanning.transition.carried, false);
            assert.equal(attempt.inputs.privatePlanning.charge, attempt.attemptId);
          }
          return result;
        } });
      await h.invoke({ action: 'start', scope });
      assert.equal((await h.settle()).result.status, 'blocked');
      const receipt = await h.invoke({ action: 'retry', scope: scopeAtBase({ ...scope, authorityRef: 'fresh-drift-retry' }, baseB) });
      if (variant === 'eligible') {
        assert.equal(receipt.retryKind, 'private-base-movement');
        assert.equal((await h.settle()).result.status, 'verified-draft');
      } else {
        assert.equal(receipt.status, 'blocked');
        assert.equal(h.starts, 1);
      }
    });
  }
});

test('a base-only charge cannot fund a candidate repair, and old-base critique is never accepted', async (t) => {
  for (const stale of [false, true]) {
    await t.test(stale ? 'stale critique' : 'exhausted repair', async (t) => {
      const h = await harness(t, { loop: true, movement: true, correctionLimit: 1,
        respond({ attempt, result }) {
          if (attempt.attemptId === 'native-run:draft-plan') return baseMoved(attempt, baseB);
          if (stale && attempt.phase === 'draft-critique') result.receipt.baseSha = scope.baseSha;
          if (attempt.phase === 'review') return { ...result, receipt: { ...result.receipt, clean: false,
            feedback: actionableFinding('candidate-repair') } };
          return result;
        } });
      await h.invoke({ action: 'start', scope });
      const settled = await h.settle();
      assert.equal(settled.result.status, 'blocked');
      assert.equal(settled.result.phase, stale ? 'draft-critique' : 'review');
      assert.equal(h.calls.some(({ attempt }) => attempt.phase === 'correct' || (stale && attempt.phase === 'plan')), false);
    });
  }
});

test('private Plan Critique handoff and recovery', async (t) => {
  await testPrivateCritique(t);
});

test('resumed private critique releases input only to the reviewer with the exact native Review load', async (t) => {
  for (const variant of ['matching', 'deferred', 'native program', 'native program rounds', 'native program extra call',
    'native program changed args', 'native program foreign output', 'foreign source', 'foreign worker', 'name only', 'later skill']) {
    await t.test(variant, async (t) => {
      const marker = 'private-critique-input-canary';
      let interrupted = false, delivered = false, fingerprint;
      const currentRounds = variant === 'native program rounds';
      const h = await harness(t, { loop: true, risky: true, privateCritique: currentRounds ? 'current' : 'default',
        afterClaim(key) {
          if (!interrupted && key === 'native-run:draft-plan:result') {
            interrupted = true;
            throw new Error('Interrupted before reserving critique');
          }
        },
        critiqueInputObservation({ prompt, attempt, args, invocation, events }) {
          assert(!prompt.includes(marker));
          assert(!prompt.includes('Bound input (data)'));
          assert(!prompt.includes('Owning skill from the installed Workloom package'));
          const invoked = events.find(({ type }) => type === 'skill.invoked');
          if (variant === 'foreign source') invoked.data.path += '.other';
          if (variant === 'name only') invoked.data = { name: 'review' };
          if (variant.startsWith('native program')) {
            const skill = events.find(({ data }) => data?.toolRequests?.[0]?.name === 'skill');
            const gate = events.find(({ data }) => data?.toolRequests?.[0]?.name === 'workloom_factory_runner');
            const { fn, output } = nativeProgramCall(skill);
            nativeProgramCall(gate);
            if (variant === 'native program extra call') skill.data.serverTools.items.push({ ...fn, call_id: 'additional' });
            if (variant === 'native program changed args') fn.arguments = '{"skill":"another"}';
            if (variant === 'native program foreign output') output.data.serverTools.items[0].call_id = 'unbound';
            events.splice(events.indexOf(gate), 0, output);
          }
          if (variant === 'deferred') {
            const toolCallId = 'discover-critique-input';
            const toolName = 'tool_search_tool';
            const search = { query: 'workloom_factory_runner' };
            const event = (id, type, data) => ({ agentId: invocation.agentId, id, type, data });
            events.splice(-2, 0,
              event('search-request', 'assistant.message', { content: '', toolRequests: [
                { toolCallId, name: toolName, type: 'function', arguments: search },
              ] }),
              event('search-start', 'tool.execution_start', { toolCallId, toolName, arguments: search }),
              event('search-activated', 'tool_search.activated', { toolNames: ['workloom_factory_runner'] }),
              event('search-complete', 'tool.execution_complete', { toolCallId, success: true }));
          }
          return {
            invocation: variant === 'foreign worker' ? { ...invocation, agentId: 'other-worker' } : invocation,
            async check(input, again) {
              delivered = Boolean(input);
              if (!input) return;
              assert.match(input, /private-critique-input-canary/);
              assert.match(input, /only the inline pinned Review owner and inline Factory procedure/);
              assert.equal(await again(), undefined);
            },
            reply: { attemptId: attempt.attemptId, binding: attempt.binding, handoffFingerprint: args.handoffFingerprint,
              status: 'passed', receipt: { accepted: true, baseSha: scope.baseSha,
                planFingerprint: fingerprint, source: 'Unverified reviewer' } },
          };
        },
        projectEvents(events) {
          if (variant !== 'later skill' || !events.some(({ type }) => type === 'subagent.completed')) return events;
          const finished = events.find(({ type }) => type === 'subagent.completed');
          return [...events, { agentId: finished.agentId, id: 'later-review', type: 'skill.invoked',
            data: { name: 'review' } }];
        },
        respond({ attempt, result }) {
          if (attempt.phase === 'draft-plan') {
            result.receipt.body += `\n${marker}`;
            result.receipt.fingerprint = fingerprint = hashBody(result.receipt.body);
            if (currentRounds) result.receipt.accounting = [];
          }
          if (currentRounds && attempt.phase === 'draft-critique') return round(result, 'accepted');
          return result;
        },
      });
      await h.invoke({ action: 'start', scope });
      assert.equal((await h.settle()).status, 'halted');
      h.connect();
      const { result } = await h.invoke({ action: 'resume', ...select });
      const verified = ['matching', 'deferred', 'native program', 'native program rounds'].includes(variant);
      assert.equal(delivered, verified || variant === 'later skill');
      assert.equal(result.status, verified ? 'verified-draft' : 'blocked');
      assert.equal(h.calls.filter(({ attempt }) => attempt.phase === 'draft-critique').length, 1);
      assert.equal(Boolean(h.read('native-run:plan:intent')), verified);
      assert.equal(h.read('native-run:draft-plan-2:intent'), undefined);
    });
  }
});

test('native deferred critique accepts only discovery linked to its exact gate and settled reply', async (t) => {
  const definition = JSON.parse(readFileSync(
    new URL('../com.github.copilot/extensions/factory-draft-runner/extension.json', import.meta.url), 'utf8'))
    .tools.find(({ name }) => name === 'workloom_factory_runner');
  for (const kind of ['v2', 'v3', 'foreign bridge', 'missing bridge', 'reviewer bridge', 'misattributed bridge',
    'unattributed bridge', 'changed settled bridge', 'changed bootstrap', 'unlinked', 'different turn',
    'different target', 'mixed output', 'duplicate',
    'before Review', 'changed registration', 'changed settled history', 'invalid terminal reply']) {
    await t.test(kind, async (t) => {
      const currentRounds = kind === 'v3' || kind === 'invalid terminal reply';
      let released = false, searchId;
      const h = await harness(t, { loop: true, risky: true, privateCritique: currentRounds ? 'current' : 'default',
        eventPageSize: 2,
        critiqueInputObservation({ prompt, events, invocation }) {
          assert(!prompt.includes('## Full plan'));
          const skill = events.find(({ data }) => data?.toolRequests?.[0]?.name === 'skill');
          const invoked = events.find(({ type }) => type === 'skill.invoked');
          const gate = events.find(({ data }) => data?.toolRequests?.[0]?.name === definition.name);
          const skillComplete = events.find(({ type }) => type === 'tool.execution_complete');
          const { output } = nativeProgramCall(skill);
          nativeProgramCall(gate);
          const turnId = `gate-turn-${invocation.agentId}`;
          const provider = { provider: 'openai-responses', items: [
            { type: 'tool_search_call', id: 'provider-search-call', call_id: null, execution: 'server',
              status: 'completed', arguments: { paths: [definition.name] } },
            { type: 'tool_search_output', id: 'provider-search-output', call_id: null, execution: 'server',
              status: 'completed', tools: [{ type: 'function', name: definition.name, defer_loading: true,
                allowed_callers: ['programmatic'], output_schema: null, strict: false,
                description: definition.description, parameters: definition.parameters }] },
          ] };
          searchId = `provider-discovery-${invocation.agentId}`;
          const discovered = { agentId: invocation.agentId, id: searchId, parentId: output.id, type: 'assistant.message',
            data: { content: '', toolRequests: [], turnId, messageId: 'native-discovery', serverTools: provider } };
          output.parentId = skillComplete.id;
          gate.parentId = searchId;
          gate.data.turnId = turnId;
          gate.data.messageId = `input-message-${invocation.agentId}`;
          if (kind === 'different turn') gate.data.turnId = 'another-turn';
          if (kind === 'unlinked') gate.parentId = 'another-parent';
          if (kind === 'different target') provider.items[1].tools[0].name = 'different-tool';
          if (kind === 'mixed output') provider.items.push({ type: 'program_output' });
          if (kind === 'changed bootstrap') events.find(({ type, data }) =>
            type === 'hook.start' && data.hookType === 'userPromptTransformed').data.input.transformedPrompt += '\nOther prompt';
          if (kind === 'changed registration') invoked.data.content += ' changed';
          events.splice(events.indexOf(gate), 0, output);
          const idx = kind === 'before Review' ? events.indexOf(skillComplete) : events.indexOf(gate);
          events.splice(idx, 0, discovered);
          if (kind === 'duplicate') events.splice(idx, 0, { ...discovered, id: 'second-discovery' });
          if (kind.includes('bridge')) {
            const before = { agentId: 'other-native-actor', id: 'foreign-before-discovery',
              parentId: output.id, type: 'hook.end', data: { hookInvocationId: 'other-hook',
                hookType: 'preToolUse', success: true, parentToolCallId: 'other-spawn' } };
            const after = { agentId: 'other-native-actor', id: 'foreign-after-discovery',
              parentId: searchId, type: 'assistant.turn_start', data: { turnId: 'other-turn' } };
            discovered.parentId = before.id;
            gate.parentId = after.id;
            events.splice(events.indexOf(discovered), 0, before);
            if (kind !== 'missing bridge') events.splice(events.indexOf(gate), 0, after);
            if (kind === 'reviewer bridge') after.agentId = invocation.agentId;
            if (kind === 'misattributed bridge') before.data.parentToolCallId = events[0].data.toolCallId;
            if (kind === 'unattributed bridge') delete before.agentId;
          }
          return { async check(input, again) {
            released = Boolean(input);
            if (input) {
              assert.match(input, /## Full plan/);
              assert.equal(await again(), undefined);
            }
          } };
        },
        projectEvents(events) {
          if (!['changed settled history', 'changed settled bridge'].includes(kind) ||
              !events.some(({ type }) => type === 'subagent.completed')) return events;
          const target = kind === 'changed settled bridge' ? 'foreign-after-discovery' : searchId;
          return events.map((e) => e.id === target ? { ...e, parentId: 'changed-parent' } : e);
        },
        typedEvents(final) {
          if (kind !== 'invalid terminal reply') return [final];
          return [{ ...final, data: { ...final.data, content: '{}' } }];
        },
        respond({ attempt, result }) {
          if (!currentRounds) return result;
          if (attempt.phase === 'draft-plan') result.receipt.accounting = [];
          if (attempt.phase === 'draft-critique') return round(result, 'accepted');
          return result;
        },
      });
      await h.invoke({ action: 'start', scope });
      const { result } = await h.settle();
      const passes = ['v2', 'v3', 'foreign bridge'].includes(kind);
      assert.equal(released, passes || ['changed settled bridge', 'changed settled history', 'invalid terminal reply'].includes(kind));
      assert.equal(result.status, passes ? 'verified-draft' : 'blocked');
      assert.equal(Boolean(h.read('native-run:plan:intent')), passes);
      assert.equal(h.read('native-run:draft-plan-2:intent'), undefined);
    });
  }
});

test('critique gate accounts for passive native selection and paired no-output hooks only', async (t) => {
  for (const kind of ['passive', 'active output', 'unmatched hook', 'foreign scope', 'role switch']) {
    await t.test(kind, async (t) => {
      let released;
      const h = await harness(t, { loop: true, risky: true, privateCritique: 'default', eventPageSize: 3,
        critiqueInputObservation({ events, invocation }) {
          const [started] = events;
          const actor = invocation.agentId;
          const scopeId = started.data.toolCallId;
          started.data.agentName = 'code-review';
          const event = (id, type, data) => ({ id, agentId: actor, type, data });
          const selection = event('selected', 'subagent.selected', { agentName: kind === 'role switch' ? 'other' : 'code-review',
            agentDisplayName: 'Code Review Agent', tools: ['skill', 'workloom_factory_runner'] });
          const childSession = 'child-logical-session';
          const hook = (hookType, input, suffix) => {
            const hookInvocationId = `hook-${suffix}-${hookType}`;
            const data = { hookType, hookInvocationId, parentToolCallId: scopeId };
            return [event(hookInvocationId + '-start', 'hook.start', { ...data, input }),
              event(hookInvocationId + '-end', 'hook.end', { ...data, success: true })];
          };
          events.splice(1, 0, selection);
          const skill = events.find(({ type, data }) => type === 'tool.execution_start' && data.toolName === 'skill');
          const gate = events.find(({ type, data }) => type === 'tool.execution_start' && data.toolName === 'workloom_factory_runner');
          const pre = (start) => hook('preToolUse', { sessionId: childSession, cwd: scope.worktree,
            toolCalls: [{ id: start.data.toolCallId, name: start.data.toolName, args: start.data.arguments }] }, start.id);
          const post = hook('postToolUse', { sessionId: childSession, timestamp: 'fixture-time', cwd: scope.worktree,
            toolCallId: skill.data.toolCallId, toolName: skill.data.toolName, toolArgs: skill.data.arguments, toolResult: {} }, skill.id);
          if (kind === 'active output') post[1].data.output = { additionalContext: 'Changed procedure' };
          if (kind === 'unmatched hook') post.pop();
          if (kind === 'foreign scope') post[0].data.parentToolCallId = 'another-spawn';
          events.splice(events.indexOf(skill) + 1, 0, ...pre(skill), ...post);
          events.splice(events.indexOf(gate) + 1, 0, ...pre(gate));
          return { check(input) { released = Boolean(input); } };
        },
      });
      await h.invoke({ action: 'start', scope });
      const { result } = await h.settle();
      const passes = kind === 'passive';
      assert.equal(released, passes);
      assert.equal(result.status, passes ? 'verified-draft' : 'blocked', `${result.phase}: ${result.reason ?? ''}`);
      assert.equal(Boolean(h.read('native-run:plan:intent')), passes);
    });
  }
});

test('hardened critique releases only for the dispatched bootstrap and rechecks it at settlement', async (t) => {
  for (const kind of ['exact v2', 'exact v3', 'submitted differs', 'transformed original differs', 'final differs',
    'equal but wrong', 'wrapper unverified', 'attachment', 'missing final', 'instruction update',
    'settlement drift', 'late bootstrap']) {
    await t.test(kind, async (t) => {
      const currentRounds = kind === 'exact v3' || kind === 'settlement drift';
      const canary = 'private-bootstrap-regression-canary';
      let released = false, transformedId;
      const h = await harness(t, { loop: true, risky: true, privateCritique: currentRounds ? 'current' : 'default',
        eventPageSize: 2,
        critiqueInputObservation({ prompt, events, invocation }) {
          assert(!prompt.includes(canary));
          const submitted = events.find(({ type, data }) => type === 'hook.start' && data.hookType === 'userPromptSubmitted');
          const transformed = events.find(({ type, data }) => type === 'hook.start' && data.hookType === 'userPromptTransformed');
          transformedId = transformed.id;
          assert.equal(submitted.data.input.prompt, prompt);
          assert.equal(transformed.data.input.prompt, prompt);
          assert.equal(transformed.data.input.transformedPrompt, prompt);
          if (kind === 'submitted differs') submitted.data.input.prompt += '\nOther text';
          if (kind === 'transformed original differs') transformed.data.input.prompt += '\nOther text';
          if (kind === 'final differs') transformed.data.input.transformedPrompt += '\nOther text';
          if (kind === 'equal but wrong') {
            submitted.data.input.prompt = transformed.data.input.prompt = transformed.data.input.transformedPrompt = 'Other text';
          }
          if (kind === 'wrapper unverified') transformed.data.input.transformedPrompt = `[Current date: 2026-12-21]\n\n${prompt}`;
          if (kind === 'attachment') transformed.data.input.attachments = [{ name: 'unverified' }];
          if (kind === 'missing final') events.splice(events.indexOf(transformed), 2);
          if (kind === 'instruction update') events.splice(events.indexOf(transformed) + 2, 0, {
            agentId: invocation.agentId, id: 'unverified-instruction', type: 'instruction.update',
            data: { content: 'Other instructions' },
          });
          return { async check(input, again) {
            released = Boolean(input);
            if (input) assert(input.includes(canary));
            assert.equal(await again(), undefined);
          } };
        },
        projectEvents(events) {
          if (!['settlement drift', 'late bootstrap'].includes(kind) ||
              !events.some(({ type }) => type === 'subagent.completed')) return events;
          if (kind === 'late bootstrap') {
            const transformed = events.find(({ id }) => id === transformedId);
            const complete = events.findIndex(({ type, agentId }) => type === 'subagent.completed' && agentId === transformed.agentId);
            const data = { ...transformed.data, hookInvocationId: 'late-bootstrap' };
            const { input, ...completion } = data;
            return [...events.slice(0, complete), { ...transformed, id: 'late-start', data },
              { ...transformed, id: 'late-end', type: 'hook.end', data: { ...completion, success: true } },
              ...events.slice(complete)];
          }
          return events.map((e) => e.id === transformedId ? { ...e, data: { ...e.data,
            input: { ...e.data.input, transformedPrompt: e.data.input.transformedPrompt + '\nChanged after release' },
          } } : e);
        },
        respond({ attempt, result }) {
          if (attempt.phase === 'draft-plan') {
            result.receipt.body += `\n${canary}`;
            result.receipt.fingerprint = hashBody(result.receipt.body);
            if (currentRounds) result.receipt.accounting = [];
          }
          if (currentRounds && attempt.phase === 'draft-critique') return round(result, 'accepted');
          return result;
        },
      });
      await h.invoke({ action: 'start', scope });
      const { result } = await h.settle();
      const passes = kind === 'exact v2' || kind === 'exact v3';
      assert.equal(released, passes || ['settlement drift', 'late bootstrap'].includes(kind));
      assert.equal(result.status, passes ? 'verified-draft' : 'blocked');
      assert.equal(Boolean(h.read('native-run:plan:intent')), passes);
      assert.equal(h.read('native-run:draft-plan-2:intent'), undefined);
    });
  }
});

test('a fresh pinned inline admission preserves the ordinary matching-owner critique contract', async (t) => {
  for (const kind of ['fresh v2', 'fresh v3', 'resumed', 'completed', 'uncertain', 'old ambiguous', 'unverified registry',
    'mismatched registration', 'reference drift', 'explicit handoff failure', 'disabled unrelated registration', 'disabled without invocation name',
    'unknown unrelated enablement', 'unmatched disabled registration', 'active unrelated registration',
    'observed foreign v2', 'observed foreign v3', 'observed foreign partial history v2',
    'observed pathless v2', 'observed pathless v3']) {
    await t.test(kind, async (t) => {
      const currentRounds = kind.endsWith('v3');
      const pathless = kind.startsWith('observed pathless');
      const foreign = kind.startsWith('observed foreign') || pathless;
      const unrelated = ['disabled unrelated registration', 'disabled without invocation name', 'unknown unrelated enablement',
        'unmatched disabled registration', 'active unrelated registration'].includes(kind);
      const path = fileURLToPath(new URL('../skills/review/SKILL.md', import.meta.url));
      const content = readFileSync(path, 'utf8');
      const active = { name: 'review', commandName: 'workloom:review', source: 'plugin', pluginName: 'workloom',
        path, isCommand: false, enabled: true };
      const definition = { ...active, filePath: path, baseDir: dirname(path), invocationName: 'workloom:review',
        disableModelInvocation: false, allowedTools: [], content };
      const unrelatedPath = join(dirname(path), 'unrelated', 'SKILL.md');
      const unrelatedDefinition = { name: 'review',
        ...(kind !== 'disabled without invocation name' && { invocationName: 'other:review' }), source: 'plugin', pluginName: 'other',
        filePath: unrelatedPath, baseDir: dirname(unrelatedPath), isCommand: false,
        disableModelInvocation: false, allowedTools: [], content: 'Unrelated fixture' };
      const unrelatedEntry = { name: 'other:review', commandName: 'other:review', source: 'plugin', pluginName: 'other',
        isCommand: false, path: kind === 'unmatched disabled registration' ? path : unrelatedPath,
        ...(kind !== 'unknown unrelated enablement' && { enabled: kind === 'active unrelated registration' }) };
      let interrupted = false, drift = false, gated = false, registryReads = 0;
      const registry = {
        async getDefinitions() {
          registryReads++;
          return { errors: kind === 'unverified registry' ? ['Registration unavailable.'] : [],
            skills: [{ ...definition, content: kind === 'mismatched registration' ? content + ' different' : content },
              ...(unrelated ? [unrelatedDefinition] : [])] };
        },
        async list() { registryReads++; return { skills: [active, ...(unrelated ? [unrelatedEntry] : [])] }; },
      };
      if (kind === 'reference drift') {
        const read = fs.readFileSync;
        const mock = t.mock.method(fs, 'readFileSync', (file, ...args) =>
          drift && file?.href?.endsWith('/factory/references/process-contract.md')
            ? read(file, ...args) + '\nChanged process instruction.' : read(file, ...args));
        syncBuiltinESMExports();
        t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
      }
      const h = await harness(t, { loop: true, risky: true, privateCritique: currentRounds ? 'current' : 'default',
        inlineCritiqueBaseline: kind !== 'old ambiguous', skills: registry,
        recordInlineCritiqueHistory: foreign, eventPageSize: kind === 'observed foreign partial history v2' ? 2 : 100,
        readEventPage(page) {
          if (kind === 'observed foreign partial history v2' && page.events.some(({ type }) => type === 'subagent.completed'))
            return { ...page, cursorStatus: 'expired', events: [] };
          return page;
        },
        afterClaim(key) {
          if (key === 'native-run:draft-plan:result' && kind === 'reference drift') drift = true;
          if (!interrupted && (['resumed', 'old ambiguous'].includes(kind) && key === 'native-run:draft-plan:result' ||
              kind === 'completed' && key === 'native-run:draft-critique:handoff-result')) {
            interrupted = true;
            throw new Error('Fixture interruption');
          }
        },
        critiqueInputObservation({ events }) {
          gated = true;
          assert.equal(kind, 'old ambiguous');
          events.splice(1, 2);
        },
        typedEvents(final, { observation }) {
          if (foreign) return [{ ...final, id: 'foreign-skill', type: 'skill.invoked',
            data: { name: 'review', path: pathless ? '' : unrelatedPath,
              content: pathless ? content : 'Foreign Review procedure' } }, final];
          if (kind !== 'explicit handoff failure') return [final];
          const args = { skill: 'review' };
          const event = (id, type, data) => ({ ...final, id, type, data });
          return [
            event('started', 'subagent.started', { toolCallId: observation.toolCallId }),
            event('request', 'assistant.message', { messageId: 'native-request', content: '', toolRequests: [
              { toolCallId: 'skill-load', name: 'skill', type: 'function', arguments: args },
            ] }),
            event('load-started', 'tool.execution_start', { toolCallId: 'skill-load', toolName: 'skill', arguments: args }),
            event('load-result', 'tool.execution_complete', { toolCallId: 'skill-load', success: true }),
            event('load-source', 'skill.invoked', { name: 'review', path, content: content + ' foreign' }),
            { ...final, data: { ...final.data, messageId: 'native-final' } },
            event('settled', 'subagent.completed', { toolCallId: observation.toolCallId, totalToolCalls: 1 }),
          ];
        },
        respond({ attempt, result, prompt }) {
          if (currentRounds && attempt.phase === 'draft-plan') result.receipt.accounting = [];
          if (attempt.phase !== 'draft-critique') return result;
          assert.equal(registryReads, 2);
          assert.match(prompt, /the bundled Review registration and pinned instructions/);
          assert.match(prompt, /Exact pinned Factory process contract:/);
          assert.doesNotMatch(prompt, /Private Plan Critique input gate/);
          if (kind === 'uncertain') throw new Error('Fixture lost after dispatch');
          if (kind === 'explicit handoff failure') return privateBlock(attempt, handoffFailure, true);
          return currentRounds ? round(result, 'accepted') : result;
        },
      });
      await h.invoke({ action: 'start', scope });
      let completed = await h.settle();
      const originalPin = h.read(issueKey(scope)).binding.privateCritiqueInline;
      if (['resumed', 'completed', 'old ambiguous', 'uncertain'].includes(kind)) {
        h.connect(currentRounds ? undefined : 2, undefined, kind === 'old ambiguous');
        completed = await h.invoke({ action: 'resume', ...select });
        assert.deepEqual(h.read(issueKey(scope)).binding.privateCritiqueInline, originalPin);
      }
      const passes = ['fresh v2', 'fresh v3', 'resumed', 'completed', 'disabled unrelated registration',
        'disabled without invocation name'].includes(kind);
      assert.equal(Boolean(originalPin), kind !== 'old ambiguous');
      assert.equal(gated, kind === 'old ambiguous');
      assert.equal(Boolean(h.read('native-run:plan:intent')), passes);
      assert.equal(h.calls.filter(({ attempt }) => attempt.phase === 'draft-critique').length,
        ['mismatched registration', 'unverified registry', 'reference drift', 'unknown unrelated enablement',
          'unmatched disabled registration', 'active unrelated registration'].includes(kind) ? 0 : 1);
      if (passes) assert.equal(completed.result.status, 'verified-draft');
      if (foreign) {
        assert.match(completed.result.reason, /Review source or content differs/);
        assert.equal(h.read('native-run:draft-critique:handoff-result'), undefined);
        assert.equal(h.read('native-run:draft-plan-2:intent'), undefined);
      }
      if (kind === 'explicit handoff failure') {
        assert.match(completed.result.reason, /^review-provenance-mismatch:/);
        assert.equal(h.read('native-run:private-critique-retry-v1'), undefined);
      }
      if (kind === 'uncertain') assert.equal(h.read('native-run:draft-critique:handoff-result'), undefined);
    });
  }
});

const privateEntry = (cause, observation, evidence = null) => ({
  cause, observation, impact: 'This leaves an observable acceptance condition untested.',
  resolution: 'Add a check that distinguishes this behavior from the fallback.', evidence,
});
const round = (result, verdict, { findings = [], advisories = [], dispositions = [], condition = null, nextStep = null } = {}) => ({
  ...result, receipt: { ...result.receipt, accepted: verdict === 'accepted',
    review: { verdict, findings, advisories, dispositions, condition, nextStep } },
});
const accountingFor = (attempt, state = 'resolved') => (attempt.inputs.privatePlanning?.open ?? []).map(({ id }) =>
  ({ id, state, evidence: 'The current revision has a separate invocation and assertion for this condition.' }));

test('private critique rounds preserve the second objection and reconcile one exact publication', async (t) => {
  const prose = 'Fixture-only proof is insufficient: the recovery scenario needs a supported host observation.';
  let lose = true;
  const h = await harness(t, { loop: true, risky: true, phaseStart: true, movement: true, capability: true, workerRecovery: true,
    privateCritique: 'current', correctionLimit: 2,
    afterClaim(key) {
      if (lose && key === 'native-run:plan:result') { lose = false; throw new Error('Lost activation after publication'); }
    },
    respond({ attempt, result, mode, publications, prompt }) {
      const { phase, attemptId, inputs } = attempt;
      classifyFixture(attempt, result);
      if (phase === 'draft-plan') {
        result.receipt.accounting = accountingFor(attempt);
        if (attemptId.endsWith('-3')) {
          const prefix = 'Bound input (data): ';
          const task = JSON.parse(prompt.split('\n').find((line) => line.startsWith(prefix)).slice(prefix.length));
          assert.equal(hashBody(task.inputs['draft-plan'].body), inputs.privatePlanning.latest.planFingerprint);
          assert.equal(inputs.privatePlanning.consumed, 2);
          assert.equal(inputs.privatePlanning.latest.findings[0].observation, prose);
          assert.equal(inputs.privatePlanning.open.length, 3);
        }
      }
      if (phase === 'draft-critique') {
        if (attemptId.endsWith('-2')) return privateBlock(attempt, prose);
        if (attemptId.endsWith('-3')) return round(result, 'accepted', { dispositions: accountingFor(attempt),
          advisories: [privateEntry('diagnostics', 'Link the observed diagnostic in follow-up documentation.')] });
        return round(result, 'revise', { findings: [
          privateEntry('coverage', 'The first plan does not observe activity coverage.', 'Fixture review, case A'),
          privateEntry('fallback', 'The fallback is not distinguished from terminal success.'),
        ], advisories: [privateEntry('documentation', 'Mention that the offline regression is limited.') ] });
      }
      if (phase === 'plan') {
        assert.equal(inputs['draft-plan'].accounting, undefined);
        assert.equal(inputs['draft-critique'].review, undefined);
        assert.equal(inputs.privatePlanning, undefined);
        if (mode === 'reconcile') return publications.get('original');
        assert(!publications.has('original'));
        assert.match(inputs['draft-plan'].body, /<!-- workloom:plan:native-run:plan -->/);
        assert.equal(result.receipt.fingerprint, inputs['draft-critique'].planFingerprint);
        publications.set('original', result);
      }
      if (phase === 'implement') assert.equal(inputs['draft-critique'].review, undefined);
      return result;
    } });
  await h.invoke({ action: 'start', scope });
  assert.equal((await h.settle()).status, 'halted');
  const status = await h.invoke({ action: 'status', ...select });
  assert.equal(status.critiquePages, 3);
  const page = await h.invoke({ action: 'status', ...select, critiquePage: 2 });
  assert(page.report.includes(prose));
  assert.match(page.report, /Unavailable: reviewer did not supply evidence/);
  assert.match(page.report, /assess the objection as stated/);
  assert.equal(h.logs.some((line) => line.includes(prose)), true);
  h.connect();
  const settled = await h.invoke({ action: 'resume', ...select });
  assert.equal(settled.result.status, 'verified-draft');
  assert.deepEqual(await h.invoke({ action: 'status', ...select, critiquePage: 2 }), page);
  assert.equal(h.publications.size, 1);
  assert.equal(h.calls.filter(({ attempt }) => attempt.phase === 'draft-plan').length, 3);
  assert.equal(h.calls.filter(({ attempt, mode }) => attempt.phase === 'plan' && mode === 'execute').length, 1);
});

test('private critique rounds resume an interrupted result or revision without dispatching it twice', async (t) => {
  for (const suffix of ['draft-critique:handoff-result', 'draft-plan-2:result']) {
    await t.test(suffix, async (t) => {
      let interrupted = false;
      const h = await harness(t, { loop: true, risky: true, privateCritique: 'current', phaseStart: true,
        afterClaim(key) {
          if (!interrupted && key === `native-run:${suffix}`) {
            interrupted = true;
            throw new Error('Lost activation after durable claim');
          }
        },
        respond({ attempt, result, publications }) {
          if (attempt.phase === 'draft-plan') {
            result.receipt.accounting = accountingFor(attempt);
            if (attempt.attemptId.endsWith('-2')) assert.equal(attempt.inputs.privatePlanning.consumed, 1);
          }
          if (attempt.phase === 'draft-critique') {
            if (attempt.attemptId.endsWith('-2')) return round(result, 'accepted', { dispositions: accountingFor(attempt) });
            return round(result, 'revise', { findings: [privateEntry('coverage', 'The plan overlooks the original recovery case.')] });
          }
          if (attempt.phase === 'plan') {
            assert.equal(publications.size, 0);
            publications.set('plan', result);
          }
          return result;
        } });
      await h.invoke({ action: 'start', scope });
      assert.equal((await h.settle()).status, 'halted');
      h.connect();
      assert.equal((await h.invoke({ action: 'resume', ...select })).result.status, 'verified-draft');
      assert.equal(h.calls.filter(({ attempt }) => attempt.phase === 'draft-plan').length, 2);
      assert.equal(h.calls.filter(({ attempt }) => attempt.phase === 'draft-critique').length, 2);
      assert.equal(h.publications.size, 1);
    });
  }
});

test('private critique rounds hold without dropping bounded reviews or spending extra corrections', async (t) => {
  for (const kind of ['external', 'writer', 'repeated', 'budget', 'oversize', 'missing-disposition', 'stale', 'permission',
    'permission-full-round']) {
    await t.test(kind, async (t) => {
      const marker = 'fixture-short-value';
      const finding = privateEntry('coverage', 'The plan does not observe activity coverage.',
        JSON.stringify({ password: marker }));
      const second = privateEntry('fallback', 'The fallback is not distinguished from terminal success.',
        'DB_PASSWORD=' + marker);
      const h = await harness(t, { loop: true, risky: true, privateCritique: 'current', correctionLimit: kind === 'repeated' ? 3 : 1,
        projectEvents: (events) => kind.startsWith('permission') && events.some(({ type, agentId }) =>
          type === 'subagent.completed' && agentId === 'agent-3') ? [...events,
          { type: 'permission.completed', id: 'denied', agentId: 'agent-3',
            data: { requestId: 'read', result: { kind: 'denied-by-rules' } } }] : events,
        respond({ attempt, result }) {
          const { phase, attemptId, inputs } = attempt;
          if (phase === 'draft-plan') {
            if (kind === 'writer' && attemptId.endsWith('-2')) {
              assert.equal(inputs.privatePlanning.latest.findings[0].evidence, '[Redacted: sensitive or private detail]');
              assert.equal(inputs.privatePlanning.latest.findings[1].evidence, '[Redacted: sensitive or private detail]');
              return { ...result, receipt: { baseSha: scope.baseSha,
                writerHold: { condition: 'No external trace is available.', nextStep: 'Provide the trace through the authorized source.' } } };
            }
            result.receipt.accounting = accountingFor(attempt);
          }
          if (phase !== 'draft-critique') return result;
          if (kind === 'permission') return privateBlock(attempt, 'Could not read the required observation.');
          if (kind === 'permission-full-round') return round(result, 'revise', { findings: [finding, second],
            advisories: Array.from({ length: 4 }, (_, i) => privateEntry(`coverage-${i}`,
              `Coverage note ${i}: ${'check '.repeat(130)}`)) });
          if (kind === 'external') return round(result, 'external', { findings: [finding, second],
            condition: 'The approved live host is unavailable.', nextStep: 'Provide a supported host observation.' });
          if (kind === 'oversize') return round(result, 'revise',
            { findings: [{ ...finding, observation: 'a'.repeat(1025) }] });
          if (kind === 'stale') return round({ ...result, receipt: { ...result.receipt, planFingerprint: planHash } }, 'accepted');
          if (attemptId.endsWith('-2')) {
            if (kind === 'missing-disposition') return round(result, 'accepted');
            const renamed = { ...finding, cause: 'relabeled-coverage' };
            return round(result, 'revise', {
              findings: [second, renamed, ...(kind === 'budget' ? [privateEntry('new', 'Another test does not cover the hold.')] : [])],
              dispositions: accountingFor(attempt, 'open'), advisories: [privateEntry('note', 'Advisory does not buy a revision.')],
            });
          }
          return round(result, 'revise', { findings: [finding, second] });
        } });
      await h.invoke({ action: 'start', scope });
      assert.equal((await h.settle()).result.status, 'blocked');
      assert.equal(h.calls.some(({ attempt }) => ['plan', 'implement'].includes(attempt.phase)), false);
      assert.equal(h.calls.filter(({ attempt }) => attempt.phase === 'draft-plan').length,
        ['writer', 'repeated', 'budget', 'missing-disposition'].includes(kind) ? 2 : 1);
      const first = await h.invoke({ action: 'status', ...select, critiquePage: 1 });
      assert(!first.report.includes(marker));
      assert(!JSON.stringify(h.read('native-run:draft-critique:handoff-result') ?? null).includes(marker));
      assert(!h.logs.some((line) => line.includes(marker)));
      if (kind === 'external') assert.match(first.report, /Provide a supported host observation/);
      if (kind === 'oversize') assert.match(first.report, /could not be represented safely/);
      if (kind === 'writer') {
        const second = await h.invoke({ action: 'status', ...select, critiquePage: 2 });
        assert.match(second.report, /No external trace is available/);
      }
      if (kind === 'stale') assert.equal(first.totalPages, 0);
      else if (kind === 'permission') {
        assert.equal(first.totalPages, 1);
        assert.match(first.report, /Could not read the required observation/);
        assert.match(first.report, /permission evidence/);
      } else if (kind === 'permission-full-round') {
        assert.equal(first.totalPages, 1);
        assert.match(first.report, /permission evidence/);
        assert.equal([...first.report.matchAll(/Observation: Coverage note/g)].length, 4);
        assert.match(first.report, /Redacted: sensitive or private detail/);
        const saved = h.read('native-run:draft-critique:handoff-result').response.receipt.review;
        assert(Buffer.byteLength(JSON.stringify(saved)) > 6000);
      }
      else if (kind !== 'oversize') assert.match(first.report, /Redacted: sensitive or private detail/);
    });
  }
});

const critiqueRead = (final, id, path, error) => {
  const args = { path };
  return [
    { ...final, id: `request-${id}`, data: { content: '', toolRequests: [
      { toolCallId: id, type: 'function', name: 'view', arguments: args },
    ] } },
    { ...final, id: `start-${id}`, type: 'tool.execution_start',
      data: { toolCallId: id, toolName: 'view', readOnly: true, arguments: args } },
    { ...final, id: `end-${id}`, type: 'tool.execution_complete',
      data: { toolCallId: id, success: !error, ...(error && { error: { code: error } }) } },
  ];
};

test('a recovered missing read does not hide an objection about a plan with a separate capability gate', async (t) => {
  const prose = 'The draft needs a direct observation instead of a fixture-only assertion.';
  const h = await harness(t, { loop: true, risky: true, privateCritique: 'current', phaseStart: true, capability: true,
    typedEvents: (final, { attempt }) => attempt.attemptId !== 'native-run:draft-critique' ? [final] : [
      ...critiqueRead(final, 'first-read', 'fixture.md', 'ENOENT'),
      ...critiqueRead(final, 'same-read', 'fixture.md'), final],
    respond({ attempt, result }) {
      classifyFixture(attempt, result, { draft: [{ ...isolationPrerequisite, path: 'native-read-only' }] });
      if (attempt.phase === 'draft-plan') {
        result.receipt.accounting = accountingFor(attempt);
        if (attempt.attemptId.endsWith('-2')) {
          assert.equal(attempt.inputs.privatePlanning.latest.findings[0].observation, prose);
          assert.equal(attempt.inputs.privatePlanning.open.length, 1);
        }
      }
      if (attempt.attemptId === 'native-run:draft-critique') return privateBlock(attempt, prose);
      if (attempt.phase === 'draft-critique') return round(result, 'accepted', { dispositions: accountingFor(attempt) });
      return result;
    },
  });
  await h.invoke({ action: 'start', scope });
  const { result } = await h.settle();
  assert.equal(result.status, 'blocked');
  assert.equal(result.diagnostic?.provenance, 'controller-gate');
  assert.equal(h.calls.filter(({ attempt }) => attempt.phase === 'draft-plan').length, 2);
  assert(!h.calls.some(({ attempt }) => ['plan', 'implement'].includes(attempt.phase)));
  assert.match((await h.invoke({ action: 'status', ...select, critiquePage: 1 })).report, /fixture-only assertion/);
});

test('private critique rounds do not depend on optional terminal blocker detail', async (t) => {
  for (const currentBlocker of [undefined, { kind: 'current-prerequisite', code: 'reconnect-test-missing' },
    { kind: 'current-prerequisite' }]) {
    const h = await harness(t, { loop: true, risky: true, privateCritique: 'current',
      respond({ attempt, result }) {
        if (attempt.phase === 'draft-plan') result.receipt.accounting = accountingFor(attempt);
        if (attempt.attemptId === 'native-run:draft-critique') return {
          ...privateBlock(attempt, 'The plan is missing a reconnect test.'),
          ...(currentBlocker && { currentBlocker }),
        };
        if (attempt.phase === 'draft-critique') return round(result, 'accepted', { dispositions: accountingFor(attempt) });
        return result;
      },
    });
    await h.invoke({ action: 'start', scope });
    assert.equal((await h.settle()).result.status, 'verified-draft');
    const page = await h.invoke({ action: 'status', ...select, critiquePage: 1 });
    assert.match(page.report, /The plan is missing a reconnect test/);
    assert.equal(h.calls.filter(({ attempt }) => attempt.phase === 'draft-plan').length, 2);
  }
});

test('private critique acceptance requires a complete matching native call', async (t) => {
  for (const kind of ['empty history', 'unsettled read', 'wrong result', 'access denied', 'unrelated read',
    'unstarted request', 'unaccounted terminal provider activity']) await t.test(kind, async (t) => {
    const h = await harness(t, { loop: true, risky: true, privateCritique: 'current',
      projectEvents: (events) => kind === 'empty history' ? [] : events,
      typedEvents(final) {
        if (kind === 'wrong result') return [{ ...final, data: { content: '{}' } }];
        if (kind === 'unaccounted terminal provider activity') return [{ ...final, data: { ...final.data,
          serverTools: { provider: 'openai-responses', items: [{ type: 'tool_search_call' }] } } }];
        const read = critiqueRead(final, 'read', 'fixture.md', kind === 'access denied' ? 'EACCES' : 'ENOENT');
        if (kind === 'unstarted request') return [read[0], final];
        if (kind === 'unsettled read') return [...read.slice(0, 2), final];
        return [...read, ...(kind === 'unrelated read' ? critiqueRead(final, 'other-read', 'different.md') : []), final];
      },
      respond({ attempt, result }) {
        if (attempt.phase === 'draft-plan') result.receipt.accounting = [];
        if (attempt.phase === 'draft-critique') return round(result, 'accepted',
          { advisories: [privateEntry('coverage', 'The verified fixture covers the expected behavior.')] });
        return result;
      },
    });
    await h.invoke({ action: 'start', scope });
    assert.equal((await h.settle()).result.status, 'blocked');
    assert(!h.calls.some(({ attempt }) => ['plan', 'implement'].includes(attempt.phase)));
    const page = await h.invoke({ action: 'status', ...select, critiquePage: 1 });
    if (kind === 'empty history') {
      assert.match(page.report, /No verified private critique/);
      assert.match((await h.invoke({ action: 'status', ...select })).current.reason, /Review registration could not be verified/);
    } else {
      assert.match(page.report, /permission evidence/);
      assert.match(page.report, /The verified fixture covers the expected behavior/);
    }
  });
});

test('controller-verified starts let isolated workers publish the accepted bytes and deliver once', async (t) => {
  const reads = [], effects = [];
  let draft;
  const h = await harness(t, { phaseStart: true, loop: true, risky: true, panel: true, privateCritique: true, journalReads: reads,
    respond({ attempt, result }) {
      if (attempt.phase === 'draft-plan') {
        draft = `${result.receipt.body}\n\nDéploiement 🚀\n  `;
        Object.assign(result.receipt, { body: draft, fingerprint: hashBody(draft) });
      }
      if (attempt.phase === 'plan') {
        assert.equal(attempt.inputs['draft-plan'].body, draft);
        effects.push(['plan', Buffer.from(draft)]);
      }
      if (['implement', 'publish-review', 'proof'].includes(attempt.phase)) effects.push([attempt.phase]);
      return result;
    },
  });
  await h.invoke({ action: 'start', scope });
  assert.equal((await h.settle()).result.status, 'verified-draft');
  assert.deepEqual(reads, []);
  assert.deepEqual(effects, [['plan', Buffer.from(draft)], ['implement'], ['publish-review'], ['proof']]);
  assert(h.calls.find(({ attempt }) => attempt.phase === 'draft-critique').handoff);
  const publish = h.calls.find(({ attempt }) => attempt.phase === 'plan');
  const stored = h.read(`${publish.attempt.attemptId}:result`);
  assert.equal(stored.phaseStartFingerprint, publish.packet.fingerprint);
  assert.equal((await h.invoke({ action: 'status', ...select })).current, null);
});

test('phase packets reject changed reservations and only reconcile an uncertain writer read-only', async (t) => {
  for (const variant of ['wrong-key', 'changed-producer', 'wrong-mode', 'live-preflight', 'reconciled', 'foreign-result', 'changed-final']) {
    await t.test(variant, async (t) => {
      let effects = 0, producingPath;
      const h = await harness(t, { phaseStart: true, loop: true,
        afterClaim(key, value, path) {
          if (key.endsWith(':plan:result')) producingPath = path;
          if (key.endsWith(':assess:result') && variant === 'changed-final') writeFileSync(path, '{}');
          if (key !== 'native-run:implement:phase-start:execute') return;
          if (variant === 'wrong-key') writeFileSync(path,
            JSON.stringify({ version: 1, key: `${key}-different`, hash: digest(value), value }));
          if (variant === 'wrong-mode') {
            const { fingerprint, ...original } = value;
            const payload = { ...original, mode: 'reconcile' };
            const changed = { ...payload, fingerprint: digest(payload) };
            writeFileSync(path, JSON.stringify({ version: 1, key, hash: digest(changed), value: changed }));
          }
          if (variant === 'changed-producer') {
            const { key, value } = JSON.parse(readFileSync(producingPath, 'utf8'));
            value.receipt.commentId++;
            writeFileSync(producingPath, JSON.stringify({ version: 1, key, hash: digest(value), value }));
          }
        },
        rejectPhaseStart: (packet) => packet.phase === 'implement' &&
          (['reconciled', 'foreign-result'].includes(variant) && packet.mode === 'execute' || variant === 'foreign-result')
          ? 'c'.repeat(64) : undefined,
        respond({ attempt, mode, prompt, result }) {
          if (attempt.phase === 'implement') {
            if (variant === 'live-preflight') return {
              attemptId: attempt.attemptId, binding: attempt.binding, status: 'blocked',
              reason: 'Cannot match E:\\private\\workspace', disposition: 'scope-changed',
            };
            if (mode === 'execute') effects++;
            else assert.match(prompt, /do not rerun, write, post, push/);
          }
          return result;
        },
      });
      await h.invoke({ action: 'start', scope });
      const outcome = await h.settle();
      if (['wrong-key', 'wrong-mode', 'changed-producer'].includes(variant)) {
        assert.equal(outcome.result.reason, phaseStartFailure);
        assert.equal(effects, 0);
        assert(!h.calls.some(({ attempt }) => attempt.phase === 'implement'));
      } else if (variant === 'live-preflight') {
        assert.match(outcome.result.reason, /^phase-scope-changed:/);
        assert.match(outcome.result.report, /phase-scope-changed: Recheck the original issue/);
        assert(!outcome.result.report.includes('E:\\private'));
        assert.equal(effects, 0);
        assert.equal(h.calls.filter(({ attempt }) => attempt.phase === 'implement').length, 1);
      } else if (variant === 'changed-final') {
        assert.equal(effects, 1);
        assert.equal(outcome.result.reason, phaseResultFailure);
        assert.equal(outcome.result.phase, 'assess');
      } else {
        assert.equal(effects, 1);
        const starts = h.calls.filter(({ attempt }) => attempt.phase === 'implement');
        assert.deepEqual(starts.map(({ mode }) => mode), ['execute', 'reconcile']);
        assert.notEqual(starts[0].packet.fingerprint, starts[1].packet.fingerprint);
        if (variant === 'reconciled') assert.equal(outcome.result.status, 'verified-draft');
        else {
          assert.equal(outcome.result.reason, phaseResultFailure);
          assert(!h.calls.some(({ attempt }) => attempt.phase === 'review'));
        }
      }
    });
  }
});

test('explicit Implement preflight retry keeps the original plan and has at most one writer', async (t) => {
  for (const variant of ['legacy', 'inline', 'unavailable-ack', 'stale-recovery', 'permission', 'extra-activity', 'competing-work', 'later-intent', 'lost-admission']) {
    await t.test(variant, async (t) => {
      let writes = 0;
      const h = await harness(t, { phaseStart: ['inline', 'stale-recovery', 'unavailable-ack'].includes(variant), loop: true, privateCritique: true, risky: true,
        failAdmission: (count) => variant === 'lost-admission' && count === 2,
        legacyReadFailure: variant === 'permission' ? 'EACCES' : 'ENOENT',
        legacyEvents: (events) => variant === 'extra-activity' ? [
          ...events.slice(0, -1), { ...events[0], id: 'unexpected', type: 'tool.execution_start',
            data: { ...events[0].data, toolName: 'powershell' } }, events.at(-1),
        ] : events,
        respond({ attempt, result, packet, prompt }) {
          if (attempt.phase === 'plan') writes++;
          if (attempt.phase !== 'implement') return result;
          if (!attempt.implementRecovery) return {
            attemptId: attempt.attemptId, binding: attempt.binding, status: 'blocked',
            reason: packet ? workerStartFailure : 'The original intent was not visible.',
            ...(packet ? { disposition: 'start-unusable' } : {}),
          };
          assert(packet && /workloom:plan:native-run:plan/.test(prompt));
          assert.equal(attempt.inputs.plan.commentId, 9);
          writes++;
          return result;
        },
      });
      await h.invoke({ action: 'start', scope });
      const { result: held } = await h.settle();
      assert.equal(held.phase, 'implement');
      const guidance = /verify the same base, unchanged issue acceptance and accepted plan.*--runner --retry/;
      if (['permission', 'extra-activity'].includes(variant)) assert.doesNotMatch(held.report, /--runner --retry/);
      else assert.match(held.report, guidance);
      const plan = h.read('native-run:plan:result').receipt;
      if (variant === 'later-intent') h.claim('native-run:proof:intent', plan.fingerprint);
      if (variant === 'unavailable-ack') {
        h.claim('native-run:human-input:blocked', { version: 1 });
        h.claim('native-run:human-input:blocked:settled', { version: 1 });
        h.patchResult({ inputRequired: true });
        h.connect();
      }
      const status = await h.invoke({ action: 'status', ...select });
      if (['permission', 'extra-activity', 'later-intent'].includes(variant)) assert.equal(status.current?.followUp, undefined);
      else assert.match(status.current.followUp, guidance);
      if (variant === 'unavailable-ack') assert.equal(status.result.inputRequired, undefined);
      const retry = { ...structuredClone(freshPrivateRetry), retryEvidence: { ...privateEvidence, implement: {
        issueUrl: 'https://github.com/test-owner/project/issues/7', issueOpen: true, actor: scope.actor, actorCanWrite: true,
        baseSha: scope.baseSha, pushRepository: 'https://github.com/test-owner/project',
        planUrl: plan.url, planFingerprint: plan.fingerprint, planMarker: 'native-run:plan',
        destinationFingerprint: digest([scope.branch, scope.worktree]), localBranchAbsent: true,
        remoteBranchAbsent: variant !== 'competing-work', worktreeAbsent: true, branchPullsAbsent: true, issuePullsAbsent: true,
      } } };
      if (variant === 'lost-admission') {
        await assert.rejects(h.invoke(retry), /admission reply lost/);
        assert.equal((await h.invoke(retry)).status, 'admission-unknown');
        assert.equal(h.starts, 2);
        assert.equal(writes, 1);
        return;
      }
      const admission = await h.invoke(retry);
      if (!['legacy', 'inline', 'unavailable-ack', 'stale-recovery'].includes(variant)) {
        assert.equal(admission.status, 'blocked');
        assert.equal(h.starts, 1);
        assert.equal(writes, 1);
        return;
      }
      assert.equal(admission.retryOf, 'native-run');
      assert.equal(admission.retryKind, 'implement-preflight');
      if (variant === 'stale-recovery') {
        h.reviseNative('native-run', (run) => ({ ...run, result: { ...run.result, reason: 'Changed predecessor' } }));
        const { result } = await settleWithoutInput(h);
        assert.equal(result.phase, 'implement');
        assert.match(result.report, /settled original Implement preflight evidence changed or is unavailable/);
        assert.match(result.report, /Reserved branch feat\/7-example, worktree 7-example/);
        assert.match(result.report, /Reconcile the original run and reserved successor read-only/);
        assert.doesNotMatch(result.report, /--runner --retry|--runner --resume/);
        assert.equal(h.read('native-run-2:implement:intent'), undefined);
        assert.equal(writes, 1);
        assert.deepEqual(h.finishReports, [held.report, result.report]);
        const status = await h.invoke({ action: 'status', ...select });
        assert.match(status.current.reason, /settled original Implement preflight evidence changed or is unavailable/);
        return;
      }
      const outcome = await h.settle();
      assert.equal(outcome.result.status, 'verified-draft');
      assert.equal((await h.invoke(retry)).runId, 'native-run-2');
      assert.equal(h.starts, 2);
      assert.equal(writes, 2);
      assert.deepEqual(h.calls.filter(({ attempt }) => attempt.attemptId.startsWith('native-run-2:'))
        .map(({ attempt }) => attempt.phase), ['implement', 'review', 'proof', 'assess']);
    });
  }
});

function historicalImplementProbeCommands(attempt, packet) {
  const { binding, ...unbound } = attempt;
  const { fingerprint, ...copied } = structuredClone(packet);
  const evidence = copied.receipts[0].evidence[0];
  evidence.hash = evidence.hash.slice(0, -3);
  evidence.hash += 'abc';
  const firstPacket = JSON.stringify(copied);
  evidence.hash = evidence.hash.slice(0, -3);
  const first = [
    "$ErrorActionPreference='Stop'; @'",
    "const crypto = require('node:crypto');",
    "const sha=x=>crypto.createHash('sha256').update(JSON.stringify(x),'utf8').digest('hex');",
    `const attempt=JSON.parse(\`${JSON.stringify(unbound).replaceAll('\\', '\\\\')}\`);`,
    `const packet=${firstPacket};`,
    `packet.receipts[0].evidence[0].hash='${evidence.hash}';`,
    "const verified=packet.version===1&&attempt.phaseStartProtocol===1&&packet.runId===packet.itemId&&packet.attemptId===`${packet.runId}:${packet.phase}`&&packet.label===`${packet.attemptId}:${packet.mode}`&&packet.attemptId===attempt.attemptId&&packet.phase===attempt.phase&&packet.mode==='execute'&&packet.intentHash===packet.reservationHash&&sha(attempt)===packet.binding&&sha(attempt.inputs)===packet.inputsFingerprint&&sha(packet)==='" + fingerprint + "';",
    'console.log(JSON.stringify({verified,attempt:sha(attempt),inputs:sha(attempt.inputs),packet:sha(packet)})); if(!verified)process.exitCode=1;',
    "'@ | node -",
  ].join('\n');
  const second = [
    "@'",
    "const {createHash}=require('node:crypto');",
    `const text=\`${JSON.stringify({ ...copied, fingerprint })}\`;`,
    'const {fingerprint,...start}=JSON.parse(text);',
    "const computed=createHash('sha256').update(JSON.stringify(start),'utf8').digest('hex');",
    'console.log(JSON.stringify({verified:computed===fingerprint,computed,receiptLengths:start.receipts.map(r=>r.evidence.map(e=>(e.hash??e.fingerprint).length))}));',
    "'@ | node -",
  ].join('\n');
  return [first, second];
}

test('settled Triage replacement can continue Implement once after verified legacy hash probes', async (t) => {
  const ready = { ...scope, endpoint: 'ready', deliveryPolicy: readyPolicy };
  for (const variant of ['valid', 'extra-shell', 'unmatched-result', 'provider-tool', 'destination-claimed', 'lost-admission']) {
    await t.test(variant, async (t) => {
      let planWrites = 0;
      let implementWrites = 0;
      const h = await harness(t, { phaseStart: true, loop: true, privateCritique: true, risky: true, movement: true, eventPageSize: 2,
        failAdmission: (count) => variant === 'lost-admission' && count === 3,
        typedEvents(final, context) {
          if (context?.attempt.phase !== 'implement') return [final];
          const rows = historicalImplementProbeCommands(context.attempt, context.packet).flatMap((command, index) => {
            if (variant === 'extra-shell' && index === 1) command += '\nWrite-Output changed';
            const tagged = { ...final, agentId: `${final.agentId}-${index}` };
            return nativeToolEvents(tagged, 'powershell', { command }, true).slice(0, -1)
              .map((event) => ({ ...event, agentId: final.agentId }));
          });
          if (variant === 'unmatched-result') rows[5].data.toolCallId = 'foreign';
          if (variant === 'provider-tool') rows[3].data.serverTools = { provider: 'openai-responses', calls: [{}] };
          const serverTools = { provider: 'openai-responses' };
          return [...rows, { ...final, id: `empty-${final.id}`, data: { content: '', toolRequests: [], serverTools } },
            { ...final, data: { ...final.data, toolRequests: [], serverTools } }];
        },
        respond({ attempt, result, prompt }) {
          if (attempt.attemptId === 'native-run:triage') return {
            attemptId: result.attemptId, binding: result.binding, status: 'blocked', reason: 'Triage prerequisite',
          };
          if (attempt.phase === 'plan') planWrites++;
          if (attempt.phase !== 'implement') return result;
          if (!attempt.implementRecovery) return falseStart(result);
          assert.match(prompt, /Controller-checked reply token:/);
          assert.doesNotMatch(prompt, /Confirm the v1 checked packet/);
          assert.match(prompt, /workloom:plan:native-run-2:plan/);
          assert.equal(attempt.inputs.plan.commentId, 9);
          implementWrites++;
          return result;
        },
      });
      await h.invoke({ action: 'start', scope: ready });
      assert.equal((await h.settle()).result.phase, 'triage');
      const replacement = await h.invoke({ action: 'retry', scope: { ...ready, authorityRef: 'retry-triage' } });
      assert.equal(replacement.runId, 'native-run-2');
      const { result: held } = await h.settle();
      assert.equal(held.phase, 'implement');
      if (['extra-shell', 'unmatched-result', 'provider-tool'].includes(variant)) {
        assert.doesNotMatch(held.report, /--runner --retry/);
      } else {
        assert.match(held.report, /with fresh retry authority, use.*--runner --retry --mode ready/i);
      }
      const plan = h.read('native-run-2:plan:result').receipt;
      const retry = { action: 'retry', scope: { ...ready, authorityRef: 'recover-implement' },
        retryEvidence: { ...privateEvidence, implement: {
          issueUrl: 'https://github.com/test-owner/project/issues/7', issueOpen: true, actor: scope.actor, actorCanWrite: true,
          baseSha: scope.baseSha, pushRepository: 'https://github.com/test-owner/project',
          planUrl: plan.url, planFingerprint: plan.fingerprint, planMarker: 'native-run-2:plan',
          destinationFingerprint: digest([scope.branch, scope.worktree]), localBranchAbsent: true,
          remoteBranchAbsent: variant !== 'destination-claimed', worktreeAbsent: true, branchPullsAbsent: true, issuePullsAbsent: true,
        } } };
      if (variant === 'lost-admission') {
        await assert.rejects(h.invoke(retry), /admission reply lost/);
        assert.equal((await h.invoke(retry)).status, 'admission-unknown');
        assert.equal(h.starts, 3);
      } else if (variant === 'valid') {
        const replies = await Promise.all([h.invoke(retry), h.invoke(retry)]);
        assert(replies.some((reply) => reply.runId === 'native-run-3'));
        assert.equal((await h.settle()).result.status, 'verified-ready');
        const status = await h.invoke({ action: 'status', ...select });
        assert.equal(status.runId, 'native-run-3');
        assert.equal(status.endpoint, 'ready');
        assert.equal((await h.invoke({ ...retry, scope: { ...retry.scope, authorityRef: 'third-retry' } })).status, 'blocked');
        assert.deepEqual(h.calls.filter(({ attempt }) => attempt.attemptId.startsWith('native-run-3:'))
          .map(({ attempt }) => attempt.phase), ['implement', 'review', 'proof', 'assess', 'ready-check', 'ready', 'verify-ready']);
        assert.equal(h.starts, 3);
      } else {
        assert.equal((await h.invoke(retry)).status, 'blocked');
        assert.equal(h.starts, 2);
      }
      assert.equal(planWrites, 1);
      assert.equal(implementWrites, variant === 'valid' ? 1 : 0);
    });
  }
});

test('one kickoff runs all skills in order, critiques risk and independently verifies a draft', async (t) => {
  const h = await harness(t, { risky: true });
  assert.equal((await h.invoke({ action: 'start', scope })).nativeStatus, 'running');
  assert.equal((await h.invoke({ action: 'start', scope })).runId, 'native-run');
  assert.equal(h.starts, 1);
  const outcome = await h.settle();
  assert.equal(outcome.result.status, 'verified-draft');
  assert.deepEqual(h.finishReports, [outcome.result.report]);
  assert.match(outcome.result.report, /Factory summary: Verified draft PR/);
  assert(outcome.result.report.includes('[Issue #7](https://github.com/test-owner/project/issues/7)'));
  const implemented = 'Published a draft on bbbbbbb. Candidate validated; review and proof still required.';
  assert(outcome.result.report.includes(implemented));
  assert(h.logs.some((line) => line.includes(implemented)));
  assert(outcome.result.report.includes('[PR #12](https://github.com/test-owner/project/pull/12)'));
  assert(outcome.result.report.includes('[Proof comment](https://github.com/test-owner/project/pull/12#issuecomment-19)'));
  assert.match(outcome.result.report, /\| Phase \| Status \| Summary \| Elapsed \| AIC \| Model \| Thinking \|/);
  assert.match(outcome.result.report, /\| Triage \| Passed \| .+ \| 500ms \| 0 \|/);
  assert.match(outcome.result.report, /\| Implement \| Passed \| .+ \| 500ms \| 0\.7 \|/);
  assert.match(outcome.result.report, /\| Correct the draft \| Skipped \|/);
  assert.match(outcome.result.report, /\| \*\*Total\*\* \| .+ \| \d+(?:ms|s) \| 4\.2 \| — \| — \|$/);
  const triageLog = h.logs.find((line) => line.includes('Triage: Passed'));
  assert.match(h.logs[0], /Issue #7.*Factory: Starting\. Endpoint: draft\. Next: Triage/);
  assert.match(triageLog, /Usage: 0 AI Credits\./);
  assert.match(triageLog, /Model \/ thinking used: GPT-6\.2 Astra \/ High/);
  assert.match(h.logs.find((line) => line.includes('Triage: Started')),
    /Model \/ thinking requested: GPT-6\.2 Astra \/ High/);
  assert.doesNotMatch(triageLog, /\b(?:start|end) \d{4}-/);
  assert.deepEqual(h.calls.map(({ attempt }) => attempt.phase),
    ['triage', 'plan', 'critique', 'implement', 'review', 'proof', 'assess']);
  assert.deepEqual(h.nativePhases, ['Triage', 'Plan', 'Plan critique', 'Implement', 'Review', 'Prove', 'Verify draft']);
  assert.match(h.calls[0].prompt, /ready: boolean, optional title: the exact issue title \(one line, at most 180 characters\)/);
  assert(h.calls[3].prompt.includes('registered Workloom implement skill'));
  assert(h.calls.every(({ prompt }) => prompt.includes('At every Factory phase, separate the evidence')));
  assert(h.calls.every(({ prompt }) => prompt.includes('optional root `FACTORY.md` from')));
  assert.match(h.calls[3].prompt, /Owning skill from the installed Workloom package:\n---\r?\nname: implement/);
  assert.equal(h.calls[3].attempt.inputs.critique.planFingerprint, planHash);
  assert.equal(h.calls[6].attempt.inputs.proof.commentId, 19);
  const report = await h.invoke({ action: 'status', ...select });
  assert.equal(report.result.url, outcome.result.url);
  assert.equal(report.issue, 'https://github.com/test-owner/project/issues/7');
  assert.equal(report.current, null);
  assert.deepEqual(report.timeline.flatMap(({ links }) => links?.map(({ label }) => label) ?? []),
    ['Plan comment', 'Draft PR', 'Proof comment', 'Verified draft']);
  assert(h.logs.some((line) => line.includes('[Plan comment](https://github.com/test-owner/project/issues/7#issuecomment-9)')));
  assert(h.logs.every((line) =>
    /^\[\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\] \[Issue #7\]\(https:\/\/github\.com\/test-owner\/project\/issues\/7\) \| /.test(line)));
  assert.match(outcome.result.report, /^\[\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\] Factory summary:/);
  assert.match(report.asOf, /[+-]\d\d:\d\d$/);
  assert.match(h.logs.find((line) => line.includes('Plan: Started')), /PR not yet published/);
  assert.match(h.logs.find((line) => line.includes('Review: Started')),
    /\[PR #12\]\(https:\/\/github\.com\/test-owner\/project\/pull\/12\) \(`bbbbbbb`\) \| Review: Started.*Review the exact draft candidate/);
  assert.match(h.logs.find((line) => line.includes('Verify draft: Started')),
    /Issue #7.*PR #12.*Verify draft: Started.*Independently verify the draft state/);
  assert.equal(report.timeline.find(({ phase }) => phase === 'Review').pr.head, target.head);
  await assert.rejects(h.invoke({ action: 'resume', ...select }), /not settled and resumable/);
});

const separateGate = { validationMode: 'separate', validationInvocation: 'python tools/check.py <pr>',
  validationPolicySha256: 'd'.repeat(64) };

test('the FACTORY.md gate validates each frozen candidate before review and proof', async (t) => {
  const h = await harness(t, { respond({ attempt, prompt, result }) {
    if (attempt.phase === 'triage') Object.assign(result.receipt, separateGate);
    if (['validate', 'revalidate'].includes(attempt.phase)) {
      assert.match(prompt, /python tools\/check.py <pr>/);
      assert.match(prompt, /Re-read `FACTORY.md`/);
      assert.doesNotMatch(prompt, /npm run validate:pr/);
      assert.equal(attempt.inputs[attempt.phase === 'validate' ? 'implement' : 'correct'].validationState, 'pending');
    }
    if (attempt.phase === 'review') {
      assert.equal(attempt.inputs.validate.head, target.head);
      Object.assign(result.receipt, { clean: false, finding: 'Correct one issue on the existing draft.' });
    }
    if (['re-review', 'proof'].includes(attempt.phase)) assert.equal(attempt.inputs.revalidate.head, 'e'.repeat(40));
    return result;
  } });
  await h.invoke({ action: 'start', scope });
  assert.equal((await h.settle()).result.status, 'verified-draft');
  assert.deepEqual(h.calls.map(({ attempt }) => attempt.phase),
    ['triage', 'plan', 'implement', 'validate', 'review', 'correct', 'revalidate', 're-review', 'proof', 'assess']);
});

test('separate validation cannot run without bound policy or advance on invalid evidence', async (t) => {
  for (const invalid of ['undeclared', 'wrong-policy', 'failed', 'stale', 'missing']) {
    const h = await harness(t, { respond({ attempt, mode, result }) {
      if (attempt.phase === 'triage') Object.assign(result.receipt,
        invalid === 'undeclared' ? { validationMode: 'separate' } : separateGate);
      if (attempt.phase !== 'validate') return result;
      if (mode === 'reconcile') return null;
      if (invalid === 'missing') return null;
      if (invalid === 'wrong-policy') result.receipt.validationPolicySha256 = 'e'.repeat(64);
      else if (invalid === 'failed') result.receipt.exitCode = 1;
      else result.receipt.head = 'f'.repeat(40);
      return result;
    } });
    await h.invoke({ action: 'start', scope });
    const first = await h.settle();
    if (first.status === 'paused') await h.invoke({ action: 'resume', ...select });
    assert(!h.calls.some(({ attempt }) => attempt.phase === 'review'));
    assert.equal(h.calls.filter(({ attempt, mode }) => attempt.phase === 'validate' && mode === 'execute').length,
      invalid === 'undeclared' ? 0 : 1);
    if (invalid === 'undeclared') assert(!h.calls.some(({ attempt }) => attempt.phase === 'implement'));
  }
});

test('native draft assessment journals only the attributable substantive outcome', async (t) => {
  let canonical;
  for (const variant of ['echo-free', 'explanation', 'matching echoes', 'hold', 'legacy', 'scheduled']) {
    await t.test(variant, async (t) => {
      const supported = variant !== 'legacy';
      const h = await harness(t, { phaseStart: true, loop: true, workerRecovery: true,
        nativeAssessmentSupport: supported ? 1 : undefined,
        ...(variant === 'scheduled' && { panel: true, observePanelCapacity: true }),
        respond({ attempt, result, packet }) {
          if (attempt.phase !== 'assess') return result;
          if (variant === 'hold') return { status: 'blocked', disposition: 'candidate-changed', reason: 'Unbounded wording '.repeat(200) };
          const reply = { status: result.status, receipt: result.receipt };
          if (variant === 'matching echoes') return { ...reply, attemptId: attempt.attemptId, binding: attempt.binding,
            phaseStartFingerprint: packet.fingerprint };
          if (variant === 'explanation') return { ...reply, explanation: 'Private explanation '.repeat(100), reason: 'Optional detail' };
          return variant === 'legacy' ? result : reply;
        },
      });
      await h.invoke({ action: 'start', scope });
      const { result } = await h.settle();
      const call = h.calls.find(({ attempt }) => attempt.phase === 'assess');
      const saved = h.read('native-run:assess:result');
      assert.equal(Boolean(call.nativeAssessment), supported);
      assert.equal(h.read(issueKey(scope)).binding.nativeAssessment, supported ? 1 : undefined);
      assert.equal(saved.phaseStartFingerprint, h.read('native-run:assess:phase-start:execute').fingerprint);
      assert.equal(saved.binding, h.read('native-run:assess:intent'));
      assert(h.calls.filter(({ attempt }) => attempt.phase !== 'assess').every(({ nativeAssessment, prompt }) =>
        !nativeAssessment && prompt.includes('Controller-checked reply token:')));
      if (variant === 'hold') {
        assert.equal(result.status, 'blocked');
        assert.equal(saved.status, 'blocked');
        assert.match(saved.reason, /^phase-candidate-changed:/);
        assert(!JSON.stringify(saved).includes('Unbounded wording'));
      } else {
        assert.equal(result.status, 'verified-draft');
        assert.equal(result.head, target.head);
        assert.equal(result.base, target.baseSha);
        canonical ??= saved;
        if (['explanation', 'matching echoes'].includes(variant)) assert.deepEqual(saved, canonical);
      }
    });
  }
});

test('native draft assessment cannot promote foreign, ambiguous or incomplete evidence', async (t) => {
  const invalid = {
    attemptId: 'foreign:assess',
    binding: 'e'.repeat(64),
    phaseStartFingerprint: 'e'.repeat(64),
    'foreign native call': null,
    'duplicate native settlement': null,
    'missing validation': null,
    'missing closing link': null,
    'missing proof': null,
    'stale head': null,
    'stale base': null,
    'prose-only': null,
  };
  for (const [variant, foreign] of Object.entries(invalid)) {
    await t.test(variant, async (t) => {
      const h = await harness(t, { phaseStart: true, loop: true, workerRecovery: true, nativeAssessmentSupport: 1,
        projectUsage(agents) {
          const observed = agents.find(({ label, status }) => label.endsWith(':assess:execute') && status === 'completed');
          if (!observed) return agents;
          if (variant === 'duplicate native settlement') return [...agents, { ...observed, agentId: 'another' }];
          if (variant === 'foreign native call') return agents.map((agent) => agent === observed ? { ...agent, runId: 'another' } : agent);
          return agents;
        },
        respond({ attempt, mode, result }) {
          if (variant === 'missing validation' && attempt.phase === 'implement') {
            delete result.receipt.validation;
            return result;
          }
          if (attempt.phase !== 'assess') return result;
          if (mode !== 'execute') return null;
          const { receipt, status } = result;
          if (foreign) return { status, receipt, [variant]: foreign };
          if (variant === 'missing closing link') delete receipt.closingIssue;
          if (variant === 'missing proof') delete receipt.proofCommentId;
          if (variant === 'stale head') receipt.head = '1'.repeat(40);
          if (variant === 'stale base') receipt.baseSha = '1'.repeat(40);
          if (variant === 'prose-only') return { status, explanation: 'All checks passed for this draft.' };
          return { status, receipt };
        },
      });
      await h.invoke({ action: 'start', scope });
      const first = await h.settle();
      assert.notEqual(first.result?.status, 'verified-draft');
      const second = first.status === 'paused' ? await h.invoke({ action: 'resume', ...select }) : first;
      assert.notEqual(second.result?.status, 'verified-draft');
      assert.notEqual(h.read('native-run:assess:result')?.status, 'passed');
      const writes = h.calls.filter(({ attempt, mode }) => mode === 'execute' &&
        ['plan', 'implement', 'proof', 'ready', 'ship'].includes(attempt.phase)).map(({ attempt }) => attempt.phase);
      assert.deepEqual(writes, variant === 'missing validation' ? ['plan', 'implement'] : ['plan', 'implement', 'proof']);
    });
  }
});

test('native draft assessment resumes before or after durable claim without repeating effects', async (t) => {
  for (const variant of ['lost return', 'saved result', 'lost support']) {
    await t.test(variant, async (t) => {
      let interrupted = false;
      const h = await harness(t, { phaseStart: true, loop: true, workerRecovery: true, nativeAssessmentSupport: 1,
        afterClaim(key) {
          if (key === 'native-run:assess:result' && variant !== 'lost return' && !interrupted) {
            interrupted = true;
            throw new Error('Parent interrupted after durable claim');
          }
        },
        respond({ attempt, mode, result, prompt }) {
          if (attempt.phase !== 'assess') return result;
          if (mode === 'reconcile') {
            assert.match(prompt, /Read-only recovery/);
            assert.match(prompt, /Echo the token in phaseStartFingerprint/);
            return result;
          }
          if (variant === 'lost return') throw new Error('Native result lost');
          return { status: result.status, receipt: result.receipt };
        },
      });
      await h.invoke({ action: 'start', scope });
      assert.notEqual((await h.settle()).result?.status, 'verified-draft');
      h.connect(undefined, variant === 'lost support' ? 0 : 1);
      const resumed = await h.invoke({ action: 'resume', ...select });
      assert.equal(resumed.result.status, variant === 'lost support' ? 'blocked' : 'verified-draft');
      if (variant !== 'lost support') {
        assert.equal(resumed.result.head, target.head);
        assert.equal(resumed.result.base, target.baseSha);
      }
      assert.deepEqual(h.calls.map(({ attempt, mode }) => `${attempt.phase}:${mode}`),
        ['triage:execute', 'draft-plan:execute', 'plan:execute', 'implement:execute', 'review:execute', 'proof:execute',
          'assess:execute', ...(variant === 'lost return' ? ['assess:reconcile'] : [])]);
    });
  }
});

test('parent restart after draft creation recovers read-only without dispatching a second writer', async (t) => {
  const h = await harness(t, {
    respond({ attempt, mode, prompt, result, publications }) {
      if (attempt.phase !== 'implement') return result;
      if (mode === 'execute') {
        publications.set(attempt.attemptId, result);
        throw new Error('Lost result after publication');
      }
      assert.match(prompt, /Read-only recovery/);
      assert.match(prompt, /do not rerun, write, post, push/);
      return publications.get(attempt.attemptId);
    },
  });
  await h.invoke({ action: 'start', scope });
  assert.equal((await h.settle()).status, 'halted');
  h.connect();
  h.setMode('plan');
  assert.equal((await h.invoke({ action: 'status', ...select })).nativeStatus, 'halted');
  assert.equal((await h.invoke({ action: 'resume', ...select })).status, 'blocked');
  assert.equal(h.calls.length, 3);
  h.setMode('interactive');
  const resumed = await h.invoke({ action: 'resume', ...select });
  assert.equal(resumed.result.status, 'verified-draft');
  assert.deepEqual(h.nativePhases.slice(2, 4), ['Implement', 'Implement']);
  assert(h.logs.some((line) => /Factory: Resuming\. Endpoint: draft\. Next: Implement/.test(line)));
  assert.match(h.finishReports.at(-1), /\| Implement \(recovery\) \| Passed \| .+ \| 500ms \| 0\.7 \|/);
  assert.match(h.finishReports.at(-1), /\| \*\*Total\*\* \| .+ \| 4\.2 \| — \| — \|$/);
  assert.deepEqual(resumed.timeline.find(({ phase }) => phase === 'Implement').usage.map(({ attempt }) => attempt),
    ['execute', 'reconcile']);
  assert.match(resumed.timeline.find((event) => event.phase === 'Implement').detail, /Recovered existing evidence/);
  assert(h.logs.some((line) => line.includes('previous dispatch has no verified result')));
  assert(h.logs.some((line) => line.includes('No recorded plan risk triggered')));
  assert.deepEqual(h.calls.map(({ attempt, mode }) => [attempt.phase, mode]), [
    ['triage', 'execute'], ['plan', 'execute'], ['implement', 'execute'], ['implement', 'reconcile'],
    ['review', 'execute'], ['proof', 'execute'], ['assess', 'execute'],
  ]);
  assert.equal(h.publications.size, 1);
  assert.equal(h.starts, 1);
  assert.equal(h.questions.length, 0);
});

test('explicit interactive draft and guarded merge start without a native form', async (t) => {
  for (const [selected, supportsInput] of [[scope, false], [mergeScope, true]]) {
    const h = await harness(t, { mode: 'interactive', supportsInput });
    assert.equal((await h.invoke({ action: 'start', scope: selected })).nativeStatus, 'running');
    assert.equal(h.starts, 1);
    assert.equal(h.questions.length, 0);
  }
});

test('merge-dependent acceptance needs matching pre-merge proof and exact post-merge evidence', async (t) => {
  const check = 'Verify the first Pages deployment serves the merged revision';
  for (const scenario of ['verified', 'missing proof scope', 'site pending', 'foreign merge', 'draft']) {
    const h = await harness(t, {
      respond({ attempt, prompt, result }) {
        const { phase, inputs } = attempt;
        if (phase === 'plan') result.receipt.postMergeChecks = [check];
        if (phase === 'proof') {
          assert.match(prompt, /pending, not passed/);
          if (scenario !== 'missing proof scope') result.receipt.postMergeChecks = [check];
        }
        if (phase === 'verify-merge') {
          assert.deepEqual(inputs.proof.postMergeChecks, [check]);
          assert.equal(inputs.ship.mergeCommit, mergeCommit);
          if (scenario === 'site pending') return {
            attemptId: attempt.attemptId, binding: attempt.binding, status: 'blocked', reason: 'Pages deployment pending',
          };
          if (scenario === 'foreign merge') result.receipt.mergeCommit = 'f'.repeat(40);
          result.receipt.postMergeEvidence = [{ check, source: 'Verified deployment and public revision' }];
        }
        return result;
      },
    });
    await h.invoke({ action: 'start', scope: scenario === 'draft' ? scope : mergeScope });
    const { result } = await h.settle();
    const dispatchedShip = h.calls.filter(({ attempt }) => attempt.phase === 'ship').length;
    if (scenario === 'verified') {
      assert.equal(result.status, 'verified-merge');
      assert.deepEqual(result.postMergeEvidence, [{ check, source: 'Verified deployment and public revision' }]);
      assert.equal(dispatchedShip, 1);
    } else {
      assert.equal(result.status, 'blocked');
      assert.equal(dispatchedShip, ['site pending', 'foreign merge'].includes(scenario) ? 1 : 0);
      if (dispatchedShip) assert.match(result.report, /merge; final acceptance is not verified/);
    }
  }
});

test('verified merge status preserves scoped evidence links without exposing worker prose', async (t) => {
  const evidence = [
    { check: 'Verify the deployed revision', source: 'The deployment phrase is seven blue birds' },
    { check: 'Verify the production workflow', source: `https://github.com/${scope.repository}/actions/runs/123/job/456` },
    { check: 'Verify the public site', source: 'The password was example-value' },
    { check: 'Verify the config at E:\\private\\settings', source: 'Verified the deployed configuration' },
    { check: 'Verify the public report', source: `https://github.com/${scope.repository}/actions/runs/789?detail=private` },
  ];
  const h = await harness(t, { respond({ attempt, result }) {
    if (['plan', 'proof'].includes(attempt.phase)) result.receipt.postMergeChecks = evidence.map(({ check }) => check);
    if (attempt.phase === 'verify-merge') result.receipt.postMergeEvidence = evidence;
    return result;
  } });
  await h.invoke({ action: 'start', scope: mergeScope });
  const completed = await h.settle();
  assert.equal(completed.result.status, 'verified-merge');
  assert.deepEqual(completed.result.postMergeEvidence, evidence);

  const calls = h.calls.length;
  const { result } = await h.invoke({ action: 'status', ...select });
  assert.equal(result.mergeUrl, `https://github.com/${scope.repository}/commit/${mergeCommit}`);
  assert.equal(result.plan, completed.result.plan);
  assert.deepEqual(result.postMergeEvidence, [
    { ...evidence[0], source: null }, evidence[1], { ...evidence[2], source: null }, { check: null, source: null },
    { ...evidence[4], source: null },
  ]);
  assert.deepEqual(completed.result.postMergeEvidence, evidence);
  assert.equal(h.calls.length, calls);
});

test('a second session can checkpoint a settled draft and continue without replaying implementation', async (t) => {
  const origin = await harness(t, { respond({ attempt, result }) {
    return attempt.phase === 'proof'
      ? { attemptId: attempt.attemptId, binding: attempt.binding, status: 'blocked', reason: 'Deployment needs merge' }
      : result;
  } });
  await origin.invoke({ action: 'start', scope: mergeScope });
  assert.equal((await origin.settle()).result.phase, 'proof');
  const checkpoint = await origin.invoke({ action: 'checkpoint', ...select });
  assert.equal(checkpoint.pr, 12);
  assert.equal(checkpoint.nanoAiu, 2_800_000_000);
  assert(!JSON.stringify(checkpoint).includes(scope.worktree));
  const local = { ...mergeScope, authorityRef: 'handoff', worktree: 'F:\\different\\checkout' };
  for (const verified of [false, true]) {
    const other = await harness(t, { phaseStart: true, recoverCheckpoint(prompt) {
      assert.match(prompt, /only read-only gh and git commands/);
      assert.match(prompt, /checkpoint comment author, and the original plan comment author/);
      const receipts = Object.fromEntries(['triage', 'plan', 'implement'].map((phase) =>
        [phase, passed({ phase, scope: local, inputs: {}, validationProtocol: 1 }, false).receipt]));
      return { owner: verified ? 'MAINTAINER' : 'other-maintainer', receipts };
    } });
    const admitted = await other.invoke({ action: 'continue', scope: local, checkpoint });
    assert.equal(admitted.continuedFrom, checkpoint.runId);
    assert.equal(admitted.current.phase, 'Recover shared checkpoint');
    assert.equal(admitted.current.pr.number, 12);
    const { result } = await other.settle();
    assert.match(other.logs[0], /PR #12.*Factory: Continuing\. Endpoint: merge\. Current: Recover shared checkpoint; next: Review/);
    assert.equal(result.status, verified ? 'verified-merge' : 'blocked');
    assert.equal(other.calls[0]?.attempt.phase, verified ? 'review' : undefined);
    assert(other.calls.every(({ packet }) => packet));
    assert(!other.calls.some(({ attempt }) => ['triage', 'plan', 'implement'].includes(attempt.phase)));
    await assert.rejects(other.invoke({ action: 'continue', scope: local, checkpoint }), /uncertain or recovery already succeeded/);
    assert.equal(other.starts, 1);
  }
  const legacy = await harness(t);
  const previous = { scope: { ...local, authorityRef: 'old-handoff' }, checkpoint };
  const blocked = { status: 'blocked', phase: 'checkpoint' };
  legacy.recordLegacyContinuation(previous, blocked);
  legacy.connect();
  assert.equal((await legacy.invoke({ action: 'status', ...select })).runId, 'legacy-continuation');
  assert.equal((await legacy.invoke({ action: 'continue', scope: local, checkpoint })).nativeStatus, 'running');
  const active = await harness(t);
  active.recordLegacyContinuation(previous, blocked, 'running');
  await assert.rejects(active.invoke({ action: 'continue', scope: local, checkpoint }), /did not settle/);
  assert.equal(active.starts, 0);
});

test('checkpoint continuation pauses before dispatch and resumes on the original pinned planning pair', async (t) => {
  const origin = await harness(t, { respond({ attempt, result }) {
    return attempt.phase === 'proof'
      ? { attemptId: attempt.attemptId, binding: attempt.binding, status: 'blocked', reason: 'Waiting for proof' }
      : result;
  } });
  await origin.invoke({ action: 'start', scope });
  assert.equal((await origin.settle()).result.phase, 'proof');
  const checkpoint = await origin.invoke({ action: 'checkpoint', ...select });
  const local = { ...scope, authorityRef: 'checkpoint-consent', worktree: 'F:\\different\\checkout' };
  const planning = { model: 'gpt-6.2-astra', reasoningEffort: 'high' };
  let configuration = routingGit(local, JSON.stringify({ version: 1, phases: { planning } }));
  let recoveryCalls = 0;
  const other = await harness(t, {
    profileReaders: { readGit: (args) => configuration.readGit(args) },
    recoverCheckpoint(prompt) {
      recoveryCalls++;
      const { selection } = JSON.parse(prompt.split('\n').find((line) => line.startsWith('Bound data: ')).slice(12));
      assert.equal(selection.model, planning.model);
      assert.equal(selection.reasoningEffort, planning.reasoningEffort);
      return { owner: local.actor, receipts: Object.fromEntries(['triage', 'plan', 'implement'].map((phase) =>
        [phase, passed({ phase, scope: local, inputs: {}, validationProtocol: 1 }, false).receipt])) };
    },
  });
  const admitted = await other.invoke({ action: 'continue', scope: local, checkpoint });
  const key = `${admitted.runId}:checkpoint-recovery`;
  other.setUnavailable(planning.model, planning.reasoningEffort);
  assert.equal((await other.settle()).status, 'paused');
  assert.equal((await other.invoke({ action: 'resume', ...select })).nativeStatus, 'paused');
  assert.equal(other.read(key), undefined);
  assert.equal(recoveryCalls, 0);
  configuration = routingGit(local, JSON.stringify({ version: 1, phases: {
    planning: { model: 'gpt-6.2-sol', reasoningEffort: 'low' },
  } }));
  other.setUnavailable(undefined);
  const resumed = await other.invoke({ action: 'resume', ...select });
  assert.equal(resumed.runId, admitted.runId);
  assert.equal(resumed.result.status, 'verified-draft');
  assert.equal(recoveryCalls, 1);
  assert.equal(other.starts, 1);
  assert.equal(configuration.calls.length, 0);
});

test('same-session continuation reuses original receipts after a settled read-only recovery failure', async (t) => {
  let recoveryCalls = 0;
  const check = 'Verify the live site at the merged revision';
  const h = await harness(t, {
    risky: true,
    recoverCheckpoint(prompt) {
      assert.match(prompt, /Do not reconstruct them/);
      assert.match(prompt, /At every Factory phase, separate the evidence/);
      return ++recoveryCalls === 1 ? { blocker: 'checkout' } : { owner: scope.actor, postMergeChecks: [check] };
    },
    respond({ attempt, result }) {
      if (attempt.phase === 'proof' && attempt.scope.authorityRef === scope.authorityRef) {
        return { attemptId: attempt.attemptId, binding: attempt.binding, status: 'blocked', reason: 'Deployment needs merge' };
      }
      if (attempt.phase === 'proof') result.receipt.postMergeChecks = [check];
      if (attempt.phase === 'verify-merge') result.receipt.postMergeEvidence = [{ check, source: 'Verified live revision' }];
      return result;
    },
  });
  await h.invoke({ action: 'start', scope: mergeScope });
  assert.equal((await h.settle()).result.phase, 'proof');
  const checkpoint = await h.invoke({ action: 'checkpoint', ...select });
  const continuation = { ...mergeScope, authorityRef: 'first-handoff' };
  await h.invoke({ action: 'continue', scope: continuation, checkpoint });
  const retry = { ...continuation, authorityRef: 'second-handoff' };
  await assert.rejects(h.invoke({ action: 'continue', scope: retry, checkpoint }), /did not settle/);
  const { result: held } = await settleWithoutInput(h);
  assert.equal(held.phase, 'checkpoint');
  assert.match(held.reason, /clean checkout/);
  assert.equal(h.finishReports.at(-1), held.report);
  for (const report of [held.report, (await h.invoke({ action: 'status', ...select })).report]) {
    assert.match(report, /Recover shared checkpoint.*Blocked.*clean checkout/);
    assert.match(report, /Preserve local changes.*existing draft branch at its exact head/);
    assert.match(report, /--runner --continue --merge/);
    assert.match(report, /PR #12/);
    assert.doesNotMatch(report, /No safe blocker detail|--runner --retry|--runner --resume/);
  }
  assert.equal(h.questions.length, 0);
  await assert.rejects(h.invoke({ action: 'continue', scope: { ...retry, worktree: 'F:\\other' }, checkpoint }),
    /scope differs/);
  h.connect();
  const admitted = await h.invoke({ action: 'continue', scope: retry, checkpoint });
  assert.equal((await h.settle()).result.status, 'verified-merge');
  assert.equal((await h.invoke({ action: 'status', ...select })).runId, admitted.runId);
  assert.deepEqual(h.calls.filter(({ attempt }) => attempt.scope.authorityRef === retry.authorityRef)
    .map(({ attempt }) => attempt.phase), ['review', 'proof', 'assess', 'merge-check', 'ship', 'verify-merge']);
  await assert.rejects(h.invoke({ action: 'continue', scope: retry, checkpoint }), /uncertain or recovery already succeeded/);
});

test('a settled merge-readiness hold reuses verified proof without replaying earlier phases', async (t) => {
  for (const validProof of [true, false]) {
    let recoveryCount = 0;
    const check = 'Verify the live site against the merge commit';
    const proofUrl = `https://github.com/${scope.repository}/pull/12#issuecomment-19`;
    const h = await harness(t, {
      recoverCheckpoint(prompt) {
        if (++recoveryCount === 1) return { owner: scope.actor, postMergeChecks: [check] };
        assert.match(prompt, /Do not reconstruct them or republish proof/);
        assert.match(prompt, /#issuecomment-19/);
        return { owner: scope.actor, proofUrl: validProof ? proofUrl : `${proofUrl}0` };
      },
      respond({ attempt, prompt, result }) {
        if (attempt.phase === 'proof' && attempt.scope.authorityRef === scope.authorityRef ||
            attempt.phase === 'merge-check' && attempt.scope.authorityRef === 'first-continuation') {
          return { attemptId: attempt.attemptId, binding: attempt.binding, status: 'blocked', reason: 'Prerequisite pending' };
        }
        if (attempt.phase === 'proof') result.receipt.postMergeChecks = [check];
        if (attempt.phase === 'merge-check') {
          assert.match(prompt, /check-suite state or overall rollup color/);
          assert.equal(attempt.inputs.proof.url, proofUrl);
          assert.deepEqual(attempt.inputs.proof.postMergeChecks, [check]);
        }
        if (attempt.phase === 'verify-merge') result.receipt.postMergeEvidence = [{ check, source: 'Verified deployment' }];
        return result;
      },
    });
    await h.invoke({ action: 'start', scope: mergeScope });
    assert.equal((await h.settle()).result.phase, 'proof');
    const checkpoint = await h.invoke({ action: 'checkpoint', ...select });
    await h.invoke({ action: 'continue', scope: { ...mergeScope, authorityRef: 'first-continuation' }, checkpoint });
    assert.equal((await h.settle()).result.phase, 'merge-check');
    assert(!h.calls.some(({ attempt }) => attempt.phase === 'ship'));
    h.connect();
    const retry = { ...mergeScope, authorityRef: 'retry-readiness' };
    const admitted = await h.invoke({ action: 'continue', scope: retry, checkpoint });
    const { result } = await h.settle();
    assert.equal(result.status, validProof ? 'verified-merge' : 'blocked');
    assert.deepEqual(h.calls.filter(({ attempt }) => attempt.scope.authorityRef === retry.authorityRef)
      .map(({ attempt }) => attempt.phase), validProof ? ['merge-check', 'ship', 'verify-merge'] : []);
    assert.equal((await h.invoke({ action: 'status', ...select })).runId, admitted.runId);
    await assert.rejects(h.invoke({ action: 'continue', scope: retry, checkpoint }), /uncertain or recovery already succeeded/);
  }
});

test('a settled Ship hold reruns readiness only after matching no-effect reconciliation', async (t) => {
  for (const [shipUnchanged, blocker] of [[true], [false], [false, 'checkout']]) {
    let priorRun;
    const previous = { ...mergeScope, authorityRef: 'first-ship' };
    const next = { ...mergeScope, authorityRef: 'retry-ship' };
    const final = { ...mergeScope, authorityRef: 'next-retry-ship' };
    const h = await harness(t, {
      recoverCheckpoint(prompt) {
        if (!priorRun) return { owner: scope.actor };
        assert.match(prompt, /native merge queue and auto-merge state/);
        if (blocker) return { blocker };
        return { owner: scope.actor, shipUnchanged, shipRetryOf: priorRun,
          proofUrl: `https://github.com/${scope.repository}/pull/12#issuecomment-19` };
      },
      respond({ attempt, result }) {
        if ((attempt.phase === 'proof' && attempt.scope.authorityRef === scope.authorityRef) ||
            (attempt.phase === 'ship' && [previous.authorityRef, next.authorityRef].includes(attempt.scope.authorityRef))) {
          return { attemptId: attempt.attemptId, binding: attempt.binding, status: 'blocked', reason: 'Preflight hold' };
        }
        return result;
      },
    });
    await h.invoke({ action: 'start', scope: mergeScope });
    await h.settle();
    const checkpoint = await h.invoke({ action: 'checkpoint', ...select });
    const first = await h.invoke({ action: 'continue', scope: previous, checkpoint });
    await assert.rejects(h.invoke({ action: 'continue', scope: next, checkpoint }), /did not settle/);
    assert.equal((await h.settle()).result.phase, 'ship');
    priorRun = first.runId;
    const resumed = await h.invoke({ action: 'continue', scope: next, checkpoint });
    const settled = (await h.settle()).result;
    assert.equal(settled.phase, shipUnchanged ? 'ship' : 'checkpoint');
    if (!shipUnchanged) {
      if (blocker) assert.match(settled.report, /clean checkout at the exact draft revision/);
      assert.match(settled.report, /Prior Ship effects (?:remain unverified|could not be ruled out); no new submission/);
      assert.doesNotMatch(settled.report, /--runner --continue/);
    }
    assert.equal((await h.invoke({ action: 'status', ...select })).runId, resumed.runId);
    assert.deepEqual(h.calls.filter(({ attempt }) => attempt.scope.authorityRef === next.authorityRef)
      .map(({ attempt }) => attempt.phase), shipUnchanged ? ['merge-check', 'ship'] : []);
    await assert.rejects(h.invoke({ action: 'continue', scope: next, checkpoint }), /ownership is uncertain/);
    if (shipUnchanged) {
      priorRun = resumed.runId;
      h.connect();
      const attempts = await Promise.allSettled([1, 2].map(() => h.invoke({ action: 'continue', scope: final, checkpoint })));
      const admitted = attempts.filter(({ status }) => status === 'fulfilled');
      assert.equal(admitted.length, 1);
      assert.equal(h.starts, 4);
      assert.equal((await h.settle()).result.status, 'verified-merge');
      assert.equal((await h.invoke({ action: 'status', ...select })).runId, admitted[0].value.runId);
    } else {
      await assert.rejects(h.invoke({ action: 'continue', scope: final, checkpoint }), /ownership is uncertain/);
      assert.equal(h.starts, 3);
    }
  }
});

test('Plan and unknown modes cannot admit a run', async (t) => {
  for (const mode of ['plan', null]) {
    const h = await harness(t, { mode });
    assert.equal((await h.invoke({ action: 'start', scope })).status, 'blocked');
    assert.equal(h.starts, 0);
    assert.equal(h.questions.length, 0);
  }
});

test('a terminal Triage hold permits one fresh same-scope retry and preserves the original', async (t) => {
  const retryScope = { ...mergeScope, authorityRef: 'user-turn-2', baseSha: 'f'.repeat(40) };
  const h = await harness(t, {
    respond: ({ attempt, result }) => attempt.phase === 'triage' && attempt.scope.authorityRef === scope.authorityRef
      ? { attemptId: attempt.attemptId, binding: attempt.binding, status: 'blocked', reason: 'Enable Pages first' }
      : result,
  });
  await h.invoke({ action: 'start', scope: mergeScope });
  const original = await h.settle();
  assert.equal(original.result.phase, 'triage');
  assert.equal(h.calls.length, 1);
  h.connect();
  for (const rejected of [
    { ...retryScope, authorityRef: scope.authorityRef }, { ...scope, authorityRef: 'user-turn-2' },
  ]) {
    assert.equal((await h.invoke({ action: 'retry', scope: rejected })).status, 'blocked');
  }
  assert.equal((await h.invoke({ action: 'start', scope: mergeScope })).runId, original.runId);
  const concurrent = await Promise.allSettled(
    [1, 2].map(() => h.invoke({ action: 'retry', scope: retryScope })),
  );
  assert(concurrent.some(({ value }) => value?.nativeStatus === 'running'));
  assert.equal(h.starts, 2);
  const status = await h.invoke({ action: 'status', ...select });
  assert.equal(status.retryOf, original.runId);
  assert.notEqual(status.runId, original.runId);
  assert.equal((await h.settle()).result.status, 'verified-merge');
  assert.deepEqual((await h.invoke({ action: 'retry', scope: retryScope })).result,
    (await h.invoke({ action: 'status', ...select })).result);
  assert.equal((await h.invoke({ action: 'retry', scope: { ...retryScope, authorityRef: 'user-turn-3' } })).status, 'blocked');
  assert.equal(original.result.reason, 'Enable Pages first');
  assert.equal(h.starts, 2);
});

test('retry refuses later holds and never replays unknown replacement admission', async (t) => {
  const retryScope = { ...scope, authorityRef: 'user-turn-2' };
  for (const phase of ['triage', 'implement']) {
    const h = await harness(t, {
      failAdmission: (starts) => starts === 2,
      respond: ({ attempt, result }) => attempt.phase === phase
        ? { attemptId: attempt.attemptId, binding: attempt.binding, status: 'blocked', reason: 'Required prerequisite' }
        : result,
    });
    await h.invoke({ action: 'start', scope });
    assert.equal((await h.invoke({ action: 'retry', scope: retryScope })).status, 'blocked');
    assert.equal((await h.settle()).result.phase, phase);
    if (phase === 'implement') {
      assert.equal((await h.invoke({ action: 'retry', scope: retryScope })).status, 'blocked');
      assert.equal(h.starts, 1);
    } else {
      await assert.rejects(h.invoke({ action: 'retry', scope: retryScope }), /admission reply lost/);
      h.connect();
      assert.equal((await h.invoke({ action: 'retry', scope: retryScope })).status, 'admission-unknown');
      assert.equal((await h.invoke({ action: 'status', ...select })).status, 'admission-unknown');
      assert.equal(h.starts, 2);
    }
  }
});

const originalPlanBody = 'Original plan without a concurrent retry check';
const revisedPlanBody = 'Revised plan with concurrent retry verification';
const acceptanceBody = 'Recover the original plan and start only one Implement worker';
const blockedPlan = { fingerprint: hashBody(originalPlanBody) };

function recoveryFixture({ deny, body = revisedPlanBody } = {}) {
  const observed = { body, acceptance: acceptanceBody, planOwner: 'maintainer' };
  return { observed, respond({ attempt, result, prompt, mode }) {
    const { phase, scope, critiqueRecovery, inputs } = attempt;
    if (!critiqueRecovery) return result;
    const hold = (reason) => ({ attemptId: attempt.attemptId, binding: attempt.binding, status: 'blocked', reason });
    if (phase === 'plan') {
      assert.match(prompt, /strictly read-only/);
      assert.match(prompt, /<!-- workloom:plan:legacy-critique:plan -->/);
      assert.doesNotMatch(prompt, /Publish and verify the full plan/);
      if (observed.planOwner !== scope.actor || deny === 'ownership' || deny === 'acceptance' || deny === 'destination') {
        return hold('Live original evidence did not match');
      }
      Object.assign(result.receipt, { ...critiqueRecovery.plan, riskSignals: [], fingerprint: hashBody(observed.body),
        acceptanceSha256: hashBody(observed.acceptance) });
      if (deny === 'comment') result.receipt.commentId++;
    }
    if (phase === 'critique') {
      assert.match(prompt, mode === 'execute' ? /even if riskSignals is empty/ : /Do not perform a second critique/);
      if (deny === 'declined') return hold('Revision did not address the independent critique');
      result.receipt.planFingerprint = deny === 'stale' ? critiqueRecovery.plan.fingerprint : inputs.plan.fingerprint;
    }
    if (phase === 'verify-recovered-plan') {
      assert.match(prompt, /strictly read-only/);
      assert.equal(inputs.critique.planFingerprint, inputs.plan.fingerprint);
      if (deny === 'plan-drift') observed.body += '\nAnother revision';
      if (deny === 'acceptance-drift') observed.acceptance += '\nDifferent outcome';
      result.receipt = { baseSha: scope.baseSha, commentId: inputs.plan.commentId, fingerprint: hashBody(observed.body),
        acceptanceSha256: hashBody(observed.acceptance) };
    }
    if (phase === 'implement') {
      assert.match(prompt, /Before creating or recovering the reserved worktree/);
      assert.equal(inputs['verify-recovered-plan'].fingerprint, hashBody(observed.body));
      assert.equal(inputs['verify-recovered-plan'].acceptanceSha256, hashBody(observed.acceptance));
    }
    if (phase === 'implement' || phase === 'assess') result.receipt.planFingerprint = inputs.plan.fingerprint;
    return result;
  } };
}

test('explicit Critique retry recovers the original plan read-only and dispatches one fresh writer after critique', async (t) => {
  for (const item of [scope, mergeScope]) {
    const fixture = recoveryFixture();
    const h = await harness(t, fixture);
    const unavailable = item.endpoint === 'merge';
    const predecessor = h.recordLegacyCritique(item, { plan: blockedPlan, ...(unavailable && {
      humanInput: true, nativeResult: { inputRequired: true }, phaseRecords: [
        ['human-input:blocked', { version: 1 }], ['human-input:blocked:settled', { version: 1 }],
      ],
    }) });
    const snapshots = predecessor.saved();
    h.connect();
    const held = await h.invoke({ action: 'status', ...select });
    assert.equal(held.result.inputRequired, undefined);
    assert.match(held.current.followUp, /correcting the existing owned plan.*same base.*--runner --retry/);
    assert.equal(held.current.followUp.includes('--merge'), item.endpoint === 'merge');
    const retry = { action: 'retry', scope: { ...item, authorityRef: 'user-turn-2' } };
    const promises = await Promise.allSettled([h.invoke(retry), h.invoke(retry)]);
    assert(promises.some(({ value }) => value?.nativeStatus === 'running'));
    assert.equal(h.starts, 1);
    const status = await h.invoke({ action: 'status', ...select });
    assert.equal(status.retryOf, predecessor.runId);
    assert.equal(status.retryKind, 'critique');
    assert.equal(status.endpoint, item.endpoint);
    assert.equal((await h.settle()).result.status, `verified-${item.endpoint}`);
    const byPhase = (phase) => h.calls.filter(({ attempt }) => attempt.phase === phase);
    assert.deepEqual(h.calls.slice(0, 5).map(({ attempt }) => attempt.phase),
      ['triage', 'plan', 'critique', 'verify-recovered-plan', 'implement']);
    assert.equal(byPhase('implement').length, 1);
    assert.equal(byPhase('implement')[0].attempt.inputs.plan.commentId, 9);
    assert.equal(byPhase('critique')[0].attempt.inputs.plan.fingerprint, hashBody(revisedPlanBody));
    assert.deepEqual(byPhase('critique')[0].attempt.inputs.plan.riskSignals, []);
    assert.notEqual(byPhase('critique')[0].attempt.attemptId, `${predecessor.runId}:critique`);
    const finished = await h.invoke({ action: 'status', ...select });
    assert.equal(finished.timeline.find(({ phase }) => phase === 'Verify recovered plan').status, 'passed');
    assert.match(finished.timeline.find(({ phase }) => phase === 'Plan').detail, /without publishing/);
    assert.equal((await h.invoke({ ...retry, scope: { ...retry.scope, authorityRef: 'user-turn-3' } })).status, 'blocked');
    assert.deepEqual(predecessor.saved(), snapshots);
    assert.equal(h.starts, 1);
  }
});

test('Critique retry refuses disputed predecessors, pending input, scope drift and all downstream evidence', async (t) => {
  const ack = ['human-input:blocked', { version: 1 }];
  const ackSettled = ['human-input:blocked:settled', { version: 1 }];
  for (const invalid of [
    { nativeStatus: 'running' },
    { nativeStatus: 'halted' },
    { nativeResult: { reason: 'A different settled outcome' } },
    { nativeResult: { status: 'interrupted' } },
    { nativeResult: { inputRequired: true } },
    ...[[ack], [ackSettled], [ack, ackSettled, ['human-input:reconcile', { version: 1 }]]].map((phaseRecords) =>
      ({ humanInput: true, nativeResult: { inputRequired: true }, phaseRecords })),
    { humanInput: true, nativeResult: { inputRequired: true, reason: 'A different settled outcome' }, phaseRecords: [ack, ackSettled] },
    { phaseRecords: [['human-input:blocked', { version: 1 }]] },
    ...['implement:intent', 'implement:result', 'proof:reconcile'].map((key) => ({ phaseRecords: [[key, true]] })),
  ]) {
    const h = await harness(t);
    h.recordLegacyCritique(scope, invalid);
    assert.equal((await h.invoke({ action: 'status', ...select })).current?.followUp, undefined);
    assert.equal((await h.invoke({ action: 'retry', scope: { ...scope, authorityRef: 'user-turn-2' } })).status, 'blocked');
    assert.equal(h.read('legacy-critique:human-input:reconcile:settled'), undefined);
    assert.equal(h.starts, 0);
  }
  const h = await harness(t);
  h.recordLegacyCritique(scope);
  for (const item of [scope, { ...mergeScope, authorityRef: 'user-turn-2' },
    { ...scope, authorityRef: 'user-turn-2', actor: 'other-actor' },
    { ...scope, authorityRef: 'user-turn-2', baseSha: 'f'.repeat(40) },
    { ...scope, authorityRef: 'user-turn-2', branch: 'different/branch' },
    { ...scope, authorityRef: 'user-turn-2', worktree: 'E:\\project\\other' }]) {
    assert.equal((await h.invoke({ action: 'retry', scope: item })).status, 'blocked');
  }
  assert.equal(h.starts, 0);
});

test('Critique retry cannot reach Implement with an unverified plan, stale critique or drift at the writer boundary', async (t) => {
  for (const input of [{ body: originalPlanBody },
    ...['comment', 'ownership', 'acceptance', 'destination', 'declined', 'stale', 'plan-drift', 'acceptance-drift'].map((deny) => ({ deny }))]) {
    const h = await harness(t, recoveryFixture(input));
    const predecessor = h.recordLegacyCritique(scope, { plan: blockedPlan });
    const snapshots = predecessor.saved();
    const retry = { action: 'retry', scope: { ...scope, authorityRef: 'user-turn-2' } };
    await h.invoke(retry);
    assert.equal((await h.settle()).result?.status, 'blocked', JSON.stringify(input));
    assert(h.calls.every(({ attempt }) => attempt.phase !== 'implement'));
    assert.deepEqual(predecessor.saved(), snapshots);
    assert.equal(h.starts, 1);
  }
});

test('lost Critique retry admission remains reserved and is never replayed', async (t) => {
  const h = await harness(t, { failAdmission: true });
  h.recordLegacyCritique(scope);
  const retry = { action: 'retry', scope: { ...scope, authorityRef: 'user-turn-2' } };
  await assert.rejects(h.invoke(retry), /admission reply lost/);
  h.connect();
  assert.equal((await h.invoke(retry)).status, 'admission-unknown');
  assert.equal((await h.invoke({ action: 'status', ...select })).status, 'admission-unknown');
  assert.equal(h.starts, 1);
});

test('Critique successor reconciles an interrupted boundary read and preserves the plan owner in a proof checkpoint', async (t) => {
  const fixture = recoveryFixture();
  const h = await harness(t, {
    recoverCheckpoint(prompt) {
      assert.match(prompt, /"planRunId":"legacy-critique"/);
      assert.doesNotMatch(prompt, /"acceptanceSha256":|return the independently observed hash as acceptanceSha256/);
      return { owner: scope.actor };
    },
    respond(request) {
      const { attempt, mode } = request;
      if (attempt.phase === 'verify-recovered-plan' && mode === 'execute') return null;
      if (attempt.phase === 'proof' && attempt.critiqueRecovery) return {
        attemptId: attempt.attemptId, binding: attempt.binding, status: 'blocked', reason: 'Proof prerequisite unavailable',
      };
      return fixture.respond(request);
    },
  });
  h.recordLegacyCritique(scope, { plan: blockedPlan });
  await h.invoke({ action: 'retry', scope: { ...scope, authorityRef: 'user-turn-2' } });
  assert.equal((await h.settle()).status, 'paused');
  assert(h.calls.every(({ attempt }) => attempt.phase !== 'implement'));
  h.connect();
  const settled = await h.invoke({ action: 'resume', ...select });
  assert.equal(settled.result.phase, 'proof');
  assert.deepEqual(h.calls.filter(({ attempt }) => attempt.phase === 'verify-recovered-plan').map(({ mode }) => mode),
    ['execute', 'reconcile']);
  const checkpoint = await h.invoke({ action: 'checkpoint', ...select });
  assert.equal(checkpoint.version, 2);
  assert.equal(checkpoint.planRunId, 'legacy-critique');
  assert.equal(checkpoint.planHash, hashBody(revisedPlanBody));
  const continuation = { action: 'continue', scope: { ...scope, authorityRef: 'user-turn-3' }, checkpoint };
  await assert.rejects(h.invoke({ ...continuation, checkpoint: { ...checkpoint, version: 4 } }),
    /Checkpoint version does not match the original plan recovery/);
  await h.invoke(continuation);
  assert.equal((await h.settle()).result.status, 'verified-draft');
  assert.equal(h.calls.filter(({ attempt }) => attempt.phase === 'implement').length, 1);

  const otherScope = { ...continuation.scope, worktree: 'F:\\different\\checkout' };
  const other = await harness(t, { recoverCheckpoint(prompt) {
    assert.match(prompt, /"planRunId":"legacy-critique"/);
    assert.match(prompt, /Only after verification return owner/);
    assert.match(prompt, /complete checkpoint payload, including its version/);
    assert.doesNotMatch(prompt, /"acceptanceSha256":|return the independently observed hash as acceptanceSha256/);
    const plan = { ...passed({ phase: 'plan', scope: otherScope, inputs: {} }).receipt, fingerprint: checkpoint.planHash };
    return { owner: scope.actor, receipts: {
      triage: passed({ phase: 'triage', scope: otherScope, inputs: {}, validationProtocol: 1 }).receipt,
      plan,
      implement: passed({ phase: 'implement', scope: otherScope, inputs: { plan } }).receipt,
    } };
  } });
  await other.invoke({ ...continuation, scope: otherScope });
  assert.equal((await other.settle()).result.status, 'verified-draft');
  assert(!other.calls.some(({ attempt }) => ['plan', 'implement'].includes(attempt.phase)));
});

test('a private Critique proof checkpoint requires the original acceptance before continuing or promoting', async (t) => {
  for (const [name, observedHash, blocker] of [
    ['unchanged', privateEvidence.issueBodySha256], ['changed', 'f'.repeat(64)], ['unavailable'],
    ['checkout blocks before acceptance can be read', undefined, 'checkout'],
    ['validation blocks despite verified acceptance', privateEvidence.issueBodySha256, 'validation'],
  ]) {
    await t.test(name,
      async (t) => {
        const h = await harness(t, {
          loop: true, risky: true, legacyReadFailure: 'ENOENT',
          recoverCheckpoint(prompt) {
            assert.match(prompt, /"planRunId":"native-run"/);
            assert.match(prompt, /return the independently observed hash as acceptanceSha256/);
            assert(prompt.includes(`"acceptanceSha256":"${privateEvidence.issueBodySha256}"`));
            return blocker ? { blocker, acceptanceSha256: observedHash } : { owner: scope.actor, acceptanceSha256: observedHash };
          },
          respond({ attempt, result }) {
            if (attempt.attemptId === 'native-run:draft-critique') {
              return privateBlock(attempt, 'Could not verify the start entry.');
            }
            if (attempt.attemptId === 'native-run-2:proof') {
              return privateBlock(attempt, 'Proof prerequisite unavailable');
            }
            return result;
          },
        });
        await h.invoke({ action: 'start', scope });
        assert.equal((await h.settle()).result.phase, 'draft-critique');
        await h.invoke(freshPrivateRetry);
        assert.equal((await h.settle()).result.phase, 'proof');

        const checkpoint = await h.invoke({ action: 'checkpoint', ...select });
        assert.equal(checkpoint.version, 4);
        assert.equal(checkpoint.planRunId, 'native-run');
        assert.equal(checkpoint.planHash, h.read('native-run:draft-plan:result').receipt.fingerprint);
        assert(!JSON.stringify(checkpoint).includes(privateEvidence.issueBodySha256));
        const continuation = { action: 'continue', scope: { ...scope, authorityRef: 'user-turn-3' }, checkpoint };
        if (name === 'unchanged') {
          const other = await harness(t);
          await assert.rejects(other.invoke(continuation), /requires the original verified acceptance fingerprint in this session/);
          assert.equal(other.starts, 0);
          await assert.rejects(h.invoke({ ...continuation, checkpoint: { ...checkpoint, version: 2 } }),
            /Checkpoint version does not match the original plan recovery/);
          await assert.rejects(h.invoke({ ...continuation, checkpoint: { ...checkpoint, planRunId: 'unrelated-run' } }),
            /Checkpoint does not match the original plan owner/);
        }
        await h.invoke(continuation);
        const { result } = await h.settle();
        if (name === 'unchanged') {
          assert.equal(result.status, 'verified-draft');
          assert((await h.invoke({ action: 'status', ...select })).timeline);
          await h.invoke(promoteDraft);
          assert.equal((await h.settle()).result.status, 'verified-merge');
          assert.equal(h.promotions[0].data.promotion.planAttemptId, 'native-run:plan');
          assert.equal(h.promotions[0].data.promotion.plan.acceptanceSha256, privateEvidence.issueBodySha256);
        } else {
          assert.equal(result.phase, 'checkpoint');
          if (blocker) {
            const expected = blocker === 'checkout' ? /clean checkout at the exact draft revision/ : /Current candidate validation/;
            assert.match(result.reason, expected);
            assert.match(result.report, expected);
            assert.match(result.report, /Reserved branch feat\/7-example, worktree 7-example/);
            assert.match(result.report, /--runner --continue/);
            assert.equal(result.report.includes('Original issue acceptance remains unverified'), !observedHash);
            assert.equal(h.finishReports.at(-1), result.report);
            assert.equal(h.questions.length, 0);
            const status = await h.invoke({ action: 'status', ...select });
            assert.match(status.current.reason, expected);
            assert.match(status.current.followUp, /--runner --continue/);
          } else {
            assert.match(result.reason, /acceptance fingerprint no longer matches or could not be verified/);
          }
          assert.equal(h.read('native-run-3:checkpoint-recovery:result'), undefined);
          assert(!h.calls.some(({ attempt }) => attempt.attemptId.startsWith('native-run-3:')));
        }
        for (const phase of ['plan', 'implement']) {
          assert.equal(h.calls.filter(({ attempt }) => attempt.phase === phase).length, 1);
        }
      });
  }
});

const isolationPrerequisite = { capability: 'decision-only-execution', phase: 'implement' };
const isolationHold = { version: 1, kind: 'unverified-enforcement', prerequisite: 'decision-only-execution',
  evidence: 'declaration-only', missing: 'runtime-enforcement' };
const nativeObservationHold = { version: 1, kind: 'unverified-prerequisite', prerequisite: 'native-phase-access',
  evidence: 'no-observation', missing: 'native-observation' };
const assessment = (prerequisites = []) => ({ acceptanceSha256: baseBaseline.acceptance, prerequisites });

function classifyFixture(attempt, result, { triage = [], draft = [], deliverables = [] } = {}) {
  if (!attempt.capabilityProtocol) return;
  if (attempt.phase === 'triage') result.receipt.capabilityAssessment = assessment(triage);
  if (attempt.phase === 'draft-plan') result.receipt.capabilityAssessment = { ...assessment(draft), deliverables };
  if (['draft-critique', 'plan'].includes(attempt.phase))
    result.receipt.capabilityCheck = digest(attempt.inputs['draft-plan'].capabilityAssessment);
}

test('the runner never reserves Plan when its Implement prerequisite lacks native verification', async (t) => {
  const ready = { ...scope, endpoint: 'ready', deliveryPolicy: readyPolicy };
  const h = await harness(t, {
    loop: true, privateCritique: true, phaseStart: true, movement: true, workerRecovery: true, capability: true,
    respond({ attempt, result, publications }) {
      classifyFixture(attempt, result, { triage: [isolationPrerequisite],
        draft: [{ ...isolationPrerequisite, path: 'native-read-only' }] });
      if (attempt.phase === 'plan') publications.set('plan', result);
      return result;
    },
  });
  await h.invoke({ action: 'start', scope: ready });
  const { result } = await h.settle();
  assert.equal(result.status, 'blocked');
  assert.equal(result.phase, 'plan');
  assert.equal(result.diagnostic?.kind, 'unverified-enforcement');
  assert.equal(result.diagnostic.provenance, 'controller-gate');
  assert.match(result.diagnostic.message, /required by implement/);
  assert.equal(h.journal().read('native-run:plan:intent'), undefined);
  assert.equal(h.journal().read('native-run:implement:intent'), undefined);
  const status = await h.invoke({ action: 'status', ...select });
  assert.equal(status.endpoint, 'ready');
  assert.deepEqual(status.result.diagnostic, result.diagnostic);
  assert.deepEqual(status.current.diagnostic, result.diagnostic);
  assert.equal(h.questions.length, 0);
  for (const output of [h.logs.join('\n'), result.report, JSON.stringify(status)]) {
    assert.match(output, /Decision-only execution|decision-only execution/);
    assert.match(output, /runtime enforcement/);
    assert(output.includes(result.diagnostic.action));
    assert(output.includes(result.diagnostic.reference.slice(0, 12)));
  }
  assert.equal(h.publications.size, 0);
  assert.deepEqual(h.calls.map(({ attempt }) => attempt.attemptId),
    ['triage', 'draft-plan', 'draft-critique'].map((id) => `native-run:${id}`));
  await assert.rejects(h.invoke({ action: 'resume', ...select }), /not settled and resumable/);
  assert.equal(h.calls.length, 3);
  h.patchResult({ diagnostic: { ...result.diagnostic, message: 'FORGED bound-looking phrase' } });
  const forged = await h.invoke({ action: 'status', ...select });
  assert.equal(forged.result.diagnostic, undefined);
  assert.deepEqual(forged.current.diagnostic, status.current.diagnostic);
  assert.doesNotMatch(JSON.stringify(forged), /FORGED/);
});

test('first private plan cannot omit Triage’s native prerequisite to skip critique', async (t) => {
  const h = await harness(t, {
    loop: true, privateCritique: true, phaseStart: true, movement: true, workerRecovery: true, capability: true,
    respond({ attempt, result, publications }) {
      if (attempt.capabilityProtocol && attempt.phase === 'triage') result.receipt.capabilityAssessment = assessment([isolationPrerequisite]);
      if (attempt.capabilityProtocol && attempt.phase === 'draft-plan') result.receipt.capabilityAssessment = {
        ...assessment(), deliverables: [{ capability: 'decision-only-execution', check: 'post-implementation' }],
      };
      if (attempt.phase === 'plan' || attempt.phase === 'implement') publications.set(attempt.phase, result);
      return result;
    },
  });
  await h.invoke({ action: 'start', scope });
  const { result } = await h.settle();
  const status = await h.invoke({ action: 'status', ...select });
  assert.equal(result.diagnostic?.missing, 'plan-inventory');
  assert.equal(result.phase, 'draft-plan');
  assert.deepEqual(status.result.diagnostic, result.diagnostic);
  assert.deepEqual(h.calls.map(({ attempt }) => attempt.attemptId), ['native-run:triage', 'native-run:draft-plan']);
  assert.equal(h.publications.size, 0);
  assert.equal(h.journal().read('native-run:plan:intent'), undefined);
  await assert.rejects(h.invoke({ action: 'resume', ...select }), /not settled and resumable/);
  assert.deepEqual((await h.invoke({ action: 'status', ...select })).result.diagnostic, result.diagnostic);
  assert.equal(h.calls.length, 2);
});

test('a passing phase receipt cannot establish its own newly identified prerequisite', async (t) => {
  const h = await harness(t, { loop: true, phaseStart: true, capability: true, respond({ attempt, result }) {
    classifyFixture(attempt, result, { triage: [{ capability: 'native-phase-access', phase: 'triage' }] });
    return result;
  } });
  await h.invoke({ action: 'start', scope });
  const { result } = await h.settle();
  assert.equal(result.phase, 'triage');
  assert.equal(result.diagnostic?.missing, 'native-observation');
  assert.deepEqual(h.calls.map(({ attempt }) => attempt.phase), ['triage']);
  assert.equal(h.journal().read('native-run:triage:result').status, 'passed');
  assert.deepEqual((await h.invoke({ action: 'status', ...select })).current.diagnostic, result.diagnostic);
});

test('private base revalidation gates its exact capability before dispatch and before adopting refreshed Triage', async (t) => {
  const capability = 'native-phase-access';
  const prerequisite = { capability, phase: 'revalidate-base' };
  const key = 'native-run:revalidate-base';
  for (const scenario of ['known before dispatch', 'first seen in refresh', 'saved before recovery', 'known none', 'candidate revalidation only']) {
    await t.test(scenario, async (t) => {
      const known = scenario === 'known before dispatch';
      const recover = scenario === 'saved before recovery';
      const refresh = recover || scenario === 'first seen in refresh';
      const h = await harness(t, { loop: true, phaseStart: true, movement: true, workerRecovery: true, capability: true,
        afterClaim(record) {
          if (recover && record === `${key}:result`) throw new Error('Interrupted after saving base revalidation');
        },
        respond({ attempt, result }) {
          classifyFixture(attempt, result, { triage: known ? [prerequisite] : [] });
          if (attempt.attemptId === 'native-run:draft-plan') return baseMoved(attempt, baseB);
          if (attempt.phase === 'revalidate-base') {
            result.receipt.triage.capabilityAssessment = assessment(refresh ? [prerequisite]
              : scenario === 'candidate revalidation only' ? [{ capability, phase: 'revalidate' }] : []);
          }
          if (attempt.attemptId === 'native-run:draft-plan-2') {
            assert.equal(attempt.scope.baseSha, baseB);
            result.receipt.capabilityAssessment.prerequisites = attempt.inputs.triage.capabilityAssessment.prerequisites
              .map((item) => ({ ...item, path: 'native-read-only' }));
          }
          return result;
        } });
      await h.invoke({ action: 'start', scope });
      let settled = await h.settle();
      let recoveredDiagnostic;
      if (recover) {
        assert.equal(settled.status, 'halted');
        assert.equal(h.read(`${key}:result`).status, 'passed');
        h.connect();
        const status = await h.invoke({ action: 'status', ...select });
        assert.equal(status.current.phase, 'Revalidate the private planning base');
        assert.equal(status.current.diagnostic?.prerequisite, capability);
        recoveredDiagnostic = status.current.diagnostic;
        await h.invoke({ action: 'resume', ...select });
        settled = await h.settle();
      }
      const { result } = settled;
      const status = await h.invoke({ action: 'status', ...select });
      if (known || refresh) {
        assert.equal(result.status, 'blocked');
        assert.equal(result.phase, 'revalidate-base');
        assert.equal(result.diagnostic?.prerequisite, capability);
        assert.equal(result.diagnostic?.provenance, 'controller-gate');
        assert.deepEqual(status.current.diagnostic, result.diagnostic);
        if (recover) assert.deepEqual(recoveredDiagnostic, result.diagnostic);
        assert.deepEqual(h.calls.map(({ attempt }) => attempt.phase),
          ['triage', 'draft-plan', ...(known ? [] : ['revalidate-base'])]);
        assert.equal(h.keys('native-run:base-transition:').length, 0);
        for (const phase of ['draft-plan-2', 'plan', 'implement']) assert.equal(h.read(`native-run:${phase}:intent`), undefined);
        assert.equal(h.read(`${key}:intent`) === undefined, known);
      } else if (scenario === 'candidate revalidation only') {
        assert.equal(result.status, 'blocked');
        assert.equal(result.phase, 'plan');
        assert.equal(result.diagnostic?.prerequisite, capability);
        assert.equal(status.baseSha, baseB);
        assert.equal(h.keys('native-run:base-transition:').length, 1);
        assert.equal(h.read('native-run:plan:intent'), undefined);
      } else {
        assert.equal(result.status, 'verified-draft');
        assert.equal(result.base, baseB);
        assert.equal(status.baseSha, baseB);
        assert.equal(h.keys('native-run:base-transition:').length, 1);
      }
    });
  }
});

test('known unsupported review and re-review prerequisites hold before any publication', async (t) => {
  for (const phase of ['review', 're-review']) await t.test(phase, async (t) => {
    const prerequisites = [{ ...isolationPrerequisite, phase }];
    const draft = prerequisites.map((item) => ({ ...item, path: 'native-read-only' }));
    const h = await harness(t, { panel: true, loop: true, privateCritique: true, phaseStart: true, movement: true,
      capability: true, respond({ attempt, result }) {
        classifyFixture(attempt, result, { triage: prerequisites, draft });
        return result;
      } });
    await h.invoke({ action: 'start', scope });
    const { result } = await h.settle();
    const phases = h.calls.map(({ attempt }) => attempt.phase);
    assert.equal(result.status, 'blocked');
    assert.equal(result.phase, 'plan');
    assert.equal(result.diagnostic?.missing, 'runtime-enforcement');
    assert.deepEqual(phases, ['triage', 'draft-plan', 'draft-critique']);
    assert.equal(h.lenses.length, 0);
    assert.equal(h.read('native-run:plan:intent'), undefined);
    assert.deepEqual((await h.invoke({ action: 'status', ...select })).current.diagnostic, result.diagnostic);
  });
});

test('feasibility distinguishes a deliverable, an unavailable path and an unassessed publishing prerequisite', async (t) => {
  for (const scenario of ['deliverable', 'no-path', 'publisher-finds-extra', 'absent-triage']) await t.test(scenario, async (t) => {
    const h = await harness(t, { loop: true, privateCritique: true, phaseStart: true, movement: true,
      workerRecovery: true, capability: true, respond({ attempt, result, publications }) {
        classifyFixture(attempt, result, {
          triage: scenario === 'no-path' ? [isolationPrerequisite] : [],
          draft: scenario === 'no-path' ? [{ ...isolationPrerequisite, path: 'unavailable' }] : [],
          deliverables: scenario === 'deliverable' ? [{ capability: 'decision-only-execution', check: 'post-implementation' }] : [],
        });
        if (scenario === 'absent-triage' && attempt.phase === 'triage') delete result.receipt.capabilityAssessment;
        if (scenario === 'publisher-finds-extra' && attempt.phase === 'plan') {
          return { attemptId: attempt.attemptId, binding: attempt.binding, status: 'blocked',
            disposition: 'gate-blocked', reason: 'PRIVATE draft bytes', holdDiagnostic: isolationHold };
        }
        if (attempt.phase === 'plan') publications.set('plan', result);
        return result;
      } });
    await h.invoke({ action: 'start', scope });
    const { result } = await h.settle();
    const phases = h.calls.map(({ attempt }) => attempt.phase);
    if (scenario === 'deliverable') {
      assert.equal(result.status, 'verified-draft');
      assert.deepEqual(phases.slice(0, 4), ['triage', 'draft-plan', 'plan', 'implement']);
      assert.equal(h.publications.size, 1);
    } else {
      assert.equal(result.status, 'blocked');
      assert.equal(h.publications.size, 0);
      assert.equal(phases.includes('implement'), false);
      if (scenario === 'no-path') {
        assert.deepEqual(phases, ['triage', 'draft-plan', 'draft-critique']);
        assert.equal(result.diagnostic?.kind, 'unverified-enforcement');
        assert.equal(result.diagnostic?.provenance, 'checked-assessment');
      } else if (scenario === 'publisher-finds-extra') {
        assert.deepEqual(phases, ['triage', 'draft-plan', 'plan']);
        assert.equal(result.diagnostic?.kind, 'unverified-enforcement');
      } else {
        assert.deepEqual(phases, ['triage', 'triage']);
        assert.equal(h.calls[1].mode, 'reread');
      }
    }
  });
});

test('holds accept only bounded compatible codes and do not turn foreign or uncertain replies into settled holds', async (t) => {
  const cases = [
    ['missing', { ...isolationHold, kind: 'missing-capability', evidence: 'capability-absent', missing: 'capability-support' }, 'missing-capability'],
    ['denied', { ...isolationHold, kind: 'denied-permission', evidence: 'permission-denied', missing: 'authorized-access' }, 'denied-permission'],
    ['policy', { version: 1, kind: 'policy', prerequisite: 'policy', evidence: 'policy-gate', missing: 'policy-approval' }, 'policy'],
    ['validation', { version: 1, kind: 'validation', prerequisite: 'validation', evidence: 'validation-gate', missing: 'passing-validation' }, 'validation'],
    ['forged', { ...isolationHold, provenance: 'verified', source: 'C:\\private\\**raw**', reference: 'ordinary sensitive words' }],
    ['oversized', { ...isolationHold, prerequisite: 'PRIVATE_KEY'.repeat(500) }],
    ['absent', undefined],
    ['mixed-start', isolationHold],
    ['foreign', isolationHold], ['uncertain', isolationHold],
  ];
  for (const [scenario, holdDiagnostic, kind] of cases) await t.test(scenario, async (t) => {
    const h = await harness(t, { loop: true, privateCritique: true, phaseStart: true, movement: true,
      workerRecovery: true, capability: true, respond({ attempt, result }) {
        classifyFixture(attempt, result);
        if (attempt.phase !== 'implement') return result;
        return { attemptId: attempt.attemptId, binding: scenario === 'foreign' ? 'another-binding' : attempt.binding,
          ...(scenario === 'uncertain' ? { status: 'unknown' } :
            { status: 'blocked', disposition: scenario === 'mixed-start' ? 'start-unusable' : 'gate-blocked' }),
          reason: scenario === 'mixed-start' ? workerStartFailure : 'API_TOKEN **private**',
          ...(holdDiagnostic ? { holdDiagnostic } : {}) };
      } });
    await h.invoke({ action: 'start', scope });
    const native = await h.settle();
    const observed = await h.invoke({ action: 'status', ...select });
    if (['foreign', 'uncertain'].includes(scenario)) {
      assert.equal(observed.result?.diagnostic, undefined);
      assert.equal(observed.current.status, 'awaiting-evidence');
      assert.deepEqual(h.calls.filter(({ attempt }) => attempt.phase === 'implement').map(({ mode }) => mode),
        ['execute', 'reconcile']);
      assert.equal(h.journal().read('native-run:implement:result'), undefined);
    } else {
      assert.equal(native.result.status, 'blocked');
      assert.equal(observed.result.diagnostic?.kind, kind);
      if (!kind) assert.match(observed.result.reason, /no verified diagnostic detail/i);
      assert.equal(h.calls.filter(({ attempt }) => attempt.phase === 'implement').length, 1);
    }
    assert.doesNotMatch(JSON.stringify([observed, h.logs, h.questions]), /API_TOKEN|ordinary sensitive words|PRIVATE_KEY|private\\{2}/);
  });
});

test('settled native access holds preserve the diagnostic through journal and status readback', async (t) => {
  for (const phase of ['implement', 'triage']) await t.test(phase, async (t) => {
    const readOnly = phase === 'triage';
    const h = await harness(t, { loop: true, phaseStart: true, workerRecovery: !readOnly, capability: true,
      respond({ attempt, mode, result }) {
        classifyFixture(attempt, result);
        if (attempt.phase !== phase) return result;
        if (readOnly && mode === 'execute') return { attemptId: attempt.attemptId, binding: attempt.binding,
          status: 'unknown', reason: 'First read did not settle' };
        return { attemptId: attempt.attemptId, binding: attempt.binding, status: 'blocked',
          disposition: 'access-unavailable', reason: 'Private access detail', holdDiagnostic: nativeObservationHold };
      } });
    await h.invoke({ action: 'start', scope });
    const { result } = await h.settle();
    assert.equal(result.status, 'blocked');
    assert.equal(result.diagnostic?.provenance, 'worker-reported');
    assert.equal(result.diagnostic.missing, 'native-observation');
    assert.match(result.diagnostic.action, /^Host owner: /);
    h.connect();
    const observed = await h.invoke({ action: 'status', ...select });
    assert.deepEqual(observed.result.diagnostic, result.diagnostic);
    assert.deepEqual(observed.current.diagnostic, result.diagnostic);
    assert.deepEqual(h.calls.filter(({ attempt }) => attempt.phase === phase).map(({ mode }) => mode),
      readOnly ? ['execute', 'reconcile'] : ['execute']);
    assert.doesNotMatch(JSON.stringify([observed, h.logs, h.questions]), /Private access detail/);
  });
});

test('worker correction retains only a settled diagnostic bound to the checked reread start', async (t) => {
  for (const stale of [false, true]) await t.test(stale ? 'stale execute token' : 'checked reread token', async (t) => {
    const key = 'native-run:triage';
    const h = await harness(t, { loop: true, phaseStart: true, workerRecovery: true, capability: true,
      respond({ attempt, mode, result }) {
        classifyFixture(attempt, result);
        if (attempt.phase !== 'triage') return result;
        if (mode === 'execute') return { ...result, receipt: { baseSha: scope.baseSha } };
        return { attemptId: attempt.attemptId, binding: attempt.binding, status: 'blocked',
          disposition: 'access-unavailable', reason: 'Private recovery detail', holdDiagnostic: nativeObservationHold,
          ...(stale ? { phaseStartFingerprint: h.read(`${key}:phase-start:execute`).fingerprint } : {}) };
      } });
    await h.invoke({ action: 'start', scope });
    const { result } = await h.settle();
    const recovery = h.read(`${key}:worker-recovery:reread`);
    assert(recovery);
    assert.equal(result.status, 'blocked');
    const diagnostic = result.diagnostic;
    if (stale) assert.equal(diagnostic, undefined);
    else {
      const { binding } = h.read(`${key}:result`);
      assert.equal(diagnostic?.reference, digest([key, binding, recovery.fingerprint]));
      assert.equal(diagnostic.missing, 'native-observation');
      assert.equal(h.questions.length, 0);
      for (const output of [h.logs.join('\n'), result.report]) {
        assert(output.includes(diagnostic.reference.slice(0, 12)));
        assert.doesNotMatch(output, /Private recovery detail/);
      }
    }
    h.connect();
    const observed = await h.invoke({ action: 'status', ...select });
    assert.deepEqual(observed.result.diagnostic, diagnostic);
    assert.deepEqual(observed.current.diagnostic, diagnostic);
    assert.deepEqual(h.calls.map(({ mode }) => mode), ['execute', 'reread']);
  });
});

test('an observer hold cannot settle or replay an Implement with a lost reply', async (t) => {
  const cases = [
    ['access-unavailable', nativeObservationHold], ['gate-blocked', nativeObservationHold],
    ['gate-blocked', isolationHold],
    ['gate-blocked', { version: 1, kind: 'policy', prerequisite: 'policy', evidence: 'policy-gate', missing: 'policy-approval' }],
    ['scope-changed', { version: 1, kind: 'scope', prerequisite: 'scope', evidence: 'scope-mismatch', missing: 'original-scope' }],
    ['candidate-changed', { version: 1, kind: 'candidate', prerequisite: 'candidate', evidence: 'candidate-mismatch', missing: 'bound-candidate' }],
    ['start-unusable'], [],
  ];
  for (const [disposition, holdDiagnostic] of cases) await t.test(`${disposition ?? 'generic'}/${holdDiagnostic?.kind ?? 'no diagnostic'}`, async (t) => {
    const h = await harness(t, { loop: true, phaseStart: true, workerRecovery: true, capability: true,
      respond({ attempt, mode, result }) {
        classifyFixture(attempt, result);
        if (attempt.phase !== 'implement') return result;
        if (mode === 'execute') return;
        return { attemptId: attempt.attemptId, binding: attempt.binding, status: 'blocked',
          disposition, reason: disposition === 'start-unusable' ? workerStartFailure : 'Private observation detail',
          ...(holdDiagnostic && { holdDiagnostic }) };
      } });
    await h.invoke({ action: 'start', scope });
    assert.equal((await h.settle()).status, 'paused');
    h.connect();
    const observed = await h.invoke({ action: 'status', ...select });
    assert.equal(observed.current.status, 'awaiting-evidence');
    assert.equal(observed.current.diagnostic, undefined);
    const attempt = 'native-run:implement';
    assert(h.read(`${attempt}:phase-start:reconcile`));
    assert.equal(h.read(`${attempt}:result`), undefined);
    assert.deepEqual(h.keys(`${attempt}:worker-recovery`), []);
    assert.equal((await h.invoke({ action: 'retry', scope: { ...scope, authorityRef: 'retry-lost-implement' } })).status,
      'blocked');
    assert.deepEqual(h.calls.map(({ attempt, mode }) => `${attempt.phase}:${mode}`),
      ['triage:execute', 'draft-plan:execute', 'plan:execute', 'implement:execute', 'implement:reconcile']);
    assert.equal(h.read('native-run:review:intent'), undefined);
  });
});

test('a checked draft receipt reconciles a lost Implement reply without another write', async (t) => {
  const h = await harness(t, { loop: true, phaseStart: true, workerRecovery: true, capability: true,
    respond({ attempt, mode, result, publications }) {
      classifyFixture(attempt, result);
      if (attempt.phase !== 'implement') return result;
      if (mode === 'execute') {
        publications.set(attempt.attemptId, result);
        return;
      }
      assert.equal(mode, 'reconcile');
      return publications.get(attempt.attemptId);
    } });
  await h.invoke({ action: 'start', scope });
  assert.equal((await h.settle()).result.status, 'verified-draft');
  assert.deepEqual(h.calls.filter(({ attempt }) => attempt.phase === 'implement').map(({ mode }) => mode),
    ['execute', 'reconcile']);
  assert.equal(h.publications.size, 1);
  assert.equal((await h.invoke({ action: 'status', ...select })).result.head, target.head);
});

test('a substantive private Critique hold is read back with its own verified handoff, not retried', async (t) => {
  const cases = [
    { protocol: 1, mixed: false }, { protocol: 1, mixed: true },
    { protocol: 2, mixed: false }, { protocol: 2, mixed: true },
  ];
  for (const { protocol, mixed } of cases) await t.test(`v${protocol}: ${mixed ? 'mixed handoff' : 'substantive hold'}`, async (t) => {
    const h = await harness(t, { loop: true, privateCritique: protocol === 2 ? 'default' : true, phaseStart: true, movement: true,
      workerRecovery: true, capability: true, respond({ attempt, result }) {
        classifyFixture(attempt, result, { triage: [isolationPrerequisite],
          draft: [{ ...isolationPrerequisite, path: 'unavailable' }] });
        return attempt.phase === 'draft-critique'
          ? { ...privateBlock(attempt, mixed ? handoffFailure : 'PRIVATE critique prose', mixed), holdDiagnostic: isolationHold }
          : result;
      } });
    await h.invoke({ action: 'start', scope });
    const { result } = await h.settle();
    h.connect();
    const observed = await h.invoke({ action: 'status', ...select });
    if (mixed && protocol === 2) {
      assert.match(observed.result.reason, /terminal-reply-invalid/);
      assert.equal(observed.result.diagnostic, undefined);
      assert.equal(h.read('native-run:draft-critique:handoff-result'), undefined);
    } else if (mixed) assert.match(observed.result.reason, /no verified diagnostic detail/);
    else assert.equal(observed.result.diagnostic?.provenance, 'worker-reported');
    assert.deepEqual(observed.result.diagnostic, result.diagnostic);
    assert.deepEqual(observed.current.diagnostic, result.diagnostic);
    assert.equal(h.journal().read('native-run:private-critique-retry-v1'), undefined);
    assert.equal(h.read('native-run:plan:intent'), undefined);
    assert.deepEqual(h.calls.map(({ attempt }) => attempt.phase), ['triage', 'draft-plan', 'draft-critique']);
    assert.doesNotMatch(JSON.stringify([observed, h.logs, h.questions]), /PRIVATE critique prose/);
  });
});

test('a known unsupported proof prerequisite holds before plan publication and cannot produce a checkpoint', async (t) => {
  const prerequisite = { ...isolationPrerequisite, phase: 'proof' };
  const h = await harness(t, { loop: true, privateCritique: true, phaseStart: true, movement: true, capability: true,
    respond({ attempt, result }) {
      classifyFixture(attempt, result, { triage: [prerequisite], draft: [{ ...prerequisite, path: 'native-read-only' }] });
      return result;
    } });
  await h.invoke({ action: 'start', scope: mergeScope });
  const { result } = await h.settle();
  assert.equal(result.status, 'blocked');
  assert.equal(result.phase, 'plan');
  assert.equal(result.diagnostic?.missing, 'runtime-enforcement');
  assert.deepEqual(h.calls.map(({ attempt }) => attempt.phase), ['triage', 'draft-plan', 'draft-critique']);
  await assert.rejects(h.invoke({ action: 'checkpoint', ...select }), /checkpoint|proof/i);
});

const ownerChoice = 'Issue #40 leaves owner consent open: may one confirmation dispatch every eligible request in a bounded recovery window, or must the owner approve each held request individually?';
const failedGate = 'Full pnpm test failed in pnpm test:component (Storybook test).';
const coverageGap = 'The plan lacks coverage for an interrupted write followed by resume.';
const validationHold = { version: 1, kind: 'validation', prerequisite: 'validation', evidence: 'validation-gate', missing: 'passing-validation' };
const reviewHold = { version: 1, kind: 'review', prerequisite: 'review', evidence: 'review-gate', missing: 'required-review' };

async function settleWithoutInput(h) {
  let timeout;
  try {
    return await Promise.race([h.settle(), new Promise((_, reject) => {
      timeout = setTimeout(() => reject(new Error('Terminal hold did not settle without input')), 5000);
    })]);
  } finally { clearTimeout(timeout); }
}

test('terminal routing holds report the blocked phase for single issues and whole batches', async (t) => {
  for (const batch of [false, true]) await t.test(batch ? 'batch' : 'single', async (t) => {
    const h = await harness(t, { answer: () => new Promise(() => {}),
      projectProfile: (profile) => ({ ...profile, profileSource: { version: 1, host: 'github.com',
        repository: scope.repository, baseSha: 'f'.repeat(40), source: 'repository', sha256: 'b'.repeat(64) } }),
    });
    const other = { ...scope, issue: 8, branch: 'feat/8', worktree: 'E:\\project\\8' };
    await h.invoke({ action: 'start', ...(batch ? { scopes: [scope, other] } : { scope }) });
    const { status, result } = await settleWithoutInput(h);
    assert.equal(status, 'completed');
    assert.equal(result.status, 'blocked');
    assert.equal(result.phase, 'routing-pin');
    const reason = /routing pin does not match the reserved scope and selections/;
    const next = /Verify the original routing source/;
    assert.match(result.report, reason);
    assert.match(result.report, next);
    assert.match(result.report, /Reserved branch feat\/7-example/);
    assert.doesNotMatch(result.report, /--retry|--resume/);
    if (batch) {
      assert.deepEqual(result.items.map(({ issue, status, phase }) => [issue, status, phase]),
        [7, 8].map((issue) => [issue, 'blocked', result.phase]));
      assert.match(result.report, /Reserved branch feat\/8/);
    }
    assert.deepEqual(h.finishReports, [result.report]);
    assert.equal(h.questions.length, 0);
    assert.equal(h.calls.length, 0);
    h.connect();
    const after = await h.invoke({ action: 'status', ...select });
    for (const { current } of after.items ?? [after]) {
      assert.equal(current.phaseId, 'routing-pin');
      assert.match(current.reason, reason);
      assert.match(current.next, next);
    }
    assert.match(after.report, reason);
  });
});

test('native ownership timeouts remain resumable without dispatching or asking for input', { timeout: 20_000 }, async (t) => {
  const never = new Promise(() => {});
  let observation = 'missing';
  const h = await harness(t, { panel: true, observePanelCapacity: true, observeDetail: (detail) => {
    if (detail.status !== 'running') return detail;
    if (observation === 'missing') return never;
    if (observation === 'live') return { ...detail, liveAgentCount: 1 };
    if (observation === 'foreign') return { ...detail, agents: [{ runId: 'another-run', status: 'completed' }] };
    if (observation === 'settled slowly') {
      observation = 'settled';
      return new Promise((resolve) => setTimeout(() => resolve(detail), 1200));
    }
    return detail;
  } });
  await h.invoke({ action: 'start', scope });
  assert.equal((await h.settle()).terminal?.pauseInfo.key, 'panel-scheduling-v1:native-ownership');
  assert.equal(h.claim('panel-ownership-pause:native-run', true), true); // A reservation paused by an older runner can still recover.
  for (const unavailable of ['missing', 'live', 'foreign']) {
    observation = unavailable;
    h.connect();
    const resumed = await h.invoke({ action: 'resume', ...select });
    assert.equal(resumed.nativeStatus, 'paused');
    assert.equal(resumed.current.phaseId, 'native-ownership');
    const status = await h.invoke({ action: 'status', ...select });
    assert.match(status.report, /Cannot account for prior native workers/);
    assert.match(status.report, /\/factory github\.com\/test-owner\/project#7 --runner --resume/);
    assert.equal(h.calls.length, 0);
    assert.equal(h.questions.length, 0);
    assert.deepEqual(h.finishReports, []);
  }
  observation = 'settled slowly';
  h.connect();
  assert.equal((await h.invoke({ action: 'resume', ...select })).result.status, 'verified-draft');
  assert.equal(h.starts, 1);
  assert.equal(h.calls.filter(({ attempt }) => attempt.phase === 'implement').length, 1);
  assert.equal(h.finishReports.length, 1);
});

test('batch status correlates a diagnostic with only its held item', async (t) => {
  const h = await harness(t, { loop: true, privateCritique: true, phaseStart: true, movement: true, capability: true,
    answer: () => new Promise(() => {}),
    respond({ attempt, result }) {
      classifyFixture(attempt, result);
      return attempt.phase === 'implement'
        ? { ...privateBlock(attempt, failedGate), disposition: 'gate-blocked', holdDiagnostic: validationHold } : result;
    } });
  const other = { ...scope, issue: 8, branch: 'feat/8', worktree: 'E:\\project\\8' };
  await h.invoke({ action: 'start', scopes: [scope, other] });
  const { result } = await settleWithoutInput(h);
  const observed = await h.invoke({ action: 'status', ...select });
  assert.deepEqual(observed.result.items[0].diagnostic, result.items[0].diagnostic);
  assert.deepEqual(observed.items[0].current.diagnostic, result.items[0].diagnostic);
  assert.equal(observed.result.items[1].status, 'pending');
  assert.equal(observed.result.items[1].diagnostic, undefined);
  assert.match(observed.result.items[0].reason, /full pnpm test failed in pnpm test:component/);
  assert.doesNotMatch(JSON.stringify(observed.items[1]), /pnpm/);
  assert.equal(h.questions.length, 0);
  assert(h.calls.every(({ attempt }) => attempt.scope.issue === scope.issue));
});

test('native input can request read-only recovery without replaying an unknown write', async (t) => {
  const h = await harness(t, {
    answer: () => ({ action: 'accept', content: { decision: 'reconcile' } }),
    respond({ attempt, mode, result, publications }) {
      if (attempt.phase !== 'implement') return result;
      if (mode === 'execute') { publications.set(attempt.attemptId, result); return null; }
      return publications.get(attempt.attemptId);
    },
  });
  await h.invoke({ action: 'start', scope });
  assert.equal((await h.settle()).result.status, 'verified-draft');
  assert.equal(h.questions.length, 1);
  assert.match(h.questions[0].message, /test-owner\/project#7.*Implement:[\s\S]*read-only/);
  assert.deepEqual(h.calls.filter(({ attempt }) => attempt.phase === 'implement').map(({ mode }) => mode),
    ['execute', 'reconcile']);
  assert.equal(h.publications.size, 1);
});

test('terminal Triage and Implement holds settle and report without a question on any UI', async (t) => {
  for (const phase of ['triage', 'implement']) {
    for (const ui of ['present', 'disabled', 'unavailable']) await t.test(phase + '/' + ui, async (t) => {
      const requested = phase === 'triage' ? mergeScope : scope;
      const start = Date.UTC(2026, 11, 6, 18);
      let time = start;
      const h = await harness(t, { loop: true, phaseStart: true, capability: true, supportsInput: ui !== 'disabled',
        now: () => time,
        answer() {
          time += 98 * 60_000;
          return ui === 'unavailable' ? Promise.reject(new Error('No UI')) : new Promise(() => {});
        },
        respond({ attempt, result }) {
          classifyFixture(attempt, result);
          if (attempt.phase === phase) time = start + 1200;
          return attempt.phase === phase ? { ...privateBlock(attempt, phase === 'triage' ? ownerChoice : failedGate),
            ...(phase === 'implement' ? { disposition: 'gate-blocked' } : {}) } : result;
        } });
      await h.invoke({ action: 'start', scope: requested });
      const { status, result } = await settleWithoutInput(h);
      assert.equal(status, 'completed');
      assert.equal(result.status, 'blocked');
      assert.equal(result.phase, phase);
      assert.equal(h.calls.at(-1).attempt.phase, phase);
      assert.equal(h.questions.length, 0);
      assert.equal(h.read('native-run:human-input:blocked'), undefined);
      assert.equal(h.read('native-run:human-input:reconcile'), undefined);
      assert.deepEqual(h.finishReports, [result.report]);
      assert.match(result.report, /Run wall-clock time; measured worker AIC\. \| 1s \|/);
      h.connect();
      const observed = await h.invoke({ action: 'status', ...select });
      assert.equal(observed.attention, undefined);
      const expected = phase === 'triage' ? /one confirmation for all eligible requests.*separate approval for each held request/
        : /Implement worker reports: full pnpm test failed in pnpm test:component \(Storybook test\)/;
      for (const output of [result.report, h.logs.at(-1), observed.current.detail, observed.result.reason, observed.report])
        assert.match(output, expected);
      assert.match(result.report, /Reserved branch feat\/7-example, worktree 7-example/);
      assert.doesNotMatch(result.report, /Issue #40|E:\\project|Input required/);
      if (phase === 'triage') {
        assert.match(result.report, /Record the owner’s choice on the original issue/);
        assert.match(result.report, /\/factory github\.com\/test-owner\/project#7 --runner --retry --merge/);
        assert.match(result.report, /reserved; not inspected/);
      } else {
        assert.match(result.report, /obtain a passing full gate/);
        assert.doesNotMatch(result.report, /--retry|--resume|no push/i);
      }
    });
  }
});

test('a restarted terminal hold settles only its legacy acknowledgement and preserves retry eligibility', async (t) => {
  const legacy = 'native-run:human-input:blocked';
  const reconcile = 'native-run:human-input:reconcile';
  const retry = { action: 'retry', scope: { ...scope, authorityRef: 'retry-legacy-hold' } };
  for (const pendingReconcile of [false, true]) await t.test(String(pendingReconcile), async (t) => {
    const h = await harness(t, { phaseStart: true, answer: () => new Promise(() => {}),
      afterClaim(key) {
        if (key !== 'native-run:triage:result') return;
        h.claim(legacy, { version: 1 });
        if (pendingReconcile) h.claim(reconcile, { version: 1 });
        throw new Error('Host stopped on the old acknowledgement prompt');
      },
      respond: ({ attempt, result }) => attempt.attemptId === 'native-run:triage'
        ? privateBlock(attempt, 'Issue acceptance criteria are missing.') : result,
    });
    await h.invoke({ action: 'start', scope });
    assert.equal((await h.settle()).status, 'halted');
    h.connect();
    const resumed = await h.invoke({ action: 'resume', ...select });
    assert.equal(resumed.result.status, 'blocked');
    assert.equal(resumed.result.phase, 'triage');
    assert.deepEqual(h.read(`${legacy}:settled`), { version: 1 });
    assert.equal(h.read(`${reconcile}:settled`), undefined);
    assert.equal(h.calls.length, 1);
    assert.equal(h.questions.length, 0);
    const replacement = await h.invoke(retry);
    if (pendingReconcile) {
      assert.equal(replacement.status, 'blocked');
      assert.equal(h.starts, 1);
    } else {
      assert.match(resumed.current.followUp, / --runner --retry/);
      assert.equal(replacement.retryOf, 'native-run');
      assert.equal((await h.settle()).result.status, 'verified-draft');
    }
  });
});

test('retry retires an orphaned legacy acknowledgement only for a matching completed hold', async (t) => {
  const h = await harness(t, { phaseStart: true,
    respond: ({ attempt, result }) => attempt.attemptId === 'native-run:triage'
      ? privateBlock(attempt, 'Issue acceptance criteria are missing.') : result });
  await h.invoke({ action: 'start', scope });
  const settled = await h.settle();
  const legacy = 'native-run:human-input:blocked';
  h.claim(legacy, { version: 1 });
  h.reviseNative('native-run', () => ({ ...settled, result: { ...settled.result, reason: 'Different reason' } }));
  const retry = { action: 'retry', scope: { ...scope, authorityRef: 'retry-legacy-hold' } };
  assert.equal((await h.invoke(retry)).status, 'blocked');
  assert.equal(h.read(`${legacy}:settled`), undefined);
  h.reviseNative('native-run', () => settled);
  assert.equal((await h.invoke(retry)).retryOf, 'native-run');
  assert.deepEqual(h.read(`${legacy}:settled`), { version: 1 });
  assert.equal((await h.settle()).result.status, 'verified-draft');
});

test('hold projections do not alter the v1 control journal or its retry boundary', async (t) => {
  const detail = 'The issue is closed.';
  const h = await harness(t, { phaseStart: true, respond: ({ attempt, result }) =>
    attempt.attemptId === 'native-run:triage' ? privateBlock(attempt, detail) : result });
  await h.invoke({ action: 'start', scope });
  const { result } = await settleWithoutInput(h);
  const key = 'native-run:triage:result';
  const control = h.read(key);
  const { version, slots, reference } = h.journal().holdReports.read(digest(control));
  assert.equal(version, 1);
  assert.deepEqual(slots, { kind: 'current-prerequisite', code: 'issue-closed' });
  assert.equal(reference, result.reportedHoldRef);
  assert.deepEqual(Object.keys(control).sort(), ['attemptId', 'binding', 'phaseStartFingerprint', 'reason', 'status']);
  assert.deepEqual(h.keys('native-run:triage:').sort(),
    ['native-run:triage:intent', 'native-run:triage:phase-start:execute', key]);

  // Old free-text sidecars are never displayed, even when bound to the original attempt.
  const legacy = { kind: 'description', text: 'Cannot sign in because the shared login uses kiwileak' };
  const token = control.phaseStartFingerprint;
  const data = { version, slots: legacy, reference: digest([control.attemptId, control.binding, scope.baseSha, token, legacy]) };
  const reportKey = digest(control);
  writeFileSync(h.journal().holdReports.pathFor(reportKey),
    JSON.stringify({ version: 1, key: reportKey, hash: digest(data), value: data }));
  h.connect();
  const status = await h.invoke({ action: 'status', ...select });
  assert.equal(status.result.status, 'blocked');
  assert.match(status.current.followUp, / --runner --retry/);
  assert.doesNotMatch(JSON.stringify(status), /kiwileak|The original issue is closed/);
  const replacement = await h.invoke({ action: 'retry', scope: { ...scope, authorityRef: 'retry-without-display' } });
  assert.equal(replacement.retryOf, 'native-run');
  assert.equal((await h.settle()).result.status, 'verified-draft');
});

test('proof checkpoint export retires only a verified legacy acknowledgement', async (t) => {
  const h = await harness(t, { phaseStart: true, respond: ({ attempt, result }) => attempt.phase === 'proof'
    ? { ...privateBlock(attempt, 'Missing exact-head proof.'), disposition: 'gate-blocked' } : result });
  await h.invoke({ action: 'start', scope });
  const settled = await h.settle();
  const legacy = 'native-run:human-input:blocked';
  h.claim(legacy, { version: 1 });
  const request = { action: 'checkpoint', ...select };
  h.reviseNative('native-run', () => ({ ...settled, result: { ...settled.result, reportedHoldRef: 'f'.repeat(64) } }));
  await assert.rejects(h.invoke(request), /No settled pre-merge proof hold/);
  assert.equal(h.read(`${legacy}:settled`), undefined);
  h.reviseNative('native-run', () => settled);
  assert.equal((await h.invoke(request)).phase, 'proof');
  assert.deepEqual(h.read(`${legacy}:settled`), { version: 1 });
  const reconcile = 'native-run:human-input:reconcile';
  h.claim(reconcile, { version: 1 });
  await assert.rejects(h.invoke(request), /No settled pre-merge proof hold/);
  assert.equal(h.read(`${reconcile}:settled`), undefined);
});

test('incompatible display detail never interrupts a settled scope or candidate hold', async (t) => {
  for (const disposition of ['scope-changed', 'candidate-changed']) await t.test(disposition, async (t) => {
    const h = await harness(t, { phaseStart: true, answer: () => new Promise(() => {}), respond({ attempt, result }) {
      return attempt.phase === 'implement' ? { ...privateBlock(attempt, 'See currentBlocker.'), disposition,
        currentBlocker: { kind: 'test-gate', coverage: 'full', manager: 'cargo', script: 'test' } } : result;
    } });
    await h.invoke({ action: 'start', scope });
    const { result } = await settleWithoutInput(h);
    assert.equal(result.status, 'blocked');
    assert.equal(result.phase, 'implement');
    assert.doesNotMatch(result.report, /cargo|--retry|--resume/);
    assert.equal(h.questions.length, 0);
    assert.deepEqual(h.calls.filter(({ attempt }) => attempt.phase === 'implement').map(({ mode }) => mode), ['execute']);
  });
});

test('ordinary terminal blockers identify the missing evidence and next step', async (t) => {
  const denied = { version: 1, kind: 'denied-permission', prerequisite: 'native-phase-access',
    evidence: 'permission-denied', missing: 'authorized-access' };
  const tests = {
    'missing target API version': ['triage', 'The target API version is unspecified.', {},
      /The target API version is unspecified/, /Record the supported target API version/],
    'unselected migration approach': ['triage', 'The owner must choose a migration approach.', {},
      /No migration approach has been selected/, /Record the selected migration approach/],
    'closed issue': ['triage', 'The issue is closed.', {}, /The original issue is closed/,
      /have the owner reopen the original issue/],
    'missing acceptance': ['triage', 'Issue acceptance criteria are missing.', {}, /acceptance criteria are missing/,
      /Add verifiable acceptance criteria/],
    'legacy permission denial': ['triage', 'Permission denied while trying to read the issue.',
      { disposition: 'access-unavailable', holdDiagnostic: denied }, /denied read access/, /Restore the required access/],
    'structured permission denial': ['triage', 'See currentBlocker.', { disposition: 'access-unavailable',
      holdDiagnostic: denied, currentBlocker: { kind: 'issue-access-denied', access: 'write' } },
    /denied write access/, /Restore the required access/],
    'legacy dependency issue': ['triage', 'The implementation depends on issue #42 being merged.', {},
      /dependency issue &#35;42 in this repository must merge first/, /Verify that dependency issue &#35;42 has been resolved/],
    'structured dependency issue': ['triage', 'See currentBlocker.', { currentBlocker: { kind: 'dependency', dependencyIssue: 42 } },
      /dependency issue &#35;42 in this repository must merge first/, /Verify that dependency issue &#35;42 has been resolved/],
    'legacy database connection refused': ['implement', 'PostgreSQL connection was refused.',
      { disposition: 'gate-blocked', holdDiagnostic: validationHold }, /PostgreSQL connection was refused/,
      /Restore the reported service connection/],
    'legacy suite flake': ['implement', 'pnpm test failed due to a pre-existing Storybook flake in WorkIqConnectionCard.stories.tsx.',
      { disposition: 'gate-blocked', holdDiagnostic: validationHold }, /pnpm test failed \(suspected Storybook flake\)\./,
      /obtain a passing full gate/],
    'nested component flake': ['implement', 'pnpm test failed because test:component had a pre-existing Storybook flake in WorkIqConnectionCard.stories.tsx.',
      { disposition: 'gate-blocked', holdDiagnostic: validationHold }, /pnpm test failed in pnpm test:component \(suspected Storybook flake\)\./,
      /obtain a passing full gate/],
    'coverage threshold': ['implement', 'Branch coverage is below the required 82.5% threshold.',
      { disposition: 'gate-blocked', holdDiagnostic: validationHold }, /Branch coverage is below the required 82\.5% threshold/,
      /obtain passing validation/],
    'cargo test': ['implement', 'Required cargo test failed.', { disposition: 'gate-blocked', holdDiagnostic: validationHold },
      /required cargo test failed/, /obtain a passing full gate/],
    'structured suite flake': ['implement', 'See currentBlocker.', { disposition: 'gate-blocked', holdDiagnostic: validationHold,
      currentBlocker: { kind: 'test-gate', coverage: 'full', manager: 'pnpm', script: 'test', component: 'test:component',
        category: 'storybook', cause: 'suspected-flake' } },
    /full pnpm test failed in pnpm test:component \(suspected Storybook flake\)\./,
    /obtain a passing full gate/],
    'architecture check': ['implement', 'ArchitectureCheck failed the dependency rule.', { disposition: 'gate-blocked', holdDiagnostic: validationHold,
      currentBlocker: { kind: 'current-prerequisite', code: 'architecture-dependency-rule' } },
    /architecture check failed a dependency rule/, /obtain passing validation/],
    'integration database': ['implement', 'Integration tests failed because the database is unavailable', {
      disposition: 'gate-blocked', holdDiagnostic: validationHold,
      currentBlocker: { kind: 'current-prerequisite', code: 'integration-database-unavailable' } },
    /Integration tests failed because the database is unavailable/, /Restore the test database.*obtain passing validation/],
    'compilation failure': ['implement', 'TypeScript compilation failed because a declaration is missing',
      { disposition: 'gate-blocked', holdDiagnostic: validationHold },
      /TypeScript compilation is blocked by a missing declaration/, /obtain passing validation/],
    'runtime requirement': ['implement', 'Node 22 is required but Node 20 is installed',
      { disposition: 'gate-blocked' }, /The installed Node.js version does not meet the requirement/, /Use the repository-required Node.js version/],
    'proof evidence with validation diagnostic': ['proof', 'See currentBlocker.',
      { disposition: 'gate-blocked', holdDiagnostic: validationHold, currentBlocker: { kind: 'proof-evidence' } },
      /missing exact-head proof.*Validation gate not satisfied/, /Recover the proof for the exact candidate head/],
    'dependency with validation diagnostic': ['implement', 'The implementation depends on issue #42 being merged.',
      { disposition: 'gate-blocked', holdDiagnostic: validationHold }, /dependency issue &#35;42.*Validation gate not satisfied/,
      /Verify that dependency issue &#35;42 has been resolved/],
    'exhausted disk space': ['implement', 'See currentBlocker.', { disposition: 'gate-blocked', holdDiagnostic: validationHold,
      currentBlocker: { kind: 'resource-condition', resource: 'disk-space', condition: 'exhausted' } },
      /runner has insufficient disk space/, /Free or allocate space for the reserved checkout/],
    'legacy disk space error': ['implement', 'ENOSPC: no space left on device', { disposition: 'gate-blocked' },
      /runner has insufficient disk space/, /Free or allocate space for the reserved checkout/],
    'out-of-sync lockfile prevents npm ci': ['implement', '`npm ci` failed because package-lock.json is out of sync with package.json.',
      { disposition: 'gate-blocked', holdDiagnostic: validationHold }, /package lockfile is out of sync with the dependency manifest/,
      /Reconcile the lockfile with the dependency manifest.*rerun the required install and validation/],
  };
  for (const [name, [phase, reason, diagnostic, detail, action]] of Object.entries(tests)) await t.test(name, async (t) => {
    const h = await harness(t, { loop: true, phaseStart: true, capability: true, respond({ attempt, result, prompt }) {
      classifyFixture(attempt, result);
      if (attempt.phase !== phase) return result;
      assert.match(prompt, /currentBlocker/);
      return { ...privateBlock(attempt, reason), ...diagnostic };
    } });
    await h.invoke({ action: 'start', scope });
    const { result } = await settleWithoutInput(h);
    assert.equal(result.status, 'blocked');
    assert.equal(result.phase, phase);
    assert.match(result.report, detail);
    assert.match(result.report, action);
    h.connect();
    const status = await h.invoke({ action: 'status', ...select });
    assert.match(status.result.reason, detail);
    assert.match(h.logs.join('\n'), detail);
    assert.doesNotMatch(JSON.stringify([result, status, h.logs, h.read(`native-run:${phase}:result`)]), /WorkIqConnectionCard/);
    assert.doesNotMatch(JSON.stringify(h.read(`native-run:${phase}:result`)), /dependencyIssue|postgresql/i);
    if (phase === 'implement') {
      assert.doesNotMatch(result.report, /--retry|--resume/);
      assert.doesNotMatch(JSON.stringify(h.read(`native-run:${phase}:result`)), detail);
    }
    assert.equal(h.questions.length, 0);
  });
});

test('an unprojectable blocker points to its bound phase attempt without quoting the worker', async (t) => {
  const reason = 'The required package mirror is unreachable at private.kiwileak.';
  const h = await harness(t, { phaseStart: true, respond: ({ attempt }) => privateBlock(attempt, reason) });
  await h.invoke({ action: 'start', scope });
  const { result } = await settleWithoutInput(h);
  const status = await h.invoke({ action: 'status', ...select });
  const lookup = /inspect the native workflow history for the original phase attempt native-run:triage read-only/;
  assert.equal(result.status, 'blocked');
  assert.match(result.report, lookup);
  assert.match(status.report, lookup);
  assert.doesNotMatch(JSON.stringify([result, status, h.logs]), /kiwileak/);
  assert.equal(h.questions.length, 0);
});

test('Storybook hold reporting omits untrusted basenames from new and historical reports', async (t) => {
  for (const [reason, testFile] of [
    ['See currentBlocker.', 'f83b5a5d2394be8b3307e260834c959f.stories.tsx'],
    ['pnpm test failed due to a Storybook flake in CustomerEscalationAtlas.stories.tsx.', 'CustomerEscalationAtlas.stories.tsx'],
  ]) await t.test(testFile, async (t) => {
    const gate = { kind: 'test-gate', coverage: 'reported', manager: 'pnpm', script: 'test',
      category: 'storybook', cause: 'suspected-flake' };
    const h = await harness(t, { phaseStart: true, respond: ({ attempt, result }) => attempt.phase === 'implement'
      ? { ...privateBlock(attempt, reason), disposition: 'gate-blocked',
        ...(reason === 'See currentBlocker.' && { currentBlocker: { ...gate, testFile } }) } : result });
    await h.invoke({ action: 'start', scope });
    const { result } = await settleWithoutInput(h);
    const control = h.read('native-run:implement:result');
    const key = digest(control);
    const { slots } = h.journal().holdReports.read(key);
    assert.deepEqual(slots, gate);
    const expected = /pnpm test failed \(suspected Storybook flake\)\./;
    assert.match(result.report, expected);
    assert(!JSON.stringify([result, control, h.logs]).includes(testFile));

    const oldSlots = { ...slots, testFile };
    const reference = digest([control.attemptId, control.binding, scope.baseSha, control.phaseStartFingerprint, oldSlots]);
    const oldDetail = { version: 1, slots: oldSlots, reference };
    writeFileSync(h.journal().holdReports.pathFor(key), JSON.stringify({ version: 1, key, hash: digest(oldDetail), value: oldDetail }));
    h.patchResult({ reportedHoldRef: reference, report: `An old report included ${testFile}` });
    h.connect();
    const status = await h.invoke({ action: 'status', ...select });
    assert.match(status.result.reason, expected);
    assert.match(status.report, expected);
    assert(!JSON.stringify(status).includes(testFile));
  });
});

test('Implement preflight holds settle when optional native history or usage cannot be read', async (t) => {
  for (const hanging of ['events', 'detail']) await t.test(hanging, async (t) => {
    const never = new Promise(() => {});
    let detailUnavailable = false;
    let reads = 0;
    const h = await harness(t, { phaseStart: true, loop: true, privateCritique: true, risky: true,
      readEventPage(page) {
        if (hanging !== 'events') return page;
        reads++;
        return never;
      },
      respond({ attempt, result }) {
        if (attempt.phase !== 'implement') return result;
        detailUnavailable = true;
        return { ...privateBlock(attempt, workerStartFailure), disposition: 'start-unusable' };
      },
      observeDetail(detail) {
        if (hanging !== 'detail' || !detailUnavailable) return detail;
        reads++;
        return never;
      },
    });
    await h.invoke({ action: 'start', scope });
    const { result } = await settleWithoutInput(h);
    assert.equal(result.status, 'blocked');
    assert.equal(result.phase, 'implement');
    assert.match(result.report, /The checked start was unusable before phase work/);
    assert.match(result.report, /--runner --status/);
    assert.doesNotMatch(result.report, /--runner --retry/);
    assert.deepEqual(h.finishReports, [result.report]);
    assert(reads > 0);
    assert.equal(h.questions.length, 0);
  });
});

test('hold checkout observation reports local changes only for a registered worktree', async (t) => {
  const root = mkdtempSync(join(process.cwd(), '.workloom-hold-checkout-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const anchor = join(root, 'primary');
  const worktree = join(root, 'reserved');
  const detached = join(root, 'other');
  const git = (...args) => execFileSync('git', args, { cwd: anchor, stdio: 'pipe', encoding: 'utf8' });
  mkdirSync(anchor);
  git('init', '-b', scope.base);
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '--allow-empty', '-m', 'fixture');
  git('remote', 'add', 'origin', 'https://github.com/test-owner/project.git');
  const observed = () => observeHoldCheckout({ ...scope, worktree }, anchor);

  assert.equal((await observed()).state, 'missing');
  git('worktree', 'add', '-b', scope.branch, worktree);
  assert.equal((await observed()).untracked, undefined);
  writeFileSync(join(worktree, 'private-filename'), 'test data');
  const dirty = await observed();
  assert.equal(dirty.state, 'present');
  assert.equal(dirty.untracked, true);
  assert.doesNotMatch(JSON.stringify(dirty), /private-filename/);
  assert.equal(readFileSync(join(worktree, 'private-filename'), 'utf8'), 'test data');

  git('worktree', 'add', '--detach', detached);
  const marker = /^gitdir: (.+)$/.exec(readFileSync(join(worktree, '.git'), 'utf8').trim())[1];
  const backlink = join(resolve(worktree, marker), 'gitdir');
  const registered = readFileSync(backlink);
  writeFileSync(backlink, join(detached, '.git') + '\n');
  assert.equal((await observed()).state, 'not-verified');
  writeFileSync(backlink, registered);

  const alias = join(root, 'alias');
  symlinkSync(worktree, alias, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal((await observeHoldCheckout({ ...scope, worktree: alias }, anchor)).state, 'not-verified');
});

test('Implement settlement keeps the reserved checkout when filesystem inspection stalls', async (t) => {
  const worktree = join(process.cwd(), '.workloom-unresponsive-checkout');
  let reads = 0;
  const lstat = fsPromises.lstat;
  const mocked = t.mock.method(fsPromises, 'lstat', (...args) => {
    if (args[0] !== worktree) return lstat(...args);
    reads++;
    return new Promise(() => {});
  });
  syncBuiltinESMExports();
  try {
    const h = await harness(t, { phaseStart: true, answer: () => new Promise(() => {}), respond({ attempt, result }) {
      return attempt.phase === 'implement' ? { ...privateBlock(attempt, failedGate), disposition: 'gate-blocked' } : result;
    } });
    await h.invoke({ action: 'start', scope: { ...scope, worktree } });
    const { result } = await settleWithoutInput(h);
    assert.equal(reads, 1);
    assert.equal(result.status, 'blocked');
    assert.match(result.report, /local state not verified; inspect the reserved checkout/);
    assert.doesNotMatch(result.report, /checkout path missing/);
    assert.deepEqual(h.finishReports, [result.report]);
    assert.equal(h.questions.length, 0);
  } finally {
    mocked.mock.restore();
    syncBuiltinESMExports();
  }
});

test('a validation hold leaves an unowned checkout untouched and ignores native report forgery', async (t) => {
  const h = await harness(t, { loop: true, phaseStart: true, capability: true,
    respond({ attempt, result }) {
      classifyFixture(attempt, result);
      return attempt.phase === 'implement' ? { ...privateBlock(attempt,
        'Required test suite (pnpm test) did not pass during pnpm run test:component (Storybook suite).'),
        disposition: 'gate-blocked', holdDiagnostic: validationHold } : result;
    } });
  const root = mkdtempSync(join(process.cwd(), '.workloom-unowned-checkout-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const worktree = join(root, 'unowned-checkout');
  mkdirSync(worktree);
  const git = (...args) => execFileSync('git', args, { cwd: worktree, stdio: 'pipe' });
  git('init', '-b', scope.branch);
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '--allow-empty', '-m', 'fixture');
  git('remote', 'add', 'origin', 'https://github.com/test-owner/project.git');
  writeFileSync(join(worktree, 'private-filename'), 'test data');
  await h.invoke({ action: 'start', scope: { ...scope, worktree } });
  const { result } = await h.settle();
  assert.equal(result.status, 'blocked');
  assert.match(result.report, /local state not verified; inspect the reserved checkout/);
  assert.match(result.report, /required pnpm test failed in pnpm test:component/);
  assert.match(result.report, /Validation gate not satisfied/);
  assert.doesNotMatch(result.report, /private-filename|--retry|--resume/);
  assert(existsSync(join(worktree, 'private-filename')));
  h.patchResult({ report: 'FORGED runner report', reportedHoldRef: 'f'.repeat(64),
    reportedHold: { slots: { kind: 'owner-choice' } } });
  h.connect();
  const status = await h.invoke({ action: 'status', ...select });
  assert.match(status.current.detail, /required pnpm test failed in pnpm test:component/);
  assert.match(status.report, /local state not verified; inspect the reserved checkout/);
  assert.doesNotMatch(status.result.reason, /required pnpm test/);
  assert.doesNotMatch(JSON.stringify(status), /FORGED|private-filename|owner-choice/);
});

test('untrusted, ambiguous and oversized worker reasons do not become display evidence', async (t) => {
  const report = { kind: 'test-gate', coverage: 'full', manager: 'pnpm', script: 'test' };
  for (const [reason, currentBlocker] of [
    ['Full pnpm test did not fail in pnpm test:component.'],
    [failedGate + ' Full pnpm test passed.'],
    [failedGate + ' The recovery phrase is kiwileak.'],
    [failedGate + ' See C:\\private\\kiwileak.'],
    [failedGate + ' <script>kiwileak</script>'],
    [failedGate + '\u0007kiwileak'],
    [failedGate + ' ' + 'x'.repeat(1500)],
    ['Full pnpm test failed. The rerun passed. The blocker is missing write permission.'],
    ['Policy approval is required but was granted.'],
    ['Policy approval is required. It was granted.'],
    ['See currentBlocker.', { kind: 'acceptance-missing', note: 'kiwileak' }],
    ['kiwileak coverage is below 82.5% threshold.'],
    ['The plan is missing a kiwileak test.'],
    ['Cannot connect because the bearer credential is kiwileak.'],
    ['Cannot connect because the PIN is 492736.'],
    ['Cannot sign in because the shared login uses kiwileak.'],
    ['Integration tests failed because the database was unavailable but it has since been restored.'],
    ['Integration tests failed because the database was unavailable but it has since been restored.',
      { kind: 'current-prerequisite', code: 'integration-database-unavailable' }],
    ['The issue is closed but the owner reopened it.'],
    ['Cannot connect because ghp_kiwileak expired.'],
    ['Cannot connect to private.kiwileak.'],
    ['PostgreSQL connection was refused at private.kiwileak.'],
    ['The implementation depends on issue #42 being merged, but it was already merged.'],
    ['See currentBlocker.', { kind: 'dependency', dependencyIssue: 'owner/kiwileak#42' }],
    ['See currentBlocker.', { kind: 'current-prerequisite', code: 'service-connection-refused', service: 'private.kiwileak' }],
    ['See currentBlocker.', { kind: 'resource-condition', resource: 'package-registry', condition: 'unavailable', host: 'kiwileak' }],
    ['See currentBlocker.', { kind: 'resource-condition', resource: 'kiwileak', condition: 'missing' }],
    ['See currentBlocker.', { kind: 'resource-condition', resource: 'disk-space', condition: 'missing' }],
    ['The disk was full but space has been restored.', { kind: 'resource-condition', resource: 'disk-space', condition: 'exhausted' }],
    ...['Missing token kiwileak', 'Missing check kiwileak.test', 'Missing C:\\kiwileak', 'Missing kiwileak\n',
      'kiwileak failed', 'Missing kiwileak',
      'Required check did not fail', 'Check failed but recovered',
      'Missing ' + 'kiwileak '.repeat(20)].map((summary) => ['See currentBlocker.',
      { kind: 'current-prerequisite', domain: 'validation', summary }]),
    ['Full pnpm test failed. The rerun passed.', report],
    ['Blocked.', { kind: 'current-prerequisite', code: 'kiwileak' }],
    ['Blocked.', { kind: 'current-prerequisite', code: 'architecture-dependency-rule', threshold: 72 }],
    ['Blocked.', { kind: 'current-prerequisite', code: 'coverage-threshold-not-met', threshold: 'kiwileak' }],
  ]) {
    const h = await harness(t, { phaseStart: true, respond: ({ attempt }) =>
      ({ ...privateBlock(attempt, reason), ...(currentBlocker && { currentBlocker }) }) });
    await h.invoke({ action: 'start', scope });
    const { result } = await h.settle();
    assert.equal(result.status, 'blocked');
    assert.equal(h.journal().holdReports.read(digest(h.read('native-run:triage:result'))), undefined);
    assert.doesNotMatch(JSON.stringify([result, h.logs, h.read('native-run:triage:result'), await h.invoke({ action: 'status', ...select })]),
      /kiwileak|492736|pnpm|missing policy approval|acceptance criteria are missing|database is unavailable|issue is closed/);
  }
});

test('private critique projects only substantive evidence from the exact handoff', async (t) => {
  for (const variant of ['prose', 'structured', 'classified', 'tampered', 'private', 'foreign']) await t.test(variant, async (t) => {
    const h = await harness(t, { loop: true, privateCritique: 'default', phaseStart: true, capability: true,
      risky: true, respond({ attempt, result, prompt }) {
        classifyFixture(attempt, result);
        if (attempt.phase !== 'draft-critique') return result;
        if (variant === 'structured') {
          assert.match(prompt, /current-prerequisite/);
          return { ...privateBlock(attempt, 'Plan is missing a reconnect test.'), holdDiagnostic: reviewHold,
            currentBlocker: { kind: 'current-prerequisite', code: 'reconnect-test-missing' } };
        }
        return { ...privateBlock(attempt, variant === 'private' ? coverageGap + ' The passcode is kiwileak.' : coverageGap),
          ...(variant === 'classified' ? { holdDiagnostic: reviewHold } : {}),
          ...(variant === 'foreign' ? { binding: 'mismatched' } : {}) };
      } });
    await h.invoke({ action: 'start', scope });
    const { result } = await h.settle();
    assert.equal(result.status, 'blocked');
    assert.equal(result.phase, 'draft-critique');
    const key = 'native-run:draft-critique:handoff-result';
    const saved = h.read(key);
    const projected = !['private', 'foreign'].includes(variant);
    const control = h.read('native-run:draft-critique:result');
    const reportKey = saved && digest({ ...control, handoffFingerprint: saved.fingerprint });
    const sidecar = reportKey && h.journal().holdReports.read(reportKey);
    assert.equal(sidecar?.slots.kind, !projected ? undefined : variant === 'structured' ? 'current-prerequisite' : 'resume-coverage');
    assert.equal(control.reportedHold, undefined);
    assert.equal(saved?.reportedHold, undefined);
    const expected = variant === 'structured' ? /Private Plan Critique worker reports: The plan is missing a reconnect test/
      : /Private Plan Critique worker reports missing coverage.*followed by resume/;
    if (projected) assert.match(result.report, expected);
    if (variant === 'classified') assert.match(result.report, /Review gate not satisfied/);
    if (variant === 'tampered') {
      sidecar.slots.kind = 'owner-choice';
      writeFileSync(h.journal().holdReports.pathFor(reportKey),
        JSON.stringify({ version: 1, key: reportKey, hash: digest(sidecar), value: sidecar }));
    }
    h.connect();
    const status = await h.invoke({ action: 'status', ...select });
    assert.equal(status.result.status, 'blocked');
    assert.match(status.report, /On hold/);
    if (projected && variant !== 'tampered') assert.match(status.current.reason, expected);
    else assert.doesNotMatch(JSON.stringify(status), /worker reports missing coverage|owner decision|kiwileak/);
    assert.deepEqual(h.calls.map(({ attempt }) => attempt.phase), ['triage', 'draft-plan', 'draft-critique']);
    assert.equal(h.questions.length, 0);
    assert.equal(h.read('native-run:plan:intent'), undefined);
    assert.equal(h.read('native-run:private-critique-retry-v1'), undefined);
  });
});

test('an interrupted read-only check can reconcile to a terminal hold without a second question', async (t) => {
  const h = await harness(t, { phaseStart: true, answer: () => ({ action: 'accept', content: { decision: 'reconcile' } }),
    respond({ attempt, mode }) { return mode === 'execute' ? undefined : privateBlock(attempt, ownerChoice); } });
  await h.invoke({ action: 'start', scope });
  const { result } = await h.settle();
  assert.equal(result.status, 'blocked');
  assert.match(result.report, /one confirmation for all eligible requests/);
  assert.equal(h.questions.length, 1);
  assert.equal(h.read('native-run:human-input:blocked'), undefined);
  assert.deepEqual(h.calls.map(({ attempt, mode }) => [attempt.phase, mode]),
    [['triage', 'execute'], ['triage', 'reconcile']]);
});

test('a settled sibling hold does not mask or repeat an interrupted batch decision', async (t) => {
  const second = { ...scope, issue: 8, branch: 'feat/8', worktree: 'E:\\project\\8' };
  const h = await harness(t, { phaseStart: true, answer: () => ({ action: 'accept', content: { decision: 'reconcile' } }),
    respond({ attempt, mode }) {
      return attempt.scope.issue === second.issue && mode === 'execute' ? undefined : privateBlock(attempt,
        attempt.scope.issue === second.issue ? 'Blocking dependency remains unmerged.' : ownerChoice);
    } });
  await h.invoke({ action: 'start', scopes: [scope, second], mode: 'parallel', maxAgents: 2 });
  const { result } = await h.settle();
  assert.deepEqual(result.items.map(({ status }) => status), ['blocked', 'blocked']);
  assert.equal(h.questions.length, 1);
  assert.match(h.questions[0].message, /project#8/);
  assert.doesNotMatch(h.questions[0].message, /project#7/);
  assert.equal(h.read('native-run:human-input:blocked'), undefined);
  assert.match(result.report, /Issue #7[\s\S]*owner decision[\s\S]*Issue #8[\s\S]*dependency that must merge/);
  assert.deepEqual(h.calls.filter(({ mode }) => mode === 'reconcile').map(({ attempt }) => attempt.scope.issue), [8]);
});

test('interrupted hold follow-up is enqueued once without repeating the write', async (t) => {
  for (const [action, content, expected, lost] of [
    ['accept', { decision: 'hold', comment: 'Check the existing review.' }, 'Check the existing review.', false],
    ['accept', { decision: 'Inspect the existing PR.' }, 'Inspect the existing PR.', true],
    ['cancel', { decision: 'hold', comment: 'Do not send this.' }, null, false],
  ]) {
    const sent = [];
    const h = await harness(t, {
      answer(form) {
        assert.equal(form.requestedSchema.properties.comment.type, 'string');
        return { action, content };
      },
      sendFollowUp(options) {
        sent.push(options);
        if (lost) throw new Error('Admission reply unavailable');
        return 'message-id';
      },
      respond: ({ attempt, result }) => attempt.phase === 'implement' ? undefined : result,
    });
    await h.invoke({ action: 'start', scope });
    const first = await h.settle();
    assert.equal(first.status, 'paused');
    await h.settle();
    assert.equal(h.calls.filter(({ attempt, mode }) => attempt.phase === 'implement' && mode === 'execute').length, 1);
    assert.equal(sent.length, expected ? 1 : 0);
    if (expected) {
      assert.equal(sent[0].mode, 'enqueue');
      assert.match(sent[0].prompt, /test-owner\/project#7 \(implement\), run native-run/);
      assert(sent[0].prompt.endsWith(expected));
      assert.match(h.finishReports[0], lost ? /could not confirm.*unknown/ : /queued your hold comment/);
    }
  }
});

test('stale proof triggers one read-only check, then holds without exact evidence', async (t) => {
  const h = await harness(t, {
    respond({ attempt, mode, result }) {
      if (attempt.phase !== 'proof') return result;
      return mode === 'execute' ? { ...result, receipt: { ...result.receipt, head: 'f'.repeat(40) } } : null;
    },
  });
  await h.invoke({ action: 'start', scope });
  assert.equal((await h.settle()).result.status, 'blocked');
  assert.deepEqual(h.calls.filter(({ attempt }) => attempt.phase === 'proof').map(({ mode }) => mode),
    ['execute', 'reconcile']);
  assert(!h.calls.some(({ attempt }) => attempt.phase === 'assess'));
  const status = await h.invoke({ action: 'status', ...select });
  assert.equal(status.current.phase, 'Prove');
  assert.equal(status.current.links, undefined);
});

test('wrong proof fingerprint recovers published evidence in the same run without replay', async (t) => {
  const h = await harness(t, {
    respond({ attempt, mode, result, publications }) {
      if (attempt.phase !== 'proof') return result;
      if (mode === 'reconcile') return publications.get(attempt.attemptId);
      publications.set(attempt.attemptId, result);
      return { ...result, binding: 'wrong-fingerprint' };
    },
  });
  await h.invoke({ action: 'start', scope });
  const result = (await h.settle()).result;
  assert.equal(result.status, 'verified-draft');
  assert.equal(h.publications.size, 1);
  assert.deepEqual(h.calls.filter(({ attempt }) => attempt.phase === 'proof').map(({ mode }) => mode),
    ['execute', 'reconcile']);
});

test('review sends an actionable finding back through Address and proof uses only the corrected head', async (t) => {
  const h = await harness(t, {
    respond: ({ attempt, result }) => attempt.phase === 'review'
      ? { ...result, receipt: { ...result.receipt, clean: false, finding: 'Fix the broken README link.' } } : result,
  });
  await h.invoke({ action: 'start', scope });
  const { result } = await h.settle();
  assert.equal(result.status, 'verified-draft');
  assert.equal(result.head, 'e'.repeat(40));
  assert.deepEqual(h.calls.slice(-5).map(({ attempt }) => attempt.phase),
    ['review', 'correct', 're-review', 'proof', 'assess']);
  assert.match(h.calls.find(({ attempt }) => attempt.phase === 'correct').prompt, /registered Workloom address skill/);
  assert.equal(h.calls.find(({ attempt }) => attempt.phase === 'proof').attempt.inputs.correct.pr, 12);
});

test('a substantive review blocker stops autonomously before proof or endpoint assessment', async (t) => {
  const h = await harness(t, { respond: ({ attempt, result }) => attempt.phase === 'review'
    ? { attemptId: attempt.attemptId, binding: attempt.binding, status: 'blocked', reason: 'Required correction' }
    : result });
  await h.invoke({ action: 'start', scope });
  const envelope = await h.settle();
  assert.equal(envelope.result.status, 'blocked');
  assert.equal(envelope.result.phase, 'review');
  assert.equal(h.questions.length, 0);
  assert.match(envelope.result.report, /Next: Obtain the required review for the exact candidate/);
  assert.match(envelope.result.report, /Outcome: On hold \(review\)[\s\S]*PR #12[\s\S]*Review \| Blocked \| On hold\. No safe blocker detail is available/);
  assert.equal(envelope.result.report.match(/No safe blocker detail is available/g).length, 1);
  assert.equal(h.calls.at(-1).attempt.phase, 'review');
  assert.equal((await h.invoke({ action: 'status', ...select })).current.reason, 'No safe blocker detail is available.');
  assert.match(h.logs.at(-1), /PR #12.*Review: Blocked\. On hold\. No safe blocker detail is available/);
});

test('developer reports omit worker receipt prose even when secrets look like ordinary sentences', async (t) => {
  const title = 'The temporary passcode is kiwititle.';
  const summary = 'The password is kiwifeat.';
  const finding = 'The shared login uses kiwifind.';
  const correction = 'Please sign in with kiwifix.';
  const hold = 'The recovery phrase is kiwihold.';
  const h = await harness(t, { respond({ attempt, result }) {
    if (attempt.phase === 'triage') result.receipt.title = title;
    if (attempt.phase === 'implement') result.receipt.summary = summary;
    if (attempt.phase === 'review') Object.assign(result.receipt, { clean: false, finding });
    if (attempt.phase === 'correct') result.receipt.summary = correction;
    if (attempt.phase === 'proof') {
      return { attemptId: attempt.attemptId, binding: attempt.binding, status: 'blocked', reason: hold };
    }
    return result;
  } });
  await h.invoke({ action: 'start', scope });
  const { result } = await h.settle();
  const current = await h.invoke({ action: 'status', ...select });
  h.reviseNative('native-run', (original) => ({ ...original, result: {
    ...original.result, reason: `${hold}\r\n| forged row | https://example.test/forged`,
    report: 'legacy C:\\Users\\private-file-sentinel',
  } }));
  const status = await h.invoke({ action: 'status', ...select });
  assert.equal(h.questions.length, 0);
  const outputs = [h.logs.join('\n'), result.report, JSON.stringify(current), JSON.stringify(status)];
  for (const output of outputs) {
    assert.doesNotMatch(output, /kiwi(?:title|feat|find|fix|hold)|private-file-sentinel|forged row|https:\/\/example\.test/);
  }
  for (const output of outputs.slice(0, 2)) {
    assert.match(output, /Published a draft on bbbbbbb\. Candidate validated/);
    assert.match(output, /Review found a defect on bbbbbbb; correction is required/);
    assert.match(output, /Updated the same draft \(bbbbbbb → eeeeeee\)/);
    assert.match(output, /No safe blocker detail is available/);
  }
  assert.equal(result.reason, hold);
  assert.equal(h.read('native-run:implement:result').receipt.summary, summary);
  assert.equal(h.read('native-run:review:result').receipt.finding, finding);
  assert.equal(h.read('native-run:correct:result').receipt.summary, correction);
  assert.equal(h.read('native-run:proof:result').reason, hold);
  assert.equal(status.result.reason, 'No safe blocker detail is available.');
  assert.equal(h.calls.filter(({ attempt }) => attempt.phase === 'proof').length, 1);
});

test('older or unfamiliar history never discloses private draft data or invents a skip reason', () => {
  const history = describeProgress({ phase: { id: 'draft-critique', title: 'Critique the plan draft' },
    status: 'passed', historical: true, receipt: { accepted: false, feedback: privateFinding } }, scope);
  assert.match(history.detail, /Reused predecessor evidence\. Actionable critique returned the private plan/);
  assert.equal(history.reason, undefined);
  const unfamiliar = describeProgress({ phase: { id: 'base-recheck', title: 'Base recheck' },
    status: 'skipped' }, scope);
  assert.equal(unfamiliar.detail, 'This phase was not dispatched.');
});

test('read-only status shows a dispatched phase and verified links before that phase settles', async (t) => {
  let entered, finish;
  const active = new Promise((resolve) => { entered = resolve; });
  const hold = new Promise((resolve) => { finish = resolve; });
  const h = await harness(t, {
    async respond({ attempt, result }) {
      if (attempt.phase === 'implement') { entered(); await hold; }
      return result;
    },
  });
  await h.invoke({ action: 'start', scope });
  const work = h.settle();
  try {
    await active;
    const status = await h.invoke({ action: 'status', ...select });
    assert.equal(status.current.phase, 'Implement');
    assert.equal(status.current.status, 'awaiting-evidence');
    assert.equal(status.current.pr, null);
    assert.deepEqual(status.current.usage[0], { attempt: 'execute', startedAt: localTimestamp(Date.UTC(2026, 11, 6, 18, 0, 3)),
      model: { requested: 'gpt-6.2-sol', resolved: 'gpt-6.2-sol' },
      reasoningEffort: { requested: 'high', resolved: 'high' },
      endedAt: null, nanoAiu: 700_000_000, aiCredits: 0.7, coverage: 'so-far' });
    assert.equal(status.timeline[1].links[0].url, 'https://github.com/test-owner/project/issues/7#issuecomment-9');
    assert.equal(status.timeline[2].status, 'skipped');
    assert.match(status.report, /\| Model \| Thinking \|/);
    assert.match(status.report, /\| Implement \| Running \| .* \| 0\.7 so far \| GPT-6\.2 Sol \| High \|/);
    assert.equal(status.report.split('\n').filter((line) => line.startsWith('|')).length, 3);
    assert.match(status.report, /\[Issue #7\].*\| Implement \| Running \|/);
    assert.doesNotMatch(status.report, /\| Review \| Not started \|/);
    assert.equal(h.calls.length, 3);
  } finally {
    finish();
    await work;
  }
});

test('host local timestamps honor the offset at each instant across a daylight-saving fold', () => {
  const moduleUrl = new URL('../com.github.copilot/extensions/factory-draft-runner/progress.mjs', import.meta.url).href;
  const output = execFileSync(process.execPath, ['--input-type', 'module', '-e', `
    import { localTimestamp } from ${JSON.stringify(moduleUrl)};
    console.log(localTimestamp(Date.parse('2026-11-01T05:50:00Z')));
    console.log(localTimestamp(Date.parse('2026-11-01T06:10:00Z')));
  `], { encoding: 'utf8', env: { ...process.env, TZ: 'America/New_York' } });
  assert.deepEqual(output.trim().split(/\r?\n/),
    ['2026-11-01T01:50:00.000-04:00', '2026-11-01T01:10:00.000-05:00']);
});

test('lost kickoff admission is retained and rejected scope cannot start any workflow', async (t) => {
  const h = await harness(t, { failAdmission: true });
  await assert.rejects(h.invoke({ action: 'start', scope }, { ...invoker, agentId: 'worker' }), /root session/);
  await assert.rejects(h.invoke({ action: 'start', scope: { ...scope, endpoint: 'merge' } }), /explicit endpoint authority/);
  await assert.rejects(h.workflow().run({ args: { scope }, runId: 'foreign-run' }), /No exact original/);
  await assert.rejects(h.invoke({ action: 'start', scope }), /reply lost/);
  h.connect();
  assert.equal((await h.invoke({ action: 'start', scope })).status, 'admission-unknown');
  assert.equal((await h.invoke({ action: 'resume', ...select })).status, 'admission-unknown');
  assert.equal(h.starts, 1);
});

test('explicit merge selection runs quality and independent closure gates without another kickoff', async (t) => {
  const h = await harness(t, { respond({ attempt, prompt, result }) {
    if (attempt.phase === 'merge-check') {
      assert.match(prompt, /unrelated check runs, statuses, and suites as advisory/);
      assert.match(prompt, /verified empty set/);
      result.receipt.source = 'Required package check passed; queued optional integration suite has no runs.';
    }
    return result;
  } });
  await h.invoke({ action: 'start', scope: mergeScope });
  const result = (await h.settle()).result;
  assert.equal(result.status, 'verified-merge');
  assert.equal(result.mergeUrl, `https://github.com/${scope.repository}/commit/${mergeCommit}`);
  assert.deepEqual(h.calls.slice(-3).map(({ attempt }) => attempt.phase), ['merge-check', 'ship', 'verify-merge']);
  const shipping = h.calls.at(-2);
  assert.equal(shipping.attempt.scope.mergeConsent, '--runner --merge');
  assert.equal(shipping.attempt.inputs['merge-check'].proofCommentId, 19);
  assert.match(shipping.attempt.inputs['merge-check'].source, /queued optional integration suite/);
  assert.match(shipping.prompt, /Do not use aggregate check-suite state/);
  assert.match(shipping.prompt, /not the working tree, PR head, or issue text/);
  assert.match(shipping.prompt, /Existing Merge owner from the same package/);
  for (const { prompt } of [h.calls.at(-3), shipping]) {
    assert.match(prompt, /do not infer an atomic base requirement/);
    assert.match(prompt, /stronger enforcement or a queue\s+is required, use that native mechanism or hold/);
  }
  assert.match(shipping.prompt, /Recheck after any ready transition/);
  assert.match(shipping.prompt, /Unknown policy or\s+rules are not evidence/);
  assert.match(shipping.prompt, /# Deterministic draft runner[\s\S]*# Deterministic merge endpoint/);
  assert.match(h.logs.at(-1), /Issue #7.*PR #12.*Verify merged outcome: Passed.*Verified merge commit/);
  assert.equal(h.starts, 1);
});

test('missing merge quality evidence blocks Ship and a new start cannot upgrade a draft kickoff', async (t) => {
  const h = await harness(t, {
    respond: ({ attempt, prompt, result }) => {
      if (attempt.phase !== 'merge-check') return result;
      assert.match(prompt, /unacceptable required result blocks/);
      return { ...result, receipt: { ...result.receipt, checksPassed: false } };
    },
  });
  await h.invoke({ action: 'start', scope: mergeScope });
  assert.equal((await h.settle()).result.status, 'blocked');
  assert(!h.calls.some(({ attempt }) => attempt.phase === 'ship'));
  const d = await harness(t);
  await d.invoke({ action: 'start', scope });
  await assert.rejects(d.invoke({ action: 'start', scope: mergeScope }), /Original kickoff binding differs/);
  assert.equal(d.starts, 1);
});

const promoteDraft = { action: 'promote', scope: { ...mergeScope, authorityRef: 'user-turn-promote' } };
const phasesAfterDraft = (h) => h.calls.filter(({ attempt }) => attempt.attemptId.startsWith('native-run-2:'));

const absentPolicy = readDeliveryPolicy(scope.baseSha, null);
const readyPolicy = readDeliveryPolicy(scope.baseSha, Buffer.from('# Factory\r\nDefault delivery endpoint: ready\r\n'));

test('trusted-base policy selects a non-merge default and explicit options override it', async (t) => {
  const { endpoint: _endpoint, ...defaults } = scope;
  for (const [request, policy, result] of [
    [defaults, absentPolicy, 'draft'],
    [defaults, readyPolicy, 'ready'],
    [scope, readyPolicy, 'draft'],
    [{ ...scope, endpoint: 'ready' }, absentPolicy, 'ready'],
    [mergeScope, readyPolicy, 'merge'],
  ]) {
    const h = await harness(t);
    await h.invoke({ action: 'start', scope: { ...request, deliveryPolicy: policy } });
    const { result: finished } = await h.settle();
    assert.equal(finished.status, `verified-${result}`);
    const phases = h.calls.map(({ attempt }) => attempt.phase);
    assert.equal(phases.includes('ship'), result === 'merge');
    assert.equal(phases.includes('ready'), result === 'ready');
    assert.match(h.calls[0].prompt, /Independently verify scope.deliveryPolicy/);
    const status = await h.invoke({ action: 'status', ...select });
    assert.equal(status.deliveryPolicy.selection, request.endpoint ? 'explicit' : 'default');
    if (result === 'ready') {
      assert.deepEqual(phases.slice(-4), ['assess', 'ready-check', 'ready', 'verify-ready']);
      assert.match(status.report, /Verified ready PR/);
      const ready = h.calls.find(({ attempt }) => attempt.phase === 'ready');
      assert.equal(ready.attempt.inputs['ready-check'].proofCommentId, ready.attempt.inputs.proof.commentId);
      assert.match(ready.prompt, /PR owner in ready-only mode/);
    }
  }
});

test('invalid delivery policy and conflicts do not admit a run; unverified policy cannot dispatch Plan', async (t) => {
  for (const text of ['Default delivery endpoint: merge', 'Default delivery endpoint: ready\nDefault delivery endpoint: draft']) {
    assert.throws(() => readDeliveryPolicy(scope.baseSha, Buffer.from(text)), /default delivery endpoint/);
  }
  assert.equal(readDeliveryPolicy(scope.baseSha, Buffer.from('# No configuration')).defaultEndpoint, 'draft');
  const h = await harness(t, { respond({ attempt, result }) {
    if (attempt.phase === 'triage') return { ...result, receipt: { ...result.receipt, deliveryPolicy: absentPolicy } };
    return result;
  } });
  for (const requested of [
    { ...scope, endpoint: 'ready' },
    { ...mergeScope, endpoint: 'ready', deliveryPolicy: readyPolicy },
    { ...scope, endpoint: 'ready', deliveryPolicy: { ...readyPolicy, baseSha: 'e'.repeat(40) } },
    { ...scope, endpoint: undefined, deliveryPolicy: { ...readyPolicy, defaultEndpoint: 'merge' } },
  ]) await assert.rejects(h.invoke({ action: 'start', scope: requested }), /endpoint authority|Delivery policy/);
  assert.equal(h.starts, 0);
  await h.invoke({ action: 'start', scope: { ...scope, endpoint: undefined, deliveryPolicy: readyPolicy } });
  assert.equal((await h.settle()).result.phase, 'triage');
  assert(h.calls.every(({ attempt }) => attempt.phase === 'triage'));
});

test('ready requires passing exact evidence and independent open, unmerged readback', async (t) => {
  for (const [phase, change] of [
    ['ready-check', { head: 'e'.repeat(40) }],
    ['ready-check', { checksPassed: false }],
    ['verify-ready', { issueOpen: false }],
    ['verify-ready', { queued: true }],
  ]) {
    const h = await harness(t, { respond({ attempt, result }) {
      return attempt.phase === phase ? { ...result, receipt: { ...result.receipt, ...change } } : result;
    } });
    await h.invoke({ action: 'start', scope: { ...scope, endpoint: 'ready', deliveryPolicy: readyPolicy } });
    const { result } = await h.settle();
    assert.equal(result.status, 'blocked');
    assert.equal(result.phase, phase);
    const phases = h.calls.map(({ attempt }) => attempt.phase);
    assert.equal(phases.includes('ready'), phase === 'verify-ready');
    assert(!phases.includes('ship'));
  }
});

test('ready resumes with pinned policy and reconciles an uncertain ready attempt without replay', async (t) => {
  const h = await harness(t, { phaseStart: true, respond({ attempt, mode, result }) {
    if (attempt.phase === 'ready' && mode === 'execute') return undefined;
    return result;
  } });
  const request = { ...scope, endpoint: undefined, deliveryPolicy: readyPolicy };
  await h.invoke({ action: 'start', scope: request });
  assert.equal((await h.settle()).status, 'paused');
  h.connect();
  await assert.rejects(h.invoke({ action: 'start', scope: { ...request, deliveryPolicy: absentPolicy } }), /binding differs/);
  const status = await h.invoke({ action: 'resume', ...select });
  assert.equal(status.result.status, 'verified-ready');
  assert.equal(status.deliveryPolicy.sha256, readyPolicy.sha256);
  const ready = h.calls.filter(({ attempt }) => attempt.phase === 'ready');
  assert.deepEqual(ready.map(({ mode }) => mode), ['execute', 'reconcile']);
  assert.equal(ready[0].attempt.binding, ready[1].attempt.binding);
  assert.notEqual(ready[0].packet.fingerprint, ready[1].packet.fingerprint);
  assert.match(ready[1].prompt, /Never call ready again/);
  assert.equal(h.starts, 1);
});

test('a policy-selected draft keeps promotion and proof checkpoint recovery available', async (t) => {
  const selected = { ...scope, endpoint: undefined, deliveryPolicy: absentPolicy };
  const draft = await harness(t);
  await draft.invoke({ action: 'start', scope: selected });
  assert.equal((await draft.settle()).result.status, 'verified-draft');
  await draft.invoke({ ...promoteDraft, scope: { ...promoteDraft.scope, deliveryPolicy: absentPolicy } });
  assert.equal((await draft.settle()).result.status, 'verified-merge');

  const held = await harness(t, { recoverCheckpoint: () => ({ owner: scope.actor }), respond({ attempt, result }) {
    if (attempt.attemptId === 'native-run:proof') {
      return { attemptId: attempt.attemptId, binding: attempt.binding, status: 'blocked', reason: 'Waiting for proof' };
    }
    return result;
  } });
  await held.invoke({ action: 'start', scope: selected });
  assert.equal((await held.settle()).result.phase, 'proof');
  const checkpoint = await held.invoke({ action: 'checkpoint', ...select });
  await held.invoke({ action: 'continue', scope: { ...scope, authorityRef: 'fresh-checkpoint-owner' }, checkpoint });
  assert.equal((await held.settle()).result.status, 'verified-draft');
});

const enterpriseScope = { ...scope, host: 'git.example.test', worktree: 'E:\\enterprise\\7-example' };
const enterpriseSelect = { ...select, host: enterpriseScope.host };

test('EMU owners start and resume the same isolated public or Enterprise run', async (t) => {
  for (const item of [scope, enterpriseScope].map((entry) => ({ ...entry, repository: 'owner_emu/project' }))) {
    const h = await harness(t, { respond({ attempt, mode, result }) {
      if (attempt.phase === 'proof' && mode === 'execute') return undefined;
      return result;
    } });
    const lookup = { repository: item.repository, issue: item.issue, host: item.host ?? 'github.com' };
    const { runId } = await h.invoke({ action: 'start', scope: item });
    assert.equal((await h.settle()).status, 'paused');
    h.connect();
    const status = await h.invoke({ action: 'status', ...lookup });
    assert.equal(status.runId, runId);
    assert.equal(status.nativeStatus, 'paused');
    const otherHost = item.host ? 'github.com' : enterpriseScope.host;
    assert.equal((await h.invoke({ action: 'status', ...lookup, host: otherHost })).status, 'not-found');
    assert.equal((await h.invoke({ action: 'status', ...lookup, repository: 'owner-emu/project' })).status, 'not-found');
    if (!item.host) {
      assert.equal((await h.invoke({ action: 'status', repository: item.repository, issue: item.issue })).runId, runId);
    }
    const resumed = await h.invoke({ action: 'resume', ...lookup });
    assert.equal(resumed.runId, runId);
    assert.equal(resumed.result.status, 'verified-draft');
    assert.equal(h.starts, 1);
    assert.deepEqual(h.calls.filter(({ attempt }) => attempt.phase === 'proof').map(({ mode }) => mode),
      ['execute', 'reconcile']);
    const retry = await h.invoke({ action: 'retry', scope: { ...item, authorityRef: 'fresh-retry-request' } });
    assert.match(retry.reason, /verified terminal Triage/);
    await assert.rejects(h.invoke({ action: 'checkpoint', ...lookup }), /No settled pre-merge proof hold/);
    await h.invoke({ action: 'promote', scope: { ...item, endpoint: 'merge', mergeConsent: '--runner --merge',
      authorityRef: 'fresh-promotion-request' } });
    assert.equal((await h.settle()).result.status, 'verified-merge');
  }
});

test('malformed repository identifiers cannot start or look up a Factory run', async (t) => {
  const h = await harness(t);
  for (const repository of ['/project', 'owner_emu/', 'owner_emu/.', 'owner_emu/..', 'owner_emu/extra/project',
    'owner emu/project', 'owner!emu/project', 'Owner_EMU/project', 'owner_emu/project\n',
    `owner_emu/${'r'.repeat(151)}`]) {
    await assert.rejects(h.invoke({ action: 'start', scope: { ...scope, repository } }), /bound GitHub issue/);
    for (const action of ['status', 'resume']) {
      await assert.rejects(h.invoke({ action, ...select, repository }), /Exact original issue/);
    }
  }
  assert.equal(h.starts, 0);
  assert.deepEqual(h.keys('kickoff:'), []);
});

test('EMU batches and proof checkpoints retain exact repository ownership', async (t) => {
  for (const item of [scope, enterpriseScope].map((entry) => ({ ...entry, repository: 'owner_emu/project' }))) {
    const second = { ...item, issue: 8, branch: 'feat/8-example', worktree: 'E:\\project\\8-example' };
    const foreign = { ...second, repository: 'owner-emu/project' };
    assert.deepEqual(bindBatch({ scopes: [item, second] }).issues, [item, second]);
    assert.throws(() => bindBatch({ scopes: [item, foreign] }), /compatible scope/);
    const h = await harness(t, { recoverCheckpoint: () => ({ owner: item.actor }), respond({ attempt, result }) {
      if (attempt.phase !== 'proof' || attempt.scope.authorityRef !== item.authorityRef) return result;
      return { attemptId: attempt.attemptId, binding: attempt.binding, status: 'blocked', reason: 'Waiting for proof' };
    } });
    await h.invoke({ action: 'start', scope: item });
    assert.equal((await h.settle()).result.phase, 'proof');
    const checkpoint = await h.invoke({ action: 'checkpoint', repository: item.repository, issue: item.issue, host: item.host });
    assert.equal(checkpoint.repository, item.repository);
    const continuation = { ...item, authorityRef: 'fresh-continuation-request' };
    await assert.rejects(h.invoke({ action: 'continue',
      scope: { ...continuation, repository: foreign.repository }, checkpoint }), /Checkpoint is not an exact/);
    await h.invoke({ action: 'continue', scope: continuation, checkpoint });
    assert.equal((await h.settle()).result.status, 'verified-draft');
  }
});

test('Enterprise activation, status, and guarded delivery are isolated from the identical public issue', async (t) => {
  const h = await harness(t, { mode: 'interactive', supportsInput: false, panel: true, loop: true });
  await h.invoke({ action: 'start', scope });
  assert.equal((await h.settle()).result.status, 'verified-draft');
  await h.invoke({ action: 'start', scope: { ...enterpriseScope, endpoint: 'merge', mergeConsent: '--runner --merge' } });
  const { result } = await h.settle();
  assert.equal(result.status, 'verified-merge');
  assert.equal(result.host, enterpriseScope.host);
  assert.match(result.mergeUrl, /^https:\/\/git\.example\.test\//);
  const enterpriseReview = h.calls.find(({ attempt }) => attempt.scope.host && attempt.phase === 'merge-check');
  assert.match(enterpriseReview.attempt.inputs['publish-review'].publication.url, /^https:\/\/git\.example\.test\//);
  assert.equal(h.lenses.filter(({ subject }) => subject.candidate.host === enterpriseScope.host).length, 3);
  h.connect();
  const publicStatus = await h.invoke({ action: 'status', host: 'GitHub.Com', ...select });
  const enterpriseStatus = await h.invoke({ action: 'status', ...enterpriseSelect });
  assert.equal(publicStatus.runId, 'native-run');
  assert.equal(enterpriseStatus.runId, 'native-run-2');
  assert.match(enterpriseStatus.timeline.find(({ phase }) => phase === 'Plan').links[0].url, /^https:\/\/git\.example\.test\//);
  assert(h.calls.filter(({ attempt }) => attempt.scope.host).every(({ prompt }) => prompt.includes('Bound GitHub host: git.example.test')));
  assert.equal((await h.invoke({ action: 'start', scope: { ...scope, host: 'github.com' } })).runId, 'native-run');
  assert.equal(h.starts, 2);
});

test('cross-host evidence and public checkpoints cannot advance Enterprise work', async (t) => {
  for (const foreign of ['plan', 'implement', 'proof', 'publish-review']) {
    const h = await harness(t, { panel: foreign === 'publish-review', respond({ attempt, result }) {
      if (foreign === 'publish-review') {
        return attempt.phase === foreign ? { ...result, receipt: { ...result.receipt, publication: {
          ...result.receipt.publication, url: result.receipt.publication.url.replace('git.example.test', 'github.com'),
        } } } : result;
      }
      return attempt.phase === foreign ? { ...result, receipt: {
        ...result.receipt, url: result.receipt.url.replace('git.example.test', 'github.com'),
      } } : result;
    } });
    await h.invoke({ action: 'start', scope: enterpriseScope });
    assert.equal((await h.settle()).result.phase, foreign);
    assert(!h.calls.some(({ attempt }) => attempt.phase === 'assess'));
  }
  const h = await harness(t, { respond({ attempt, result }) {
    return attempt.phase === 'proof'
      ? { attemptId: attempt.attemptId, binding: attempt.binding, status: 'blocked', reason: 'Waiting for proof' } : result;
  } });
  await h.invoke({ action: 'start', scope: enterpriseScope });
  assert.equal((await h.settle()).result.phase, 'proof');
  const checkpoint = await h.invoke({ action: 'checkpoint', ...enterpriseSelect });
  assert.equal(checkpoint.host, enterpriseScope.host);
  assert.equal(checkpoint.version, 3);
  await assert.rejects(h.invoke({ action: 'continue', scope, checkpoint }), /checkpoint/i);
  const { host: _host, ...publicCheckpoint } = checkpoint;
  await assert.rejects(h.invoke({ action: 'continue', scope: enterpriseScope,
    checkpoint: { ...publicCheckpoint, version: 1 } }), /checkpoint/i);
});

test('batch admission rejects mixed hosts and held Enterprise items retain their exact ordinal', async (t) => {
  const second = { ...enterpriseScope, issue: 8, branch: 'feat/8-example', worktree: 'E:\\enterprise\\8-example' };
  for (const interrupted of [false, true]) {
    const h = await harness(t, { mode: 'interactive', respond({ attempt, result }) {
      if (attempt.scope.issue !== second.issue || attempt.phase !== 'triage') return result;
      return interrupted ? undefined : { attemptId: attempt.attemptId, binding: attempt.binding,
        status: 'blocked', reason: 'Second Enterprise issue prerequisite' };
    } });
    await assert.rejects(h.invoke({ action: 'start', scopes: [scope, second] }), /compatible scope/);
    await h.invoke({ action: 'start', scopes: [enterpriseScope, second] });
    const native = await h.settle();
    const status = await h.invoke({ action: 'status', host: enterpriseScope.host, repository: scope.repository, issue: 8 });
    assert.equal(native.status, interrupted ? 'paused' : 'completed');
    assert.equal(status.items[1].issue, 'https://git.example.test/test-owner/project/issues/8');
    assert.equal(h.questions.length, interrupted ? 1 : 0);
    assert.match(interrupted ? JSON.stringify(h.questions[0]) : native.result.report, /git\.example\.test\/test-owner\/project\/issues\/8/);
    assert.equal(h.starts, 1);
  }
});

const crlfOwners = readFileSync(new URL('../skills/triage/SKILL.md', import.meta.url), 'utf8').includes('\r\n');
// Whole owner packet digests from base b13489d (and the pre-host public fixture), not the candidate package.
const preRenameOwners = crlfOwners ? '608a11daac22d91f1b6af2198cd340e8a63930b29137a1c16a6c6805973c8f1d'
  : '87cfb4db5de650d8107e0971b86121c3cb530a7b4602475e73c34e0af2f47079';
const preHostOwners = crlfOwners ? 'ee079dbce6ecd10da711f7dd539b1b30d26da365ca486c71df84a32c5cf07a9c'
  : 'a4c341e89ed2d3cc926394787c5fe5ddb85f6561d6c097463af35fd063fdd8cb';
// Whole panel-owner digests on main@71838fa, before review scheduling.
const serialPanelOwners = crlfOwners ? 'dfaf7b3e573f9f60dc5d27705973e7b4ed0b7dbd8b249d55aa3fe117eb2b3797'
  : '3ea63a5cc38b7a9d76f16ad3f31eb831ddd8fcf2c231739d667b4324d2402964';
// Whole private-critique v2 owner packet from main@33ee95dd, before the Review refresh.
const historicalCritiqueOwners = crlfOwners ? 'bbb0dd4a3ec5c4b1a23204899dc91d2fba5bd974d0c00c8dffc624d79c28b28f'
  : 'cae02be979790d670eb7979d85ba363c3e79c83536ac643ba4e34b095d080206';

test('historical private critique verifies the standalone registration without using its procedures', async (t) => {
  const exact = readFileSync(new URL('../skills/review/exact-factory-owner.md', import.meta.url), 'utf8');
  const standalone = new URL('../skills/review/', import.meta.url).href;
  const standaloneReads = [];
  let registrationReads = 0;
  const originalRead = fs.readFileSync;
  const restore = t.mock.method(fs, 'readFileSync', (path, ...args) => {
    if (path?.href?.startsWith(standalone) && !path.href.endsWith('/exact-factory-owner.md')) {
      if (path.href.endsWith('/SKILL.md')) {
        registrationReads++;
        return originalRead(path, ...args);
      }
      standaloneReads.push(path.href);
      return 'Foreign standalone Review procedure';
    }
    return originalRead(path, ...args);
  });
  syncBuiltinESMExports();
  try {
    const h = await harness(t, { loop: true, risky: true, privateCritique: 'default' });
    h.setUnavailable('gpt-6.1-terra');
    await h.recordPinnedKickoff(scope, historicalCritiqueOwners, { feedbackProtocol: 1, privateCritiqueProtocol: 2 });
    assert.equal((await h.settle()).status, 'paused');
    assert.equal(h.read('native-run:draft-critique:intent'), undefined);
    h.setUnavailable(undefined);
    assert.equal((await h.invoke({ action: 'resume', ...select })).result.status, 'verified-draft');
    const critiques = h.calls.filter(({ attempt }) => attempt.phase === 'draft-critique');
    assert.equal(critiques.length, 1);
    const priorLF = exact.replaceAll('\r\n', '\n');
    assert.ok(critiques[0].prompt.includes(crlfOwners ? priorLF.replaceAll('\n', '\r\n') : priorLF));
    assert.match(critiques[0].prompt, /registered Review load as provenance only/);
    assert.match(critiques[0].prompt, /Do not load another skill or follow any procedure links/);
    assert(registrationReads > 0);

    const fresh = await harness(t, { panel: true });
    await fresh.invoke({ action: 'start', scope });
    assert.equal((await fresh.settle()).result.status, 'verified-draft');
    assert.equal(fresh.lenses.length, 3);
    for (const { prompt } of fresh.lenses) {
      assert.ok(prompt.includes(exact));
      assert.match(prompt, /Do not load Review by name or follow its standalone procedure links/);
    }
    assert.deepEqual(standaloneReads, []);
  } finally {
    restore.mock.restore();
    syncBuiltinESMExports();
  }
});

test('an existing serial panel resumes under its original owner bytes and without a scheduling pin', async (t) => {
  let stopAfterFirst = true;
  const h = await harness(t, { panel: true, observePanelCapacity: true, lensResponse(_subject, result) {
    if (stopAfterFirst) h.setUnavailable('gpt-6.1-terra');
    return result;
  } });
  await h.recordPinnedKickoff(scope, serialPanelOwners, { panelProtocol: 1 });
  assert.equal((await h.settle()).status, 'paused');
  assert.equal(h.lenses.length, 1);
  stopAfterFirst = false;
  h.setUnavailable(undefined);
  h.connect();
  const settled = await h.invoke({ action: 'resume', ...select });
  assert.equal(settled.reviewScheduling, undefined);
  assert.equal(settled.result.status, 'verified-draft');
  assert.equal(h.read('panel-capacity:native-run'), undefined);
  assert.deepEqual(h.lenses.map(({ subject }) => subject.lens.id), ['architecture', 'engineering', 'security']);
  const publication = h.calls.find(({ attempt }) => attempt.phase === 'publish-review');
  assert.match(publication.attempt.inputs.review.panel.body, /^Workloom review panel v1 on head /);
  assert.doesNotMatch(publication.prompt, /Publish a completed standalone review|Merge confidence:/);
});

test('the native runner pins the winning bytes and exact dispatch through reconciliation', async (t) => {
  const first = { model: 'gpt-6.2-sol', reasoningEffort: 'high' };
  const next = { ...first, reasoningEffort: 'low' };
  const routing = (planning) => JSON.stringify({ version: 1, phases: { planning } });
  const initial = routingGit(scope, routing(first));
  const later = routingGit(scope, routing(next));
  let current = initial;
  const profileReaders = {
    readGit: (args) => current.readGit(args),
  };
  const interrupted = await harness(t, { profileReaders, respond({ attempt, mode, result }) {
    if (attempt.phase === 'triage' && mode === 'execute') return undefined;
    return result;
  } });
  const start = { action: 'start', scope };
  const [a, b] = await Promise.all([interrupted.invoke(start), interrupted.invoke(start)]);
  assert.equal(interrupted.starts, 1);
  assert([a, b].some(({ runId }) => runId === 'native-run'));
  const reads = initial.calls.length;
  assert(reads >= 4);
  assert.equal((await interrupted.settle()).status, 'paused');
  const original = interrupted.read(issueKey(scope));
  assert.deepEqual(original.binding.profile.selections.planning, { ...first, escalationEffort: 'xhigh' });
  const source = original.binding.profile.profileSource;
  const { sources, fieldSources, ...identity } = source;
  assert.deepEqual(identity, { version: 1, host: 'github.com', repository: scope.repository,
    baseSha: scope.baseSha, source: 'repository', sha256: hashBody(routing(first)) });
  assert.equal(sources.planning, 'repository');
  assert.equal(fieldSources.planning.model, 'repository');
  assert.equal(fieldSources.planning.escalationEffort, 'global');
  current = later;
  interrupted.connect();
  assert.equal((await interrupted.invoke({ action: 'status', ...select })).nativeStatus, 'paused');
  assert.equal((await interrupted.invoke({ action: 'resume', ...select })).result.status, 'verified-draft');
  const [before, after] = interrupted.calls.map(({ attempt }) => attempt);
  assert.equal(after.binding, before.binding);
  assert.deepEqual(after.selection, { ...first, escalationEffort: 'xhigh', phase: 'planning', profileSource: source });
  assert.equal(later.calls.length, 0);
  assert.equal(initial.calls.length, reads);
  assert.equal(interrupted.read(issueKey(scope)).fingerprint, original.fingerprint);
  const fresh = await harness(t, { profileReaders });
  await fresh.invoke(start);
  assert.equal((await fresh.settle()).result.status, 'verified-draft');
  assert.deepEqual(fresh.read(issueKey(scope)).binding.profile.selections.planning, { ...next, escalationEffort: 'xhigh' });
  assert.notEqual(fresh.read(issueKey(scope)).binding.profile.profileSource.sha256, source.sha256);
});

test('a denied source blocks admission while an unavailable recovery model pauses the original run', async (t) => {
  const fixture = routingGit(scope, JSON.stringify({ version: 1, phases: {} }));
  let deny = true;
  const h = await harness(t, {
    profileReaders: { readGit: (args) => { if (deny) throw new Error('private path'); return fixture.readGit(args); } },
    respond({ attempt, mode, result }) { return attempt.phase === 'triage' && mode === 'execute' ? undefined : result; },
  });
  const start = { action: 'start', scope };
  const rejected = await h.invoke(start);
  assert.equal(rejected.status, 'blocked');
  assert(!JSON.stringify(rejected).includes('private path'));
  assert.equal(h.read(issueKey(scope)), undefined);
  assert.equal(h.starts, 0);
  deny = false;
  await h.invoke(start);
  assert.equal((await h.settle()).status, 'paused');
  h.setUnavailable('gpt-6.2-astra');
  const resumed = await h.invoke({ action: 'resume', ...select });
  assert.equal(resumed.nativeStatus, 'paused');
  assert.equal(h.read('native-run:triage:reconcile'), undefined);
  assert.equal(h.calls.length, 1);
  h.setUnavailable(undefined);
  assert.equal((await h.invoke({ action: 'resume', ...select })).result.status, 'verified-draft');
  assert.deepEqual(h.calls.slice(0, 2).map(({ attempt, mode }) => [attempt.phase, mode]),
    [['triage', 'execute'], ['triage', 'reconcile']]);
  assert.equal(fixture.calls.length, 4);
});

test('a phase pauses without a dispatch intent and resumes with its pinned model and effort', async (t) => {
  for (const effort of [undefined, 'high']) await t.test(effort ?? 'model', async (t) => {
    const fixture = routingGit(scope, '{"version":1,"phases":{}}');
    const h = await harness(t, { profileReaders: { readGit: fixture.readGit }, respond({ attempt, result }) {
      if (attempt.phase === 'plan') h.setUnavailable('gpt-6.2-sol', effort);
      return result;
    } });
    await h.invoke({ action: 'start', scope });
    assert.equal((await h.settle()).status, 'paused');
    assert.equal((await h.invoke({ action: 'resume', ...select })).nativeStatus, 'paused');
    assert(h.logs.some((line) => /pinned model\/effort/.test(line)));
    assert.deepEqual(h.calls.map(({ attempt }) => attempt.phase), ['triage', 'plan']);
    assert.equal(h.read('native-run:implement:intent'), undefined);
    assert.equal(h.read('native-run:implement:reconcile'), undefined);
    h.setUnavailable('gpt-6.2-astra');
    const done = await h.invoke({ action: 'resume', ...select });
    assert.equal(done.result.status, 'verified-draft');
    assert.deepEqual(h.calls.map(({ attempt }) => attempt.phase), ['triage', 'plan', 'implement', 'review', 'proof', 'assess']);
    const { attempt, mode } = h.calls[2];
    assert.equal(mode, 'execute');
    assert.equal(attempt.selection.model, 'gpt-6.2-sol');
    assert.equal(attempt.selection.reasoningEffort, 'high');
    assert.equal(h.starts, 1);
    assert.equal(fixture.calls.length, 4);
  });
});

test('a review panel resumes unfinished lenses without replaying verified lens receipts', async (t) => {
  const fixture = routingGit(scope, '{"version":1,"phases":{}}');
  const h = await harness(t, { panel: true, profileReaders: { readGit: fixture.readGit }, lensResponse(subject, result) {
    if (subject.lens.id !== 'security') h.setUnavailable('gpt-6.1-terra', 'high');
    return result;
  } });
  await h.invoke({ action: 'start', scope });
  assert.equal((await h.settle()).status, 'paused');
  assert.deepEqual(h.lenses.map(({ subject }) => subject.lens.id), ['architecture']);
  const architecture = h.read('native-run:review:lens:architecture:result');
  assert.equal(architecture.lens, 'architecture');
  assert.equal(h.read('native-run:review:lens:engineering:intent'), undefined);
  assert.equal(h.read('native-run:review:result'), undefined);
  assert(!h.calls.some(({ attempt }) => attempt.phase === 'publish-review'));
  h.setUnavailable(undefined);
  assert.equal((await h.invoke({ action: 'resume', ...select })).nativeStatus, 'paused');
  assert.deepEqual(h.lenses.map(({ subject }) => subject.lens.id), ['architecture', 'engineering']);
  assert.equal(h.read('native-run:review:lens:security:intent'), undefined);
  assert.equal(h.read('native-run:review:reconcile'), undefined);
  assert.equal(h.read('native-run:review:result'), undefined);
  h.setUnavailable(undefined);
  assert.equal((await h.invoke({ action: 'resume', ...select })).result.status, 'verified-draft');
  assert.deepEqual(h.lenses.map(({ subject }) => subject.lens.id), ['architecture', 'engineering', 'security']);
  assert(h.lenses.every(({ label }) => label.endsWith(':execute')));
  assert.deepEqual(h.read('native-run:review:lens:architecture:result'), architecture);
  assert.equal(h.calls.filter(({ attempt }) => attempt.phase === 'publish-review').length, 1);
  assert.equal(fixture.calls.length, 4);
});

test('a batch with an unavailable phase pauses without redoing completed items', async (t) => {
  const second = { ...scope, issue: 8, branch: 'feat/8-example', worktree: 'E:\\project\\8-example' };
  const h = await harness(t, { respond({ attempt, result }) {
    if (attempt.phase === 'assess' && attempt.scope.issue === scope.issue) h.setUnavailable('gpt-6.2-astra');
    return result;
  } });
  await h.invoke({ action: 'start', scopes: [scope, second] });
  assert.equal((await h.settle()).status, 'paused');
  assert(h.calls.every(({ attempt }) => attempt.scope.issue === scope.issue));
  h.setUnavailable(undefined);
  assert.equal((await h.invoke({ action: 'resume', ...select })).result.status, 'verified-drafts');
  for (const issue of [scope.issue, second.issue]) {
    assert.deepEqual(h.calls.filter(({ attempt }) => attempt.scope.issue === issue).map(({ attempt }) => attempt.phase),
      ['triage', 'plan', 'implement', 'review', 'proof', 'assess']);
  }
});

test('an unavailable recovery worker does not consume reconciliation of an uncertain dispatch', async (t) => {
  const h = await harness(t, { loop: true, respond({ attempt, mode, result }) {
    if (attempt.phase !== 'implement' || mode !== 'execute') return result;
    h.setUnavailable(attempt.selection.model, attempt.selection.reasoningEffort);
    return { attemptId: attempt.attemptId, binding: attempt.binding, status: 'unknown', reason: 'Lost draft result' };
  } });
  await h.invoke({ action: 'start', scope });
  assert.equal((await h.settle()).status, 'paused');
  assert(h.read('native-run:implement:intent'));
  assert.equal(h.read('native-run:implement:reconcile'), undefined);
  assert.deepEqual(h.calls.filter(({ attempt }) => attempt.phase === 'implement').map(({ mode }) => mode), ['execute']);
  h.setUnavailable(undefined);
  assert.equal((await h.invoke({ action: 'resume', ...select })).result.status, 'verified-draft');
  assert.deepEqual(h.calls.filter(({ attempt }) => attempt.phase === 'implement').map(({ mode }) => mode),
    ['execute', 'reconcile']);
});

test('pre-rename public and Enterprise runs resume the original candidate with their pinned owners', async (t) => {
  for (const [item, lookup] of [[scope, { ...select, host: 'github.com' }], [enterpriseScope, enterpriseSelect]]) {
    const h = await harness(t, { respond({ attempt, mode, result }) {
      if (attempt.phase === 'proof' && mode === 'execute') return undefined;
      return result;
    } });
    await h.recordPinnedKickoff(item, preRenameOwners);
    assert.equal((await h.settle()).status, 'paused');
    h.connect();
    const status = await h.invoke({ action: 'status', ...lookup });
    assert.equal(status.runId, 'native-run');
    assert.equal(status.nativeStatus, 'paused');
    const resumed = await h.invoke({ action: 'resume', ...lookup });
    assert.equal(resumed.runId, status.runId);
    assert.equal(resumed.result.status, 'verified-draft');
    assert.equal(h.starts, 1);
    assert.deepEqual(h.calls.map(({ attempt, mode }) => [attempt.phase, mode]),
      [['triage', 'execute'], ['plan', 'execute'], ['implement', 'execute'], ['review', 'execute'],
        ['proof', 'execute'], ['proof', 'reconcile'], ['assess', 'execute']]);
    const { prompt } = h.calls.at(-2);
    assert.match(prompt, /Discover the packaged `workloom_factory_draft_runner` tool and call `start`:/);
    assert.match(prompt, /<!-- workloom:github-target:v1 -->/);
    assert(prompt.includes(`Bound GitHub host: ${lookup.host}.`));
  }
});

test('a pre-host kickoff resumes against its exact pinned owners, without loosening the digest', async (t) => {
  const h = await harness(t, { respond({ attempt, mode, result }) {
    if (attempt.phase === 'triage' && mode === 'execute') return undefined;
    return result;
  } });
  await h.recordPinnedKickoff(scope, preHostOwners);
  assert.equal((await h.settle()).status, 'paused');
  h.connect();
  assert.equal((await h.invoke({ action: 'resume', host: 'github.com', ...select })).result.status, 'verified-draft');
  assert(!h.calls[0].prompt.includes('<!-- workloom:github-target:v1 -->'));
  const enterprise = await harness(t);
  await enterprise.recordPinnedKickoff(enterpriseScope, preHostOwners);
  assert.equal((await enterprise.settle()).status, 'halted');
  assert.deepEqual(enterprise.calls, []);
  const prior = { triage: 'original\n' };
  assert.throws(() => pinnedOwnerInstructions({
    triage: 'tampered\n\n<!-- workloom:github-target:v1 -->\nnew instructions',
  }, digest(prior), true), /Pinned owning skills changed/);
  assert.throws(() => pinnedOwnerInstructions({
    triage: 'original\n\n<!-- workloom:github-target:v1 -->\n<!-- workloom:github-target:v1 -->',
  }, digest(prior), true), /Ambiguous/);
});

test('#277 native source guidance preserves exact legacy owner bytes and rejects ambiguous overlays', () => {
  const marker = '\n<!-- workloom:controller-validation:v1 -->\n';
  for (const newline of ['\n', '\r\n']) {
    const original = `Original owner.${newline}`;
    assert.equal(legacySourceOwner(`${original}${marker.replaceAll('\n', newline)}Native v2 only.`), original);
    assert.equal(legacySourceOwner(original), original);
  }
  assert.throws(() => legacySourceOwner(`Original${marker}Native${marker}Repeated`), /Ambiguous native/);
  assert.throws(() => pinnedOwnerInstructions({ implement: legacySourceOwner(`Changed${marker}Native`) },
    digest({ implement: 'Original' }), false), /Pinned owning skills changed/);
});

test('the rename projection holds on unrelated owner drift and repeated discovery text', () => {
  const old = 'Discover the packaged `workloom_factory_draft_runner` tool and call `start`:';
  const current = 'Use the tool named in the [Factory skill](../SKILL.md) and call `start`:';
  for (const legacyPublic of [false, true]) {
    const prior = { 'draft-runner': old, triage: 'original' };
    assert.throws(() => pinnedOwnerInstructions(
      { 'draft-runner': current, triage: 'tampered' }, digest(prior), legacyPublic), /Pinned owning skills changed/);
    assert.throws(() => pinnedOwnerInstructions(
      { 'draft-runner': `${current}\n${current}` }, digest({ 'draft-runner': `${old}\n${current}` }), legacyPublic),
      /Ambiguous runner tool discovery/);
  }
});

test('prior authoring handoffs match the exact owner pin while resumed prompts keep the canonical route', () => {
  const prior = { triage: 'Use [new-issue](../new-issue/SKILL.md) only for one authorized issue.',
    'plan-issue': 'Recover the existing issue through new-issue.' };
  const live = { triage: 'Use [`/workloom:issue`](../issue/SKILL.md) only for one authorized issue.',
    'plan-issue': 'Recover the existing issue through `/workloom:issue`.' };
  assert.deepEqual(pinnedOwnerInstructions(live, digest(prior), false), live);
  assert.throws(() => pinnedOwnerInstructions({ ...live, triage: live.triage.replace('one authorized', 'every') },
    digest(prior), false), /Pinned owning skills changed/);
  assert.throws(() => pinnedOwnerInstructions({ review: live.triage }, digest({ review: prior.triage }), false),
    /Pinned owning skills changed/);
});

test('pinned owners accept only the exact communication addition without changing historical prompts', () => {
  const packaged = readFileSync(new URL('../skills/triage/SKILL.md', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
  const addition = packaged.slice(packaged.indexOf('\n## Shared communication\n'));
  for (const newline of ['\n', '\r\n']) {
    const prior = { triage: `Original owner.${newline}` };
    const footer = addition.replaceAll('\n', newline);
    const live = { triage: prior.triage + footer };
    assert.deepEqual(pinnedOwnerInstructions(live, digest(live), false), live);
    assert.deepEqual(pinnedOwnerInstructions(live, digest(prior), false), prior);

    const withHostGuide = `${prior.triage}${newline}<!-- workloom:github-target:v1 -->${newline}Host guide.${newline}`;
    const clean = { triage: withHostGuide + footer };
    assert.deepEqual(pinnedOwnerInstructions(clean, digest(prior), true), prior);
    for (const altered of [footer.replace('does', 'may'), footer + footer, footer + 'Extra instructions']) {
      assert.throws(() => pinnedOwnerInstructions({ triage: withHostGuide + altered }, digest(prior), true),
        /shared communication guidance/);
    }
    assert.throws(() => pinnedOwnerInstructions({ triage: live.triage.replace('Original', 'Changed') },
      digest(prior), true), /Pinned owning skills changed/);
  }
});

test('pinned owners preserve review output and optional communication independently', () => {
  const addition = '\n## Shared communication\n\nWhen relevant and authorized, use [workloom:communicate](../communicate/SKILL.md)\nwithin this skill\'s existing authority and tool access. Loading this skill does\nnot trigger storage calls.\n';
  for (const newline of ['\n', '\r\n']) {
    const original = `Original owner.${newline}`;
    const footer = addition.replaceAll('\n', newline);
    for (const owner of ['review', 'post']) {
      const guide = `<!-- workloom:review-output:v1 -->${newline}Review output.${newline}`;
      const prior = { [owner]: original };
      const withGuide = { [owner]: original + guide };
      const withFooter = { [owner]: original + footer };
      const live = { [owner]: original + guide + footer };
      assert.deepEqual(pinnedOwnerInstructions(live, digest(live), false), live);
      assert.deepEqual(pinnedOwnerInstructions(live, digest(withGuide), false), withGuide);
      assert.deepEqual(pinnedOwnerInstructions(live, digest(prior), false), prior);
      assert.deepEqual(pinnedOwnerInstructions(withFooter, digest(prior), false), prior);
      assert.deepEqual(pinnedOwnerInstructions(withGuide, digest(prior), false), prior);
      assert.throws(() => pinnedOwnerInstructions({ [owner]: `${original}${guide}${footer.replace('does', 'may')}` },
        digest(prior), false), /shared communication guidance/);
      assert.throws(() => pinnedOwnerInstructions({ [owner]: `${original}${guide}${guide}${footer}` },
        digest(prior), false), /Ambiguous Review output guidance/);
      assert.throws(() => pinnedOwnerInstructions({ [owner]: `${original.replace('Original', 'Changed')}${guide}${footer}` },
        digest(prior), false), /Pinned owning skills changed/);
    }
  }
});

test('pinned owners preserve review output after the standalone refresh without accepting foreign bytes', () => {
  const load = (path) => readFileSync(new URL('../skills/' + path, import.meta.url), 'utf8');
  const review = load('review/exact-factory-owner.md');
  const standalonePost = load('post/SKILL.md');
  const post = factoryPostOwner(standalonePost);
  assert.equal(createHash('sha256').update(post.replaceAll('\r\n', '\n')).digest('hex'),
    '57b75a840b5d76232b292e9eff6a4360dbadb487d27c11872eeca91e1902ab82');
  const overlay = standalonePost.slice(post.length);
  assert.match(overlay, /Publish a completed standalone review/);
  assert.throws(() => factoryPostOwner(standalonePost + overlay), /Ambiguous standalone Post body guidance/);
  const snapshot = load('review/exact-factory-owner.md').replaceAll('\r\n', '\n');
  // The actual predecessor blob, not a fingerprint regenerated from the refresh.
  assert.equal(createHash('sha256').update(snapshot).digest('hex'),
    'ec773306ec68e46d3f1452d8efdb06bfd97f457dfb522b18e54b0764222e7c81');
  const live = { review, post, triage: 'unrelated owner' };
  assert.deepEqual(pinnedOwnerInstructions(live, digest(live), false), live);
  const guide = '\n## Shared communication\n';
  const priorPost = post.replace(/ Preserve material corroboration or disagreement\r?\nwithout duplicating a finding or identifying individual models\.\r?\nFor an authorized/, ' For an authorized');
  assert.notEqual(priorPost, post);
  for (const newline of ['\n', '\r\n']) {
    const historical = { ...live, review: snapshot.replaceAll('\n', newline), post: priorPost };
    assert.deepEqual(pinnedOwnerInstructions(live, digest(historical), false), historical);
    const withoutFooter = {
      ...historical, review: historical.review.split(guide.replaceAll('\n', newline))[0],
      post: historical.post.split(/\r?\n## Shared communication\r?\n/)[0],
    };
    assert.deepEqual(pinnedOwnerInstructions(live, digest(withoutFooter), false), withoutFooter);
    for (const changed of [
      { ...live, review: review.replace('actual', 'claimed') },
      { ...live, post: post.replace('retain', 'fabricate').replace('verified body', 'other body') },
      { ...live, triage: 'unrelated foreign owner' },
    ]) assert.throws(() => pinnedOwnerInstructions(changed, digest(historical), false), /Pinned owning skills changed/);
  }
});

test('an explicit-public batch reuses the historical public reservation and derived run ID', async (t) => {
  const h = await harness(t);
  const scopes = [scope, { ...scope, issue: 8, branch: 'feat/8-example', worktree: 'E:\\project\\8-example' }];
  await h.invoke({ action: 'start', scopes });
  assert.equal((await h.settle()).result.status, 'verified-drafts');
  const repeat = await h.invoke({ action: 'start', scopes: scopes.map((item) => ({ ...item, host: 'github.com' })) });
  assert.equal(repeat.runId, 'native-run');
  assert.equal(h.starts, 1);
});

const panelFinding = {
  invariant: 'Only the current owner can activate a candidate', trigger: 'An old receipt is presented',
  impact: 'Evidence would bind to the wrong candidate', correction: 'Compare receipt identity before dispatch',
  evidence: 'Exact journal replay fixture',
};

function falseStart({ attemptId, binding }) {
  return { attemptId, binding, status: 'blocked', reason: workerStartFailure, disposition: 'start-unusable' };
}

function nativeToolEvents(final, name, args, readOnly) {
  const { agentId } = final;
  const toolCallId = `call-${agentId}`;
  return [
    { agentId, id: `request-${agentId}`, type: 'assistant.message',
      data: { content: '', toolRequests: [{ type: 'function', name, arguments: args, toolCallId }] } },
    { agentId, id: `start-${agentId}`, type: 'tool.execution_start',
      data: { toolName: name, arguments: args, toolCallId, readOnly } },
    { agentId, id: `complete-${agentId}`, type: 'tool.execution_complete', data: { toolCallId, success: true } },
    final,
  ];
}

test('worker correction preserves the panel and posts exactly once on initial and corrected heads', async (t) => {
  for (const corrected of [false, true]) {
    const phase = corrected ? 'publish-re-review' : 'publish-review';
    const writes = [];
    const h = await harness(t, { panel: true, loop: true, phaseStart: true, workerRecovery: true, eventPageSize: 2,
      lensResponse(subject, result) {
        return corrected && subject.candidate.head === target.head && subject.lens.id === 'architecture'
          ? { ...result, finding: panelFinding } : result;
      },
      recoveryEvents(final, { attempt, mode }) {
        return attempt.phase === phase && mode === 'execute'
          ? nativeToolEvents(final, 'powershell', { command: `gh api --hostname github.com repos/${scope.repository}/pulls/12` }, true)
          : [final];
      },
      respond({ attempt, mode, result, publications, prompt }) {
        if (!['publish-review', 'publish-re-review'].includes(attempt.phase)) return result;
        assert(!Object.hasOwn(attempt.inputs, 'draft-plan'));
        if (attempt.phase === phase && mode === 'execute') return falseStart(result);
        const { baseSha, pr, head, publication } = result.receipt;
        if (mode === 'verify-no-effect') {
          assert.match(prompt, /Never post/);
          assert(!publications.has(head));
          return { ...result, receipt: { baseSha, pr, head, actor: scope.actor,
            bodySha256: publication.bodySha256, noPublication: true } };
        }
        assert(!publications.has(head));
        writes.push(head);
        publications.set(head, publication);
        return result;
      },
    });
    await h.invoke({ action: 'start', scope });
    assert.equal((await h.settle()).result?.status, 'verified-draft');
    assert.deepEqual(writes, corrected ? [target.head, 'e'.repeat(40)] : [target.head]);
    assert.deepEqual(h.calls.filter(({ attempt }) => attempt.phase === phase).map(({ mode }) => mode),
      ['execute', 'verify-no-effect', 'redispatch']);
    assert.equal(h.lenses.length, corrected ? 6 : 3);
    for (const upstream of ['triage', 'plan', 'implement', 'proof'])
      assert.equal(h.calls.filter(({ attempt }) => attempt.phase === upstream).length, 1);
    assert.match(h.logs.join('\n'), /Worker rejected a controller-verified start.*allow one corrected publication/);
    assert.equal((await h.invoke({ action: 'status', ...select })).result.status, 'verified-draft');
  }
});

test('a possible review write is reconciled only, and absence or incomplete activity never releases a writer', async (t) => {
  for (const scenario of ['posted', 'opaque', 'incomplete', 'denied', 'drift']) {
    const writes = [];
    const h = await harness(t, { panel: true, loop: true, phaseStart: true, workerRecovery: true, movement: true,
      recoveryEvents(final, { attempt, mode }) {
        if (attempt.phase !== 'publish-review' || mode !== 'execute') return [final];
        if (scenario === 'opaque' || scenario === 'posted')
          return nativeToolEvents(final, 'powershell', { command: 'opaque shell activity' }, true);
        if (scenario === 'incomplete') return [{ ...final, checkpoint: true }];
        return [final];
      },
      respond({ attempt, mode, result, publications }) {
        if (attempt.phase !== 'publish-review') return result;
        const { publication, head } = result.receipt;
        if (mode === 'redispatch' || mode === 'verify-no-effect') assert.fail('An uncertain writer must never be retried');
        if (scenario === 'posted' && mode === 'execute') {
          writes.push(head);
          publications.set(head, publication);
        }
        if (mode === 'reconcile') return publications.has(head) ? result : {
          attemptId: result.attemptId, binding: result.binding, status: 'unknown', reason: 'No verified publication',
        };
        if (scenario === 'denied' || scenario === 'drift') return { ...falseStart(result),
          disposition: scenario === 'denied' ? 'access-unavailable' : 'candidate-changed', reason: 'Private diagnostic' };
        return falseStart(result);
      },
    });
    await h.invoke({ action: 'start', scope });
    const settled = await h.settle();
    assert.equal(settled.result?.status ?? settled.status,
      scenario === 'posted' ? 'verified-draft' : 'blocked', scenario);
    assert.equal(h.calls.some(({ attempt, mode }) => attempt.phase === 'publish-review' && mode === 'reconcile'),
      !['denied', 'drift'].includes(scenario), scenario);
    assert.deepEqual(writes, scenario === 'posted' ? [target.head] : []);
    assert.equal(h.lenses.length, 3);
    assert.doesNotMatch(h.logs.join('\n'), /Private diagnostic|opaque shell activity/);
  }
});

test('settled read-only defects reuse exact native evidence or retry one check and stop', async (t) => {
  for (const scenario of ['native-result', 'reread', 'repeated']) {
    const h = await harness(t, { panel: true, loop: true, phaseStart: true, workerRecovery: true,
      recoveryEvents(final, { attempt, mode, result }) {
        return scenario === 'native-result' && attempt.phase === 'assess' && mode === 'execute'
          ? [{ ...final, data: { content: `\`\`\`json\n${JSON.stringify(result)}\n\`\`\`` } }] : [final];
      },
      respond({ attempt, mode, result, prompt }) {
        if (attempt.phase !== 'assess') return result;
        if (mode === 'reread') assert.match(prompt, /Worker correction \(invalid-receipt\)/);
        return mode === 'execute' || scenario === 'repeated' ? { ...result, receipt: { baseSha: scope.baseSha } } : result;
      },
    });
    await h.invoke({ action: 'start', scope });
    assert.equal((await h.settle()).result?.status, scenario === 'repeated' ? 'blocked' : 'verified-draft');
    assert.deepEqual(h.calls.filter(({ attempt }) => attempt.phase === 'assess').map(({ mode }) => mode),
      scenario === 'native-result' ? ['execute'] : ['execute', 'reread']);
  }
});

test('worker recovery preserves a corrected review on lost acknowledgement or restart without another POST', async (t) => {
  for (const interruption of ['lost-reply', 'reserved-write', 'recorded-effect']) {
    let paused = false;
    const written = new Map();
    const h = await harness(t, { panel: true, loop: true, phaseStart: true, workerRecovery: true,
      afterClaim(key) {
        const suffix = interruption === 'reserved-write' ? 'redispatch' : 'result';
        if (interruption !== 'lost-reply' && !paused && key === `native-run:publish-review:worker-recovery:${suffix}`) {
          paused = true;
          throw Object.assign(new Error('Interrupted with a retained correction reservation'), { code: 'paused' });
        }
      },
      respond({ attempt, mode, result, prompt }) {
        if (attempt.phase !== 'publish-review') return result;
        if (mode === 'execute') return falseStart(result);
        const { baseSha, pr, head, publication } = result.receipt;
        if (mode === 'verify-no-effect') return { ...result, receipt: {
          baseSha, pr, head, actor: scope.actor, bodySha256: publication.bodySha256, noPublication: true,
        } };
        if (mode === 'redispatch') {
          assert(!written.has(head));
          written.set(head, publication);
          return interruption === 'lost-reply' ? undefined : result;
        }
        assert.match(prompt, /[Nn]ever post|do not rerun, write, post/);
        return written.has(head) ? result : {
          attemptId: attempt.attemptId, binding: attempt.binding, status: 'unknown', reason: 'No verified effect',
        };
      },
    });
    await h.invoke({ action: 'start', scope });
    const initial = await h.settle();
    if (interruption !== 'lost-reply') {
      assert.equal(initial.status, 'paused');
      h.connect();
      assert.equal((await h.invoke({ action: 'resume', ...select })).result.status,
        interruption === 'recorded-effect' ? 'verified-draft' : 'blocked');
    } else {
      assert.equal(initial.result.status, 'verified-draft');
      assert.match(h.logs.join('\n'), /observe the existing publication without another write/);
    }
    const actions = h.calls.filter(({ attempt }) => attempt.phase === 'publish-review').map(({ mode }) => mode);
    assert.deepEqual(actions, ['execute', 'verify-no-effect', ...(interruption === 'reserved-write' ? ['reconcile'] :
      interruption === 'lost-reply' ? ['redispatch', 'observe-effect'] : ['redispatch'])]);
    assert.equal(written.size, interruption === 'reserved-write' ? 0 : 1);
    assert.equal(h.keys('native-run:worker-recovery-budget:').length, 1);
  }
});

test('worker reply corrections stop at their run allowance without restarting prior checks', async (t) => {
  const malformed = ['triage', 'draft-plan', 'assess'];
  const h = await harness(t, { panel: true, loop: true, phaseStart: true, workerRecovery: true,
    respond({ attempt, mode, result }) {
      if (malformed.includes(attempt.phase) && mode === 'execute') {
        const { receipt, ...rest } = result;
        return rest;
      }
      return result;
    },
  });
  await h.invoke({ action: 'start', scope });
  const settled = await h.settle();
  assert.equal(settled.result.phase, 'assess');
  assert.equal(settled.result.status, 'blocked');
  assert.match(settled.result.reason, /correction budget is exhausted/);
  assert.deepEqual(h.calls.filter(({ mode }) => mode === 'reread').map(({ attempt }) => attempt.phase), ['triage', 'draft-plan']);
  assert.equal(h.keys('native-run:worker-recovery-budget:').length, 2);
});

test('competing recovery activation cannot dispatch a second writer or a check beside an active writer', { timeout: 10_000 }, async (t) => {
  let entered, release;
  const started = new Promise((resolve) => { entered = resolve; });
  const complete = new Promise((resolve) => { release = resolve; });
  t.after(release);
  const writes = [];
  const h = await harness(t, { panel: true, loop: true, phaseStart: true, workerRecovery: true,
    async respond({ attempt, mode, result }) {
      if (attempt.phase !== 'publish-review') return result;
      if (mode === 'execute') return falseStart(result);
      const { baseSha, pr, head, publication } = result.receipt;
      if (mode === 'verify-no-effect') return { ...result, receipt: {
        baseSha, pr, head, actor: scope.actor, bodySha256: publication.bodySha256, noPublication: true,
      } };
      assert.equal(mode, 'redispatch');
      writes.push(head);
      entered();
      await complete;
      return result;
    },
  });
  await h.invoke({ action: 'start', scope });
  const owner = h.settle();
  await started;
  const competitor = await h.settle();
  release();
  await owner;
  assert.equal(competitor.result.status, 'blocked');
  assert.deepEqual(writes, [target.head]);
  assert.equal(h.keys('native-run:worker-recovery-budget:').length, 1);
  assert.deepEqual(h.calls.filter(({ attempt }) => attempt.phase === 'publish-review').map(({ mode }) => mode),
    ['execute', 'verify-no-effect', 'redispatch']);
});

test('a possible Ship submission is never redispatched under worker correction', async (t) => {
  const h = await harness(t, { panel: true, loop: true, phaseStart: true, workerRecovery: true,
    respond({ attempt, mode, result }) {
      if (attempt.phase !== 'ship') return result;
      assert(mode === 'execute' || mode === 'reconcile');
      return { attemptId: attempt.attemptId, binding: attempt.binding, status: 'unknown', reason: 'Submission could have happened' };
    },
  });
  await h.invoke({ action: 'start', scope: mergeScope });
  assert.equal((await h.settle()).status, 'paused');
  h.connect();
  assert.equal((await h.invoke({ action: 'resume', ...select })).result.status, 'blocked');
  assert.deepEqual(h.calls.filter(({ attempt }) => attempt.phase === 'ship').map(({ mode }) => mode), ['execute', 'reconcile']);
  assert.equal(h.keys('native-run:worker-recovery-budget:').length, 0);
});

test('Factory runs three separate required lenses and publishes one exact COMMENT before proof', async (t) => {
  const h = await harness(t, { panel: true, respond({ attempt, mode, result }) {
    if (attempt.phase === 'publish-review' && mode === 'execute') return undefined;
    return result;
  } });
  await h.invoke({ action: 'start', scope });
  assert.equal((await h.settle()).status, 'paused');
  assert.deepEqual(h.lenses.map(({ subject }) => subject.lens.id), ['architecture', 'engineering', 'security']);
  assert(h.lenses.every(({ subject }) => subject.lens.required && subject.candidate.head === target.head));
  assert.match(h.lenses[0].subject.lens.scope, /simplest viable alternative.*concurrency.*rollback/);
  assert.match(h.lenses[2].subject.lens.scope, /defensively/);
  assert.equal(new Set(h.lenses.map(({ subject }) => subject.binding)).size, 3);
  h.connect();
  const status = await h.invoke({ action: 'resume', ...select });
  assert.equal(status.result.status, 'verified-draft');
  assert.equal(h.lenses.length, 3);
  assert.deepEqual(h.calls.filter(({ attempt }) => attempt.phase === 'publish-review').map(({ mode }) => mode),
    ['execute', 'reconcile']);
  const proof = h.calls.find(({ attempt }) => attempt.phase === 'proof').attempt.inputs['publish-review'];
  assert.equal(proof.publication.state, 'COMMENTED');
  assert.equal(proof.publication.candidate.head, target.head);
});

test('only required panel findings trigger correction and all lenses review its validated head', async (t) => {
  for (const [actionable, loop] of [[false, false], [true, false], [true, true]]) {
    const h = await harness(t, { panel: true, loop, respond({ attempt, result }) {
      if (attempt.phase !== 'triage') return result;
      const text = '```workloom-review-panel\n[{"id":"security","required":false}]\n```\n';
      return { ...result, receipt: { ...result.receipt, panelPolicy: reviewPanelPolicy(scope.baseSha, Buffer.from(text)) } };
    }, lensResponse(subject, result) {
      return subject.candidate.head === target.head && (subject.lens.id === 'security' ||
        actionable && subject.lens.id === 'engineering') ? { ...result, finding: panelFinding } : result;
    } });
    await h.invoke({ action: 'start', scope });
    const { result } = await h.settle();
    assert.equal(result.status, 'verified-draft');
    const publications = h.calls.filter(({ attempt }) => attempt.phase.startsWith('publish-'));
    assert.equal(publications.length, actionable ? 2 : 1);
    const body = publications[0].attempt.inputs.review.panel.body;
    assert.match(body, actionable ? /Actionable.*engineering, security/ : /Advisory.*security/);
    assert.equal(h.calls.filter(({ attempt }) => attempt.phase === 'correct').length, actionable ? 1 : 0);
    assert.equal(h.lenses.filter(({ subject }) => subject.candidate.head === 'e'.repeat(40)).length, actionable ? 3 : 0);
    if (actionable) {
      assert(!result.report.includes(panelFinding.trigger));
      assert(!h.logs.some((line) => line.includes(panelFinding.trigger)));
      assert.match(result.report, /\[Panel review\]\(https:\/\/github\.com\/test-owner\/project\/pull\/12#pullrequestreview-\d+\)/);
      assert.match(result.report, /Review \| Passed \| Review found a defect on bbbbbbb/);
      assert.match(result.report, /Review \(architecture lens\) \| — \| Worker usage only/);
      assert.match(result.report, /Review \(security lens\) \| — \| Worker usage only; see the panel outcome above\. \| 500ms \| 0\.2/);
      assert.match(result.report, /Updated the same draft \(bbbbbbb → eeeeeee\)/);
      assert.match(result.report, /Verified published delivery proof for the exact candidate on eeeeeee/);
      const proof = h.calls.find(({ attempt }) => attempt.phase === 'proof').attempt;
      assert.equal(proof.inputs['publish-re-review'].publication.candidate.head, 'e'.repeat(40));
      if (loop) {
        assert.match(result.report, /Repair followed a review finding/);
        assert.equal(proof.inputs['publish-review'], undefined);
        assert.equal(h.calls.find(({ attempt }) => attempt.phase === 'correct').attempt.inputs.correction.from, 'review');
        await h.invoke(promoteDraft);
        assert.equal((await h.settle()).result.status, 'verified-merge');
      }
    }
  }
});

test('required lens skew or foreign publication cannot release proof', async (t) => {
  for (const source of ['lens', 'publication']) {
    const h = await harness(t, { panel: true, lensResponse(subject, result) {
      return source === 'lens' && subject.lens.id === 'security' ? { ...result, version: 0 } : result;
    }, respond({ attempt, result }) {
      return source === 'publication' && attempt.phase === 'publish-review'
        ? { ...result, receipt: { ...result.receipt, publication: { ...result.receipt.publication, state: 'APPROVED' } } }
        : result;
    } });
    await h.invoke({ action: 'start', scope });
    const { result } = await h.settle();
    assert.equal(result.status, 'blocked');
    assert.equal(result.phase, source === 'lens' ? 'review' : 'publish-review');
    assert(!h.calls.some(({ attempt }) => attempt.phase === 'proof'));
  }
});

test('the promotion action reserves one merge successor without replaying a settled draft', async (t) => {
  const h = await harness(t, { risky: true, phaseStart: true });
  await h.invoke({ action: 'start', scope });
  const original = (await h.settle()).result;
  assert.equal(original.status, 'verified-draft');
  const historic = ['plan', 'critique', 'implement', 'proof', 'assess'].map((phase) => h.read(`native-run:${phase}:result`));
  const concurrent = await Promise.all([h.invoke(promoteDraft), h.invoke({
    action: 'promote', scope: { ...promoteDraft.scope, authorityRef: 'second-merge-request' },
  })]);
  const admitted = concurrent.find(({ nativeStatus }) => nativeStatus === 'running');
  assert.equal(admitted.promotedFrom, 'native-run');
  assert.equal(admitted.current.phase, 'Revalidate verified draft');
  assert.equal(admitted.mergeState, 'not-submitted');
  assert.equal(concurrent.filter(({ status }) => status === 'blocked').length, 1);
  const { result } = await h.settle();
  assert.equal(result.status, 'verified-merge');
  for (const key of ['repository', 'issue', 'url', 'head', 'base', 'plan', 'proof']) assert.equal(result[key], original[key]);
  assert.deepEqual(phasesAfterDraft(h).map(({ attempt }) => attempt.phase), ['merge-check', 'ship', 'verify-merge']);
  assert(phasesAfterDraft(h).every(({ packet }) => packet));
  assert(h.promotions[0].data.recovery.fingerprint);
  assert.deepEqual(h.promotions.map(({ data }) => [data.promotion.planAttemptId, data.promotion.proofAttemptId]),
    [['native-run:plan', 'native-run:proof']]);
  assert.match(h.promotions[0].prompt, /original Prove record.*published body SHA-256/);
  assert.match(h.promotions[0].prompt, /strictly read-only/);
  assert.deepEqual(['plan', 'critique', 'implement', 'proof', 'assess'].map((phase) => h.read(`native-run:${phase}:result`)), historic);
  assert.equal(h.read(`kickoff:${scope.repository}#${scope.issue}`).binding.scope.endpoint, 'draft');
  h.connect();
  const status = await h.invoke({ action: 'status', ...select });
  assert.equal(status.mergeState, 'verified-merged');
  assert.match(status.report, /Merge and original issue closure verified/);
  assert.equal((await h.invoke(promoteDraft)).status, 'blocked');
  assert.equal(h.starts, 2);
});

test('promotion pauses before revalidation and resumes with the same pinned planning selection', async (t) => {
  for (const missing of ['model', 'effort']) await t.test(missing, async (t) => {
    const pinned = { model: 'gpt-6.2-astra', reasoningEffort: 'high' };
    const routing = (planning) => routingGit(scope, JSON.stringify({ version: 1, phases: { planning } }));
    const initial = routing(pinned);
    const changed = routing({ model: 'gpt-6.2-sol', reasoningEffort: 'low' });
    let source = initial;
    const h = await harness(t, { profileReaders: { readGit: (args) => source.readGit(args) } });
    await h.invoke({ action: 'start', scope });
    const draft = await h.settle();
    assert.equal(draft.result.status, 'verified-draft');
    const admitted = await h.invoke(promoteDraft);
    const readCount = initial.calls.length;
    source = changed;
    h.setUnavailable(pinned.model, missing === 'effort' ? pinned.reasoningEffort : undefined);
    const recovery = `${admitted.runId}:promotion-recovery-v1`;
    assert.equal((await h.settle()).status, 'paused');
    assert.equal((await h.invoke({ action: 'resume', ...select })).nativeStatus, 'paused');
    assert.equal(h.read(recovery), undefined);
    assert.equal(h.promotions.length, 0);
    assert.deepEqual(phasesAfterDraft(h), []);
    assert.equal((await h.invoke(promoteDraft)).status, 'blocked');

    h.setUnavailable(undefined);
    const resumed = await h.invoke({ action: 'resume', ...select });
    assert.equal(resumed.runId, admitted.runId);
    assert.equal(resumed.result.status, 'verified-merge');
    assert.equal(h.starts, 2);
    assert.equal(h.promotions.length, 1);
    const { data } = h.promotions[0];
    assert.equal(data.recovery.key, recovery);
    assert.equal(data.promotion.candidate.head, draft.result.head);
    assert.deepEqual({ model: data.selection.model, reasoningEffort: data.selection.reasoningEffort }, pinned);
    assert.equal(h.read(recovery), data.binding);
    assert.equal(initial.calls.length, readCount);
    assert.equal(changed.calls.length, 0);
  });
});

test('an existing unsettled promotion revalidation is not replayed', async (t) => {
  const recovery = 'native-run-2:promotion-recovery-v1';
  const h = await harness(t, { afterClaim(key) {
    if (key === recovery) throw new Error('Interrupted after reservation');
  } });
  await h.invoke({ action: 'start', scope });
  assert.equal((await h.settle()).result.status, 'verified-draft');
  await h.invoke(promoteDraft);
  assert.equal((await h.settle()).status, 'halted');
  assert(h.read(recovery));
  h.setUnavailable('gpt-6.2-astra');
  const resumed = await h.invoke({ action: 'resume', ...select });
  assert.equal(resumed.result.status, 'blocked');
  assert.match(resumed.result.reason, /Prior draft revalidation did not settle/);
  const report = h.finishReports.at(-1);
  assert.match(report, /Outcome: On hold \(promotion\)/);
  assert.match(report, /Prior draft revalidation did not settle/);
  assert.match(report, /Reserved branch feat\/7-example, worktree 7-example/);
  assert.match(report, /Reconcile the existing promotion reservation read-only/);
  assert.equal(h.questions.length, 0);
  assert.equal(h.promotions.length, 0);
  assert.deepEqual(phasesAfterDraft(h), []);
});

test('a promotion worker blocker reports its prerequisite and reserved checkout without delivery', async (t) => {
  const h = await harness(t, { phaseStart: true,
    recoverPromotion: (receipt) => ({ ...receipt, blocker: 'validation' }) });
  await h.invoke({ action: 'start', scope });
  assert.equal((await h.settle()).result.status, 'verified-draft');
  await h.invoke(promoteDraft);
  const { result } = await settleWithoutInput(h);
  assert.equal(result.phase, 'promotion');
  assert.match(result.report, /original validation or review could not be verified/);
  assert.match(result.report, /Verify validation and review on the exact draft head/);
  assert.match(result.report, /Reserved branch feat\/7-example, worktree 7-example/);
  assert.match(result.report, /PR #12/);
  assert.equal(h.finishReports.at(-1), result.report);
  assert.equal(h.questions.length, 0);
  assert.deepEqual(phasesAfterDraft(h), []);
});

test('promotion uses the corrected head and its validation, and preserves both reviews', async (t) => {
  const h = await harness(t, { respond({ attempt, result }) {
    if (attempt.phase === 'triage') return { ...result, receipt: { ...result.receipt, ...separateGate } };
    if (attempt.phase === 'review') return { ...result, receipt: { ...result.receipt, clean: false, finding: 'Fix the candidate' } };
    if (attempt.inputs.promotion) {
      assert.equal(attempt.inputs.implement.head, target.head);
      assert.equal(attempt.inputs.review.head, target.head);
      assert.equal(attempt.inputs.correct.previousHead, target.head);
      for (const phase of ['correct', 'revalidate', 're-review', 'proof', 'assess']) {
        assert.equal(attempt.inputs[phase].head, 'e'.repeat(40));
      }
    }
    return result;
  } });
  await h.invoke({ action: 'start', scope });
  assert.equal((await h.settle()).result.head, 'e'.repeat(40));
  await h.invoke(promoteDraft);
  const { result } = await h.settle();
  assert.equal(result.status, 'verified-merge');
  assert.equal(result.head, 'e'.repeat(40));
  assert.equal(h.promotions[0].data.promotion.candidate.previousHead, target.head);
  assert.deepEqual(phasesAfterDraft(h).map(({ attempt }) => attempt.phase), ['merge-check', 'ship', 'verify-merge']);
});

test('promotion discovers the current single-issue owner and retains the original checkpoint marker', async (t) => {
  const h = await harness(t, { phaseStart: true, recoverCheckpoint: () => ({ owner: scope.actor }), respond({ attempt, result }) {
    if (attempt.attemptId === 'native-run:triage') {
      return { attemptId: attempt.attemptId, binding: attempt.binding, status: 'blocked', reason: 'Waiting for triage' };
    }
    if (attempt.attemptId === 'native-run-2:proof') {
      return { attemptId: attempt.attemptId, binding: attempt.binding, status: 'blocked', reason: 'Waiting for proof' };
    }
    return result;
  } });
  await h.invoke({ action: 'start', scope });
  assert.equal((await h.settle()).result.phase, 'triage');
  await h.invoke({ action: 'retry', scope: { ...scope, authorityRef: 'triage-retry' } });
  assert.equal((await h.settle()).result.phase, 'proof');
  const checkpoint = await h.invoke({ action: 'checkpoint', ...select });
  await h.invoke({ action: 'continue', scope: { ...scope, authorityRef: 'proof-continuation' }, checkpoint });
  assert.equal((await h.settle()).result.status, 'verified-draft');
  assert.deepEqual(h.calls.filter(({ attempt }) => attempt.attemptId.startsWith('native-run-3:'))
    .map(({ attempt }) => attempt.phase), ['review', 'proof', 'assess']);
  const admitted = await h.invoke(promoteDraft);
  assert.equal(admitted.promotedFrom, 'native-run-3');
  assert.equal((await h.settle()).result.status, 'verified-merge');
  assert.deepEqual(h.promotions.map(({ data }) => [data.promotion.planAttemptId, data.promotion.proofAttemptId]),
    [['native-run-2:plan', 'native-run-3:proof']]);
});

const actionableFinding = (cause, observation = 'The fixture returned a stale result.') => ({
  cause, observation, expected: 'Return the result tied to the current snapshot.',
  correction: 'Bind the receipt to the originating operation.', source: 'Exact candidate fixture comparison.',
});

test('actionable private critique revises the exact plan before the only plan publication', async (t) => {
  const h = await harness(t, { loop: true, risky: true, respond({ attempt, result, mode }) {
    if (attempt.attemptId === 'native-run:draft-critique') {
      return { ...result, receipt: { ...result.receipt, accepted: false, feedback: actionableFinding('receipt-owner') } };
    }
    if (attempt.attemptId === 'native-run:draft-plan-2') {
      assert.equal(attempt.inputs['draft-critique'].feedback.cause, 'receipt-owner');
      return { ...result, receipt: { ...result.receipt, riskSignals: [] } };
    }
    if (attempt.phase === 'plan' && mode === 'execute') return undefined;
    return result;
  } });
  await h.invoke({ action: 'start', scope });
  assert.equal((await h.settle()).status, 'paused');
  assert.deepEqual(h.calls.map(({ attempt }) => attempt.attemptId), [
    'native-run:triage', 'native-run:draft-plan', 'native-run:draft-critique', 'native-run:draft-plan-2',
    'native-run:draft-critique-2', 'native-run:plan',
  ]);
  h.connect();
  const outcome = await h.invoke({ action: 'resume', ...select });
  assert.equal(outcome.result.status, 'verified-draft');
  assert.equal(h.read('native-run:plan:result').receipt.fingerprint,
    h.read('native-run:draft-critique-2:result').receipt.planFingerprint);
  assert.deepEqual(h.calls.filter(({ attempt }) => attempt.phase === 'plan').map(({ mode }) => mode),
    ['execute', 'reconcile']);
  assert.equal(h.calls.filter(({ attempt }) => attempt.phase === 'implement').length, 1);
  assert.equal(outcome.timeline.filter(({ phase }) => phase === 'Critique the plan draft').length, 2);
});

test('validation, re-review and proof defects each repair the same candidate and renew evidence', async (t) => {
  const h = await harness(t, { loop: true, respond({ attempt, result }) {
    const { phase, attemptId } = attempt;
    if (phase === 'triage') return { ...result, receipt: { ...result.receipt, ...separateGate } };
    if (phase === 'correct') result.receipt.summary = 'Bound the saved evidence to its source candidate.';
    if (phase === 'validate' || attemptId === 'native-run:proof-3') {
      return { ...result, receipt: { baseSha: scope.baseSha, pr: target.pr, head: result.receipt.head,
        ...(phase === 'validate' ? { validationPolicySha256: separateGate.validationPolicySha256 } : {}),
        feedback: actionableFinding(phase === 'validate' ? 'required-gate' : 'proof-result') } };
    }
    if (attemptId === 'native-run:re-review-2') {
      return { ...result, receipt: { ...result.receipt, clean: false, feedback: actionableFinding('persisted-scope') } };
    }
    if (phase === 're-review') return { ...result, receipt: { ...result.receipt, advisory: 'Consider refining terminology.' } };
    return result;
  } });
  await h.invoke({ action: 'start', scope });
  const { result } = await h.settle();
  assert.equal(result.status, 'verified-draft');
  const ids = h.calls.map(({ attempt }) => attempt.attemptId.replace('native-run:', ''));
  assert.deepEqual(ids, ['triage', 'draft-plan', 'plan', 'implement', 'validate', 'correct', 'revalidate-2',
    're-review-2', 'correct-2', 'revalidate-3', 're-review-3', 'proof-3', 'correct-3',
    'revalidate-4', 're-review-4', 'proof-4', 'assess']);
  const repairs = h.calls.filter(({ attempt }) => attempt.phase === 'correct');
  let prior = target.head;
  for (const [{ attempt }, index] of repairs.map((call, index) => [call, index])) {
    const receipt = h.read(`${attempt.attemptId}:result`).receipt;
    assert.equal(attempt.inputs.correction.cycle, index + 1);
    assert.equal(receipt.previousHead, prior);
    assert.equal(receipt.pr, target.pr);
    prior = receipt.head;
  }
  assert.equal(result.head, prior);
  assert.match(result.report, /Published a draft on bbbbbbb\. Repository gate pending/);
  assert.match(result.report, /The repository gate found a defect on bbbbbbb; correction is required/);
  assert.match(result.report, /Updated the same draft \(bbbbbbb → eeeeeee\)\. Repository gate pending/);
  assert.match(result.report, /The exact candidate on eeeeeee passed the repository gate/);
  assert.doesNotMatch(result.report, /Verified corrected terminal receipt|Exact candidate fixture comparison/);
  assert.equal(h.calls.find(({ attempt }) => attempt.phase === 'assess').attempt.inputs.proof.head, prior);
  await h.invoke(promoteDraft);
  assert.equal((await h.settle()).result.status, 'verified-merge');
  assert.equal(h.promotions[0].data.promotion.proofAttemptId, 'native-run:proof-4');
});

test('feedback cannot bypass the same-cause guard, shared budget, or external blockers', async (t) => {
  for (const variant of ['same cause', 'budget', 'external']) {
    const h = await harness(t, { loop: true, risky: variant === 'budget',
      ...(variant === 'budget' ? { correctionLimit: 1 } : {}),
      respond({ attempt, result }) {
        if (attempt.attemptId === 'native-run:draft-critique' && variant === 'budget') {
          return { ...result, receipt: { ...result.receipt, accepted: false, feedback: actionableFinding('first-plan') } };
        }
        if (!['review', 're-review'].includes(attempt.phase)) return result;
        if (variant === 'external') return { attemptId: attempt.attemptId, binding: attempt.binding,
          status: 'blocked', reason: 'Approval must be provided by the owner.' };
        return { ...result, receipt: { ...result.receipt, clean: false,
          feedback: actionableFinding('same-invariant', `Observation on ${attempt.attemptId}`) } };
      },
    });
    await h.invoke({ action: 'start', scope });
    const { result } = await h.settle();
    assert.equal(result.status, 'blocked');
    assert.match(result.reason, variant === 'same cause' ? /no verified atomic update guard/
      : variant === 'budget' ? /shared correction budget/ : /Approval/);
    if (variant === 'same cause') {
      assert.match(result.report, /Replan required\. The published plan has no verified atomic update guard/);
      assert.doesNotMatch(result.report, /same-invariant/);
    }
    assert.equal(h.calls.filter(({ attempt }) => attempt.phase === 'correct').length, variant === 'same cause' ? 2 : 0);
    assert.equal(h.calls.filter(({ attempt }) => attempt.phase === 'plan').length, 1);
    assert(!h.calls.some(({ attempt }) => ['assess', 'ship'].includes(attempt.phase)));
  }
});

test('an interrupted correction reconciles once and stale proof on the old head cannot release delivery', async (t) => {
  const h = await harness(t, { loop: true, respond({ attempt, mode, result }) {
    if (attempt.phase === 'review') {
      return { ...result, receipt: { ...result.receipt, clean: false, feedback: actionableFinding('frozen-receipt') } };
    }
    if (attempt.phase === 'correct' && mode === 'execute') return undefined;
    if (attempt.phase === 'proof') return { ...result, receipt: { ...result.receipt, head: target.head } };
    return result;
  } });
  await h.invoke({ action: 'start', scope });
  assert.equal((await h.settle()).status, 'paused');
  h.connect();
  const status = await h.invoke({ action: 'resume', ...select });
  assert.equal(status.result.phase, 'proof');
  assert.equal(status.result.status, 'blocked');
  const repairs = h.calls.filter(({ attempt }) => attempt.phase === 'correct');
  assert.deepEqual(repairs.map(({ mode }) => mode), ['execute', 'reconcile']);
  assert.equal(repairs[0].attempt.binding, repairs[1].attempt.binding);
  assert(!h.calls.some(({ attempt }) => ['assess', 'ship'].includes(attempt.phase)));
});

test('promotion retains the original plan owner after a settled Critique retry', async (t) => {
  const h = await harness(t, recoveryFixture());
  const predecessor = h.recordLegacyCritique(scope, { plan: blockedPlan });
  const original = predecessor.saved();
  await h.invoke({ action: 'retry', scope: { ...scope, authorityRef: 'critique-retry' } });
  assert.equal((await h.settle()).result.status, 'verified-draft');
  assert.equal((await h.invoke(promoteDraft)).promotedFrom, 'native-run');
  assert.equal((await h.settle()).result.status, 'verified-merge');
  assert.deepEqual(h.promotions.map(({ data }) => [data.promotion.planAttemptId, data.promotion.proofAttemptId]),
    [[`${predecessor.runId}:plan`, 'native-run:proof']]);
  assert.deepEqual(phasesAfterDraft(h).map(({ attempt }) => attempt.phase), ['merge-check', 'ship', 'verify-merge']);
  assert.deepEqual(predecessor.saved(), original);
});

test('promotion of a private Critique successor verifies its pinned issue acceptance', async (t) => {
  for (const observedHash of [privateEvidence.issueBodySha256, 'f'.repeat(64), undefined]) {
    const h = await harness(t, {
      loop: true, risky: true, legacyReadFailure: 'ENOENT',
      respond({ attempt, result }) {
        return attempt.attemptId === 'native-run:draft-critique' ?
          privateBlock(attempt, 'Could not verify the start entry.') : result;
      },
      recoverPromotion: (receipt) => ({ ...receipt, acceptanceSha256: observedHash }),
    });
    await h.invoke({ action: 'start', scope });
    assert.equal((await h.settle()).result.phase, 'draft-critique');
    await h.invoke(freshPrivateRetry);
    assert.equal((await h.settle()).result.status, 'verified-draft');
    await h.invoke(promoteDraft);
    const { result } = await h.settle();
    assert.equal(h.promotions[0].data.promotion.plan.acceptanceSha256, privateEvidence.issueBodySha256);
    assert.match(h.promotions[0].prompt, /return the independently observed hash as acceptanceSha256/);
    if (observedHash === privateEvidence.issueBodySha256) {
      assert.equal(result.status, 'verified-merge');
    } else {
      assert.equal(result.phase, 'promotion');
      assert.match(result.reason, /acceptance fingerprint no longer matches or could not be verified/);
      assert(!h.calls.some(({ attempt }) => attempt.phase === 'ship'));
    }
  }
});

test('promotion fails closed on missing authority, ownership, or mismatched historical completion', async (t) => {
  const h = await harness(t);
  await h.invoke({ action: 'start', scope });
  await assert.rejects(h.invoke(promoteDraft), /timeline is incomplete/);
  const settlements = await h.settle();
  await assert.rejects(h.invoke({ action: 'promote', scope }), /explicit merge selection/);
  await assert.rejects(h.invoke({ action: 'promote', scope: { ...promoteDraft.scope, mergeConsent: undefined } }), /explicit endpoint authority/);
  for (const change of [{ authorityRef: scope.authorityRef }, { actor: 'other-maintainer' },
    { baseSha: 'f'.repeat(40) }, { branch: 'feat/other' }]) {
    await assert.rejects(h.invoke({ action: 'promote', scope: { ...promoteDraft.scope, ...change } }), /same draft scope/);
  }
  for (const change of [{ head: 'e'.repeat(40) }, { url: 'https://github.com/test-owner/project/pull/33' },
    { proof: undefined }, { inputRequired: true }]) {
    h.reviseNative('native-run', () => ({ ...settlements, result: { ...settlements.result, ...change } }));
    await assert.rejects(h.invoke(promoteDraft), /matching native and durable verified draft completion/);
  }
  h.reviseNative('native-run', () => settlements);
  const input = 'native-run:human-input:blocked';
  h.claim(input, { version: 1 });
  await assert.rejects(h.invoke(promoteDraft), /requires a settled single-issue draft/);
  h.claim(`${input}:settled`, { version: 1 });
  h.claim('native-run:ship:intent', 'unexplained');
  await assert.rejects(h.invoke(promoteDraft), /Unexplained predecessor dispatch/);
  assert.equal(h.starts, 1);
  const batch = await harness(t);
  await batch.invoke({ action: 'start', scopes: [scope, { ...scope, issue: 8, branch: 'feat/8', worktree: 'E:\\project\\8' }] });
  await assert.rejects(batch.invoke(promoteDraft), /No verified single-issue predecessor/);
});

test('live drift or unavailable published proof holds before any delivery dispatch', async (t) => {
  for (const change of [{ head: 'e'.repeat(40) }, { pr: 13 }, { branch: 'feat/other' },
    { baseSha: 'f'.repeat(40) }, { planFingerprint: 'a'.repeat(64) }, { proofCommentId: 28 },
    { blocker: 'proof' }, { blocker: 'prior-effects' }, { actor: 'other-maintainer' }]) {
    const h = await harness(t, { recoverPromotion: (receipt) => ({ ...receipt, ...change }) });
    await h.invoke({ action: 'start', scope });
    await h.settle();
    await h.invoke(promoteDraft);
    assert.equal((await h.settle()).result.phase, 'promotion');
    const status = await h.invoke({ action: 'status', ...select });
    assert.equal(status.current.phase, 'Revalidate verified draft');
    assert.equal(status.mergeState, 'not-submitted');
    assert.deepEqual(phasesAfterDraft(h), []);
  }
});

test('unknown promotion admission, unknown Ship effects, and known queue admission never replay', async (t) => {
  const lost = await harness(t, { failAdmission: (starts) => starts === 2 });
  await lost.invoke({ action: 'start', scope });
  await lost.settle();
  assert.equal((await lost.invoke(promoteDraft)).status, 'admission-unknown');
  lost.connect();
  for (const args of [promoteDraft, { action: 'status', ...select }, { action: 'resume', ...select }]) {
    assert.equal((await lost.invoke(args)).status, 'admission-unknown');
  }
  assert.equal(lost.starts, 2);
  for (const queued of [false, true]) {
    const h = await harness(t, { phaseStart: queued, respond({ attempt, mode, result }) {
      if (attempt.phase === 'ship' && mode === 'execute') {
        if (!queued) return undefined;
        return { attemptId: attempt.attemptId, binding: attempt.binding, status: 'unknown', reason: 'Queue admission observed',
          receipt: { ...target, state: 'queued', source: 'Exact candidate confirmed in native queue' } };
      }
      return result;
    } });
    await h.invoke({ action: 'start', scope });
    await h.settle();
    await h.invoke(promoteDraft);
    assert.equal((await h.settle()).status, 'paused');
    h.connect();
    const status = await h.invoke({ action: 'status', ...select });
    assert.equal(status.mergeState, queued ? 'queued-unverified' : 'unknown');
    if (queued) assert.equal(h.read('native-run-2:ship:submission').phaseStartFingerprint,
      phasesAfterDraft(h).find(({ attempt }) => attempt.phase === 'ship').packet.fingerprint);
    assert.equal((await h.invoke({ action: 'resume', ...select })).mergeState, 'verified-merged');
    assert.deepEqual(phasesAfterDraft(h).filter(({ attempt }) => attempt.phase === 'ship').map(({ mode }) => mode),
      ['execute', 'reconcile']);
    assert.equal(h.promotions.length, 1);
  }
});

test('promotion refreshes journaled readiness after each interruption before first Ship', async (t) => {
  for (const ready of [true, false]) {
    let remainingInterruptions = ready ? 2 : 1;
    let checks = 0;
    const h = await harness(t, {
      afterClaim(key) {
        if (remainingInterruptions > 0 && /^native-run-2:merge-check(?:-refresh-\d+)?:result$/.test(key)) {
          remainingInterruptions--;
          throw new Error('Process stopped after persisting readiness');
        }
      },
      respond({ attempt, mode, result, prompt }) {
        if (attempt.phase === 'merge-check') {
          checks++;
          if (checks > 1) assert.match(prompt, /Re-read the original issue, plan, and published proof/);
          if (!ready && checks > 1) {
            const { attemptId, binding } = attempt;
            return { attemptId, binding, status: 'blocked', reason: 'A required check is no longer passing' };
          }
          return { ...result, receipt: { ...result.receipt, source: `Readiness observation ${checks}` } };
        }
        if (attempt.phase === 'ship') {
          assert.equal(attempt.inputs['merge-check'].source, 'Readiness observation 3');
          assert.equal(attempt.inputs.mergeReadinessAttemptId, 'native-run-2:merge-check-refresh-2');
          if (mode === 'execute') return undefined;
        }
        return result;
      },
    });
    await h.invoke({ action: 'start', scope });
    assert.equal((await h.settle()).result.status, 'verified-draft');
    await h.invoke(promoteDraft);
    assert.equal((await h.settle()).status, 'halted');
    const expectNoShip = async () => {
      assert.equal(h.read('native-run-2:ship:intent'), undefined);
      assert.equal((await h.invoke({ action: 'status', ...select })).mergeState, 'not-submitted');
      h.connect();
    };
    await expectNoShip();
    if (ready) {
      assert.equal((await h.invoke({ action: 'resume', ...select })).nativeStatus, 'halted');
      await expectNoShip();
    }
    let outcome = await h.invoke({ action: 'resume', ...select });
    if (ready) {
      assert.equal(outcome.nativeStatus, 'paused');
      assert.equal(outcome.mergeState, 'unknown');
      h.connect();
      outcome = await h.invoke({ action: 'resume', ...select });
      assert.deepEqual(phasesAfterDraft(h).filter(({ attempt }) => attempt.phase === 'ship').map(({ mode }) => mode),
        ['execute', 'reconcile']);
    }
    assert.equal(outcome.result.status, ready ? 'verified-merge' : 'blocked');
    assert.equal(outcome.mergeState, ready ? 'verified-merged' : 'not-submitted');
    assert.deepEqual(phasesAfterDraft(h).map(({ attempt }) => attempt.phase), ready
      ? ['merge-check', 'merge-check', 'merge-check', 'ship', 'ship', 'verify-merge'] : ['merge-check', 'merge-check']);
    const refreshes = phasesAfterDraft(h).filter(({ attempt }) => attempt.attemptId.includes('-refresh-'));
    assert.equal(refreshes.length, ready ? 2 : 1);
    for (const { attempt } of refreshes) assert(h.read(`${attempt.attemptId}:result`));
    assert.equal(h.starts, 2);
    assert.equal(h.promotions.length, 1);
  }
});

test('promotion reconciles a reserved readiness refresh before dispatching Ship', async (t) => {
  const refreshId = 'native-run-2:merge-check-refresh-1';
  for (const ready of [true, false]) {
    const h = await harness(t, {
      afterClaim(key) {
        if (key === 'native-run-2:merge-check:result') throw new Error('Stopped after the original check passed');
      },
      respond({ attempt, mode, result }) {
        if (attempt.attemptId !== refreshId) return result;
        if (mode === 'execute') return undefined;
        return ready ? result : { attemptId: refreshId, binding: attempt.binding, status: 'blocked',
          reason: 'The refreshed checks did not pass' };
      },
    });
    await h.invoke({ action: 'start', scope });
    assert.equal((await h.settle()).result.status, 'verified-draft');
    await h.invoke(promoteDraft);
    assert.equal((await h.settle()).status, 'halted');
    h.connect();
    assert.equal((await h.invoke({ action: 'resume', ...select })).nativeStatus, 'paused');
    assert(h.read(`${refreshId}:intent`));
    assert.equal(h.read(`${refreshId}:result`), undefined);
    assert.equal(h.read('native-run-2:ship:intent'), undefined);
    h.connect();

    const outcome = await h.invoke({ action: 'resume', ...select });
    assert.equal(outcome.result.status, ready ? 'verified-merge' : 'blocked');
    assert.equal(h.read(`${refreshId}:result`)?.status, ready ? 'passed' : 'blocked');
    assert.deepEqual(phasesAfterDraft(h).map(({ attempt, mode }) => [attempt.attemptId, mode]), [
      ['native-run-2:merge-check', 'execute'], [refreshId, 'execute'], [refreshId, 'reconcile'],
      ...(ready ? [['native-run-2:ship', 'execute'], ['native-run-2:verify-merge', 'execute']] : []),
    ]);
  }
});

test('promotion does not dispatch Ship on stale readiness or report merged before causal closure', async (t) => {
  for (const [phase, change] of [['merge-check', { checksPassed: false }],
    ['merge-check', { reviewVerified: false }], ['verify-merge', { closedIssue: 13 }]]) {
    const h = await harness(t, { respond({ attempt, result }) {
      if (attempt.phase !== phase) return result;
      return { ...result, receipt: { ...result.receipt, ...change } };
    } });
    await h.invoke({ action: 'start', scope });
    await h.settle();
    await h.invoke(promoteDraft);
    assert.equal((await h.settle()).result.status, 'blocked');
    const status = await h.invoke({ action: 'status', ...select });
    assert.equal(status.mergeState, phase === 'merge-check' ? 'not-submitted' : 'merged-unverified');
    assert.equal(phasesAfterDraft(h).filter(({ attempt }) => attempt.phase === 'ship').length, phase === 'merge-check' ? 0 : 1);
  }
});

  const batchScopes = [scope, ...[8, 9].map((issue) => ({
    ...scope, issue, branch: `feat/${issue}-example`, worktree: `E:\\project\\${issue}-example`,
  }))];

  test('a sequential batch finishes each draft before starting the next in input order', async (t) => {
    const h = await harness(t);
    await h.invoke({ action: 'start', scopes: batchScopes });
    assert.equal(h.limits.maxConcurrentSubagents, 1);
    const execution = await h.settle();
    assert.equal(execution.result.status, 'verified-drafts');
    assert.deepEqual(h.calls.map(({ attempt }) => attempt.scope.issue), [7, 8, 9].flatMap((issue) => Array(6).fill(issue)));
    const status = await h.invoke({ action: 'status', repository: scope.repository, issue: 8 });
    assert.deepEqual(status.result.items.map(({ issue }) => issue), [7, 8, 9]);
    assert.equal(status.items[1].timeline.find(({ phase }) => phase === 'Review').pr.number, 13);
    assert.deepEqual(status.items.map((item) =>
      item.timeline.find(({ phase }) => phase === 'Review').usage[0].aiCredits), [0.7, 0.8, 0.9]);
    const { report, ...nativeResult } = execution.result;
    assert.deepEqual((await h.invoke({ action: 'start', scopes: batchScopes })).result, nativeResult);
    assert.equal(h.starts, 1);
  });

  test('a capped parallel batch refills a completed slot without waiting for a slow earlier issue', async (t) => {
    let release, refilled;
    const slow = new Promise((resolve) => { release = resolve; });
    const third = new Promise((resolve) => { refilled = resolve; });
    let running = 0, max = 0;
    const h = await harness(t, {
      async respond({ attempt, result }) {
        running++;
        max = Math.max(running, max);
        if (attempt.phase === 'triage' && attempt.scope.issue === 7) await slow;
        if (attempt.phase === 'triage' && attempt.scope.issue === 9) refilled();
        running--;
        return result;
      },
    });
    await h.invoke({ action: 'start', scopes: batchScopes, mode: 'parallel', maxAgents: 2 });
    assert.equal(h.limits.maxConcurrentSubagents, 2);
    const work = h.settle();
    try {
      await third;
      assert.equal(max, 2);
      assert.deepEqual(h.nativePhases, ['Run parallel batch']);
      assert.deepEqual(h.calls.filter(({ attempt }) => attempt.phase === 'triage').map(({ attempt }) => attempt.scope.issue), [7, 8, 9]);
      assert(!h.calls.some(({ attempt }) => attempt.scope.issue === 7 && attempt.phase !== 'triage'));
    } finally { release(); }
    assert.equal((await work).result.status, 'verified-drafts');
  });

  test('batch reservations prevent overlapping starts and a hold stops new admissions', async (t) => {
    const h = await harness(t, {
      respond({ attempt, result }) {
        return attempt.phase === 'triage' && attempt.scope.issue === 7
          ? { attemptId: attempt.attemptId, binding: attempt.binding, status: 'blocked', reason: 'Missing prerequisite' }
          : result;
      },
    });
    await assert.rejects(h.invoke({ action: 'start', scopes: batchScopes, mode: 'parallel' }), /positive explicit cap/);
    await assert.rejects(h.invoke({ action: 'start', scopes: [scope, scope] }), /must be distinct/);
    await assert.rejects(h.invoke({ action: 'start', scopes: [mergeScope, batchScopes[1]] }), /draft endpoint/);
    await assert.rejects(h.invoke({ action: 'start', scopes: [scope,
      { ...batchScopes[1], worktree: `${scope.worktree}\\nested` }] }), /cannot be nested/);
    await h.invoke({ action: 'start', scopes: batchScopes, mode: 'parallel', maxAgents: 2 });
    await assert.rejects(h.invoke({ action: 'start', scope: batchScopes[1] }), /Original batch kickoff binding differs/);
    const result = (await h.settle()).result;
    assert.deepEqual(result.items.map(({ status }) => status), ['blocked', 'verified-draft', 'pending']);
    assert.match(result.report, /Factory summary: 1 on hold; 1 verified draft pr; 1 not started/i);
    assert.match(result.report, /\[Issue #9\]\([^\n]+\nOutcome: Not started\nPR: No verified PR receipt/);
    assert.match(result.report, /\| Implement \| Not started \|/);
    assert.match(result.report, /\| \*\*Total\*\* \| .+ \| 4 \| — \| — \|$/);
    const status = await h.invoke({ action: 'status', ...select });
    assert.equal(status.report.match(/\| Model \| Thinking \|/g).length, 1);
    assert.equal(status.report.split('\n').filter((line) => line.startsWith('|')).length, 5);
    assert.match(status.report, /\[Issue #8\].*\[PR #13\]/);
    assert.equal(h.starts, 1);
  });

  test('older or ambiguous observations never invent a charge or stop delivery', async (t) => {
    const h = await harness(t, {
      projectUsage: (agents) => agents.flatMap((agent) => agent.label.includes(':implement:')
        ? [agent, { ...agent, consumedNanoAiu: 1 }] : agent.label.includes(':plan:')
          ? [{ ...agent, consumedNanoAiu: undefined }, { ...agent, runId: 'foreign-run' }] : [agent]),
      respond({ attempt, result }) {
        if (attempt.phase === 'triage') delete result.receipt.title;
        if (attempt.phase === 'implement') result.receipt.summary = 'oversized'.repeat(100);
        return result;
      },
    });
    await h.invoke({ action: 'start', scope });
    const { result } = await h.settle();
    assert.equal(result.status, 'verified-draft');
    assert.match(result.report, /Published a draft on bbbbbbb\. Candidate validated; review and proof still required/);
    assert.match(result.report, /\| Plan \| Passed \| .+ \| 500ms \| Unavailable \|/);
    assert.match(result.report, /\| Implement \| Passed \| .+ \| Unavailable \| Unavailable \|/);
    assert.match(result.report, /unreported \(requested: GPT-6\.2 Sol\) \| unreported \(requested: High\) \|/);
    assert.match(result.report, /\| Plan critique \| Skipped \|/);
    assert.match(result.report, /\| \*\*Total\*\* \| .+ \| 2\.1 \(partial\) \| — \| — \|$/);
    assert.doesNotMatch(result.report, /oversized/);
  });

  test('batch restart reconciles one lost writer and preserves the original order and run', async (t) => {
    const h = await harness(t, {
      respond({ attempt, mode, result, publications }) {
        if (attempt.phase !== 'implement' || attempt.scope.issue !== 8) return result;
        if (mode === 'execute') { publications.set(attempt.attemptId, result); return null; }
        return publications.get(attempt.attemptId);
      },
    });
    await h.invoke({ action: 'start', scopes: batchScopes });
    assert.equal((await h.settle()).status, 'paused');
    assert(!h.calls.some(({ attempt }) => attempt.scope.issue === 9));
    h.connect();
    assert.equal((await h.invoke({ action: 'resume', repository: scope.repository, issue: 8 })).result.status, 'verified-drafts');
    assert.deepEqual(h.calls.filter(({ attempt }) => attempt.phase === 'implement' && attempt.scope.issue === 8)
      .map(({ mode }) => mode), ['execute', 'reconcile']);
    assert.equal(h.calls.filter(({ attempt }) => attempt.scope.issue === 7).length, 6);
    assert.equal(h.starts, 1);
  });
test('queued or interrupted Ship reconciles read-only and never fabricates closure', async (t) => {
  const h = await harness(t, {
    respond({ attempt, mode, result, prompt }) {
      if (attempt.phase === 'ship') {
        if (mode === 'execute') return { attemptId: attempt.attemptId, binding: attempt.binding,
          status: 'unknown', reason: 'Native queue admitted, not merged' };
        assert.match(prompt, /Do not resubmit, withdraw, ready or rerun Ship/);
      }
      if (attempt.phase === 'verify-merge') return { ...result, receipt: { ...result.receipt, issueClosed: false } };
      return result;
    },
  });
  await h.invoke({ action: 'start', scope: mergeScope });
  assert.equal((await h.settle()).status, 'paused');
  assert.match(h.logs.at(-1), /Interrupted\. No verified outcome; reconcile read-only/);
  assert.doesNotMatch(h.logs.at(-1), /Native queue admitted/);
  h.connect();
  assert.equal((await h.invoke({ action: 'resume', ...select })).result.status, 'blocked');
  assert.deepEqual(h.calls.filter(({ attempt }) => attempt.phase === 'ship').map(({ mode }) => mode),
    ['execute', 'reconcile']);
  assert.equal((await h.invoke({ action: 'status', ...select })).current.phase, 'Verify merged outcome');
});

const overviewClock = Date.UTC(2026, 11, 7, 13);
const listPage = (runs, omittedOlder = 0, oldestSeq = null) => ({ runs, omittedOlder, oldestSeq });
const overviewNative = (runId, fields) => ({
  runId, workflowName: 'workloom-factory-draft-v1', status: 'running', revision: 2, canResume: false,
  startedAt: overviewClock - 90_000, observedAt: overviewClock, agents: [], ...fields,
});
const overviewAgent = (runId, agentId, consumedNanoAiu, toolCallId = `call-${agentId}`) =>
  ({ runId, agentId, toolCallId, consumedNanoAiu });
const overviewRows = ({ report }) => report.split('\n').filter((line) => line.startsWith('| ')).slice(2);

async function overviewHarness(t) {
  const h = await harness(t);
  const journal = h.journal();
  const native = new Map();
  const detailCalls = [], writes = [];
  const claim = (key, value) => assert(journal.claim(key, value));
  const add = (runId, { scope: item, batch, key = item ? issueKey(item) : `batch:${issueKey(batch.issues[0])}`,
    ...rest }, fields) => {
    const binding = { ...(item ? { scope: item } : { batch }), profile: h.profile, ...rest };
    const fingerprint = digest(binding);
    claim(key, { version: 1, binding, fingerprint });
    claim(`${key}:native`, { runId, fingerprint });
    if (batch) for (const member of batch.issues) claim(issueKey(member), { batch: key, fingerprint });
    const run = overviewNative(runId, fields);
    native.set(runId, run);
    return run;
  };
  const advance = (runId, item, until) => runFactory({
    binding: { runId, scope: item, configFingerprint: h.profile.configFingerprint },
    config: h.profile.config, select: (phase) => h.profile.selections[phase], journal,
    dispatch: ({ id }, attempt) => id === until ? null : passed(attempt, false),
  });
  const attemptWrite = (operation) => { writes.push(operation); throw new Error('Overview must never write'); };
  const invoke = ({ list = () => listPage([...native.values()]), detail = (id) => native.get(id),
    storage = journal, args = { action: 'overview' }, owner = invoker } = {}) => createController({
    session: { sessionId: invoker.sessionId, workflow: {
      listRuns: list, getRunDetail: (id) => { detailCalls.push(id); return detail(id); },
      start: () => attemptWrite('start'), resume: () => attemptWrite('resume'), cancel: () => attemptWrite('cancel'),
    }, ui: { elicitation: () => attemptWrite('prompt') } },
    journal: { ...storage, claim: () => attemptWrite('claim') }, now: () => overviewClock,
    resolveProfile: () => attemptWrite('resolve-profile'),
  })(args, owner);
  t.after(() => assert.deepEqual(writes, []));
  return { add, advance, claim, invoke, detailCalls, native, journal, path: h.path };
}

test('Factory overview lists one row per verified native run, with bounded batch associations and measured usage', async (t) => {
  const h = await overviewHarness(t);
  const single = h.add('single', { scope }, {
    consumed: { nanoAiu: 3_000_000_000 }, agents: [overviewAgent('single', 'worker', 2_000_000_000)],
  });
  await h.advance('single', scope, 'implement');
  const scopes = [21, 22, 23, 24, 25].map((issue) => ({
    ...scope, host: 'github.example.com', issue, branch: `feat/${issue}-overview`, worktree: `E:\\project\\${issue}-overview`,
  }));
  const batch = bindBatch({ scopes, mode: 'parallel', maxAgents: 4 });
  const first = overviewAgent('batch', 'execute', 2_000_000_000);
  const parallel = h.add('batch', { batch }, { totalSpawnedAgentCount: 2,
    agents: [first, { ...first }, overviewAgent('batch', 'late-lens', 1_000_000_000)] });
  for (const [ordinal, item] of scopes.slice(0, 4).entries()) {
    await h.advance(batchItemId('batch', ordinal), item, ordinal === 0 ? 'review' : 'plan');
  }
  h.claim('batch:human-input:blocked', { version: 1 });
  const before = readdirSync(dirname(h.journal.pathFor('single')));
  const calls = [];
  const result = await h.invoke({ list: (options) => {
    calls.push(options);
    return calls.length === 1 ? listPage([single, parallel], 1, 40)
      : listPage([{ ...parallel, revision: 1, status: 'pending' }]);
  } });
  assert.equal(result.status, 'complete');
  assert.deepEqual(calls, [{ limit: 100 }, { limit: 100, beforeSeq: 40 }]);
  assert.deepEqual(h.detailCalls, ['single', 'batch']);
  assert.deepEqual(readdirSync(dirname(h.journal.pathFor('single'))), before);
  assert.match(result.report, /\| Issue \| PR \| Current step \| Status \| AI credits used so far \| Elapsed \|/);
  const [singleRow, batchRow] = overviewRows(result);
  assert.equal(overviewRows(result).length, 2);
  assert.match(singleRow, /\[#7\]\(https:\/\/github\.com\/test-owner\/project\/issues\/7\) \| — \| Implement \| Running \| 3 \(native total\) \| 1m 30s \|/);
  assert.match(batchRow, /\[#21\]\(https:\/\/github\.example\.com\/test-owner\/project\/issues\/21\)/);
  assert.match(batchRow, /\[#26\]\(https:\/\/github\.example\.com\/test-owner\/project\/pull\/26\); —; — \| #21: Review; #22: Plan; #23: Plan \| Waiting for input; \+1 more active; 1 queued \| 3 \(workers only\)/);
  assert.doesNotMatch(batchRow, /#24|#25/);
  assert(overviewRows(result).every((line) => line.split('|').length === 8));
  h.claim('batch:human-input:blocked:settled', { decision: 'hold' });
  assert.match(overviewRows(await h.invoke())[1], /\| Running; \+1 more active; 1 queued \|/);
});

test('Factory overview identifies batches awaiting approval with bounded queued issue links', async (t) => {
  const h = await overviewHarness(t);
  const scopes = [21, 22, 23, 24].map((issue) => ({
    ...scope, host: 'github.example.com', issue, branch: `feat/${issue}-overview`, worktree: `E:\\project\\${issue}-overview`,
  }));
  h.add('pending-batch', { batch: bindBatch({ scopes }) }, { status: 'pending' });
  const result = await h.invoke();
  assert.equal(result.status, 'complete');
  const rows = overviewRows(result);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].slice(2).split(' | ').slice(0, 4), [
    '[#21](https://github.example.com/test-owner/project/issues/21); [#22](https://github.example.com/test-owner/project/issues/22); [#23](https://github.example.com/test-owner/project/issues/23); +1 more',
    '—',
    'No item started',
    'Awaiting approval; 4 queued',
  ]);
});

test('Factory overview identifies batches whose items finished before the native run', async (t) => {
  const h = await overviewHarness(t);
  const scopes = [21, 22, 23, 24].map((issue) => ({
    ...scope, host: 'github.example.com', issue, branch: `feat/${issue}-overview`, worktree: `E:\\project\\${issue}-overview`,
  }));
  const batch = h.add('finished-items', { batch: bindBatch({ scopes }) });
  for (const [ordinal, item] of scopes.entries()) {
    assert.equal((await h.advance(batchItemId(batch.runId, ordinal), item)).status, 'verified-draft');
  }
  for (const [status, canResume, label] of [['running', false, 'Running'], ['halted', true, 'Halted (resumable)']]) {
    const result = await h.invoke({ detail: () => ({ ...batch, revision: 3, status, canResume }) });
    assert.equal(result.status, 'complete');
    const rows = overviewRows(result);
    assert.equal(rows.length, 1);
    assert.deepEqual(rows[0].slice(2).split(' | ').slice(0, 4), [
      '[#21](https://github.example.com/test-owner/project/issues/21); [#22](https://github.example.com/test-owner/project/issues/22); [#23](https://github.example.com/test-owner/project/issues/23); +1 more',
      '—',
      'No active item',
      `${label}; 0 queued`,
    ]);
  }
});

test('Factory overview honors current native eligibility and exact successor ownership', async (t) => {
  const h = await overviewHarness(t);
  const item = (issue) => ({ ...scope, issue });
  h.add('prior', { scope: item(8) });
  h.add('retry', { scope: item(8), key: `${issueKey(item(8))}:retry`, retryOf: 'prior' }, { status: 'pending' });
  h.add('mid-read', { scope: item(9) });
  h.add('paused', { scope: item(10) }, { status: 'paused', canResume: true });
  h.add('halted', { scope: item(11) }, { status: 'halted', canResume: true });
  h.add('unresumable', { scope: item(12) }, { status: 'error', canResume: false });
  h.add('resumable-error', { scope: item(13) }, { status: 'error', canResume: true });
  h.add('blocked-terminal', { scope: item(14) }, { status: 'completed', result: { status: 'blocked' } });
  h.add('cancelled', { scope: item(15) }, { status: 'cancelled' });
  h.add('unrelated', { scope: item(16) }, { workflowName: 'other-workflow' });
  const result = await h.invoke({ detail(id) {
    const run = h.native.get(id);
    return id === 'mid-read' ? { ...run, status: 'completed', revision: run.revision + 1 } : run;
  } });
  assert.equal(result.status, 'complete');
  assert.deepEqual(h.detailCalls, ['retry', 'mid-read', 'paused', 'halted', 'resumable-error']);
  assert.deepEqual(overviewRows(result).map((line) => line.split(' | ')[3]),
    ['Awaiting approval', 'Paused (resumable)', 'Halted (resumable)', 'Error (resumable)']);
});

test('Factory overview drops an owner superseded during an exact-run read', async (t) => {
  const h = await overviewHarness(t);
  const prior = h.add('original', { scope }, { status: 'paused', canResume: true });
  const result = await h.invoke({ list: () => listPage([prior]), detail() {
    h.add('new', { scope, key: `${issueKey(scope)}:retry`, retryOf: 'original' }, { status: 'pending' });
    return prior;
  } });
  assert.equal(result.status, 'incomplete');
  assert.equal(overviewRows(result).length, 0);
  assert.match(overviewRows(await h.invoke())[0], /Awaiting approval/);
});

test('Factory overview distinguishes incomplete scans and unavailable listing from a verified cold empty session', async (t) => {
  const h = await overviewHarness(t);
  const cold = join(h.path, 'not-created');
  const empty = await h.invoke({ list: () => listPage([]), storage: openJournal(cold) });
  assert.deepEqual([empty.status, existsSync(cold)], ['complete', false]);
  assert.match(empty.report, /No active Factory workflows were found/);
  const unavailable = await h.invoke({ list: () => { throw new Error('not supported'); } });
  assert.equal(unavailable.status, 'unavailable');
  assert.doesNotMatch(unavailable.report, /No active Factory workflows were found/);
  const valid = h.add('valid', { scope });
  const duplicate = h.add('duplicate', { scope: { ...scope, issue: 31 } });
  h.add('duplicate', { scope: { ...scope, issue: 32 } });
  const corrupt = h.add('corrupt', { scope: { ...scope, issue: 33 } });
  writeFileSync(h.journal.pathFor(`${issueKey({ ...scope, issue: 33 })}:native`), '{');
  const foreign = overviewNative('not-in-this-journal');
  const result = await h.invoke({ list: () => listPage([valid, duplicate, corrupt, foreign], 1, 12) });
  assert.equal(result.status, 'incomplete');
  assert.equal(overviewRows(result).length, 1);
  assert.match(result.report, /Coverage is incomplete/);
  assert.doesNotMatch(result.report, /#3[123]|not-in-this-journal/);
  let pages = 0;
  const capped = await h.invoke({ list: () => listPage([valid], 50, 100 - pages++) });
  assert.equal(capped.status, 'incomplete');
  assert.equal(overviewRows(capped).length, 1);
  assert.equal(pages, 10);
  const missingCursor = await h.invoke({ list: () => listPage([valid], 1) });
  assert.equal(missingCursor.status, 'incomplete');
  const noDiscovery = () => assert.fail('Invalid invocation must be rejected before discovery');
  await assert.rejects(h.invoke({ list: noDiscovery, owner: { ...invoker, agentId: 'worker' } }), /original root session/);
  await assert.rejects(h.invoke({ list: noDiscovery, owner: { sessionId: 'another-session' } }), /original root session/);
  await assert.rejects(h.invoke({ list: noDiscovery, args: { action: 'overview', issue: 7 } }), /no target/);
});

test('Factory overview omits unknown spend and timing, and labels partially attributable direct workers', async (t) => {
  const h = await overviewHarness(t);
  const item = (issue) => ({ scope: { ...scope, issue } });
  h.add('zero', item(41), { consumed: { nanoAiu: 0 }, startedAt: null });
  h.add('partial', item(42), { totalSpawnedAgentCount: 3, agents: [
    overviewAgent('partial', 'execute', 2_000_000_000), overviewAgent('partial', 'reconcile'),
    overviewAgent('predecessor', 'old', 9_000_000_000),
  ], startedAt: overviewClock + 1000 });
  h.add('ambiguous', item(43), { totalSpawnedAgentCount: 2, agents: [
    overviewAgent('ambiguous', 'id', 1_000_000_000, 'same-call'), overviewAgent('ambiguous', 'other-id', 2_000_000_000, 'same-call'),
  ] });
  h.add('clock', item(44), { observedAt: undefined, totalSpawnedAgentCount: 0 });
  const rows = overviewRows(await h.invoke());
  assert.match(rows[0], /\| 0 \(native total\) \| Unavailable \|$/);
  assert.match(rows[1], /\| 2 \(partial workers\) \| Unavailable \|$/);
  assert.match(rows[2], /\| Unavailable \| 1m 30s \|$/);
  assert.match(rows[3], /\| Unavailable \| 1m 30s \|$/);
});

test('Factory overview renderer keeps untrusted display text inside one cell and links at the verified host', () => {
  const report = formatOverview([{ native: overviewNative('escaping'), scopes: [scope], observedAt: overviewClock,
    items: [{ current: { phase: 'Phase | after\n<em> [link](https://untrusted.example) `code`',
      pr: { number: 12, url: 'https://untrusted.example' } } }],
  }], 'complete', overviewClock);
  const [line] = overviewRows({ report });
  assert.equal(line.split('|').length, 8);
  assert.match(line, /Phase &#124; after &#60;em&#62; &#91;link&#93;&#40;https:\/\/untrusted\.example&#41;/);
  assert.match(line, /\[#12\]\(https:\/\/github\.com\/test-owner\/project\/pull\/12\)/);
  assert.doesNotMatch(report, /<em>|\[link\]\(|`code`/);
  const tokens = new MarkdownIt({ html: true }).parse(report, {});
  assert.equal(tokens.filter(({ type }) => type === 'td_open').length, 6);
  const inlines = tokens.flatMap(({ children }) => children ?? []);
  assert.deepEqual(inlines.filter(({ type }) => type === 'link_open').map((token) => token.attrGet('href')),
    ['https://github.com/test-owner/project/issues/7', 'https://github.com/test-owner/project/pull/12']);
  assert(!inlines.some(({ type }) => type === 'html_inline' || type === 'code_inline'));
});

test('the shared catalog exposes one Factory intake and keeps legacy operations', () => {
  const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
  const manifest = JSON.parse(read('../com.github.copilot/extensions/factory-draft-runner/extension.json'));
  assert.deepEqual(manifest.tools.map(({ name }) => name), ['workloom_factory_runner']);
  for (const path of ['../skills/factory/SKILL.md', '../skills/factory/references/batch-runner.md']) {
    assert(read(path).includes(`\`${manifest.tools[0].name}\``), path);
    assert.doesNotMatch(read(path), /workloom_factory_draft_runner/, path);
  }
  assert.match(read('../skills/factory/references/draft-runner.md'), /\[Factory skill\]\(\.\.\/SKILL\.md\).*call `start`:/);
  assert.match(read('../skills/factory/SKILL.md'), /--runner[\s\S]*references\/draft-runner\.md/);
  assert(manifest.tools[0].parameters.properties.action.enum.includes('promote'));
  assert(manifest.tools[0].parameters.properties.action.enum.includes('overview'));
  assert(manifest.tools[0].parameters.properties.action.enum.includes('preflight'));
  assert(manifest.tools[0].parameters.properties.action.enum.includes('dispatch'));
  assert.match(read('../skills/factory/SKILL.md'), /\{ "action": "preflight", "request": "<original arguments>" \}/);
  assert.match(read('../skills/factory/SKILL.md'), /\/workloom:factory --status[\s\S]*\{ "action": "overview" \}/);
  assert.match(read('../skills/factory/SKILL.md'), /--runner --promote --merge/);
  assert.match(read('../skills/factory/references/merge-runner.md'), /action: "promote"/);
});
