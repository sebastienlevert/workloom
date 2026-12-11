import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createController, defineDraftWorkflow } from '../com.github.copilot/extensions/factory-draft-runner/adapter.mjs';
import { digest, openJournal } from '../com.github.copilot/extensions/factory-draft-runner/journal.mjs';
import { handleV2Action, v2IssueKey } from '../com.github.copilot/extensions/factory-draft-runner/v2/controller.mjs';
import { createFeedbackLedger } from '../com.github.copilot/extensions/factory-draft-runner/v2/feedback.mjs';
import { createReality, defaultExec } from '../com.github.copilot/extensions/factory-draft-runner/v2/reality.mjs';
import { defineAutonomousWorkflow, workflowV2Name } from '../com.github.copilot/extensions/factory-draft-runner/v2/workflow.mjs';
import { clipTail, sanitizeText } from '../com.github.copilot/extensions/factory-draft-runner/v2/sanitize.mjs';
import manifest from '../com.github.copilot/extensions/factory-draft-runner/extension.json' with { type: 'json' };

const BASE_SHA = '1111111111111111111111111111111111111111';
const BASE_SHA_2 = '2222222222222222222222222222222222222222';
const HEAD_SHA_1 = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const HEAD_SHA_2 = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const MERGE_SHA = 'cccccccccccccccccccccccccccccccccccccccc';
const INPUT_SHA = 'dddddddddddddddddddddddddddddddddddddddd';
const PUBLIC_ROOT = 'https://github.com/octo/demo';
const ENTERPRISE_ROOT = 'https://git.example.test/octo/demo';
const FORK_ROOT = 'https://git.example.test/Outside/demo-fork';
const commitLink = (root, sha) => `[\`${sha.slice(0, 7)}\`](${root}/commit/${sha})`;
const resolveFindings = (prompt, lens) => [...prompt.matchAll(/^- \[([a-f0-9]{16})\] ([\w-]+):/gm)]
  .filter(([, , owner]) => owner === lens)
  .map(([, id]) => ({ id, status: 'verified-resolved', evidence: 'Repeated the independent reproduction on this exact revision.' }));

function makeScope(overrides = {}) {
  return {
    host: 'github.com',
    repository: 'octo/demo',
    issue: 42,
    actor: 'alice',
    authorityRef: 'turn:1',
    base: 'main',
    baseSha: BASE_SHA,
    branch: 'feat/42-autonomous',
    worktree: 'E:\\octo\\42-autonomous',
    backend: 'subagent',
    endpoint: 'draft',
    ...overrides,
  };
}

function makeFakeContext(args, agentHandler) {
  const steps = new Map();
  const agentMemo = new Map();
  const phases = [];
  const logs = [];
  let inputCalls = 0;

  const ctx = {
    runId: 'run-v2-test',
    args,
    log(message) { logs.push(message); },
    phase(name, detail) { phases.push({ name, detail }); },
    async step(key, fn) {
      if (steps.has(key)) return steps.get(key);
      const value = await fn();
      steps.set(key, value);
      return value;
    },
    async agent(prompt, options = {}) {
      const memoKey = JSON.stringify({ prompt, options });
      if (agentMemo.has(memoKey)) return agentMemo.get(memoKey);
      const result = await agentHandler(prompt, options);
      agentMemo.set(memoKey, result);
      return result;
    },
    async parallel(thunks) {
      return Promise.all(thunks.map(async (thunk) => {
        try { return await thunk(); }
        catch (err) {
          if (err?.name === 'AbortError' || err?.data?.code === 'workflow_limit_reached') throw err;
          return null;
        }
      }));
    },
    async input() {
      inputCalls++;
      throw new Error('Factory v2 must never block on a single-option modal input()');
    },
  };
  return { ctx, steps, phases, logs, getInputCalls: () => inputCalls };
}

function makeFakeReality(overrides = {}) {
  const state = {
    issue: { number: 42, title: 'Add self-healing runner', body: 'Make factory autonomous and self-healing.', state: 'open', url: 'https://github.com/octo/demo/issues/42' },
    baseSha: BASE_SHA,
    headSha: BASE_SHA,
    commitsAhead: 0,
    dirtyFiles: [],
    conflictFiles: [],
    pr: null,
    comments: [],
    reviews: [],
    syncCalls: 0,
    validateCalls: 0,
    pushCalls: 0,
    ciCalls: 0,
    readyCalls: 0,
    mergeCalls: 0,
    diff: { stat: '1 file changed, 20 insertions(+)', files: ['src/index.mjs'], patch: '+export const ok = true;\n' },
    prFeedback: [],
    mergeGate: { eligible: true },
    ...overrides.initial,
  };

  const reality = {
    host: 'github.com',
    repository: 'octo/demo',
    actor: 'alice',
    async readIssue() { return state.issue; },
    async readRemoteRef() { return state.baseSha; },
    async readPublishedBranch() { return state.publishedBranchHead ?? state.pr?.headSha ?? null; },
    async findPrByBranch() { return state.pr; },
    async readPr() {
      return state.pr && { baseRef: state.pr.baseRef ?? 'main', headRef: 'feat/42-autonomous', headRepoFullName: 'octo/demo',
        baseRepoFullName: 'octo/demo', ...state.pr, baseSha: state.baseSha };
    },
    async ensureWorktree() { return { worktree: 'E:\\octo\\42-autonomous', branch: 'feat/42-autonomous', created: false }; },
    async verifyWorktree() { await overrides.verifyWorktree?.(state); },
    async syncBase() {
      state.syncCalls++;
      if (overrides.syncBase) return overrides.syncBase(state);
      return { status: 'up-to-date', baseSha: state.baseSha, headSha: state.headSha, conflictFiles: [] };
    },
    async worktreeState() {
      return {
        branch: state.branch ?? 'feat/42-autonomous',
        headSha: state.headSha,
        commitsAhead: state.commitsAhead,
        dirtyFiles: state.dirtyFiles,
        dirtyFingerprint: state.dirtyFiles.length ? digest(state.dirtyContent ?? '') : undefined,
        conflictFiles: state.conflictFiles,
        mergeHead: state.mergeHead,
      };
    },
    async readDiff(params) { return overrides.readDiff ? overrides.readDiff(state, params) : state.diff; },
    async isAncestor(params) { return overrides.isAncestor ? overrides.isAncestor(state, params) : true; },
    async readReviewPolicy() { return state.policy ?? 'verified-policy'; },
    async readPrFeedback(params) {
      const observed = overrides.readPrFeedback ? await overrides.readPrFeedback(state, params) : state.prFeedback;
      return Array.isArray(observed) ? { entries: observed, complete: true } : observed;
    },
    async runValidation() {
      state.validateCalls++;
      if (overrides.runValidation) return overrides.runValidation(state);
      return { ok: true, passed: ['git diff --check', 'npm test'] };
    },
    async pushBranch() {
      state.pushCalls++;
      await overrides.beforePush?.(state);
      state.publishedBranchHead = state.headSha;
      if (state.pr) state.pr = { ...state.pr, headSha: state.headSha };
      return state.headSha;
    },
    async ensureDraftPr({ branch, base, title, body }) {
      if (state.pr) return state.pr;
      state.pr = {
        number: 101,
        nodeId: 'PR_101',
        url: 'https://github.com/octo/demo/pull/101',
        state: 'open',
        isDraft: true,
        title,
        body,
        headSha: state.headSha,
        headRef: branch,
        baseRef: base,
        baseSha: state.baseSha,
        mergeCommitSha: null,
      };
      return state.pr;
    },
    async postCommentIdempotent({ number, marker, body }) {
      const existing = state.comments.find((c) => c.number === number && c.marker === marker);
      if (existing) return { ...existing, reused: true };
      const comment = {
        id: state.comments.length + 1,
        number,
        marker,
        body: sanitizeText(body),
        url: `https://github.com/octo/demo/issues/${number}#issuecomment-${state.comments.length + 1}`,
        reused: false,
      };
      state.comments.push(comment);
      return comment;
    },
    async postReviewIdempotent({ pr, headSha, marker, body }) {
      const existing = state.reviews.find((r) => r.pr === pr && r.marker === marker);
      if (existing) return { ...existing, reused: true };
      const review = {
        id: state.reviews.length + 1,
        pr,
        headSha,
        marker,
        body: sanitizeText(body),
        url: `https://github.com/octo/demo/pull/${pr}#pullrequestreview-${state.reviews.length + 1}`,
        reused: false,
      };
      state.reviews.push(review);
      overrides.afterReview?.(state);
      return review;
    },
    async verifyPublication({ kind, number, headSha, ref }) {
      const rows = kind === 'review' ? state.reviews : state.comments;
      return rows.some((row) => row.id === ref.id && row.url === ref.url &&
        digest(`${row.marker}\n${row.body}`) === ref.hash &&
        (kind === 'review' ? row.pr === number && row.headSha === headSha : row.number === number));
    },
    async inspectCi() {
      state.ciCalls++;
      if (overrides.inspectCi) return overrides.inspectCi(state);
      return { status: 'passed', checks: [{ name: 'ci', conclusion: 'success' }], failedChecks: [], logTail: '' };
    },
    async evaluateMergeGate(params) {
      if (overrides.evaluateMergeGate) return overrides.evaluateMergeGate(state, params);
      if (!params.hasMergeConsent) {
        return { eligible: false, reason: 'Merge requires explicit --runner --merge consent from the user.' };
      }
      return state.mergeGate;
    },
    async markReady() {
      state.readyCalls++;
      if (state.pr) state.pr = { ...state.pr, isDraft: false };
      return state.pr;
    },
    async squashMerge({ headSha, baseSha }) {
      state.mergeCalls++;
      if (overrides.squashMerge) return overrides.squashMerge(state, { headSha, baseSha });
      if (state.baseSha !== baseSha) return { merged: false, baseMoved: true, liveBase: state.baseSha };
      if (state.pr) state.pr = { ...state.pr, state: 'merged', isDraft: false, mergeCommitSha: MERGE_SHA };
      return { merged: true, mergeCommitSha: MERGE_SHA, baseRepoFullName: 'octo/demo', issueClosed: true };
    },
  };

  return { state, realityFactory: () => reality };
}

test('sanitize redacts recognizable secrets without mangling prose', () => {
  const input = [
    'Normal architecture finding with detailed explanation.',
    'Token: ghp_1234567890abcdefghijklmnopqrstuvwx',
    'Fine-grained: github_pat_11ABCDEF1234567890_abcdefghijklmnopqrstuvwxyz',
    'Header: Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.abcdef123456.sig',
    'AWS: AKIAIOSFODNN7EXAMPLE',
    'URL: https://alice:supersecretpassword@github.com/octo/demo.git',
    '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----',
  ].join('\n');

  const cleaned = sanitizeText(input);
  assert.match(cleaned, /Normal architecture finding/);
  assert.doesNotMatch(cleaned, /ghp_123456/);
  assert.doesNotMatch(cleaned, /github_pat_11/);
  assert.doesNotMatch(cleaned, /eyJhbGciOi/);
  assert.doesNotMatch(cleaned, /AKIAIOSFODNN7EXAMPLE/);
  assert.doesNotMatch(cleaned, /supersecretpassword/);
  assert.doesNotMatch(cleaned, /MIIEowIBAAKCAQEA/);
  assert.match(cleaned, /\[REDACTED/);
  assert.equal(clipTail('abcdef', 3), '...[truncated]\ndef');
});

test('v2 happy path: draft mode keeps plan private by default and settles verified-draft', async () => {
  const { state, realityFactory } = makeFakeReality();
  const wf = defineAutonomousWorkflow({ realityFactory, sleep: async () => {} });
  const { ctx, getInputCalls, phases, logs } = makeFakeContext({ scope: makeScope({ endpoint: 'draft', baseSha: INPUT_SHA }) }, async (_prompt, { label }) => {
    if (label.startsWith('v2:plan:')) return { plan: '## Plan\nEdit `src/index.mjs` and add tests.', blocked: false, reason: '' };
    if (label.startsWith('v2:plan-review:')) return { verdict: 'clean', summary: 'Clear, minimal, and complete.', blockingFindings: '', advisoryNotes: '', conflictDetail: '' };
    if (label.startsWith('v2:build:')) {
      state.headSha = HEAD_SHA_1;
      state.commitsAhead = 1;
      return { done: true, summary: `Implemented change and committed. Local scratch hash: ${INPUT_SHA}.`, blocked: false, reason: '' };
    }
    if (label.startsWith('v2:review:')) return { verdict: 'clean', summary: 'Looks solid.', blockingFindings: '', advisoryNotes: '', conflictDetail: '' };
    throw new Error(`Unexpected label: ${label}`);
  });

  const out = await wf.run(ctx);
  assert.equal(out.status, 'verified-draft');
  assert.equal(out.endpoint, 'draft');
  assert.equal(out.pr, 101);
  assert.equal(out.headSha, HEAD_SHA_1);
  assert.equal(out.planUrl, null);
  assert.equal(state.comments.length, 1); // proof only, no plan comment
  assert.equal(state.reviews.length, 1);
  assert.equal(state.readyCalls, 0);
  assert.equal(state.mergeCalls, 0);
  assert.equal(getInputCalls(), 0);
  // Verify granular phase sequence & rich host-session logging (#173 + #174)
  assert.deepEqual(
    phases.map((p) => p.name),
    ['Discover', 'Plan', 'Review', 'Build', 'Test', 'Review', 'Prove'],
  );
  const start = logs.find((line) => line.includes('Factory v2: Started.'));
  assert.ok(start.includes(`Base main (${INPUT_SHA.slice(0, 7)}).`));
  assert.ok(!start.includes('/commit/'));
  const workerLog = logs.find((line) => line.includes(`Local scratch hash: ${INPUT_SHA}`));
  assert.ok(workerLog && !workerLog.includes('/commit/'));
  assert.ok(logs.some((line) => line.includes(`Pushed ${commitLink(PUBLIC_ROOT, HEAD_SHA_1)}`)));
  assert.ok(logs.includes(out.report));
  assert.ok(out.report.includes(`[PR #101](${PUBLIC_ROOT}/pull/101) (${commitLink(PUBLIC_ROOT, HEAD_SHA_1)})`));
  assert.ok(out.report.includes(`main @ ${commitLink(PUBLIC_ROOT, BASE_SHA)}`));
  assert.match(out.report, /\| Phase \| Status \| Summary \| Elapsed \| AIC \| Model \| Thinking \|/);
  assert.match(out.report, /\| \*\*Total\*\* \|/);
});

test('v2 happy path: publishPlan=true publishes plan comment and merge mode merges exact HEAD', async () => {
  const { state, realityFactory } = makeFakeReality();
  const wf = defineAutonomousWorkflow({ realityFactory, sleep: async () => {} });
  const { ctx, logs } = makeFakeContext(
    { scope: makeScope({ endpoint: 'merge', mergeConsent: '--runner --merge' }), publishPlan: true },
    async (_prompt, { label }) => {
      if (label.startsWith('v2:plan:')) return { plan: '## Plan\nShip cleanly.', blocked: false, reason: '' };
      if (label.startsWith('v2:plan-review:')) return { verdict: 'clean', summary: 'Approved.', blockingFindings: '', advisoryNotes: '', conflictDetail: '' };
      if (label.startsWith('v2:build:')) {
        state.headSha = HEAD_SHA_1;
        state.commitsAhead = 1;
        return { done: true, summary: 'Built and committed.', blocked: false, reason: '' };
      }
      if (label.startsWith('v2:review:')) return { verdict: 'clean', summary: 'Clean.', blockingFindings: '', advisoryNotes: '', conflictDetail: '' };
      throw new Error(`Unexpected label: ${label}`);
    },
  );

  const out = await wf.run(ctx);
  assert.equal(out.status, 'merged');
  assert.equal(out.endpoint, 'merge');
  assert.equal(out.mergeCommit, MERGE_SHA);
  assert.ok(logs.some((line) => line.includes(`Merged PR #101 as ${commitLink(PUBLIC_ROOT, MERGE_SHA)}.`)));
  assert.ok(out.report.includes(`Merge commit: ${commitLink(PUBLIC_ROOT, MERGE_SHA)}`));
  assert.equal(out.issueClosed, true);
  assert.ok(out.planUrl);
  assert.equal(state.comments.length, 2); // plan comment + proof comment
  assert.equal(state.readyCalls, 1);
  assert.equal(state.mergeCalls, 1);
});

test('v2 self-heals multi-round long prose plan review and transient read-only worker disconnects', async () => {
  const { state, realityFactory } = makeFakeReality();
  const wf = defineAutonomousWorkflow({ realityFactory, sleep: async () => {} });
  const seenLabels = [];
  let planReviewRound1Done = false;
  let plannerAttempts = 0;

  const { ctx } = makeFakeContext({ scope: makeScope({ endpoint: 'draft' }) }, async (prompt, { label }) => {
    seenLabels.push(label);
    if (label.startsWith('v2:plan:')) {
      plannerAttempts++;
      if (plannerAttempts === 1) return null; // Transient SDK disconnect on read-only planner
      if (label.includes(':r2:')) assert.match(prompt, /detailed multi-paragraph critique exceeding 160 characters/);
      return { plan: `## Plan attempt ${plannerAttempts}\nCover edge cases.`, blocked: false, reason: '' };
    }
    if (label.startsWith('v2:plan-review:')) {
      if (!planReviewRound1Done && label.includes(':architecture:')) {
        planReviewRound1Done = true;
        return {
          verdict: 'changes_requested',
          summary: 'Needs concrete edge cases.',
          blockingFindings: 'This is a detailed multi-paragraph critique exceeding 160 characters by a wide margin. ' +
            'It explains exact file paths, failure modes, and acceptance criteria that Factory v1 would have rejected on length caps.',
          advisoryNotes: '',
          conflictDetail: '',
        };
      }
      return { verdict: 'clean', summary: 'All concerns addressed.', blockingFindings: '', advisoryNotes: '', conflictDetail: '' };
    }
    if (label.startsWith('v2:build:')) {
      state.headSha = HEAD_SHA_1;
      state.commitsAhead = 1;
      return { done: true, summary: 'Implemented.', blocked: false, reason: '' };
    }
    if (label.startsWith('v2:review:')) {
      if (label.endsWith(':try-1') && label.includes(':security:')) return null; // Transient reviewer disconnect
      return { verdict: 'clean', summary: 'Approved after retry.', blockingFindings: '', advisoryNotes: '', conflictDetail: '' };
    }
    throw new Error(`Unexpected label: ${label}`);
  });

  const out = await wf.run(ctx);
  assert.equal(out.status, 'verified-draft');
  assert.ok(seenLabels.includes('v2:plan:r1:try-1'));
  assert.ok(seenLabels.includes('v2:plan:r1:try-2'));
  assert.ok(seenLabels.includes('v2:review:iter-1:security:try-2'));
});

test('v2 self-heals base merge conflicts, local test failures, long-prose review findings, and CI failures via Address phase', async () => {
  let stage = 0;
  let conflictInjected = false;
  const { state, realityFactory } = makeFakeReality({
    syncBase(s) {
      // Inject base conflict right after initial build (on pre-push sync)
      if (stage === 1 && !conflictInjected) {
        conflictInjected = true;
        s.baseSha = BASE_SHA_2;
        s.conflictFiles = ['src/index.mjs'];
        return { status: 'conflicts', baseSha: BASE_SHA_2, headSha: s.headSha, conflictFiles: ['src/index.mjs'] };
      }
      return { status: 'up-to-date', baseSha: s.baseSha, headSha: s.headSha, conflictFiles: [] };
    },
    runValidation(s) {
      if (s.validateCalls === 2) {
        return { ok: false, failedCommand: 'npm test', outputTail: 'AssertionError: expected 2 to equal 1', passed: ['git diff --check'] };
      }
      return { ok: true, passed: ['git diff --check', 'npm test'] };
    },
    inspectCi(s) {
      if (s.ciCalls === 1) {
        return {
          status: 'failed',
          checks: [{ name: 'lint', conclusion: 'failure' }],
          failedChecks: [{ name: 'lint', conclusion: 'failure' }],
          logTail: sanitizeText('ESLint error: unused variable foo (token ghp_1234567890abcdefghijklmnopqrstuvwx)'),
        };
      }
      return { status: 'passed', checks: [{ name: 'lint', conclusion: 'success' }], failedChecks: [], logTail: '' };
    },
  });

  const wf = defineAutonomousWorkflow({ realityFactory, sleep: async () => {} });
  const workerPrompts = [];
  let reviewPass = 0;

  const { ctx } = makeFakeContext({ scope: makeScope({ endpoint: 'ready' }), maxIterations: 6 }, async (prompt, { label }) => {
    if (label.startsWith('v2:plan:')) return { plan: '## Plan\nBuild it.', blocked: false, reason: '' };
    if (label.startsWith('v2:plan-review:')) return { verdict: 'clean', summary: 'Go.', blockingFindings: '', advisoryNotes: '', conflictDetail: '' };
    if (label.startsWith('v2:build:') || label.startsWith('v2:address:')) {
      workerPrompts.push({ label, prompt });
      stage++;
      state.conflictFiles = [];
      state.commitsAhead = stage;
      state.headSha = `000000000000000000000000000000000000000${stage}`;
      return { done: true, summary: `Work iteration ${stage}`, blocked: false, conflict: false, reason: '' };
    }
    if (label.startsWith('v2:review:')) {
      if (label.includes(':security:')) reviewPass++;
      if (reviewPass === 1 && label.includes(':security:')) {
        return {
          verdict: 'changes_requested',
          summary: 'Found an injection edge case.',
          blockingFindings: 'This detailed finding is intentionally well over 160 characters so we prove v2 passes complete prose findings directly to Address and redacts leaked tokens like ghp_1234567890abcdefghijklmnopqrstuvwx before publishing.',
          advisoryNotes: '',
          conflictDetail: '',
        };
      }
      return { verdict: 'clean', summary: 'Clean.', blockingFindings: '', advisoryNotes: '', conflictDetail: '',
        dispositions: label.includes(':security:') ? resolveFindings(prompt, 'security') : [] };
    }
    throw new Error(`Unexpected label: ${label}`);
  });

  const out = await wf.run(ctx);
  assert.equal(out.status, 'verified-ready');
  assert.equal(out.endpoint, 'ready');
  assert.equal(state.readyCalls, 1);
  assert.equal(state.mergeCalls, 0);
  // Build ran for implement; dedicated Address ran for resolve-conflicts, fix-tests, fix-review, fix-ci
  assert.deepEqual(
    workerPrompts.map((b) => `${b.label.split(':')[1]}:${b.label.split(':').at(-1)}`),
    ['build:implement', 'address:resolve-conflicts', 'address:fix-tests', 'address:fix-review', 'address:fix-ci'],
  );
  assert.match(workerPrompts[1].prompt, /src\/index\.mjs/);
  assert.match(workerPrompts[2].prompt, /AssertionError: expected 2 to equal 1/);
  assert.match(workerPrompts[3].prompt, /intentionally well over 160 characters/);
  assert.match(workerPrompts[4].prompt, /unused variable foo/);
  assert.doesNotMatch(workerPrompts[4].prompt, /ghp_123456/);
  assert.ok(state.reviews.every((r) => !r.body.includes('ghp_123456')));
});

test('v2 reality-first resume: already-merged Enterprise PR links the fork head and target merge', async () => {
  const { realityFactory } = makeFakeReality({
    initial: {
      headSha: HEAD_SHA_1,
      commitsAhead: 1,
      pr: {
        number: 101,
        url: `${ENTERPRISE_ROOT}/pull/101`,
        state: 'merged',
        isDraft: false,
        headSha: HEAD_SHA_1,
        headRepoFullName: 'Outside/demo-fork',
        baseRepoFullName: 'octo/demo',
        baseSha: BASE_SHA,
        mergeCommitSha: MERGE_SHA,
      },
    },
  });
  const wf = defineAutonomousWorkflow({ realityFactory, sleep: async () => {} });
  let agentCalls = 0;
  const { ctx, logs } = makeFakeContext({ scope: makeScope({ host: 'git.example.test', endpoint: 'merge', mergeConsent: '--runner --merge' }) }, async () => {
    agentCalls++;
    throw new Error('Should not invoke any agent when PR is already merged');
  });

  const out = await wf.run(ctx);
  assert.equal(out.status, 'merged');
  assert.equal(out.mergeCommit, MERGE_SHA);
  assert.equal(agentCalls, 0);
  assert.ok(logs.some((line) => line.includes(`is already merged as ${commitLink(ENTERPRISE_ROOT, MERGE_SHA)}.`)));
  assert.ok(out.report.includes(`[PR #101](${ENTERPRISE_ROOT}/pull/101) (${commitLink(FORK_ROOT, HEAD_SHA_1)})`));
  assert.ok(out.report.includes(`Merge commit: ${commitLink(ENTERPRISE_ROOT, MERGE_SHA)}`));
  assert.ok(out.report.includes(`| Discover | Passed | PR #101 is already merged as ${commitLink(ENTERPRISE_ROOT, MERGE_SHA)}. |`));
});

test('createReality retains Enterprise fork and target repositories during PR discovery', async () => {
  const reality = createReality({
    ...makeScope({ host: 'git.example.test' }),
    exec: async (file, args) => {
      assert.equal(file, 'gh');
      assert.ok(args.includes('--hostname') && args.includes('git.example.test'));
      assert.ok(args.includes('repos/octo/demo/pulls?state=all&head=octo%3Afeat%2F42-autonomous&per_page=10'));
      return { stdout: JSON.stringify([{ number: 101, state: 'closed', merged_at: '2026-01-01', merge_commit_sha: MERGE_SHA,
        head: { sha: HEAD_SHA_1, repo: { full_name: 'Outside/demo-fork' } },
        base: { sha: BASE_SHA, repo: { full_name: 'octo/demo' } } }]) };
    },
  });
  const pr = await reality.findPrByBranch(makeScope().branch);
  assert.equal(pr.state, 'merged');
  assert.equal(pr.headRepoFullName, 'Outside/demo-fork');
  assert.equal(pr.baseRepoFullName, 'octo/demo');
});

test('v2 never links an unpublished successor or an ambiguous PR revision', async (t) => {
  for (const [name, headSha, headRepoFullName, baseRepoFullName] of [
    ['unpublished local successor', HEAD_SHA_2, 'outside/demo-fork', 'octo/demo'],
    ['missing head repository', HEAD_SHA_1, null, 'octo/demo'],
    ['malformed head repository', HEAD_SHA_1, 'outside/demo-fork/extra', 'octo/demo'],
    ['mismatched target repository', HEAD_SHA_1, 'outside/demo-fork', 'wrong/demo'],
  ]) await t.test(name, async () => {
    const { realityFactory } = makeFakeReality({
      initial: {
        headSha,
        commitsAhead: 1,
        pr: { number: 101, url: `${PUBLIC_ROOT}/pull/101`, state: 'open', headSha: HEAD_SHA_1,
          headRepoFullName, baseRepoFullName },
      },
      runValidation: () => ({ ok: false, failedCommand: 'npm test', outputTail: `Unverified hash: ${INPUT_SHA}`, passed: [] }),
    });
    const { ctx, logs } = makeFakeContext({ scope: makeScope(), maxIterations: 1 }, async () => {
      assert.fail('Should settle before spawning a worker or pushing');
    });
    const out = await defineAutonomousWorkflow({ realityFactory }).run(ctx);
    assert.equal(out.status, 'blocked');
    const testLog = logs.find((line) => line.includes('Test: Failed.'));
    assert.ok(testLog.includes(`(\`${headSha.slice(0, 7)}\`)`));
    assert.ok(!testLog.includes('/commit/'));
    assert.ok(!out.report.includes(`/commit/${headSha}`));
    assert.ok(out.report.includes(`Unverified hash: ${INPUT_SHA}`));
    assert.ok(!out.report.includes(`/commit/${INPUT_SHA}`));
  });
});

test('v2 reality-first resume: existing open PR with commits skips planning and reuses PR', async () => {
  const { state, realityFactory } = makeFakeReality({
    initial: {
      headSha: HEAD_SHA_1,
      commitsAhead: 2,
      pr: {
        number: 101,
        nodeId: 'PR_101',
        url: 'https://github.com/octo/demo/pull/101',
        state: 'open',
        isDraft: true,
        title: 'feat(factory): add self-healing runner',
        headSha: HEAD_SHA_1,
        baseSha: BASE_SHA,
      },
    },
  });
  const wf = defineAutonomousWorkflow({ realityFactory, sleep: async () => {} });
  const labels = [];
  const { ctx } = makeFakeContext({ scope: makeScope({ endpoint: 'draft' }) }, async (_prompt, { label }) => {
    labels.push(label);
    if (label.startsWith('v2:review:')) return { clean: true, summary: 'Clean.', findings: '' };
    throw new Error(`Unexpected agent on resume: ${label}`);
  });

  const out = await wf.run(ctx);
  assert.equal(out.status, 'verified-draft');
  assert.equal(out.pr, 101);
  assert.ok(labels.every((l) => l.startsWith('v2:review:')));
  assert.equal(state.reviews.length, 1);
  assert.equal(state.comments.length, 1);
});

test('v2 hard merge gates: blocks without consent, on APPROVALS.yml denial, and on native rules without modal', async () => {
  const scenarios = [
    { name: 'missing-merge-consent', scope: makeScope({ endpoint: 'merge' }), mergeGate: { eligible: true }, match: /explicit --runner --merge consent/ },
    { name: 'approval-policy-blocked', scope: makeScope({ endpoint: 'merge', mergeConsent: '--runner --merge' }), mergeGate: { eligible: false, reason: 'APPROVALS.yml blocked merge: symlink-change' }, match: /APPROVALS\.yml blocked merge/ },
    { name: 'native-rules-blocked', scope: makeScope({ endpoint: 'merge', mergeConsent: '--runner --merge' }), mergeGate: { eligible: false, reason: 'Branch protection requires 1 independent approval(s); 0 present.' }, match: /Branch protection requires 1/ },
  ];

  for (const sc of scenarios) {
    const { state, realityFactory } = makeFakeReality({ initial: { mergeGate: sc.mergeGate } });
    const wf = defineAutonomousWorkflow({ realityFactory, sleep: async () => {} });
    const { ctx, getInputCalls } = makeFakeContext({ scope: sc.scope }, async (_prompt, { label }) => {
      if (label.startsWith('v2:plan:')) return { plan: '## Plan', blocked: false, reason: '' };
      if (label.startsWith('v2:plan-review:')) return { verdict: 'clean', summary: 'Ok', blockingFindings: '', advisoryNotes: '', conflictDetail: '' };
      if (label.startsWith('v2:build:')) {
        state.headSha = HEAD_SHA_1;
        state.commitsAhead = 1;
        return { done: true, summary: 'Done', blocked: false, reason: '' };
      }
      if (label.startsWith('v2:review:')) return { verdict: 'clean', summary: 'Ok', blockingFindings: '', advisoryNotes: '', conflictDetail: '' };
      throw new Error(`Unexpected: ${label}`);
    });

    const out = await wf.run(ctx);
    assert.equal(out.status, 'blocked', sc.name);
    assert.match(out.blocker, sc.match, sc.name);
    assert.equal(state.mergeCalls, 0, `${sc.name} must never merge`);
    assert.equal(getInputCalls(), 0, `${sc.name} must settle immediately without modal`);
  }
});

test('v2 detects base movement right before merge and syncs/re-verifies before merging', async () => {
  const base = `release/${'x'.repeat(175)}`;
  let movedOnce = false;
  const { state, realityFactory } = makeFakeReality({
    squashMerge(s, { baseSha }) {
      if (!movedOnce) {
        movedOnce = true;
        s.baseSha = BASE_SHA_2;
        return { merged: false, baseMoved: true, liveBase: BASE_SHA_2 };
      }
      assert.equal(baseSha, BASE_SHA_2);
      return { merged: true, mergeCommitSha: MERGE_SHA, baseRepoFullName: 'octo/demo', issueClosed: true };
    },
    syncBase(s) {
      if (movedOnce && s.headSha === HEAD_SHA_1) {
        s.headSha = HEAD_SHA_2;
        return { status: 'merged', baseSha: BASE_SHA_2, headSha: HEAD_SHA_2, conflictFiles: [] };
      }
      return { status: 'up-to-date', baseSha: s.baseSha, headSha: s.headSha, conflictFiles: [] };
    },
  });
  const wf = defineAutonomousWorkflow({ realityFactory, sleep: async () => {} });
  const { ctx, logs } = makeFakeContext({ scope: makeScope({ host: 'git.example.test', base, endpoint: 'merge', mergeConsent: '--runner --merge' }) }, async (_prompt, { label }) => {
    if (label.startsWith('v2:plan:')) return { plan: '## Plan', blocked: false, reason: '' };
    if (label.startsWith('v2:plan-review:')) return { verdict: 'clean', summary: 'Ok', blockingFindings: '', advisoryNotes: '', conflictDetail: '' };
    if (label.startsWith('v2:build:')) {
      state.headSha = HEAD_SHA_1;
      state.commitsAhead = 1;
      return { done: true, summary: 'Done', blocked: false, reason: '' };
    }
    if (label.startsWith('v2:review:')) return { verdict: 'clean', summary: 'Ok', blockingFindings: '', advisoryNotes: '', conflictDetail: '' };
    throw new Error(`Unexpected: ${label}`);
  });

  const out = await wf.run(ctx);
  assert.equal(out.status, 'merged');
  assert.equal(out.headSha, HEAD_SHA_2);
  assert.equal(out.baseSha, BASE_SHA_2);
  const integrated = `Merged latest ${base} (${commitLink(ENTERPRISE_ROOT, BASE_SHA_2)}) cleanly`;
  assert.ok(logs.some((line) => line.includes(integrated)));
  assert.ok(out.report.includes(integrated));
  assert.ok(logs.some((line) => line.includes(`Pushed ${commitLink(ENTERPRISE_ROOT, HEAD_SHA_2)}`)));
  assert.ok(out.report.includes(`Merge commit: ${commitLink(ENTERPRISE_ROOT, MERGE_SHA)}`));
  assert.equal(state.mergeCalls, 2);
  // Proof posted for HEAD_SHA_1, then again for HEAD_SHA_2 after base sync
  assert.equal(state.comments.length, 2);
});

test('v2 settles immediately when iteration budget is exhausted and redacts leaked secrets', async () => {
  const { state, realityFactory } = makeFakeReality({
    runValidation() {
      return { ok: false, failedCommand: 'npm test', outputTail: 'still failing with ghp_1234567890abcdefghijklmnopqrstuvwx', passed: [] };
    },
  });
  const wf = defineAutonomousWorkflow({ realityFactory, sleep: async () => {} });
  const { ctx, getInputCalls } = makeFakeContext({ scope: makeScope({ endpoint: 'draft' }), maxIterations: 2 }, async (_prompt, { label }) => {
    if (label.startsWith('v2:plan:')) return { plan: '## Plan', blocked: false, reason: '' };
    if (label.startsWith('v2:plan-review:')) return { verdict: 'clean', summary: 'Ok', blockingFindings: '', advisoryNotes: '', conflictDetail: '' };
    if (label.startsWith('v2:build:') || label.startsWith('v2:address:')) {
      state.headSha = HEAD_SHA_1;
      state.commitsAhead = 1;
      return { done: true, summary: 'Tried', blocked: false, conflict: false, reason: '' };
    }
    throw new Error(`Unexpected: ${label}`);
  });

  const out = await wf.run(ctx);
  assert.equal(out.status, 'blocked');
  assert.match(out.blocker, /Did not converge within 2 self-healing iterations/);
  assert.match(out.blocker, /still failing/);
  assert.doesNotMatch(out.blocker, /ghp_123456/);
  assert.equal(getInputCalls(), 0);
});

test('createReality evaluates native rules and fails closed when merge consent is absent', async () => {
  const reality = createReality({
    host: 'github.com',
    repository: 'octo/demo',
    actor: 'alice',
    exec: async () => { throw new Error('Should not shell out when merge consent is missing'); },
  });
  const gate = await reality.evaluateMergeGate({
    worktree: 'E:\\octo\\42',
    base: 'main',
    baseSha: BASE_SHA,
    headSha: HEAD_SHA_1,
    pr: 101,
    issue: 42,
    hasMergeConsent: false,
  });
  assert.equal(gate.eligible, false);
  assert.match(gate.reason, /Explicit merge consent \(--runner --merge\) is required/i);
});

test('createReality parses git diff --raw symlink mode and enforces real APPROVALS.yml policy', async () => {
  const approvalsYaml = readFileSync(new URL('../APPROVALS.yml', import.meta.url), 'utf8');
  let rawDiffLine = `:000000 120000 0000000000000000000000000000000000000000 ${HEAD_SHA_1} A\tbad-link\n`;
  let fileName = 'bad-link';

  const reality = createReality({
    host: 'github.com',
    repository: 'octo/demo',
    actor: 'alice',
    readNativeRules: () => ({ status: 'clear', reads: [] }),
    exec: async (file, args) => {
      if (file === 'git' && args.includes('ls-tree')) {
        return { stdout: 'APPROVALS.yml\ndocs/guide.md\n', stderr: '' };
      }
      if (file === 'git' && args.includes('show') && args.includes(`${BASE_SHA}:APPROVALS.yml`)) {
        return { stdout: approvalsYaml, stderr: '' };
      }
      if (file === 'git' && args.includes('diff') && args.includes('--raw')) {
        return { stdout: rawDiffLine, stderr: '' };
      }
      if (file === 'gh' && args.includes('repos/octo/demo/git/ref/heads/main')) {
        return { stdout: JSON.stringify({ object: { sha: BASE_SHA } }), stderr: '' };
      }
      if (file === 'gh' && args.includes('repos/octo/demo/pulls/101')) {
        return {
          stdout: JSON.stringify({
            number: 101,
            node_id: 'PR_101',
            html_url: 'https://github.com/octo/demo/pull/101',
            state: 'open',
            draft: true,
            title: 'feat(factory): test policy',
            body: '## Outcome\n\nCloses #42\n',
            head: { sha: HEAD_SHA_1, ref: 'feat/42-autonomous' },
            base: { sha: BASE_SHA, ref: 'main' },
            mergeable_state: 'clean',
          }),
          stderr: '',
        };
      }
      if (file === 'gh' && args.includes('repos/octo/demo/pulls/101/reviews?per_page=100')) {
        return { stdout: '[]', stderr: '' };
      }
      if (file === 'gh' && args.includes('repos/octo/demo/pulls/101/files?per_page=100')) {
        return {
          stdout: JSON.stringify([{ filename: fileName, status: 'added', additions: 5, deletions: 0 }]),
          stderr: '',
        };
      }
      if (file === 'gh' && args.includes('repos/octo/demo/pulls/101/commits?per_page=100')) {
        return {
          stdout: JSON.stringify([{ sha: HEAD_SHA_1, author: { login: 'alice', type: 'User' } }]),
          stderr: '',
        };
      }
      if (file === 'gh' && args.some((a) => a.includes('protection') || a.includes('rules/branches'))) {
        const err = new Error('HTTP 404: Branch not protected');
        err.stderr = 'gh: Branch not protected (HTTP 404)';
        throw err;
      }
      throw new Error(`Unexpected exec: ${file} ${args.join(' ')}`);
    },
  });

  // 1. Symlink (mode 120000) is deterministically blocked from autonomous merge
  const symlinkGate = await reality.evaluateMergeGate({
    worktree: 'E:\\octo\\42',
    base: 'main',
    baseSha: BASE_SHA,
    headSha: HEAD_SHA_1,
    pr: 101,
    issue: 42,
    reviewUrl: 'https://github.com/octo/demo/pull/101#pullrequestreview-1',
    hasMergeConsent: true,
  });
  assert.equal(symlinkGate.eligible, false);
  assert.match(symlinkGate.reason, /High-risk diff blocked autonomous merge: symlink/);

  // 2. Normal file (mode 100644) passes real APPROVALS.yml under explicit maintainer consent
  fileName = 'docs/guide.md';
  rawDiffLine = `:000000 100644 0000000000000000000000000000000000000000 ${HEAD_SHA_1} A\tdocs/guide.md\n`;
  const regularGate = await reality.evaluateMergeGate({
    worktree: 'E:\\octo\\42',
    base: 'main',
    baseSha: BASE_SHA,
    headSha: HEAD_SHA_1,
    pr: 101,
    issue: 42,
    reviewUrl: 'https://github.com/octo/demo/pull/101#pullrequestreview-1',
    hasMergeConsent: true,
  });
  assert.equal(regularGate.eligible, true);
});

test('controller routes engine=v2 start/status/resume/overview while preserving single tool manifest', async () => {
  assert.equal(manifest.tools.length, 1);
  assert.equal(manifest.tools[0].name, 'workloom_factory_runner');
  assert.deepEqual(manifest.tools[0].parameters.properties.engine.enum, ['v1', 'v2']);

  const workspace = mkdtempSync(join(tmpdir(), 'workloom-v2-ctrl-'));
  try {
    const journal = openJournal(workspace);
    const runStore = new Map();
    let seq = 0;
    const nativeOptions = [];

    const workflowV2 = { name: workflowV2Name };
    const workflowV1 = defineDraftWorkflow(journal, () => null);
    const session = {
      sessionId: 'sess-1',
      workspacePath: workspace,
      rpc: { mode: { async get() { return 'autopilot'; } } },
      workflow: {
        async start(wf, { args, ...options }) {
          assert.equal(wf, workflowV2);
          nativeOptions.push(options);
          const runId = `v2-run-${++seq}`;
          const run = {
            runId,
            workflowName: workflowV2Name,
            status: 'running',
            revision: 1,
            startedAt: Date.now() - 30_000,
            observedAt: Date.now(),
            phases: [{ title: 'Build and Self-Heal', status: 'running' }],
            args,
          };
          runStore.set(runId, run);
          return run;
        },
        async resume(runId, options) {
          nativeOptions.push(options);
          const existing = runStore.get(runId);
          existing.status = 'running';
          existing.phases = [{ title: 'Review', status: 'running' }];
          existing.revision++;
          return existing;
        },
        async getRun(runId) { return runStore.get(runId); },
        async getRunDetail(runId) { return runStore.get(runId); },
        async listRuns() { return { runs: [...runStore.values()], omittedOlder: 0 }; },
      },
    };

    const handle = createController({ session, journal, workflow: workflowV1, workflowV2 });
    const inv = { sessionId: 'sess-1' };

    const started = await handle({ action: 'start', engine: 'v2', scope: makeScope({ endpoint: 'ready' }) }, inv);
    assert.equal(started.engine, 'v2');
    assert.equal(started.nativeStatus, 'running');
    assert.equal(started.runId, 'v2-run-1');

    // Duplicate start returns existing active run without spawning a second workflow
    const dup = await handle({ action: 'start', engine: 'v2', scope: makeScope({ endpoint: 'ready' }) }, inv);
    assert.equal(dup.nativeStatus, 'running');
    assert.equal(dup.runId, 'v2-run-1');
    assert.equal(seq, 1);

    // Status resolves v2 automatically even when engine is omitted
    const status = await handle({ action: 'status', repository: 'octo/demo', issue: 42 }, inv);
    assert.equal(status.engine, 'v2');
    assert.equal(status.runId, 'v2-run-1');
    assert.match(status.report, /Active phase: Build and Self-Heal\./);

    // Overview lists active v2 workflow cleanly
    const ov = await handle({ action: 'overview' }, inv);
    assert.equal(ov.status, 'complete');
    assert.match(ov.report, /#42/);
    assert.match(ov.report, /Build and Self-Heal v2/);

    // Paused v2 run can be resumed via controller
    runStore.get('v2-run-1').status = 'paused';
    runStore.get('v2-run-1').canResume = true;
    const resumed = await handle({ action: 'resume', repository: 'octo/demo', issue: 42 }, inv);
    assert.equal(resumed.engine, 'v2');
    assert.equal(resumed.nativeStatus, 'running');
    assert.equal(resumed.runId, 'v2-run-1');
    assert.match(resumed.report, /Active phase: Review\./);
    assert.match((await handle({ action: 'overview' }, inv)).report, /Review v2/);
    assert.deepEqual(nativeOptions, [
      { notifyOnComplete: true, logPhaseNames: false },
      { notifyOnComplete: true, logPhaseNames: false },
    ]);

    // Pending/unstarted v2 run never shows final declared phase "Deliver v2"
    runStore.get('v2-run-1').status = 'running';
    runStore.get('v2-run-1').phases = [
      { title: 'Discover', status: 'pending' },
      { title: 'Deliver', status: 'pending' },
    ];
    const pendingOv = await handle({ action: 'overview' }, inv);
    assert.match(pendingOv.report, /Autonomous v2/);
    assert.doesNotMatch(pendingOv.report, /Deliver v2/);

    // Terminal non-merged v2 run allows starting a successor attempt instead of wedging
    runStore.get('v2-run-1').status = 'completed';
    runStore.get('v2-run-1').result = { status: 'verified-draft' };
    const successor = await handle({
      action: 'start',
      engine: 'v2',
      scope: makeScope({ endpoint: 'merge', mergeConsent: '--runner --merge' }),
    }, inv);
    assert.equal(successor.runId, 'v2-run-2');
    assert.equal(seq, 2);

    // Reject option-like leading '-' branch names (Git option injection guard)
    await assert.rejects(
      () => handle({ action: 'start', engine: 'v2', scope: makeScope({ issue: 99, branch: '--upload-pack=evil' }) }, inv),
      /Valid base, baseSha, and distinct branch are required/,
    );

    // Invalid phases override throws BEFORE journal reservation so a subsequent valid start succeeds
    await assert.rejects(
      () => handle({
        action: 'start',
        engine: 'v2',
        scope: makeScope({ issue: 77, branch: 'feat/77-valid' }),
        phases: { unknownPhase: { model: 'gpt-6.2-sol' } },
      }, inv),
      /Unknown Factory v2 phase override/,
    );
    const validAfterInvalid = await handle({
      action: 'start',
      engine: 'v2',
      scope: makeScope({ issue: 77, branch: 'feat/77-valid' }),
      phases: { address: { model: 'gpt-6.2-sol', reasoningEffort: 'high' } },
    }, inv);
    assert.equal(validAfterInvalid.runId, 'v2-run-3');
    assert.equal(validAfterInvalid.nativeStatus, 'running');
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test('defaultExec delivers stdin input cleanly and runs shell-wrapped npm without EINVAL', async () => {
  const payload = JSON.stringify({ hello: 'world' });
  const { stdout } = await defaultExec(
    process.execPath,
    ['-e', "let d=''; process.stdin.setEncoding('utf8'); process.stdin.on('data', c => d += c); process.stdin.on('end', () => process.stdout.write(d));"],
    { input: payload, timeout: 5000 },
  );
  assert.equal(stdout, payload);

  const npmCmd = process.platform === 'win32'
    ? { file: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', 'npm', '--version'] }
    : { file: 'npm', args: ['--version'] };
  const npmRes = await defaultExec(npmCmd.file, npmCmd.args, { timeout: 10_000 });
  assert.match(npmRes.stdout.trim(), /^\d+\.\d+\.\d+/);
});

test('v2 catches dirty working tree after Builder and bounds ctx.pause keys cleanly on pending CI', async () => {
  let builderCalls = 0;
  const pausedKeys = [];
  const { state, realityFactory } = makeFakeReality({
    inspectCi(s) {
      // Remain pending through two pauses, then pass
      if (s.ciCalls <= 4) return { status: 'pending', checks: [{ name: 'ci', status: 'in_progress', conclusion: null }], failedChecks: [], logTail: '' };
      return { status: 'passed', checks: [{ name: 'ci', status: 'completed', conclusion: 'success' }], failedChecks: [], logTail: '' };
    },
  });
  const wf = defineAutonomousWorkflow({ realityFactory, sleep: async () => {} });
  const { ctx } = makeFakeContext({ scope: makeScope({ endpoint: 'ready' }), ciMaxPolls: 1, maxCiPauses: 3 }, async (_prompt, { label }) => {
    if (label.startsWith('v2:plan:')) return { plan: '## Plan', blocked: false, reason: '' };
    if (label.startsWith('v2:plan-review:')) return { verdict: 'clean', summary: 'Ok', blockingFindings: '', advisoryNotes: '', conflictDetail: '' };
    if (label.startsWith('v2:build:') || label.startsWith('v2:address:')) {
      builderCalls++;
      state.headSha = HEAD_SHA_1;
      state.commitsAhead = 1;
      state.dirtyFiles = builderCalls === 1 ? [' M src/index.mjs'] : [];
      return { done: true, summary: 'Built', blocked: false, conflict: false, reason: '' };
    }
    if (label.startsWith('v2:review:')) return { verdict: 'clean', summary: 'Clean', blockingFindings: '', advisoryNotes: '', conflictDetail: '' };
    throw new Error(`Unexpected: ${label}`);
  });
  ctx.pause = async (key) => { pausedKeys.push(key); };

  const out = await wf.run(ctx);
  assert.equal(out.status, 'verified-ready');
  assert.equal(builderCalls, 2);
  assert.equal(pausedKeys.length, 2);
  assert.notEqual(pausedKeys[0], pausedKeys[1]);
  assert.match(pausedKeys[0], /:pause-1$/);
  assert.match(pausedKeys[1], /:pause-2$/);
});

test('createReality enforces effective rulesets, renamed files, superseded reviews, baseRef match, nested/empty policy, and commit authors', async () => {
  const approvalsYaml = readFileSync(new URL('../APPROVALS.yml', import.meta.url), 'utf8');
  let treeOutput = 'APPROVALS.yml\n';
  let policyContent = approvalsYaml;
  let prBaseRef = 'main';
  let nativeReads = [];
  let reviews = [
    { user: { login: 'bob', type: 'User' }, state: 'CHANGES_REQUESTED', commit_id: HEAD_SHA_1, author_association: 'COLLABORATOR' },
    { user: { login: 'bob', type: 'User' }, state: 'APPROVED', commit_id: HEAD_SHA_1, author_association: 'COLLABORATOR' },
  ];
  let filesPayload = [{ filename: 'docs/new.md', previous_filename: 'docs/old.md', status: 'renamed', additions: 2, deletions: 2 }];
  let commitsPayload = [{ sha: HEAD_SHA_1, author: { login: 'alice', type: 'User' } }];
  let rawDiffLine = `:100644 100644 ${BASE_SHA} ${HEAD_SHA_1} R100\tdocs/old.md\tdocs/new.md\n`;

  const reality = createReality({
    host: 'github.com',
    repository: 'octo/demo',
    actor: 'alice',
    readNativeRules: () => ({ status: 'clear', login: 'alice', reads: nativeReads }),
    exec: async (file, args) => {
      if (file === 'git' && args.includes('ls-tree')) return { stdout: treeOutput, stderr: '' };
      if (file === 'git' && args.includes('show')) return { stdout: policyContent, stderr: '' };
      if (file === 'git' && args.includes('diff') && args.includes('--raw')) return { stdout: rawDiffLine, stderr: '' };
      if (file === 'gh' && args.includes('repos/octo/demo/git/ref/heads/main')) return { stdout: JSON.stringify({ object: { sha: BASE_SHA } }), stderr: '' };
      if (file === 'gh' && args.includes('repos/octo/demo/pulls/101')) {
        return {
          stdout: JSON.stringify({
            number: 101,
            node_id: 'PR_101',
            html_url: 'https://github.com/octo/demo/pull/101',
            state: 'open',
            draft: true,
            title: 'docs: rename guide',
            body: 'Closes #42\n',
            user: { login: 'alice', type: 'User' },
            author_association: 'OWNER',
            head: { sha: HEAD_SHA_1, ref: 'feat/42', repo: { full_name: 'octo/demo' } },
            base: { sha: BASE_SHA, ref: prBaseRef, repo: { full_name: 'octo/demo' } },
          }),
          stderr: '',
        };
      }
      if (file === 'gh' && args.includes('repos/octo/demo/pulls/101/reviews?per_page=100')) return { stdout: JSON.stringify(reviews), stderr: '' };
      if (file === 'gh' && args.includes('repos/octo/demo/pulls/101/files?per_page=100')) return { stdout: JSON.stringify(filesPayload), stderr: '' };
      if (file === 'gh' && args.includes('repos/octo/demo/pulls/101/commits?per_page=100')) return { stdout: JSON.stringify(commitsPayload), stderr: '' };
      if (file === 'gh' && args.some((a) => a.includes('/check-runs'))) return { stdout: JSON.stringify({ check_runs: [] }), stderr: '' };
      throw new Error(`Unexpected exec: ${file} ${args.join(' ')}`);
    },
  });

  // 1. Renamed file + superseded CHANGES_REQUESTED passes cleanly
  const renamedOk = await reality.evaluateMergeGate({
    worktree: 'E:\\octo\\42', base: 'main', baseSha: BASE_SHA, headSha: HEAD_SHA_1, pr: 101, issue: 42, hasMergeConsent: true,
  });
  assert.equal(renamedOk.eligible, true);

  // 2. Retargeted baseRef fails closed
  prBaseRef = 'release';
  const wrongBase = await reality.evaluateMergeGate({
    worktree: 'E:\\octo\\42', base: 'main', baseSha: BASE_SHA, headSha: HEAD_SHA_1, pr: 101, issue: 42, hasMergeConsent: true,
  });
  assert.equal(wrongBase.eligible, false);
  assert.match(wrongBase.reason, /base \(release != main\)/);
  prBaseRef = 'main';

  // 3. Nested APPROVALS.yml without root policy fails closed
  treeOutput = 'packages/core/APPROVALS.yml\ndocs/new.md\n';
  const nestedOnly = await reality.evaluateMergeGate({
    worktree: 'E:\\octo\\42', base: 'main', baseSha: BASE_SHA, headSha: HEAD_SHA_1, pr: 101, issue: 42, hasMergeConsent: true,
  });
  assert.equal(nestedOnly.eligible, false);
  assert.match(nestedOnly.reason, /Nested APPROVALS policy/);
  treeOutput = 'APPROVALS.yml\n';

  // 4. Empty root APPROVALS.yml fails closed instead of skipping evaluation
  policyContent = '   \n';
  const emptyPolicy = await reality.evaluateMergeGate({
    worktree: 'E:\\octo\\42', base: 'main', baseSha: BASE_SHA, headSha: HEAD_SHA_1, pr: 101, issue: 42, hasMergeConsent: true,
  });
  assert.equal(emptyPolicy.eligible, false);
  assert.match(emptyPolicy.reason, /APPROVALS\.yml evaluation failed closed/);
  policyContent = approvalsYaml;

  // 5. Effective ruleset required_status_checks blocks when check-runs are missing
  nativeReads = [{ api: 'effective-rules', data: [{ type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'ci/test' }] } }] }];
  const missingCheck = await reality.evaluateMergeGate({
    worktree: 'E:\\octo\\42', base: 'main', baseSha: BASE_SHA, headSha: HEAD_SHA_1, pr: 101, issue: 42, hasMergeConsent: true,
  });
  assert.equal(missingCheck.eligible, false);
  assert.match(missingCheck.reason, /Required status checks not yet green.*ci\/test/);

  // 6. Policy-file edit (APPROVALS.yml) is classified high risk and blocked by APPROVALS.yml
  nativeReads = [];
  filesPayload = [{ filename: 'APPROVALS.yml', status: 'modified', additions: 1, deletions: 1 }];
  rawDiffLine = `:100644 100644 ${BASE_SHA} ${HEAD_SHA_1} M\tAPPROVALS.yml\n`;
  const policyEdit = await reality.evaluateMergeGate({
    worktree: 'E:\\octo\\42', base: 'main', baseSha: BASE_SHA, headSha: HEAD_SHA_1, pr: 101, issue: 42, hasMergeConsent: true,
  });
  assert.equal(policyEdit.eligible, false);
  assert.match(policyEdit.reason, /APPROVALS\.yml blocked merge/);
});

test('#177 severity gating: advisoryNotes are published without triggering another Address loop', async () => {
  const { state, realityFactory } = makeFakeReality();
  const wf = defineAutonomousWorkflow({ realityFactory, sleep: async () => {} });
  let addressCalls = 0;

  const { ctx } = makeFakeContext({ scope: makeScope({ endpoint: 'draft' }) }, async (_prompt, { label }) => {
    if (label.startsWith('v2:plan:')) return { plan: '## Plan', blocked: false, reason: '' };
    if (label.startsWith('v2:plan-review:')) return { verdict: 'clean', summary: 'Ok', blockingFindings: '', advisoryNotes: '', conflictDetail: '' };
    if (label.startsWith('v2:build:')) {
      state.headSha = HEAD_SHA_1;
      state.commitsAhead = 1;
      return { done: true, summary: 'Built', blocked: false, reason: '' };
    }
    if (label.startsWith('v2:address:')) {
      addressCalls++;
      return { done: true, summary: 'Should not run', blocked: false, conflict: false, reason: '' };
    }
    if (label.startsWith('v2:review:')) {
      return {
        verdict: 'clean',
        summary: 'No P0/P1 defects; minor P2 note.',
        blockingFindings: '',
        advisoryNotes: 'P2: Consider renaming helper foo() to formatFoo() later.',
        conflictDetail: '',
      };
    }
    throw new Error(`Unexpected: ${label}`);
  });

  const out = await wf.run(ctx);
  assert.equal(out.status, 'verified-draft');
  assert.equal(addressCalls, 0);
  assert.match(state.reviews[0].body, /Advisory Notes \(non-blocking\)/);
  assert.match(state.reviews[0].body, /Consider renaming helper foo/);
});

test('#182 legacy rounds 2–4 repair checkpoint, stack safety and cadence findings in the same files', async () => {
  const heads = [
    '0000000000000000000000000000000000000001',
    '50e201a000000000000000000000000000000000',
    'ce5a22b000000000000000000000000000000000',
    '9aacdc4000000000000000000000000000000000',
    '0000000000000000000000000000000000000005',
  ];
  const { state, realityFactory } = makeFakeReality({
    initial: {
      diff: { stat: '2 files changed', files: ['skills/address/references/watch-contract.md', 'tests/address-watch.test.mjs'],
        patch: '+record actionable feedback before holding writes\n' },
    },
  });
  const wf = defineAutonomousWorkflow({ realityFactory, sleep: async () => {} });
  const repairs = [];
  let head = 0;
  const findings = {
    2: ['architecture', 'Keep an owned recovery checkpoint until verified retirement.'],
    3: ['engineering', 'Do not dispatch writes against a PR covered by stack auto-merge.'],
    4: ['architecture', 'Reset the watch to one hour on new actionable feedback even when writes are held.'],
  };

  const { ctx, getInputCalls } = makeFakeContext({ scope: makeScope({ endpoint: 'ready' }), maxIterations: 5 }, async (prompt, { label }) => {
    if (label.startsWith('v2:plan:')) return { plan: 'Keep ownership, dispatch and cadence guards.', blocked: false };
    if (label.startsWith('v2:plan-review:')) return { verdict: 'clean', summary: 'Plan accepted.' };
    if (label.startsWith('v2:build:') || label.startsWith('v2:address:')) {
      if (label.startsWith('v2:address:')) repairs.push({ label, prompt });
      state.headSha = heads[head++];
      state.commitsAhead = head;
      return { done: true, summary: 'Committed focused repair.' };
    }
    const [, iteration, lens] = /^v2:review:iter-(\d+):([^:]+)/.exec(label) ?? [];
    if (iteration === '1' && lens === 'security') return { verdict: 'changes_requested', blockingFindings: 'Check the entry guard.' };
    const [owner, finding] = findings[iteration] ?? [];
    return lens === owner ? { verdict: 'changes_requested', blockingFindings: finding }
      : { verdict: 'clean', dispositions: iteration === '5' ? resolveFindings(prompt, lens) : [] };
  });

  const out = await wf.run(ctx);
  assert.equal(out.status, 'verified-ready', out.blocker);
  assert.equal(out.iterations, 5);
  assert.equal(repairs.length, 4);
  assert.equal(repairs.at(-1).label, 'v2:address:iter-5:fix-review');
  assert.ok(repairs.at(-1).prompt.includes(findings[4][1]));
  assert.match(repairs.at(-1).prompt, /checkpoint until verified retirement/);
  assert.match(repairs.at(-1).prompt, /covered by stack auto-merge/);
  assert.doesNotMatch(repairs.at(-1).prompt, /Decisive checks for reopened invariants/);
  assert.deepEqual(state.reviews.map(({ headSha }) => headSha), heads);
  assert.equal(getInputCalls(), 0);
  assert.equal(out.decision, undefined);
});

test('#177 durable iteration budget: preserves remaining budget across crash and allows ctx.pause replay on final iteration', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'workloom-v2-budget-'));
  try {
    const journal = openJournal(workspace);
    // Simulate 3 failed iterations already consumed in attempt 1
    journal.claim('v2:run:run-resume-budget:iter-consumed:1', { iter: 1 });
    journal.claim('v2:run:run-resume-budget:iter-consumed:2', { iter: 2 });
    journal.claim('v2:run:run-resume-budget:iter-consumed:3', { iter: 3 });

    const { state, realityFactory } = makeFakeReality({
      initial: {
        headSha: HEAD_SHA_1,
        commitsAhead: 1,
        pr: { number: 101, nodeId: 'PR_101', url: 'https://github.com/octo/demo/pull/101', state: 'open', isDraft: true, headSha: HEAD_SHA_1, baseSha: BASE_SHA },
      },
      runValidation() {
        return { ok: false, failedCommand: 'npm test', outputTail: 'still failing', passed: [] };
      },
    });
    const wf = defineAutonomousWorkflow({ realityFactory, sleep: async () => {}, journal });
    let addressCalls = 0;
    const { ctx } = makeFakeContext({ scope: makeScope({ endpoint: 'draft' }), maxIterations: 5 }, async (_prompt, { label }) => {
      if (label.startsWith('v2:address:')) {
        addressCalls++;
        return { done: true, summary: 'Attempted fix', blocked: false, conflict: false, reason: '' };
      }
      throw new Error(`Unexpected: ${label}`);
    });
    ctx.runId = 'run-resume-budget';

    const out = await wf.run(ctx);
    assert.equal(out.status, 'blocked');
    assert.equal(state.validateCalls, 2);
    assert.equal(addressCalls, 1);

    // Real abort-and-replay ctx.pause on the FINAL iteration (maxIterations: 1) must NOT exhaust budget!
    let ciReady = false;
    const pausedOnce = new Set();
    const { state: pauseState, realityFactory: pauseFactory } = makeFakeReality({
      initial: {
        headSha: HEAD_SHA_1,
        commitsAhead: 1,
        pr: { number: 102, nodeId: 'PR_102', url: 'https://github.com/octo/demo/pull/102', state: 'open', isDraft: true, headSha: HEAD_SHA_1, baseSha: BASE_SHA },
      },
      inspectCi() {
        return ciReady
          ? { status: 'passed', checks: [{ name: 'ci', status: 'completed', conclusion: 'success' }], failedChecks: [], logTail: '' }
          : { status: 'pending', checks: [{ name: 'ci', status: 'in_progress', conclusion: null }], failedChecks: [], logTail: '' };
      },
    });
    const pauseWf = defineAutonomousWorkflow({ realityFactory: pauseFactory, sleep: async () => {}, journal });
    const sharedAgentMemo = new Map();
    const runAttempt = () => {
      const { ctx: c } = makeFakeContext({ scope: makeScope({ endpoint: 'ready' }), maxIterations: 1, ciMaxPolls: 1 }, async (prompt, opts) => {
        const key = JSON.stringify({ prompt, opts });
        if (sharedAgentMemo.has(key)) return sharedAgentMemo.get(key);
        const res = { verdict: 'clean', summary: 'Clean', blockingFindings: '', advisoryNotes: '', conflictDetail: '' };
        sharedAgentMemo.set(key, res);
        return res;
      });
      c.runId = 'run-pause-final-iter';
      c.pause = async (key) => {
        if (!pausedOnce.has(key)) {
          pausedOnce.add(key);
          const err = new Error('Paused');
          err.name = 'AbortError';
          throw err;
        }
      };
      return pauseWf.run(c);
    };

    await assert.rejects(() => runAttempt(), { name: 'AbortError' });
    assert.equal(pausedOnce.size, 1);
    ciReady = true;
    const resumedOut = await runAttempt();
    assert.equal(resumedOut.status, 'verified-ready');
    assert.equal(pauseState.readyCalls, 1);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

const feedbackPage = (nodes, hasNextPage = false) => ({ nodes, pageInfo: { hasNextPage, endCursor: 'next-page' } });
const feedbackComment = (id, body, login = 'bob', authorAssociation = 'COLLABORATOR', type = 'User') =>
  ({ fullDatabaseId: String(id), body, author: { login, __typename: type }, authorAssociation });
const feedbackThread = (id, comments, state = {}) => ({ id, path: 'src/index.mjs', line: 10,
  isResolved: false, isOutdated: false, comments: feedbackPage(comments), ...state });
const feedbackReview = (id, state, body, { login = 'bob', authorAssociation = 'COLLABORATOR', commit = HEAD_SHA_1,
  submittedAt = new Date(Date.UTC(2026, 0, 1, 0, 0, id % 60)).toISOString() } = {}) => ({
  fullDatabaseId: String(id), state, body, submittedAt, commit: { oid: commit },
  author: { login, __typename: 'User' }, authorAssociation,
});
const feedbackResponse = (pullRequest) => ({ stdout: JSON.stringify({ data: { repository: { pullRequest } } }) });

test('createReality.readPrFeedback retains trusted replies and old requests and reconciles verified dismissal', async () => {
  let head = HEAD_SHA_1;
  let calls = 0;
  let changeHead = false;
  let feedbackChanged = false;
  let unknownIdentity;
  const reality = createReality({
    host: 'github.com',
    repository: 'octo/demo',
    actor: 'alice',
    exec: async (file, args, { input }) => {
      assert.equal(file, 'gh');
      assert.ok(args.includes('graphql'));
      const { query, variables } = JSON.parse(input);
      assert.deepEqual(variables, { owner: 'octo', name: 'demo', number: 101 });
      assert.match(query, /reviewThreads\(first:100\)[\s\S]*comments\(first:100\)[\s\S]*reviews\(first:100\)/);
      calls++;
      return feedbackResponse({
        headRefOid: changeHead && calls % 2 === 0 ? HEAD_SHA_2 : head,
        reviewThreads: feedbackPage([
          feedbackThread('thread-1', [
            feedbackComment(1, 'Guard against stale checkpoint retirement.'),
            feedbackComment(2, 'I fixed this.', 'alice', 'OWNER'),
            feedbackComment(3, 'Also cover retry on timeout.', 'charlie', 'MEMBER'),
          ], { isResolved: feedbackChanged }),
          feedbackThread('thread-2', [feedbackComment(4, 'Resolved finding.')], { isResolved: true }),
          feedbackThread('thread-3', [feedbackComment(5, 'Outdated finding.')], { isOutdated: true }),
          feedbackThread('thread-4', [
            { ...feedbackComment(7, feedbackChanged ? 'Only guard against missing input.'
              : 'Guard against empty input; the quoted marker is `<!-- workloom:v2-review:example -->`.'),
            ...(unknownIdentity === 'comment author' && { author: null }),
            ...(unknownIdentity === 'comment association' && { authorAssociation: null }) },
            feedbackComment(8, 'No change needed.', 'stranger', 'NONE'),
            feedbackComment(9, 'Acknowledged.', 'robot', 'MEMBER', 'Bot'),
          ]),
        ]),
        reviews: feedbackPage([
          { ...feedbackReview(6_291_245_416, feedbackChanged ? 'DISMISSED' : 'CHANGES_REQUESTED',
            'Still-active old request', { commit: BASE_SHA }),
          ...((feedbackChanged || unknownIdentity === 'review author') && { author: null }),
          ...((feedbackChanged || unknownIdentity === 'review association') && { authorAssociation: null }) },
          feedbackReview(21, 'COMMENTED', 'Handle recovery after cancellation.'),
          feedbackReview(22, 'COMMENTED', 'Do not treat me as trusted.', { login: 'stranger', authorAssociation: 'NONE' }),
          feedbackReview(23, 'COMMENTED', 'Old comment', { commit: BASE_SHA }),
          feedbackReview(24, 'CHANGES_REQUESTED', `${'Context. '.repeat(190)}\nHandle failed retries.`, { login: 'charlie' }),
          feedbackReview(25, 'COMMENTED', 'Self review', { login: 'alice' }),
          feedbackReview(26, 'COMMENTED', '<!-- workloom:v2-review:marker -->'),
          feedbackReview(27, 'COMMENTED', ''),
          feedbackReview(29, 'APPROVED', '', { login: 'dana' }),
          feedbackReview(28, 'CHANGES_REQUESTED', 'Superseded request', { login: 'dana', commit: BASE_SHA }),
          feedbackReview(31, 'DISMISSED', 'An unrelated dismissed review by bob.'),
          feedbackReview(32, 'CHANGES_REQUESTED', '', { login: 'frank', commit: BASE_SHA }),
          ...(feedbackChanged ? [feedbackReview(33, 'APPROVED', '', { login: 'frank' })] : []),
        ]),
      });
    },
  });

  const request = { pr: 101, headSha: HEAD_SHA_1, requireComplete: true };
  const { entries: feedback, complete } = await reality.readPrFeedback(request);
  assert.equal(complete, true);
  assert.deepEqual(feedback.map(({ id }) => id),
    ['thread:1', 'thread:3', 'thread:5', 'thread:7', 'review:21', 'review:23', 'review:6291245416', 'review:24', 'review:32']);
  assert.deepEqual(feedback[0], { id: 'thread:1', author: 'bob', path: 'src/index.mjs', line: 10,
    body: 'Guard against stale checkpoint retirement.' });
  assert.equal(feedback[2].outdated, true);
  assert.match(feedback[3].body, /Guard against empty input.*<!-- workloom:v2-review:example -->/);
  assert.equal(feedback[4].body, 'Handle recovery after cancellation.');
  assert.equal(feedback[6].reviewedHead, BASE_SHA);
  assert.equal(feedback[6].state, 'CHANGES_REQUESTED');
  assert.match(feedback[7].body, /Handle failed retries\.$/);
  assert.equal(feedback[8].body, '');
  assert.equal(calls, 2);
  for (const kind of ['comment author', 'comment association', 'review author', 'review association']) {
    unknownIdentity = kind;
    const id = kind.startsWith('comment') ? 'thread:7' : 'review:6291245416';
    const ledger = createFeedbackLedger();
    ledger.observe(101, { entries: feedback, complete });
    const partial = await reality.readPrFeedback({ ...request, requireComplete: false });
    assert.equal(partial.complete, false, kind);
    assert.ok(!partial.entries.some((entry) => entry.id === id), kind);
    assert.ok(ledger.observe(101, partial).some((entry) => entry.id === id), kind);
    await assert.rejects(() => reality.readPrFeedback(request), /reviewer identity/);
  }
  unknownIdentity = undefined;
  feedbackChanged = true;
  const current = await reality.readPrFeedback(request);
  assert.equal(current.complete, true);
  assert.deepEqual(current.entries.map(({ id }) => id), ['thread:5', 'thread:7', 'review:21', 'review:23', 'review:24']);
  assert.equal(current.entries[1].body, 'Only guard against missing input.');
  const ledger = createFeedbackLedger();
  ledger.observe(101, { entries: feedback, complete });
  assert.ok(!ledger.observe(101, current).some(({ id }) => id === 'review:6291245416'));
  head = HEAD_SHA_2;
  assert.equal((await reality.readPrFeedback({ ...request, requireComplete: false })).complete, false);
  await assert.rejects(() => reality.readPrFeedback(request), /exact PR head/);
  head = HEAD_SHA_1;
  await assert.rejects(() => reality.readPrFeedback({ ...request, headSha: HEAD_SHA_2 }), /exact PR head/);
  calls = 0;
  changeHead = true;
  await assert.rejects(() => reality.readPrFeedback(request), /exact PR head/);
});

test('createReality.readPrFeedback cannot retire feedback from a mixed paginated snapshot', async (t) => {
  for (const kind of ['thread state swaps', 'active thread has more comments', 'more review bodies', 'dismissal during verification']) await t.test(kind, async () => {
    let mode = 'stable';
    let reads = 0;
    let pageReads = 0;
    const reality = createReality({ repository: 'octo/demo', actor: 'alice', async exec(_file, args, { input }) {
      assert.ok(args.includes('graphql'));
      const { variables: { after } } = JSON.parse(input);
      reads++;
      if (after) pageReads++;
      const swap = mode === 'changing' && kind === 'thread state swaps';
      const extraComments = mode === 'changing' && kind === 'active thread has more comments';
      const dismissed = mode === 'resolved' || mode === 'changing' && kind === 'dismissal during verification' && reads % 2 === 1;
      const threads = [1, 2].map((id) => feedbackThread(`thread-${id}`, [
        feedbackComment(id, `Retain thread ${id} coverage.`),
      ], {
        // Each traversal can see both pages resolved if the other thread is opened before the next page.
        isResolved: swap || mode === 'resolved',
        ...(extraComments && { comments: feedbackPage([], true) }),
      }));
      return feedbackResponse({ headRefOid: HEAD_SHA_1,
        reviewThreads: swap ? feedbackPage([threads[after ? 1 : 0]], !after) : feedbackPage(threads),
        reviews: feedbackPage([feedbackReview(20, dismissed ? 'DISMISSED' : 'CHANGES_REQUESTED', 'Keep the fallback.')],
          mode === 'changing' && kind === 'more review bodies'),
      });
    } });
    const ledger = createFeedbackLedger();
    const request = { pr: 101, headSha: HEAD_SHA_1 };
    ledger.observe(101, await reality.readPrFeedback({ ...request, requireComplete: true }));
    mode = 'changing';
    const partial = await reality.readPrFeedback(request);
    assert.equal(partial.complete, false);
    assert.equal(ledger.observe(101, partial).length, 3);
    await assert.rejects(() => reality.readPrFeedback({ ...request, requireComplete: true }),
      kind === 'dismissal during verification' ? /feedback changed/ : /consistent snapshot across feedback pages/);
    assert.equal(pageReads, 0, 'Cursor traversal cannot certify completeness, even if it would repeatedly return the same mixed state.');
    mode = 'resolved';
    assert.deepEqual(ledger.observe(101, await reality.readPrFeedback({ ...request, requireComplete: true })), []);
  });
});

  function beginRepairScenario({ maximum = 1, scope = makeScope({ issue: 164 }), workspace, ...realityOverrides } = {}) {
    const receipts = new Map();
    let journal = workspace ? openJournal(workspace) : {
      read: (key) => receipts.get(key),
      keysWithPrefix: (prefix) => [...receipts.keys()].filter((key) => key.startsWith(prefix)),
      claim(key, value) {
        if (receipts.has(key)) return false;
        receipts.set(key, structuredClone(value));
        return true;
      },
    };
    const { state, realityFactory } = makeFakeReality({
      ...realityOverrides,
      initial: { ...realityOverrides.initial, issue: { number: scope.issue, title: 'Bound Address watch cadence',
        body: 'Original acceptance: keep dispatch and coverage guards and observe bounded cadence.', state: 'open',
        url: `https://github.com/octo/demo/issues/${scope.issue}` } },
    });
    const runs = new Map();
    const session = {
      sessionId: 'original-factory-parent',
      rpc: { mode: { async get() { return 'autopilot'; } } },
      workflow: {
        async start(_wf, { args }) {
          const run = { runId: `candidate-${runs.size + 1}`, status: 'running', liveAgentCount: 0, agents: [], args };
          runs.set(run.runId, run);
          return run;
        },
        async getRun(runId) { return runs.get(runId); },
        async getRunDetail(runId) { return runs.get(runId); },
        async resume(runId) { const run = runs.get(runId); run.status = 'running'; return run; },
      },
    };
    const action = (args, invocation = { sessionId: session.sessionId }) => handleV2Action({ session, journal, args, invocation, realityFactory });
    const start = (options = {}) => action({ action: 'start', scope, maxIterations: maximum, ...options });
    const run = async (admission, handler, { pause, ...args } = {}) => {
      const native = runs.get(admission.runId);
      const { ctx } = makeFakeContext({ ...native.args, ...args }, async (prompt, opts) => {
        if (opts.label.startsWith('v2:plan:')) return { plan: 'Implement the original acceptance.', blocked: false, reason: '' };
        if (opts.label.startsWith('v2:plan-review:')) return { verdict: 'clean', summary: 'Plan accepted' };
        return handler(prompt, opts);
      });
      Object.assign(ctx, { runId: native.runId, session, pause });
      const result = await defineAutonomousWorkflow({ journal, realityFactory, sleep: async () => {} }).run(ctx);
      native.status = 'completed';
      native.result = result;
      return result;
    };
    const seedLegacy = (maxIterations) => {
      const { host: _host, ...legacyScope } = scope;
      const args = { scope: legacyScope, maxIterations };
      const run = { runId: 'legacy-candidate-1', args, status: 'running', liveAgentCount: 0 };
      assert.equal(journal.claim(v2IssueKey(legacyScope), { runId: run.runId, scope: legacyScope, workflowArgs: args }), true);
      runs.set(run.runId, run);
      return run;
    };
    return { state, runs, journal, start, run, action, session, seedLegacy,
      reopenJournal() { journal = openJournal(workspace); return journal; } };
  }

  const cleanReview = (extra = {}) => ({
    verdict: 'clean', summary: 'Checks passed', blockingFindings: '', advisoryNotes: '',
    conflictDetail: '', findings: [], dispositions: [], broaderImpact: '', ...extra,
  });
  const cadenceSymptoms = 'Resume skips a cadence tick and duplicate telemetry repeats the same tick (shared scheduler cursor).';
  const doneWriting = { done: true, blocked: false, conflict: false, summary: 'Commit complete', reason: '' };
  const fullPatch = '@@ watch @@\n+authored cadence and unchanged dispatch/coverage guards\n';
  const repairPatch = '@@ watch @@\n-resume tick\n+advance cursor once\n';
  const buildHead = (state, head = HEAD_SHA_1) => {
    state.headSha = head;
    state.commitsAhead++;
    return doneWriting;
  };
  const resolvePrior = (prompt) => [...prompt.matchAll(/^- \[([a-f0-9]{16})\] architecture:/gm)].map(([, id]) => ({
    id, status: 'verified-resolved', evidence: 'Traced the affected caller and verified the resume sequence on this revision.',
  }));

  const checkpoint = {
    finding: 'Retire only after verifying the owned checkpoint.',
    invariant: 'verified-checkpoint-retirement', trigger: 'Retirement without independent verification',
    expected: 'Keep the owned checkpoint', observed: 'Checkpoint removed',
    evidence: 'The retire test observes an empty checkpoint store.',
  };
  const reportFinding = (row) => cleanReview({
    verdict: 'changes_requested', findings: [row.finding], observations: [row],
  });
  const openCandidate = (headSha = HEAD_SHA_1) => ({
    number: 101, url: `${PUBLIC_ROOT}/pull/101`, nodeId: 'PR_101', state: 'open',
    isDraft: true, headSha, baseRef: 'main', baseSha: BASE_SHA,
  });
  const decisionScenario = (t, options) => {
    const workspace = mkdtempSync(join(process.cwd(), '.factory-decision-test-'));
    t.after(() => rmSync(workspace, { recursive: true, force: true }));
    return beginRepairScenario({ workspace, ...options });
  };
  const continueRequest = (result) => ({
    action: 'continue', engine: 'v2', host: 'github.com', repository: 'octo/demo',
    issue: result.issue, requestId: result.decision.id,
  });
  const setElicitation = (fx, handler) => {
    fx.session.capabilities = { ui: { elicitation: true } };
    fx.session.ui = { elicitation: handler };
  };
  const select = (decision) => ({ action: 'accept', content: { decision } });

  function assessHostedFeedback(prompt, assess) {
    return { assessments: JSON.parse(prompt.split('\n').at(-1)).map((entry) => ({
      version: entry.version, ...assess(entry),
    })) };
  }
  const feedbackOpen = { status: 'open', evidence: 'The current candidate does not cover the reported case.' };
  const feedbackResolved = { status: 'verified-resolved', evidence: 'The regression check exercises the reported case on this checkout.' };

  test('#182 legacy checkout cleanup retains trusted feedback before validation or push', async (t) => {
    for (const mode of ['last iteration', 'restart after cleanup', 'restart before last-iteration settlement']) await t.test(mode, async (t) => {
      const maximum = mode === 'restart after cleanup' ? 2 : 1;
      let interrupted = false;
      let unavailable = false;
      const retained = { id: 'thread:50', author: 'bob', body: 'Keep the callback on restart.' };
      const fx = decisionScenario(t, { scope: makeScope({ issue: 182, endpoint: 'ready' }),
        initial: { pr: openCandidate(), headSha: HEAD_SHA_1, commitsAhead: 1, dirtyFiles: [' M watch.mjs'],
          prFeedback: [retained] },
        verifyWorktree(state) {
          if (mode === 'restart before last-iteration settlement' && state.headSha === HEAD_SHA_2 && !interrupted) {
            interrupted = true;
            throw Object.assign(new Error('Stopped after checkout cleanup'), { name: 'AbortError' });
          }
        },
        readPrFeedback(state) {
          if (mode === 'restart after cleanup' && state.headSha === HEAD_SHA_2 && !interrupted) {
            interrupted = true;
            throw Object.assign(new Error('Stopped after checkout cleanup'), { name: 'AbortError' });
          }
          if (unavailable) throw new Error('Feedback transport unavailable on resume');
          return state.prFeedback;
        },
      });
      const writes = [];
      const run = fx.seedLegacy(maximum);
      const handler = async (prompt, { label }) => {
        if (label.startsWith('v2:feedback:')) return assessHostedFeedback(prompt, ({ body }) => {
          assert.equal(body, 'Keep the callback on restart.');
          return fx.state.headSha === INPUT_SHA ? feedbackResolved : feedbackOpen;
        });
        if (!label.startsWith('v2:address:')) {
          assert.equal(writes.length, 2, 'Independent review must follow both cleanup and feedback repair.');
          return cleanReview();
        }
        assert.equal(fx.state.validateCalls, 0);
        assert.equal(fx.state.pushCalls, 0);
        writes.push(label);
        if (label.endsWith(':clean-dirty')) {
          assert.doesNotMatch(prompt, /Keep the callback on restart/);
          fx.state.dirtyFiles = [];
          return buildHead(fx.state, HEAD_SHA_2);
        }
        assert.match(label, /fix-comments$/);
        assert.match(prompt, /Keep the callback on restart/);
        return buildHead(fx.state, INPUT_SHA);
      };
      if (mode !== 'last iteration') {
        await assert.rejects(() => fx.run(run, handler), /Stopped after checkout cleanup/);
        assert.equal(fx.state.validateCalls, 0);
        assert.equal(fx.state.pushCalls, 0);
        fx.reopenJournal();
        unavailable = true;
        const held = await fx.run(run, async () => assert.fail('A failed scan must not dispatch a worker after restart.'));
        assert.equal(held.status, 'blocked', held.blocker);
        assert.match(held.blocker, /Feedback transport unavailable on resume/);
        const prefix = `v2:run:${run.runId}:pr-feedback:snapshot:101:`;
        const [snapshot] = fx.journal.keysWithPrefix(prefix);
        assert.equal(fx.journal.read(snapshot).rows[0].body, retained.body);
        assert.equal(fx.state.validateCalls + fx.state.pushCalls + fx.state.readyCalls, 0);
        fx.reopenJournal();
        unavailable = false;
      }
      const result = await fx.run(run, handler);
      assert.equal(writes[0], 'v2:address:iter-1:clean-dirty');
      assert.equal(fx.state.mergeCalls, 0);
      if (maximum === 1) {
        assert.equal(result.status, 'blocked', result.blocker);
        assert.equal(writes.length, 1);
        assert.equal(result.decision.evidence.taskKind, 'fix-comments');
        assert.match(result.decision.evidence.detail, /Keep the callback on restart/);
        assert.equal(result.decision.budget.remaining, 0);
        assert.equal(fx.state.validateCalls, 0);
        assert.equal(fx.state.pushCalls, 0);
        assert.equal(fx.state.readyCalls, 0);
      } else {
        assert.equal(result.status, 'verified-ready', result.blocker);
        assert.equal(writes[1], 'v2:address:iter-2:fix-comments');
        assert.equal(fx.state.pushCalls, 1);
        assert.equal(fx.state.readyCalls, 1);
      }
    });
  });

  test('#182 a proven reopened invariant across lenses is routed to Address with the decisive check', async () => {
    const fx = beginRepairScenario({ maximum: 3, readDiff: () => ({ files: ['watch.mjs'], patch: repairPatch }) });
    const heads = [HEAD_SHA_1, HEAD_SHA_2, INPUT_SHA, MERGE_SHA];
    let index = 0;
    const out = await fx.run(await fx.start(), async (prompt, { label }) => {
      if (label.startsWith('v2:build:') || label.startsWith('v2:address:')) {
        if (index === 3) {
          assert.match(prompt, /Decisive checks for reopened invariants/);
          assert.match(prompt, /verified-checkpoint-retirement.*Checkpoint removed/);
          assert.ok(prompt.includes(HEAD_SHA_2));
        }
        return buildHead(fx.state, heads[index++]);
      }
      if (label.includes('panel-1:') && label.includes(':architecture:')) return reportFinding(checkpoint);
      if (label.includes('panel-2:') && label.includes(':architecture:')) {
        return cleanReview({ dispositions: resolvePrior(prompt) });
      }
      if (label.includes('panel-2:') && label.includes(':engineering:')) return reportFinding({
        ...checkpoint, finding: 'Do not write while auto-merge is queued.', invariant: 'stack-write-guard',
        trigger: 'Queued stack', expected: 'Hold writes', observed: 'Write dispatched', evidence: 'Stack fixture sees a dispatch.',
      });

      test('#182 an Address conflict report independently shown compatible uses the remaining repair without a question', async () => {
        const fx = beginRepairScenario({ maximum: 2 });
        const out = await fx.run(await fx.start(), async (prompt, { label }) => {
          if (label.startsWith('v2:build:')) return buildHead(fx.state);
          if (label.startsWith('v2:address:batch-1:')) {
            return { done: false, blocked: true, conflict: true, reason: 'Checkpoint retention and stack safety look incompatible.' };
          }
          if (label.startsWith('v2:tradeoff:')) {
            assert.match(prompt, /Checkpoint retention and stack safety/);
            return { verdict: 'compatible', trigger: 'Stack auto-merge is queued',
              check: 'Verification stops dispatch independently of releasing the checkpoint.',
              explanation: 'A read-only retirement check need not write to the queued PR.' };
          }
          if (label.startsWith('v2:address:batch-2:')) {
            assert.match(prompt, /A read-only retirement check need not write to the queued PR/);
            return buildHead(fx.state, HEAD_SHA_2);
          }
          if (label.includes(':architecture:')) {
            return fx.state.headSha === HEAD_SHA_1 ? reportFinding(checkpoint) : cleanReview({ dispositions: resolvePrior(prompt) });
          }
          return cleanReview();
        });
        assert.equal(out.status, 'verified-draft', out.blocker);
        assert.deepEqual(out.repairs, { consumed: 2, maximum: 2, remaining: 0 });
        assert.equal(out.decision, undefined);
      });

      test('#182 the original legacy budget is carried across the verified decision successor', async (t) => {
        const scope = makeScope({ issue: 182, endpoint: 'ready' });
        const fx = decisionScenario(t, { scope });
        const finding = cleanReview({ verdict: 'changes_requested', findings: [checkpoint.finding] });
        const first = await fx.run(fx.seedLegacy(1), async (_prompt, { label }) => {
          if (label.startsWith('v2:build:')) return buildHead(fx.state);
          return label.includes(':architecture:') ? finding : cleanReview();
        });
        assert.equal(first.status, 'blocked', first.blocker);
        assert.deepEqual(first.decision.budget, { maximum: 1, consumed: 1, remaining: 0, units: 'legacy iterations' });
        assert.equal(first.decision.evidence.review.url, fx.state.reviews[0].url);
        assert.equal(fx.state.readyCalls, 0);
        fx.reopenJournal();
        setElicitation(fx, async () => select('grant-one'));
        const admission = await fx.action(continueRequest(first));
        fx.state.prFeedback = [{ id: 'review:78', author: 'bob', body: 'Check the watcher after a retry.' }];
        const writes = [];
        const out = await fx.run(admission, async (prompt, { label }) => {
          if (label.startsWith('v2:feedback:')) return assessHostedFeedback(prompt, () =>
            fx.state.headSha === HEAD_SHA_2 ? feedbackResolved : feedbackOpen);
          if (label.startsWith('v2:address:')) {
            writes.push(label);
            assert.ok(prompt.includes(checkpoint.finding));
            assert.match(prompt, /Check the watcher after a retry/);
            fx.state.prFeedback = [];
            return buildHead(fx.state, HEAD_SHA_2);
          }
          if (label.includes(':architecture:')) assert.match(prompt, /\[[a-f0-9]{16}\] architecture: Retire only after verifying/);
          return cleanReview({ dispositions: label.includes(':architecture:') ? resolvePrior(prompt) : [] });
        });
        assert.equal(out.status, 'verified-ready', out.blocker);
        assert.deepEqual(writes, ['v2:address:iter-2:fix-review']);
        assert.equal(out.iterations, 2);
        assert.equal(out.iterationMaximum, 2);
        assert.equal(fx.state.readyCalls, 1);
        assert.equal(fx.state.mergeCalls, 0);
      });

      test('#182 a legacy finding stays open when another lens tries to close it and its owner omits a disposition', async (t) => {
        const fx = decisionScenario(t, { scope: makeScope({ issue: 182, endpoint: 'ready' }) });
        const result = await fx.run(fx.seedLegacy(2), async (prompt, { label }) => {
          if (label.startsWith('v2:build:')) return buildHead(fx.state);
          if (label.startsWith('v2:address:')) return buildHead(fx.state, HEAD_SHA_2);
          if (label.startsWith('v2:review:iter-1:architecture')) {
            return cleanReview({ verdict: 'changes_requested', findings: [checkpoint.finding] });
          }
          return cleanReview({ dispositions: label.startsWith('v2:review:iter-2:engineering') ? resolvePrior(prompt) : [] });
        });
        assert.equal(result.status, 'blocked', result.blocker);
        assert.ok(result.decision.evidence.detail.includes(checkpoint.finding));
        assert.match(fx.state.reviews.at(-1).body, /Blocking Findings/);
        assert.equal(fx.state.comments.length, 0);
        assert.equal(fx.state.readyCalls, 0);
      });

      test('#182 a verified answer cannot be applied after drift at native successor startup', async (t) => {
        const fx = decisionScenario(t, { scope: makeScope({ issue: 182, endpoint: 'ready' }) });
        const first = await fx.run(await fx.start(), async (_prompt, { label }) => {
          if (label.startsWith('v2:build:')) return buildHead(fx.state);
          if (label.startsWith('v2:address:')) return buildHead(fx.state, HEAD_SHA_2);
          return label.includes(':architecture:') ? reportFinding(checkpoint) : cleanReview();
        });

        test('#182 an uncertain successor push cannot be replayed by start or resume', async (t) => {
          const fx = decisionScenario(t, {
            scope: makeScope({ issue: 182, endpoint: 'ready' }),
            beforePush(state) {
              if (state.headSha === INPUT_SHA) {
                state.publishedBranchHead = INPUT_SHA;
                throw Object.assign(new Error('Lost publication acknowledgement'), { name: 'AbortError' });
              }
            },
          });
          const first = await fx.run(await fx.start(), async (_prompt, { label }) => {
            if (label.startsWith('v2:build:')) return buildHead(fx.state);
            if (label.startsWith('v2:address:')) return buildHead(fx.state, HEAD_SHA_2);
            return label.includes(':architecture:') ? reportFinding(checkpoint) : cleanReview();
          });
          setElicitation(fx, async () => select('grant-one'));
          const admitted = await fx.action(continueRequest(first));
          await assert.rejects(() => fx.run(admitted, async (_prompt, { label }) => {
            if (label.startsWith('v2:address:')) return buildHead(fx.state, INPUT_SHA);
            return cleanReview();
          }), { name: 'AbortError' });
          const native = fx.runs.get(admitted.runId);
          native.status = 'error';
          const pushes = fx.state.pushCalls;
          fx.reopenJournal();
          await fx.action({ action: 'resume', repository: 'octo/demo', issue: first.issue });
          const result = await fx.run(admitted, async () => assert.fail('Do not use a worker after an uncertain push.'));
          assert.equal(result.status, 'blocked');
          assert.match(result.blocker, /publication attempt is uncertain/);
          assert.equal(fx.state.pushCalls, pushes);
          assert.equal(fx.state.readyCalls, 0);
          assert.equal((await fx.start()).runId, admitted.runId);
          assert.equal(fx.runs.size, 2);
        });
        setElicitation(fx, async () => select('grant-one'));
        const admitted = await fx.action(continueRequest(first));
        fx.state.baseSha = BASE_SHA_2;
        const { pushCalls, syncCalls, validateCalls } = fx.state;
        const result = await fx.run(admitted, async () => assert.fail('Changed candidate must not run a worker.'));
        assert.equal(result.status, 'blocked');
        assert.match(result.blocker, /Decision is stale|no longer matches/);
        assert.equal(fx.state.readyCalls, 0);
        assert.deepEqual([fx.state.pushCalls, fx.state.syncCalls, fx.state.validateCalls], [pushCalls, syncCalls, validateCalls]);
        assert.equal((await fx.start()).runId, admitted.runId, 'ordinary start must not bypass reconciliation');
      });
      if (label.includes('panel-3:') && label.includes(':security:')) {
        return reportFinding({ ...checkpoint, finding: 'Premature checkpoint retirement recurred.' });
      }
      const dispositions = [...prompt.matchAll(/^- \[([a-f0-9]{16})\] (\w+):/gm)]
        .filter(([, , lens]) => label.includes(`:${lens}:`))
        .map(([, id]) => ({ id, status: 'verified-resolved', evidence: 'Repeated the independent reproduction on this exact revision.' }));
      return cleanReview({ dispositions });
    });
    assert.equal(out.status, 'verified-draft', out.blocker);
    assert.equal(out.decision, undefined);
    assert.equal(out.repairs.consumed, 3);
    assert.match(fx.state.reviews[2].body, /Reopened invariants/);
    assert.equal(fx.state.comments.length, 1);
  });

  test('#182 reviewed exhaustion reopens across restart, accepts only native input and reserves one successor', async (t) => {
    const fx = decisionScenario(t, { scope: makeScope({ issue: 182, endpoint: 'ready' }) });
    const admitted = await fx.start();
    const out = await fx.run(admitted, async (_prompt, { label }) => {
      if (label.startsWith('v2:build:')) return buildHead(fx.state);
      if (label.startsWith('v2:address:')) return buildHead(fx.state, HEAD_SHA_2);
      return label.includes(':architecture:') ? reportFinding(checkpoint) : cleanReview();
    });
    assert.equal(out.status, 'blocked');
    assert.equal(out.decision.state, 'unavailable');
    assert.equal(out.decision.evidence.phase, 'Review');
    assert.equal(out.decision.evidence.review.url, fx.state.reviews.at(-1).url);
    assert.equal(out.decision.candidate.pr.headSha, HEAD_SHA_2);
    assert.deepEqual(out.decision.budget, { maximum: 1, consumed: 1, remaining: 0, units: 'corrective source batches' });
    assert.equal(fx.state.comments.length, 0);
    assert.equal(fx.state.readyCalls, 0);
    assert.equal(fx.state.mergeCalls, 0);
    const request = continueRequest(out);
    assert.match(out.report, /Trusted native developer input is unavailable/);
    assert.ok(out.report.includes(JSON.stringify(request)));
    fx.reopenJournal();
    assert.equal((await fx.start({ maxIterations: 10 })).runId, admitted.runId);
    assert.equal((await fx.action({ ...request, action: 'resume', requestId: undefined })).runId, admitted.runId);
    await assert.rejects(() => fx.action({ ...request, answer: 'grant-one', actor: 'alice', authorityRef: 'turn:1' }), /never an answer/);
    await assert.rejects(() => fx.action(request, { sessionId: 'foreign-parent' }), /not owned/);
    await assert.rejects(() => fx.action({ ...request, requestId: '0'.repeat(64) }), /mismatched/);
    let prompts = 0;
    setElicitation(fx, async () => { prompts++; return { action: 'cancel' }; });
    assert.equal((await fx.action(request)).decision.state, 'cancelled');
    let respond;
    const answer = new Promise((resolve) => { respond = resolve; });
    let shown;
    const showing = new Promise((resolve) => { shown = resolve; });
    setElicitation(fx, async ({ message, requestedSchema }) => {
      prompts++;
      assert.ok(message.includes(HEAD_SHA_2) && message.includes(out.decision.evidence.review.url));
      assert.deepEqual(requestedSchema.properties.decision.oneOf.map(({ const: id }) => id), ['grant-one', 'hold']);
      shown();
      return answer;
    });
    const first = fx.action(request);
    await showing;
    assert.equal((await fx.action(request)).runId, admitted.runId);
    respond(select('grant-one'));
    const successor = await first;
    assert.equal(prompts, 2);
    assert.equal(fx.runs.size, 2);
    assert.equal(fx.runs.get(successor.runId).args.repairItem.maximum, 2);
    fx.reopenJournal();
    await assert.rejects(() => fx.action(request), /already continued/);
    const ready = await fx.run(successor, async (prompt, { label }) => {
      if (label.startsWith('v2:address:')) return buildHead(fx.state, INPUT_SHA);
      return cleanReview({ dispositions: label.includes(':architecture:') ? resolvePrior(prompt) : [] });
    });
    assert.equal(ready.status, 'verified-ready', ready.blocker);
    assert.equal(ready.pr, out.pr);
    assert.equal(ready.repairs.consumed, 2);
    assert.equal(fx.state.validateCalls, 4);
    assert.equal(fx.state.reviews.length, 3);
    assert.equal(fx.state.comments.length, 1);
    assert.equal(fx.state.readyCalls, 1);
    assert.equal(fx.state.mergeCalls, 0);
  });

  test('#182 the decision successor checks hosted feedback before repair, proof and readiness', async (t) => {
    for (const mode of ['incomplete scan', 'unresolved thread', 'unchanged handled thread', 'late review', 'edit during assessment']) await t.test(mode, async (t) => {
      const reads = [];
      let continued = false;
      let verifiedRepair = false;
      let interrupted = false;
      const fx = decisionScenario(t, {
        scope: makeScope({ issue: 182, endpoint: 'ready' }),
        readPrFeedback(state, params) {
          if (!continued) return [];
          assert.equal(params.pr, 101);
          reads.push(params.headSha);
          if (mode === 'incomplete scan') throw new Error('Review threads unavailable');
          if (mode === 'unchanged handled thread' && verifiedRepair && !interrupted) {
            interrupted = true;
            throw Object.assign(new Error('Stopped after retaining independent feedback assessments'), { name: 'AbortError' });
          }
          return state.prFeedback;
        },
        inspectCi(state) {
          if (mode === 'late review') state.prFeedback.push({ id: 'review:90', author: 'bob', body: 'Check the manual recovery path.' });
          return { status: 'passed', failedChecks: [] };
        },
      });
      const first = await fx.run(await fx.start(), async (_prompt, { label }) => {
        if (label.startsWith('v2:build:')) return buildHead(fx.state);
        if (label.startsWith('v2:address:')) return buildHead(fx.state, HEAD_SHA_2);
        return label.includes(':architecture:') ? reportFinding(checkpoint) : cleanReview();
      });
      setElicitation(fx, async () => select('grant-one'));
      const admitted = await fx.action(continueRequest(first));
      fx.reopenJournal();
      continued = true;
      fx.state.prFeedback = [
        { id: 'thread:89', author: 'bob', body: 'Cover recovery on restart.' },
        { id: 'review:88', author: 'bob', state: 'COMMENTED', body: 'LGTM' },
      ];
      const handler = async (prompt, { label }) => {
        assert.notEqual(mode, 'incomplete scan', 'An unverifiable scan must hold before any worker dispatch.');
        if (label.startsWith('v2:feedback:')) return assessHostedFeedback(prompt, ({ body }) => {
          assert.ok(!interrupted, 'Restart should reuse the assessments for identical evidence on the same candidate.');
          if (body === 'LGTM') return { status: 'not-actionable', evidence: 'An acknowledgement with no requested change.' };
          if (body === 'Cover recovery on restart.' && fx.state.headSha === INPUT_SHA && mode !== 'unresolved thread') {
            assert.equal(fx.state.reviews.length, 3, 'A verified repair must still pass the independent panel.');
            verifiedRepair = true;
            if (mode === 'edit during assessment') fx.state.prFeedback[0].body += ' Also check the manual recovery path.';
            return feedbackResolved;
          }
          return feedbackOpen;
        });
        if (label.startsWith('v2:address:')) {
          assert.match(label, /fix-comments$/);
          assert.match(prompt, /Cover recovery on restart/);
          assert.doesNotMatch(prompt, /LGTM/);
          assert.equal(fx.state.pushCalls, 2, 'Feedback must be read before pushing past the commented head.');
          return buildHead(fx.state, INPUT_SHA);
        }
        return cleanReview({ dispositions: label.includes(':architecture:') ? resolvePrior(prompt) : [] });
      };
      if (mode === 'unchanged handled thread') {
        await assert.rejects(() => fx.run(admitted, handler), /Stopped after retaining independent feedback assessments/);
        assert.equal(fx.state.comments.length, 0);
        assert.equal(fx.state.readyCalls, 0);
        fx.reopenJournal();
      }
      const result = await fx.run(admitted, handler);
      assert.equal(result.status, mode === 'unchanged handled thread' ? 'verified-ready' : 'blocked', result.blocker);
      assert.equal(reads[0], HEAD_SHA_2);
      assert.equal(fx.state.readyCalls, mode === 'unchanged handled thread' ? 1 : 0);
      assert.equal(fx.state.mergeCalls, 0);
      if (mode === 'incomplete scan') {
        assert.match(result.blocker, /Could not verify current PR feedback.*Review threads unavailable/);
        assert.equal(fx.state.pushCalls, 2);
      } else if (mode !== 'unchanged handled thread') {
        assert.equal(reads.at(-1), INPUT_SHA);
        assert.match(result.decision.evidence.detail, mode === 'unresolved thread' ? /Cover recovery on restart/ : /check the manual recovery path/i);
        assert.equal(result.decision.budget.remaining, 0);
        assert.equal(fx.state.pushCalls, 3);
      }
      assert.equal(fx.state.comments.length, ['late review', 'unchanged handled thread'].includes(mode) ? 1 : 0);
    });
  });

  test('#182 unresolved assessment or oversized feedback holds before corrective writes', async (t) => {
    for (const [mode, body] of [['no disposition', 'Guard against empty input.'], ['oversized', 'x'.repeat(50_000)]]) {
      await t.test(mode, async (t) => {
        const fx = decisionScenario(t, { scope: makeScope({ issue: 182, endpoint: 'ready' }),
          initial: { pr: openCandidate(), headSha: HEAD_SHA_1, commitsAhead: 1,
            prFeedback: [{ id: 'review:92', author: 'bob', state: 'CHANGES_REQUESTED', body }] },
          readPrFeedback: (state) => ({ entries: state.prFeedback, complete: state.prFeedback.length > 0 }),
        });

        const run = fx.seedLegacy(2);
        let workers = 0;
        const handler = async (_prompt, { label }) => {
          workers++;
          assert.match(label, /^v2:feedback:/);
          return { assessments: [] };
        };
        const result = await fx.run(run, handler);
        assert.equal(result.status, 'blocked', result.blocker);
        assert.match(result.blocker, mode === 'no disposition' ? /assessment was incomplete/ : /exceeds the assessment bound/);
        assert.equal(workers, mode === 'no disposition' ? 1 : 0);
        if (mode === 'oversized') {
          fx.reopenJournal();
          fx.state.prFeedback = [];
          const restarted = await fx.run(run, handler);
          assert.match(restarted.blocker, /exceeds the assessment bound/);
          assert.equal(workers, 0);
        }
        assert.equal(fx.state.validateCalls, 0);
        assert.equal(fx.state.pushCalls, 0);
        assert.equal(fx.state.readyCalls, 0);
      });
    }
  });

  test('#182 complete feedback reconciliation survives restart and never repairs a superseded version', async (t) => {
    for (const mode of ['edited comment', 'shortened request', 'dismissed request', 'unknown new comment']) await t.test(mode, async (t) => {
      const oversized = mode === 'shortened request' || mode === 'dismissed request';
      const old = oversized
        ? { id: 'review:92', author: 'bob', state: 'CHANGES_REQUESTED', body: 'x'.repeat(50_000) }
        : { id: 'thread:50', author: 'bob', body: 'Remove the retry.' };
      const revised = { ...old, body: 'Keep the retry but bound it.' };
      const active = mode === 'dismissed request' ? [] : [revised];
      let complete = mode !== 'dismissed request';
      let abortAfterAssessment = false;
      const fx = decisionScenario(t, { scope: makeScope({ issue: 182, endpoint: 'ready' }),
        initial: { pr: openCandidate(), headSha: HEAD_SHA_1, commitsAhead: 1, prFeedback: complete ? [old] : [] },
        readPrFeedback(state) {
          if (abortAfterAssessment) throw Object.assign(new Error('Stopped after retaining assessment'), { name: 'AbortError' });
          return { entries: state.prFeedback, complete };
        },
      });
      const run = fx.seedLegacy(2);
      let workers = 0;
      const noWorkers = async () => { workers++; throw new Error('Unverified feedback must not reach a worker'); };
      if (mode === 'dismissed request') {
        assert.equal(fx.journal.claim(`v2:run:${run.runId}:pr-feedback:oversized:101`, {
          reason: 'Trusted PR feedback review:92 exceeds the assessment bound; reconcile the full finding before proceeding.',
        }), true);
      }
      if (oversized) {
        const initial = await fx.run(run, noWorkers);
        assert.equal(initial.status, 'blocked');
        assert.match(initial.blocker, /exceeds the assessment bound/);
      } else if (mode === 'edited comment') {
        await assert.rejects(() => fx.run(run, async (prompt, { label }) => {
          assert.match(label, /^v2:feedback:/);
          const result = assessHostedFeedback(prompt, ({ body }) => {
            assert.equal(body, old.body);
            return feedbackResolved;
          });
          abortAfterAssessment = true;
          return result;
        }), /Stopped after retaining assessment/);
        abortAfterAssessment = false;
      }

      const held = async (entries, reason) => {
        fx.reopenJournal();
        complete = false;
        fx.state.prFeedback = entries;
        const partial = await fx.run(run, noWorkers);
        assert.equal(partial.status, 'blocked', partial.blocker);
        assert.match(partial.blocker, reason);
        assert.equal(workers, 0);
        assert.equal(fx.state.validateCalls + fx.state.pushCalls + fx.state.readyCalls + fx.state.mergeCalls + fx.state.comments.length, 0);
      };
      // The unverified source may not appear in the scan at all. Even a retained resolution must not be used.
      await held([], oversized ? /exceeds the assessment bound/ : /Current PR feedback was incomplete/);
      if (mode === 'edited comment') {
        await held(active, /thread:50 has competing versions/);
        await held([], /thread:50 has competing versions/);
      }
      fx.reopenJournal();
      complete = true;
      fx.state.prFeedback = active;
      if (active.length) {
        await assert.rejects(() => fx.run(run, async (prompt, { label }) => {
          assert.match(label, /^v2:feedback:/);
          assert.deepEqual(JSON.parse(prompt.split('\n').at(-1)).map(({ body }) => body), [revised.body]);
          throw Object.assign(new Error('Stopped after retaining the reconciled snapshot'), { name: 'AbortError' });
        }), /Stopped after retaining the reconciled snapshot/);
        await held([], /Current PR feedback was incomplete/);
        complete = true;
        fx.state.prFeedback = active;
      }
      let repairs = 0;
      const result = await fx.run(run, async (prompt, { label }) => {
        if (label.startsWith('v2:feedback:')) return assessHostedFeedback(prompt, ({ body }) => {
          assert.equal(body, revised.body);
          return fx.state.headSha === HEAD_SHA_2 ? feedbackResolved : feedbackOpen;
        });
        if (label.startsWith('v2:address:')) {
          repairs++;
          assert.match(label, /fix-comments$/);
          assert.match(prompt, /Keep the retry but bound it/);
          assert.doesNotMatch(prompt, /Remove the retry/);
          return buildHead(fx.state, HEAD_SHA_2);
        }
        return cleanReview();
      });
      assert.equal(result.status, 'verified-ready', result.blocker);
      assert.equal(repairs, active.length);
      assert.ok(fx.state.validateCalls && fx.state.reviews.length);
      assert.equal(fx.state.readyCalls, 1);
      assert.equal(fx.state.mergeCalls, 0);
    });
  });

  test('#182 an incomplete delivery scan blocks ordinary proof and readiness', async (t) => {
    for (const stage of ['before proof', 'before readiness']) await t.test(stage, async (t) => {
      let checkedCi = false;
      const fx = decisionScenario(t, { scope: makeScope({ issue: 182, endpoint: 'ready' }),
        initial: { pr: openCandidate(), headSha: HEAD_SHA_1, commitsAhead: 1 },
        readPrFeedback(state) {
          const incomplete = stage === 'before proof' ? state.reviews.length > 0 : checkedCi;
          return { entries: [], complete: !incomplete, reason: 'Unverifiable reviewer identity' };
        },
        inspectCi() {
          checkedCi = true;
          return { status: 'passed', failedChecks: [] };
        },
      });
      const result = await fx.run(fx.seedLegacy(2), async (_prompt, { label }) => {
        assert.match(label, /^v2:review:/);
        return cleanReview();
      });
      assert.equal(result.status, 'blocked', result.blocker);
      assert.match(result.blocker, /Unverifiable reviewer identity/);
      assert.equal(fx.state.reviews.length, 1);
      assert.equal(fx.state.comments.length, stage === 'before proof' ? 0 : 1);
      assert.equal(fx.state.readyCalls + fx.state.mergeCalls, 0);
    });
  });

  test('#182 failed last repair records unpublished Test evidence without a push or older review', async (t) => {
    for (const published of [false, true]) await t.test(published ? 'existing published head' : 'no PR', async (t) => {
      const scope = makeScope({ issue: 182 });
      const fx = decisionScenario(t, {
        scope, initial: published ? { pr: openCandidate(), headSha: HEAD_SHA_1, commitsAhead: 1,
          prFeedback: [{ id: 'existing', author: 'bob', body: 'Fix coverage.' }] } : undefined,
        readPrFeedback: (state, { headSha }) => headSha === HEAD_SHA_1 ? state.prFeedback : [],
        runValidation: (state) => state.headSha === INPUT_SHA
          ? { ok: true, passed: ['npm test'] }
          : { ok: false, failedCommand: 'npm test', outputTail: `secret ghp_1234567890abcdefghijklmnopqrstuvwx ${'x'.repeat(4_000)}`, passed: [] },
      });
      let prompted = 0;
      setElicitation(fx, async () => { prompted++; return select('grant-one'); });
      const out = await fx.run(await fx.start(), async (prompt, { label }) => {
        if (label.startsWith('v2:build:')) return buildHead(fx.state);
        if (label.startsWith('v2:feedback:')) return assessHostedFeedback(prompt, () => feedbackOpen);
        if (label.startsWith('v2:address:')) return buildHead(fx.state, HEAD_SHA_2);
        throw new Error('Review must not run on a locally failing revision');
      });
      assert.equal(out.status, 'blocked', out.blocker);
      assert.equal(out.decision.state, 'answered');
      assert.equal(out.decision.candidate.headSha, HEAD_SHA_2);
      assert.equal(out.decision.candidate.baseSha, BASE_SHA);
      assert.equal(out.decision.candidate.pr?.headSha ?? null, published ? HEAD_SHA_1 : null);
      assert.equal(out.decision.evidence.phase, 'Test');
      assert.equal(out.decision.evidence.failedCommand, 'npm test');
      assert.equal(out.decision.evidence.review, undefined);
      assert.ok(out.decision.evidence.outputTail.length <= 2_500);
      assert.doesNotMatch(out.report, /ghp_123456|\/commit\/bbbb/);
      assert.equal(fx.state.pushCalls, 0);
      assert.equal(fx.state.reviews.length, 0);
      assert.equal(fx.runs.size, 1);
      fx.reopenJournal();
      const successor = await fx.action(continueRequest(out));
      assert.equal(prompted, 1, 'restart must not re-ask a verified answer');
      const next = await fx.run(successor, async (prompt, { label }) => {
        if (label.startsWith('v2:feedback:')) return assessHostedFeedback(prompt, () =>
          fx.state.headSha === INPUT_SHA ? feedbackResolved : feedbackOpen);
        return label.startsWith('v2:address:') ? buildHead(fx.state, INPUT_SHA) : cleanReview();
      });
      assert.equal(next.status, 'verified-draft', next.blocker);
      assert.equal(fx.state.pushCalls, 1);
      assert.equal(fx.state.comments.length, 1);
    });
  });

  test('#182 continuation rejects changed local head, hosted head, base and policy before accepting a selection', async (t) => {
    for (const [label, change] of [
      ['local head', (s) => { s.headSha = INPUT_SHA; }],
      ['PR head', (s) => { s.pr.headSha = INPUT_SHA; }],
      ['target base', (s) => { s.baseSha = BASE_SHA_2; }],
      ['policy', (s) => { s.policy = 'new-policy'; }],
    ]) await t.test(label, async (t) => {
      const fx = decisionScenario(t, { scope: makeScope({ issue: 182 }) });
      const out = await fx.run(await fx.start(), async (_prompt, { label }) => {
        if (label.startsWith('v2:build:')) return buildHead(fx.state);
        if (label.startsWith('v2:address:')) return buildHead(fx.state, HEAD_SHA_2);
        return label.includes(':architecture:') ? reportFinding(checkpoint) : cleanReview();
      });
      setElicitation(fx, async () => { change(fx.state); return select('grant-one'); });
      const held = await fx.action(continueRequest(out));
      assert.equal(held.decision.state, 'stale');
      assert.equal(held.decision.selection, undefined);
      assert.equal(fx.runs.size, 1);
      assert.equal(fx.state.pushCalls, 2);
      assert.equal(fx.state.comments.length, 0);
      assert.equal(fx.state.readyCalls, 0);
    });
  });

  test('#182 a corroborated product tradeoff does not grant repairs or waive merge policy', async (t) => {
    const scope = makeScope({ issue: 182, endpoint: 'merge', mergeConsent: '--runner --merge' });
    const fx = decisionScenario(t, { scope, initial: { mergeGate: { eligible: false, reason: 'Policy requires independent approval.' } } });
    const options = [
      { constraint: 'Use schedule A', consequence: 'Schedule B is unavailable for this exclusive slot.' },
      { constraint: 'Use schedule B', consequence: 'Schedule A is unavailable for this exclusive slot.' },
    ];
    const work = async (prompt, { label }) => {
      if (label.startsWith('v2:build:')) return buildHead(fx.state);
      if (label.startsWith('v2:tradeoff:')) return { verdict: 'incompatible', trigger: 'Both schedules claim the same exclusive slot',
        check: 'Verified in the slot allocator test that the slot has exactly one owner.',
        explanation: 'A and B require exclusive ownership of the same slot at the same time.', options, recommendation: 'option-1' };
      if (label.startsWith('v2:address:')) {
        assert.match(prompt, /Verified developer product choice: Use schedule B/);
        return buildHead(fx.state, HEAD_SHA_2);
      }
      if (fx.state.headSha === HEAD_SHA_1 && label.includes(':architecture:')) {
        return cleanReview({ verdict: 'conflict', conflictDetail: 'Both schedules ask for an exclusive slot.' });
      }
      return cleanReview();
    };
    const first = await fx.run(await fx.start(), work);
    assert.equal(first.decision.kind, 'tradeoff');
    assert.equal(first.decision.budget.remaining, 1);
    assert.deepEqual(first.decision.options.map(({ id }) => id), ['option-1', 'option-2', 'hold']);
    assert.equal(fx.state.comments.length, 0);
    setElicitation(fx, async () => select('option-2'));
    const successor = await fx.action(continueRequest(first));
    const result = await fx.run(successor, work);
    assert.equal(result.status, 'blocked');
    assert.match(result.blocker, /Policy requires independent approval/);
    assert.deepEqual(result.repairs, { maximum: 1, consumed: 1, remaining: 0 });
    assert.equal(fx.state.comments.length, 1);
    assert.equal(fx.state.readyCalls, 0);
    assert.equal(fx.state.mergeCalls, 0);
  });

  test('createReality.readPr projects the REST branch and both repositories for ownership checks', async () => {
    const scope = makeScope();
    const reality = createReality({
      ...scope,
      exec: async (file, args) => {
        assert.equal(file, 'gh');
        assert.ok(args.includes('repos/octo/demo/pulls/101'));
        return { stdout: JSON.stringify({
          number: 101, state: 'open', draft: true,
          head: { ref: scope.branch, sha: HEAD_SHA_1, repo: { full_name: 'octo/demo' } },
          base: { ref: scope.base, sha: BASE_SHA, repo: { full_name: 'octo/demo' } },
        }) };
      },
    });
    const { headRef, headSha, headRepoFullName, baseRef, baseSha, baseRepoFullName } = await reality.readPr(101);
    assert.deepEqual([headRef, headSha, headRepoFullName, baseRef, baseSha, baseRepoFullName],
      [scope.branch, HEAD_SHA_1, 'octo/demo', scope.base, BASE_SHA, 'octo/demo']);
  });

  test('createReality refuses Git writes to a mismatched origin or a distinct push destination', async (t) => {
    const scope = makeScope({ host: 'github.example.com' });
    const fetchUrl = 'https://github.example.com/Octo/Demo.git';
    const pushUrl = 'git@github.example.com:octo/demo.git';
    for (const [name, fetch, push, denied] of [
      ['verified enterprise origin', fetchUrl, pushUrl, null],
      ['wrong repository', 'https://github.example.com/other/demo.git', pushUrl, 'fetch'],
      ['wrong push host', fetchUrl, 'git@github.com:octo/demo.git', 'push'],
      ['multiple push URLs', fetchUrl, `${pushUrl}\nhttps://github.example.com/other/demo.git`, 'push'],
    ]) await t.test(name, async () => {
      const effects = [];
      const reality = createReality({
        ...scope,
        exec: async (file, args) => {
          if (file === 'gh') return { stdout: JSON.stringify({ object: { sha: HEAD_SHA_1 } }) };
          const [, command, option] = args;
          if (command === 'remote') {
            assert.ok(args.includes('--all'));
            return { stdout: `${args.includes('--push') ? push : fetch}\n` };
          }
          if (command === 'rev-parse') {
            if (args.includes('MERGE_HEAD')) throw Object.assign(new Error('No pending merge'), { code: 1 });
            return { stdout: option === '--show-prefix' ? '\n' : option === 'HEAD' ? HEAD_SHA_1 : BASE_SHA };
          }
          if (command === 'branch') return { stdout: scope.branch };
          if (command === 'fetch' || command === 'push') { effects.push(command); return { stdout: '' }; }
          if (command === 'merge-base') return { stdout: '' };
          throw new Error(`Unexpected git command: ${command}`);
        },
      });

      if (denied) {
        for (const action of [reality.syncBase, reality.pushBranch]) {
          await assert.rejects(action(scope), new RegExp(`origin ${denied} destination`));
        }
        assert.deepEqual(effects, []);
      } else {
        await reality.syncBase(scope);
        await assert.rejects(reality.pushBranch({ ...scope, expectedHead: HEAD_SHA_2 }), /head changed before push/);
        assert.equal(await reality.pushBranch(scope), HEAD_SHA_1);
        assert.deepEqual(effects, ['fetch', 'push']);
      }
    });
  });

  test('createReality binds dirty checkout evidence to raw files and the staged index', async () => {
        const worktree = mkdtempSync(join(process.cwd(), '.factory-dirty-test-'));
        const git = (...args) => defaultExec('git', args, { cwd: worktree });
        const file = join(worktree, 'tracked');
        const untracked = join(worktree, 'untracked');
        try {
          await git('init');
          writeFileSync(file, 'base');
          await git('add', 'tracked');
          await git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'Initial');
          const reality = createReality(makeScope());
          const read = () => reality.worktreeState({ worktree, includeDirtyContent: true });

          writeFileSync(file, Buffer.from([0, 0xff]));
          writeFileSync(untracked, 'one');
          const first = await read();
          assert.deepEqual(first.dirtyFiles, [' M tracked', '?? untracked']);
          assert.equal((await read()).dirtyFingerprint, first.dirtyFingerprint);
          writeFileSync(file, Buffer.from([0, 0xfe]));
          const binary = await read();
          assert.deepEqual(binary.dirtyFiles, first.dirtyFiles);
          assert.notEqual(binary.dirtyFingerprint, first.dirtyFingerprint);
          writeFileSync(untracked, 'two');
          const changed = await read();
          assert.deepEqual(changed.dirtyFiles, first.dirtyFiles);
          assert.notEqual(changed.dirtyFingerprint, binary.dirtyFingerprint);

          await git('add', 'tracked');
          writeFileSync(file, 'final working content');
          const staged = await read();
          writeFileSync(file, 'different staged content');
          await git('add', 'tracked');
          writeFileSync(file, 'final working content');
          const restaged = await read();
          assert.deepEqual(restaged.dirtyFiles, staged.dirtyFiles);
          assert.notEqual(restaged.dirtyFingerprint, staged.dirtyFingerprint);
        } finally {
          rmSync(worktree, { recursive: true, force: true });
        }
  });

  test('createReality requires verified branch protection as well as effective rules for every endpoint', async () => {
        const native = { login: 'alice', identityVerified: true, writeAccessVerified: true,
          status: 'inspection-required', reads: [] };
        const reality = createReality({ ...makeScope(), readNativeRules: () => native });
        const setProtection = (availability, data) => {
          native.reads = [{ api: 'effective-rules', availability: 'available', data: [] },
            ...(availability ? [{ api: 'branch-protection', availability, data }] : [])];
        };
        for (const endpoint of ['draft', 'ready', 'merge']) {
          const request = { base: 'main', endpoint };
          for (const unavailable of ['denied', 'unknown', undefined]) {
            setProtection(unavailable);
            await assert.rejects(reality.readReviewPolicy(request), /Could not verify applicable native review policy/);
          }
          setProtection('not-protected');
          const withoutProtection = await reality.readReviewPolicy(request);
          setProtection('available', { required_linear_history: { enabled: true } });
          assert.notEqual(await reality.readReviewPolicy(request), withoutProtection);
        }
  });

  test('#183 legacy continuation preserves a recorded maximum or holds before admission', async (t) => {
    for (const [source, limits, expected] of [
      ['native argument', { args: { maxIterations: 1 } }, 1],
      ['retained result', { result: { iterationMaximum: 2 } }, 2],
      ['missing evidence', {}, null],
      ['disagreeing evidence', { args: { maxIterations: 1 }, result: { iterationMaximum: 5 } }, null],
    ]) await t.test(source, async () => {
      const scope = makeScope({ host: undefined, issue: 164 });
      const fx = beginRepairScenario({ scope });
      const runId = 'legacy-run';
      fx.journal.claim(v2IssueKey(scope), { version: 2, engine: 'v2', scope, runId });
      fx.runs.set(runId, { runId, status: 'completed', ...limits });
      const separate = await fx.start({ scope: { ...scope, authorityRef: 'turn:2', branch: 'feat/164-separate',
        worktree: 'E:\\octo\\164-separate' } });
      assert.ok(fx.runs.get(separate.runId).args.repairItem);
      fx.runs.get(separate.runId).status = 'completed';
      const following = await fx.start({ maxIterations: 9 });
      if (expected === null) {
        assert.equal(following.status, 'blocked');
        assert.match(following.report, /original legacy iteration maximum/);
        assert.equal(fx.runs.size, 2);
        assert.equal(fx.journal.keysWithPrefix(`${v2IssueKey(scope)}:attempt-`).length, 2);
      } else {
        const args = fx.runs.get(following.runId).args;
        assert.equal(args.maxIterations, expected);
        assert.deepEqual(args.predecessorRunIds, [runId]);
        assert.equal(args.repairItem, undefined);
        fx.runs.get(following.runId).status = 'completed';
        const next = await fx.start({ maxIterations: 7 });
        const nextArgs = fx.runs.get(next.runId).args;
        assert.equal(nextArgs.maxIterations, expected);
        assert.deepEqual(nextArgs.predecessorRunIds, [runId, following.runId]);
      }
    });
  });

  test('#183 recovery holds before sync or repair on unattributed checkout changes', async (t) => {
    for (const [name, changes, blocker] of [
      ['same-head dirt', { dirtyFiles: [' M user-edit.mjs'] }, /uncommitted changes/],
      ['descendant with dirt', { headSha: HEAD_SHA_2, dirtyFiles: ['?? user-notes.md'] }, /uncommitted changes/],
      ['unattributed clean descendant', { headSha: HEAD_SHA_2 }, /checkout does not match/i],
      ['pending merge', { mergeHead: BASE_SHA_2 }, /pending merge/],
      ['wrong origin', { wrongOrigin: true }, /origin push destination/],
      ['changed branch', { branch: 'another-branch' }, /checkout does not match/i],
    ]) await t.test(name, async () => {
      const fx = beginRepairScenario({
        verifyWorktree(state) {
          if (state.wrongOrigin) throw new Error('Checkout origin push destination does not match the admitted GitHub repository.');
        },
      });
      const first = await fx.run(await fx.start(), async (_prompt, { label }) => {
        assert.match(label, /^v2:build:/);
        return { ...doneWriting, done: false, blocked: true, reason: 'Waiting for a prerequisite.' };
      });
      assert.equal(first.status, 'blocked');
      assert.equal(fx.state.pr, null);
      const syncs = fx.state.syncCalls;
      Object.assign(fx.state, changes);
      const result = await fx.run(await fx.start(), async (_prompt, { label }) => assert.fail(`Unexpected dispatch: ${label}`));
      assert.equal(result.status, 'blocked');
      assert.match(result.blocker, blocker);
      assert.equal(fx.state.syncCalls, syncs);
      assert.equal(result.repairs.consumed, 0);
      assert.equal(fx.state.pr, null);
    });
  });

  test('#183 worktree changes during validation are not sent to a cleanup worker', async () => {
    const fx = beginRepairScenario({
      runValidation(state) {
        state.dirtyFiles = ['?? user-notes.md'];
        return { ok: false, failedCommand: 'npm test', outputTail: 'Test failed.' };
      },
    });

    const result = await fx.run(await fx.start(), async (_prompt, { label }) => {
      assert.match(label, /^v2:build:/);
      return buildHead(fx.state);
    });
    assert.equal(result.status, 'blocked');
    assert.match(result.blocker, /Checkout changed before sync or repair/);
    assert.equal(result.repairs.consumed, 0);
    assert.equal(fx.state.pr, null);
  });

  test('#183 edits to the same dirty path after Build never reach clean-dirty', async () => {
      let afterBuild = false;
      const fx = beginRepairScenario({
        verifyWorktree(state) {
          if (afterBuild) {
            // This check runs immediately before the next source dispatch, not the worker's snapshot.
            afterBuild++;
            if (afterBuild === 3) state.dirtyContent = 'unrelated edits';
          }
        },
      });
      const result = await fx.run(await fx.start(), async (_prompt, { label }) => {
        assert.match(label, /^v2:build:/);
        afterBuild = 1;
        fx.state.dirtyFiles = [' M watch.mjs'];
        fx.state.dirtyContent = 'worker contents';
        return buildHead(fx.state);
      });
      assert.equal(result.status, 'blocked');
      assert.match(result.blocker, /Checkout changed before source dispatch/);
      assert.equal(result.repairs.consumed, 0);
      assert.equal(fx.state.pr, null);
  });

  test('#183 one repair buys one common-cause Address and exact delta verification, not a second audit', async () => {
    const diffs = [];
    const fx = beginRepairScenario({
      readDiff(_state, { baseSha, headSha }) {
        diffs.push([baseSha, headSha]);
        return { stat: 'watch changes', files: ['watch.mjs'], patch: baseSha === BASE_SHA ? fullPatch : repairPatch, truncated: false };
      },
    });
    const writes = [];
    const result = await fx.run(await fx.start(), async (prompt, { label }) => {
      if (label.startsWith('v2:build:')) return buildHead(fx.state);
      if (label.startsWith('v2:address:')) {
        writes.push(label);
        assert.match(prompt, /skips a cadence tick and duplicate telemetry/);
        assert.match(prompt, /common cause/);
        return buildHead(fx.state, HEAD_SHA_2);
      }
      if (label.includes('panel-1:')) {
        assert.ok(prompt.includes(fullPatch));
        if (label.includes(':architecture:')) return cleanReview({
          verdict: 'changes_requested', findings: [cadenceSymptoms], blockingFindings: cadenceSymptoms,
        });
      } else {
        assert.ok(prompt.includes(repairPatch));
        assert.ok(!prompt.includes(fullPatch));
        assert.match(prompt, /Original acceptance: keep dispatch and coverage guards/);
        assert.ok(prompt.includes(HEAD_SHA_1) && prompt.includes(HEAD_SHA_2) && prompt.includes(BASE_SHA));
        assert.match(prompt, /Do not re-audit unchanged, unrelated areas/);
        assert.ok(prompt.includes(cadenceSymptoms));
        if (label.includes(':architecture:')) {
          assert.equal(resolvePrior(prompt).length, 1);
          return cleanReview({ dispositions: resolvePrior(prompt) });
        }
      }
      return cleanReview();
    });
    assert.equal(result.status, 'verified-draft', result.blocker);
    assert.deepEqual(diffs, [[BASE_SHA, HEAD_SHA_1], [HEAD_SHA_1, HEAD_SHA_2]]);
    assert.equal(writes.length, 1);
    assert.deepEqual(result.repairs, { maximum: 1, consumed: 1, remaining: 0 });
    assert.deepEqual(result.reviewPanels, { full: 1, delta: 1, latest: 'delta', reason: null });
    assert.match(fx.state.reviews[1].body, /Independently verified fixes/);
    const status = await fx.action({ action: 'status', repository: 'octo/demo', issue: 164 });
    assert.match(status.report, /1 consumed, 0 remaining/);
    assert.match(status.report, /1 full, 1 delta/);
  });

  test('#183 omitted findings remain open and affected regressions still block delivery', async () => {
    const fx = beginRepairScenario({ readDiff: () => ({ files: ['watch.mjs'], patch: repairPatch }) });
    const result = await fx.run(await fx.start(), async (prompt, { label }) => {
      if (label.startsWith('v2:build:')) return buildHead(fx.state);
      if (label.startsWith('v2:address:')) return buildHead(fx.state, HEAD_SHA_2);
      if (!label.includes(':architecture:')) return cleanReview();
      return label.includes('panel-1:') ? cleanReview({
        verdict: 'changes_requested', findings: [cadenceSymptoms, 'Cadence loses its saved checkpoint.'],
      }) : cleanReview({
        verdict: 'changes_requested', findings: ['Affected caller dispatches twice on startup.'],
        dispositions: resolvePrior(prompt).filter(({ id }) => prompt.includes(`[${id}] architecture: ${cadenceSymptoms}`)),
      });
    });
    assert.equal(result.status, 'blocked');
    assert.match(result.blocker, /Repair budget exhausted/);
    assert.equal(result.reviewPanels.delta, 1);
    const latest = fx.state.reviews.at(-1).body;
    assert.doesNotMatch(latest, /shared scheduler cursor/);
    assert.match(latest, /loses its saved checkpoint/);
    assert.match(latest, /dispatches twice on startup/);
    assert.equal(fx.state.comments.length, 0);
  });

  test('#183 widens only to a complete full patch when delta eligibility is lost', async (t) => {
    for (const [why, reason] of [
      ['base', 'target base changed'], ['policy', 'policy changed'], ['ancestry', 'not a verified ancestor'],
      ['missing', 'publication is incomplete'], ['failed', 'delta unavailable'], ['truncated', 'delta unavailable'],
      ['contract', 'broader contracts'], ['lens', 'reviewer identified broader impact'], ['full-truncated', 'Complete full patch'],
    ]) await t.test(why, async () => {
      const fx = beginRepairScenario({
        isAncestor: () => why !== 'ancestry',
        readDiff(_state, { baseSha, headSha }) {
          if (baseSha === HEAD_SHA_1) {
            if (why === 'failed' || why === 'full-truncated') throw new Error('git diff failed');
            return { files: [why === 'contract' ? 'APPROVALS.yml' : 'watch.mjs'], patch: repairPatch, truncated: why === 'truncated' };
          }
          return { files: ['watch.mjs'], patch: fullPatch, truncated: headSha === HEAD_SHA_2 && why === 'full-truncated' };
        },
      });
      let sawWidened = false;
      const broaderFinding = 'The affected public caller receives a duplicate tick.';
      const result = await fx.run(await fx.start(), async (prompt, { label }) => {
        if (label.startsWith('v2:build:')) return buildHead(fx.state);
        if (label.startsWith('v2:address:')) {
          if (why === 'base') fx.state.baseSha = BASE_SHA_2;
          if (why === 'policy') fx.state.policy = 'different-policy';
          if (why === 'missing') fx.state.reviews[0].body = 'Changed external publication';
          return buildHead(fx.state, HEAD_SHA_2);
        }
        if (label.includes('panel-1:') && label.includes(':architecture:')) {
          return cleanReview({ verdict: 'changes_requested', findings: [cadenceSymptoms] });
        }
        if (why === 'lens' && prompt.includes('## Repair delta')) {
          return label.includes(':architecture:') ? cleanReview({ verdict: 'changes_requested', findings: [broaderFinding],
            broaderImpact: 'A public caller contract is affected.', dispositions: resolvePrior(prompt) }) : cleanReview();
        }
        if (!label.includes('panel-1:')) {
          assert.ok(prompt.includes(fullPatch) && !prompt.includes(repairPatch));
          if (why === 'lens') assert.ok(prompt.includes(cadenceSymptoms) && prompt.includes(broaderFinding));
          sawWidened = true;
        }
        return cleanReview(label.includes(':architecture:') ? { dispositions: resolvePrior(prompt) } : {});
      });
      if (why === 'full-truncated') {
        assert.equal(result.status, 'blocked');
        assert.match(result.blocker, new RegExp(reason));
        assert.equal(fx.state.comments.length, 0);
      } else {
        assert.equal(result.status, 'verified-draft', result.blocker);
        assert.equal(sawWidened, true);
        assert.match(result.reviewPanels.reason, new RegExp(reason));
        assert.equal(result.reviewPanels.full, 2);
        assert.equal(result.reviewPanels.delta, why === 'lens' ? 1 : 0);
      }
      assert.equal(result.repairs.consumed, 1);
    });
  });

  test('#183 a partial panel keeps blockers open for a complete same-head follow-up', async () => {
    const fx = beginRepairScenario();
    const first = await fx.run(await fx.start(), async (_prompt, { label }) => {
      if (label.startsWith('v2:build:')) return buildHead(fx.state);
      if (label.includes(':architecture:')) return cleanReview({ verdict: 'changes_requested', findings: [cadenceSymptoms] });
      return label.includes(':security:') ? null : cleanReview();
    });
    assert.equal(first.status, 'blocked');
    assert.match(first.blocker, /security.*usable verdict/);
    assert.equal(fx.state.reviews.length, 0);
    assert.equal(fx.state.comments.length, 0);
    assert.equal(first.repairs.consumed, 0);
    const followUpPrompts = [];
    let addressPrompt;
    const next = await fx.run(await fx.start({ maxIterations: 9 }), async (prompt, { label }) => {
      if (label.startsWith('v2:address:')) {
        addressPrompt = prompt;
        return buildHead(fx.state, HEAD_SHA_2);
      }
      if (label.includes('panel-2:')) followUpPrompts.push(prompt);
      return cleanReview();
    });
    assert.equal(followUpPrompts.length, 3);
    for (const prompt of followUpPrompts) {
      assert.match(prompt, /prior panel evidence missing or incomplete/);
      assert.ok(prompt.includes(cadenceSymptoms));
    }
    assert.ok(addressPrompt?.includes(cadenceSymptoms));
    assert.equal(next.status, 'blocked');
    assert.match(next.blocker, /Repair budget exhausted/);
    assert.deepEqual(next.repairs, { maximum: 1, consumed: 1, remaining: 0 });
    assert.equal(fx.state.comments.length, 0);
  });

    test('#183 interrupted review carries a completed lens blocker into the next admission', async () => {
      const fx = beginRepairScenario();
      const admission = await fx.start();
      let notify;
      const retained = new Promise((resolve) => { notify = resolve; });
      const claim = fx.journal.claim;
      fx.journal.claim = (key, value) => {
        const saved = claim(key, value);
        if (saved && key.includes('lens-findings:1:architecture')) notify();
        return saved;
      };
      await assert.rejects(fx.run(admission, async (_prompt, { label }) => {
        if (label.startsWith('v2:build:')) return buildHead(fx.state);
        if (label.includes(':architecture:')) return cleanReview({ verdict: 'changes_requested', findings: [cadenceSymptoms] });
        if (label.includes(':security:')) {
          await Promise.race([retained, new Promise((_, reject) => {
            const deadline = setTimeout(() => reject(new Error('Lens finding not retained')), 1000);
            retained.then(() => clearTimeout(deadline));
          })]);
          throw Object.assign(new Error('Interrupted review'), { name: 'AbortError' });
        }
        return cleanReview();
      }), { name: 'AbortError' });
      fx.runs.get(admission.runId).status = 'cancelled';
      const next = await fx.run(await fx.start(), async (prompt, { label }) => {
        assert.ok(prompt.includes(cadenceSymptoms));
        if (label.startsWith('v2:address:')) return buildHead(fx.state, HEAD_SHA_2);
        return cleanReview();
      });
      assert.equal(next.status, 'blocked');
      assert.match(next.blocker, /Repair budget exhausted/);
      assert.equal(fx.state.comments.length, 0);
    });

    test('#183 changed checkout after a blocked worker requires attribution before any follow-up write', async () => {
      const fx = beginRepairScenario();
      const first = await fx.run(await fx.start(), async (_prompt, { label }) => {
        assert.match(label, /^v2:build:/);
        buildHead(fx.state);
        return { ...doneWriting, done: false, blocked: true, reason: 'Missing prerequisite' };
      });
      assert.equal(first.status, 'blocked');
      assert.match(first.blocker, /Checkout changed without an attributable source outcome/);
      const next = await fx.run(await fx.start(), (_prompt, { label }) => assert.fail(`Unexpected dispatch: ${label}`));
      assert.equal(next.status, 'blocked');
      assert.match(next.blocker, /Uncertain corrective effects/);
      assert.equal(fx.state.pr, null);
    });

  test('#183 base drift keeps complete and partial panel findings open for widened review', async (t) => {
    for (const completeness of ['complete', 'partial']) await t.test(completeness, async () => {
      const fx = beginRepairScenario();
      const widenedPrompts = [];
      const result = await fx.run(await fx.start(), async (prompt, { label }) => {
        if (label.startsWith('v2:build:')) return buildHead(fx.state);
        if (label.startsWith('v2:address:')) {
          assert.ok(prompt.includes(cadenceSymptoms));
          assert.equal(fx.state.comments.length, 0);
          return buildHead(fx.state, HEAD_SHA_2);
        }
        if (label.includes('panel-1:')) {
          if (label.includes(':architecture:')) {
            fx.state.baseSha = BASE_SHA_2;
            return cleanReview({ verdict: 'changes_requested', findings: [cadenceSymptoms] });
          }
          if (completeness === 'partial' && label.includes(':security:')) return null;
        }
        if (label.includes('panel-2:')) widenedPrompts.push(prompt);
        // A fresh clean verdict alone does not resolve the stale panel's finding.
        if (label.includes('panel-3:') && label.includes(':architecture:')) {
          return cleanReview({ dispositions: resolvePrior(prompt) });
        }
        return cleanReview();
      });
      assert.equal(result.status, 'verified-draft', result.blocker);
      assert.equal(result.baseSha, BASE_SHA_2);
      assert.equal(widenedPrompts.length, 3);
      for (const prompt of widenedPrompts) {
        assert.match(prompt, /## Authored diff/);
        assert.match(prompt, /target base changed/);
        assert.ok(prompt.includes(cadenceSymptoms));
      }
      assert.equal(result.repairs.consumed, 1);
      assert.equal(fx.state.reviews.length, 2);
      assert.ok(fx.state.reviews[0].body.includes(cadenceSymptoms));
      assert.match(fx.state.reviews[1].body, /Independently verified fixes/);
    });
  });

  test('#183 an unverified complete panel adds blockers but cannot resolve them on follow-up', async () => {
    const fx = beginRepairScenario();
    const regression = 'An affected caller no longer records the scheduler checkpoint.';
    const first = await fx.run(await fx.start(), async (prompt, { label }) => {
      if (label.startsWith('v2:build:')) return buildHead(fx.state);
      if (label.startsWith('v2:address:')) return buildHead(fx.state, HEAD_SHA_2);
      if (!label.includes(':architecture:')) return cleanReview();
      if (label.includes('panel-1:')) {
        return cleanReview({ verdict: 'changes_requested', findings: [cadenceSymptoms] });
      }
      fx.state.policy = '';
      return cleanReview({ verdict: 'changes_requested', findings: [regression], dispositions: resolvePrior(prompt) });
    });
    assert.equal(first.status, 'blocked');
    assert.match(first.blocker, /Applicable review policy could not be read/);
    assert.equal(fx.state.reviews.length, 1);
    assert.equal(fx.state.comments.length, 0);

    fx.state.policy = 'verified-policy';
    const next = await fx.run(await fx.start(), async (prompt, { label }) => {
      assert.match(label, /^v2:review:panel-3:/);
      assert.match(prompt, /## Authored diff/);
      assert.ok(prompt.includes(cadenceSymptoms));
      assert.ok(prompt.includes(regression));
      return cleanReview(label.includes(':architecture:') ? { dispositions: resolvePrior(prompt) } : {});
    });
    assert.equal(next.status, 'verified-draft', next.blocker);
    assert.deepEqual(next.repairs, { maximum: 1, consumed: 1, remaining: 0 });
    assert.equal(fx.state.reviews.length, 2);
    assert.equal(fx.state.comments.length, 1);
    const reused = await fx.run(await fx.start(), async (_prompt, { label }) => assert.fail(`Unexpected dispatch: ${label}`));
    assert.equal(reused.status, 'verified-draft', reused.blocker);
    assert.equal(fx.state.reviews.length, 2);
    assert.equal(fx.state.comments.length, 1);
  });

  test('#183 a panel that cannot retain its blockers stays held on follow-up', async () => {
    const fx = beginRepairScenario();
    const first = await fx.run(await fx.start(), async (_prompt, { label }) => {
      if (label.startsWith('v2:build:')) return buildHead(fx.state);
      return cleanReview(label.includes(':architecture:') ? {
        verdict: 'changes_requested', findings: [cadenceSymptoms.repeat(50)],
      } : {});
    });
    assert.equal(first.status, 'blocked');
    assert.match(first.blocker, /Could not retain open review findings.*evidence bound/);
    const next = await fx.run(await fx.start(), async (_prompt, { label }) => assert.fail(`Unexpected dispatch: ${label}`));
    assert.equal(next.status, 'blocked');
    assert.equal(next.blocker, first.blocker);
    assert.equal(next.repairs.consumed, 0);
    assert.equal(fx.state.reviews.length, 0);
    assert.equal(fx.state.comments.length, 0);
  });

  test('#183 blocked and conflicted verdicts are reassessed on the same head', async (t) => {
    for (const verdict of ['blocked', 'conflict']) await t.test(verdict, async () => {
      const fx = beginRepairScenario();
      const first = await fx.run(await fx.start(), async (_prompt, { label }) => {
        if (label.startsWith('v2:build:')) return buildHead(fx.state);
        return cleanReview(label.includes(':engineering:') ? {
          verdict, summary: 'Local checks conflict with an external prerequisite.', conflictDetail: 'The lenses require incompatible prerequisites.',
        } : {});
      });
      assert.equal(first.status, 'blocked');
      assert.equal(first.headSha, HEAD_SHA_1);
      assert.equal(fx.state.reviews.length, 1);
      assert.equal(fx.state.comments.length, 0);

      const reviewed = [];
      const next = await fx.run(await fx.start(), async (prompt, { label }) => {
        reviewed.push({ label, prompt });
        return cleanReview();
      });
      assert.equal(next.status, 'verified-draft', next.blocker);
      assert.equal(next.headSha, first.headSha);
      assert.equal(reviewed.length, 3);
      for (const { label, prompt } of reviewed) {
        assert.match(label, /^v2:review:/);
        assert.match(prompt, /prior panel was blocked or conflicted/);
        assert.match(prompt, /## Authored diff/);
      }
      assert.deepEqual(next.repairs, { maximum: 1, consumed: 0, remaining: 1 });
      assert.equal(fx.state.reviews.length, 2);
      assert.equal(fx.state.comments.length, 1);
    });
  });

  test('#183 acceptance drift cannot reuse a stale panel, proof or delivery transition', async (t) => {
    for (const point of ['build', 'panel', 'proof', 'ready', 'merge', 'reconnect']) await t.test(point, async () => {
      const endpoint = point === 'merge' ? 'merge' : ['ready', 'reconnect'].includes(point) ? 'ready' : 'draft';
      const scope = makeScope({ endpoint, ...(endpoint === 'merge' ? { mergeConsent: '--runner --merge' } : {}) });
      const changeAcceptance = (state) => { state.issue.body += '\nNew requirement on the same head.'; };
      let ciReady = false;
      const fx = beginRepairScenario({
        scope,
        afterReview: (s) => { if (point === 'proof') changeAcceptance(s); },
        inspectCi: () => ({ status: ['ready', 'reconnect'].includes(point) && !ciReady ? 'pending' : 'passed', checks: [], failedChecks: [] }),
        evaluateMergeGate: (s) => { changeAcceptance(s); return { eligible: true }; },
      });
      const work = async (_prompt, { label }) => {
        if (label.startsWith('v2:build:')) {
          if (point === 'build') changeAcceptance(fx.state);
          return buildHead(fx.state);
        }
        if (point === 'panel' && label.includes(':security:')) changeAcceptance(fx.state);
        return cleanReview();
      };
      const admission = await fx.start();
      let result;
      if (point === 'reconnect') {
        await assert.rejects(fx.run(admission, work, { ciMaxPolls: 1, pause: async () => {
          fx.runs.get(admission.runId).status = 'paused';
          throw Object.assign(new Error('Reconnect'), { name: 'AbortError' });
        } }), { name: 'AbortError' });
        changeAcceptance(fx.state);
        ciReady = true;
        await fx.action({ action: 'resume', repository: scope.repository, issue: scope.issue });
        result = await fx.run(admission, work);
      } else {
        result = await fx.run(admission, work, { ciMaxPolls: 1, pause: async () => { changeAcceptance(fx.state); ciReady = true; } });
      }
      assert.equal(result.status, 'blocked');
      assert.match(result.blocker, /acceptance changed/);
      assert.equal(fx.state.readyCalls, 0);
      assert.equal(fx.state.mergeCalls, 0);
      assert.equal(fx.state.comments.length, ['ready', 'merge', 'reconnect'].includes(point) ? 1 : 0);
      assert.equal(result.repairs.consumed, 0);
    });
  });

  test('#183 unsuccessful repair spends once before a PR; uncertain effects cannot be replayed', async (t) => {
    for (const behavior of ['empty', 'disconnected', 'failed without changes', 'settled with unrelated commit']) await t.test(behavior, async () => {
      let calls = 0;
      const fx = beginRepairScenario();
      const work = async (_prompt, { label }) => {
        if (label.startsWith('v2:build:')) return doneWriting;
        if (label.startsWith('v2:address:')) {
          calls++;
          if (behavior === 'empty') return null;
          if (['failed without changes', 'settled with unrelated commit'].includes(behavior)) {
            const native = fx.runs.get('candidate-1');
            const settledAt = Date.now();
            native.agents.push({ runId: native.runId, label, status: 'completed', agentId: 'a1', toolCallId: 't1',
              startedAt: settledAt, completedAt: settledAt });
          }
          if (behavior === 'failed without changes') throw new Error('Settled worker failed without changes');
          throw Object.assign(new Error('Worker disconnected after dispatch'), { name: 'AbortError' });
        }
        return cleanReview();
      };
      const first = await fx.start();
      const observed = ['empty', 'failed without changes'].includes(behavior);
      if (observed) {
        const result = await fx.run(first, work);
        assert.equal(result.repairs.consumed, 1);
        assert.equal(fx.state.pr, null);
      } else {
        await assert.rejects(fx.run(first, work), { name: 'AbortError' });
        fx.runs.get(first.runId).status = 'cancelled';
        if (behavior === 'settled with unrelated commit') buildHead(fx.state);
      }
      const following = await fx.start({ maxIterations: 8 });
      const result = await fx.run(following, work);
      assert.equal(calls, 1);
      assert.deepEqual(result.repairs, { maximum: 1, consumed: 1, remaining: 0 });
      assert.match(result.blocker, observed ? /Repair budget exhausted/ : /Uncertain corrective effects/);
      assert.equal(fx.state.pr, null);
    });
  });

  test('#183 a conflict resolution spends one batch, while clean sync and CI reconnect are free', async () => {
    let conflict = true;
    let hadSync = false;
    let ciReady = false;
    const fx = beginRepairScenario({
      scope: makeScope({ endpoint: 'ready' }),
      syncBase(s) {
        if (conflict) return { status: 'conflicts', baseSha: BASE_SHA, headSha: s.headSha, conflictFiles: ['watch.mjs'] };
        if (!hadSync && s.commitsAhead) {
          hadSync = true;
          s.baseSha = BASE_SHA_2;
          s.headSha = HEAD_SHA_2;
          return { status: 'merged', baseSha: BASE_SHA_2, headSha: HEAD_SHA_2, conflictFiles: [] };
        }
        return { status: 'up-to-date', baseSha: s.baseSha, headSha: s.headSha, conflictFiles: [] };
      },
      inspectCi: () => ({ status: ciReady ? 'passed' : 'pending', checks: [], failedChecks: [] }),
    });
    const source = [];
    let panels = 0;
    const work = async (_prompt, { label }) => {
      if (label.startsWith('v2:address:')) {
        source.push(label);
        conflict = false;
        return buildHead(fx.state);
      }
      if (label.includes(':engineering:')) panels++;
      return cleanReview();
    };
    const admission = await fx.start();
    await assert.rejects(fx.run(admission, work, { ciMaxPolls: 1, pause: async () => {
      fx.runs.get(admission.runId).status = 'paused';
      throw Object.assign(new Error('Reconnect'), { name: 'AbortError' });
    } }), { name: 'AbortError' });
    ciReady = true;
    await fx.action({ action: 'resume', repository: 'octo/demo', issue: 164 });
    const result = await fx.run(admission, work);
    assert.equal(result.status, 'verified-ready', result.blocker);
    assert.equal(hadSync, true);
    assert.equal(panels, 1);
    assert.deepEqual(source, ['v2:address:batch-1:resolve-conflicts']);
    assert.equal(result.repairs.consumed, 1);
    assert.equal(fx.state.readyCalls, 1);
    assert.equal(fx.state.comments.length, 1);
    const following = await fx.start({ maxIterations: 9 });
    const reused = await fx.run(following, async (_prompt, { label }) => {
      assert.fail(`Unexpected repeat work after PR delivery: ${label}`);
    });
    assert.equal(reused.status, 'verified-ready', reused.blocker);
    assert.deepEqual(reused.repairs, { maximum: 1, consumed: 1, remaining: 0 });
  });

  test('#183 review patch reads use exact revisions, and marker-only publications are not reused', async () => {
    const marker = '<!-- workloom:v2-review:exact-candidate -->';
    const body = 'Reviewed the exact candidate.';
    const stored = { id: 17, html_url: 'https://github.com/octo/demo/pull/101#pullrequestreview-17',
      user: { login: 'alice' }, commit_id: HEAD_SHA_2, state: 'COMMENTED', body: `${marker}\n${body}` };
    let posts = 0;
    const reality = createReality({
      host: 'github.com', repository: 'octo/demo', actor: 'alice',
      exec: async (file, args, options) => {
        if (file === 'git') {
          assert.deepEqual(args.slice(-3), [HEAD_SHA_1, HEAD_SHA_2, '--']);
          assert.ok(args.includes('--no-ext-diff') && args.includes('--no-textconv'));
          if (args.includes('--name-only')) return { stdout: 'watch.mjs\0path\nwith-newline.mjs\0' };
          return { stdout: args.includes('--stat') ? '2 files changed\n' : repairPatch };
        }
        const reply = (value) => ({ stdout: JSON.stringify(value) });
        if (args.includes('repos/octo/demo/pulls/101/reviews?per_page=100')) {
          return reply([[{ ...stored, id: 16, body: `${marker}\nDifferent verdict` },
            { ...stored, id: 18, user: { login: 'other' } }]]);
        }
        if (args.includes('repos/octo/demo/pulls/101/reviews')) {
          posts++;
          assert.deepEqual(JSON.parse(options.input), { commit_id: HEAD_SHA_2, event: 'COMMENT', body: stored.body });
          return reply(stored);
        }
        if (args.includes('repos/octo/demo/pulls/101/reviews/17')) return reply(stored);
        throw new Error(`Unexpected exec ${file} ${args.join(' ')}`);
      },
    });
    const request = { worktree: 'E:\\octo\\42', baseSha: HEAD_SHA_1, headSha: HEAD_SHA_2 };
    const diff = await reality.readDiff(request);
    assert.equal(diff.patch, repairPatch);
    assert.deepEqual(diff.files, ['watch.mjs', 'path\nwith-newline.mjs']);
    assert.equal((await reality.readDiff({ ...request, maxBytes: 10 })).truncated, true);
    const posted = await reality.postReviewIdempotent({ pr: 101, headSha: HEAD_SHA_2, marker, body, verify: true });
    assert.equal(posts, 1);
    assert.equal(posted.id, stored.id);
    const ref = { id: posted.id, url: posted.url, hash: digest(stored.body) };
    assert.equal(await reality.verifyPublication({ kind: 'review', number: 101, headSha: HEAD_SHA_2, ref }), true);
    stored.body += '\nEdited.';
    assert.equal(await reality.verifyPublication({ kind: 'review', number: 101, headSha: HEAD_SHA_2, ref }), false);
  });

test('#174 per-phase overrides, reusable plan review, live PR comments via Address, and #173 log resilience', async () => {
  const { state, realityFactory } = makeFakeReality({
    initial: {
      headSha: HEAD_SHA_1,
      commitsAhead: 1,
      pr: { number: 101, nodeId: 'PR_101', url: 'https://github.com/octo/demo/pull/101', state: 'open', isDraft: true, headSha: HEAD_SHA_1, baseSha: BASE_SHA },
      prFeedback: [{ id: 9, author: 'reviewer1', path: 'src/index.mjs', line: 4,
        body: `${'Context. '.repeat(190)}\nPlease handle null input safely.` }],
    },
  });
  const wf = defineAutonomousWorkflow({ realityFactory, sleep: async () => {} });
  const observedOptions = [];

  const { ctx, phases } = makeFakeContext(
    {
      scope: makeScope({ endpoint: 'draft' }),
      phases: {
        address: { model: 'custom-address-model', reasoningEffort: 'xhigh', guidance: 'Always add a regression test for reviewer comments.' },
        review: { model: 'custom-review-model', reasoningEffort: 'medium', guidance: 'Focus on null safety.' },
      },
    },
    async (prompt, options) => {
      observedOptions.push({ ...options, prompt });
      if (options.label.startsWith('v2:feedback:')) return assessHostedFeedback(prompt, () =>
        state.headSha === HEAD_SHA_2 ? feedbackResolved : feedbackOpen);
      if (options.label.startsWith('v2:address:iter-1:fix-comments')) {
        assert.match(prompt, /Please handle null input safely\./);
        state.headSha = HEAD_SHA_2;
        state.commitsAhead = 2;
        state.prFeedback = [];
        return { done: true, summary: 'Handled null input safely. Token: ghp_1234567890abcdefghijklmnopqrstuvwx', blocked: false, conflict: false, reason: '' };
      }
      if (options.label.startsWith('v2:review:')) {
        return { verdict: 'clean', summary: 'Verified.', blockingFindings: '', advisoryNotes: '', conflictDetail: '' };
      }
      throw new Error(`Unexpected: ${options.label}`);
    },
  );
  // Simulate throwing ctx.log to verify logging errors never break workflow execution (#173)
  ctx.log = () => { throw new Error('Host log channel disconnected'); };

  const out = await wf.run(ctx);
  assert.equal(out.status, 'verified-draft');
  assert.ok(phases.some((p) => p.name === 'Address'));
  assert.ok(phases.some((p) => p.name === 'Prove'));
  const addrCall = observedOptions.find((o) => o.label.startsWith('v2:address:'));
  assert.equal(addrCall.model, 'custom-address-model');
  assert.equal(addrCall.reasoningEffort, 'xhigh');
  assert.match(addrCall.prompt, /Always add a regression test for reviewer comments/);
  assert.match(addrCall.prompt, /Please handle null input safely/);
  const revCall = observedOptions.find((o) => o.label.startsWith('v2:review:'));
  assert.equal(revCall.model, 'custom-review-model');
  assert.equal(revCall.reasoningEffort, 'medium');
  assert.match(revCall.prompt, /Focus on null safety/);
  assert.match(out.report, /\| Phase \| Status \| Summary \| Elapsed \| AIC \| Model \| Thinking \|/);
  assert.match(out.report, /Handled null input safely\. Token: \[REDACTED/);
  assert.doesNotMatch(out.report, /ghp_123456/);
  assert.ok(out.report.includes(commitLink(PUBLIC_ROOT, HEAD_SHA_2)));
});
