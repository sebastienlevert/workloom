import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { createController, prepareV2Batch } from '../com.github.copilot/extensions/factory-draft-runner/adapter.mjs';
import { declaredPrerequisites, parseBatchInvocation, readBatchGraph, stableDependencyOrder }
  from '../com.github.copilot/extensions/factory-draft-runner/v2/batch.mjs';
import { createReality, defaultExec } from '../com.github.copilot/extensions/factory-draft-runner/v2/reality.mjs';

const target = { host: 'github.com', repository: 'octo/demo' };
const ref = (issue) => ({ ...target, issue });
const flags = ' --runner --v2 --merge';
const parse = (text) => parseBatchInvocation(text + flags, target).map(({ issue }) => issue);

test('native merge batches resolve bounded ranges and aliases in the original checkout', () => {
  assert.deepEqual(parse('227 228-231'), [227, 228, 229, 230, 231]);
  assert.deepEqual(parse('228-231 227'), [228, 229, 230, 231, 227]);
  assert.deepEqual(parse('1-3 #2 Octo/Demo#3 https://github.com/OCTO/DEMO/issues/4 2-5'), [1, 2, 3, 4, 5]);
  assert.deepEqual(parse('octo/demo#42 42'), [42]);
  assert.deepEqual(parse('#2-#3'), [2, 3]);
  assert.throws(() => parse('1-17'), /range/);
  assert.throws(() => parse('1-16 17'), /16 distinct/);
  assert.throws(() => parse('3-1 2'), /range/);
  assert.throws(() => parse('0-1 2'), /range/);
  assert.throws(() => parse('1 https://github.com/octo/demo/pull/2'), /selector/);
  assert.throws(() => parse('1 octo/elsewhere#2'), /Mixed/);
  assert.throws(() => parse('1 https://git.example.org/octo/demo/issues/2'), /Mixed/);
  assert.throws(() => parse('1 2 --ready'), /--ready/);
  assert.throws(() => parse('1 2 --parallel'), /--parallel/);
  assert.throws(() => parse('1 2 --auto'), /--auto/);
  assert.throws(() => parseBatchInvocation('1 2' + flags, {}), /unambiguous/);
});

test('explicit prerequisite records ignore mentions, quotations and code; reject inconsistent links', () => {
  const body = `See #5 for background.\n> Depends on #6\n<!-- Depends on #7 -->\n\`\`\`md\nDepends on #8\n\`\`\`\n` +
    `<blockquote>\nDepends on #9\n</blockquote>\n    Depends on #10\n` +
    '- Depends on #11.\nDepends on: [#12](https://github.com/octo/demo/issues/12)\n' +
    'Depends on #13 for shared storage.\nDepends on #14, not the message board (#15).\n' +
    'Depends on https://github.com/octo/demo/issues/16. Verification is separate.';
  assert.deepEqual(declaredPrerequisites(body, ref(20)), [ref(11), ref(12), ref(13), ref(14), ref(16)]);
  assert.throws(() => declaredPrerequisites('Depends on [#2](https://github.com/octo/demo/issues/1)', ref(20)), /inconsistent/);
  assert.throws(() => declaredPrerequisites('Depends on the later experiment', ref(20)), /unresolved/);
  assert.throws(() => declaredPrerequisites('Depends on #2, #3', ref(20)), /unresolved/);
});

test('native batch uses the real bare container and places new worktrees beside existing ones', async (t) => {
  const cwd = mkdtempSync(join(process.cwd(), '.factory-batch-bare-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => defaultExec('git', args, { cwd });
  const bare = join(cwd, '.bare');
  await git('init', '--bare', '--initial-branch=main', bare);
  writeFileSync(join(cwd, '.git'), 'gitdir: .bare\n');
  await git('remote', 'add', 'origin', 'https://github.com/octo/demo.git');
  const actor = { id: 17, login: 'alice', writeAccess: true };
  const reality = (scope) => ({
    verifyOrigin: createReality(scope).verifyOrigin,
    readBatchActor: async () => actor,
    readBatchRepository: async () => 'main',
  });
  const prepared = await prepareV2Batch(reality, undefined, cwd);
  assert.equal(prepared.repoDir, cwd);
  assert.equal(prepared.repository, target.repository);
  assert.equal(dirname(prepared.destination('batch', 227).worktree), cwd);
  const session = { sessionId: 'owner', getEvents: async () => [{ type: 'session.start', data: { context: { cwd } } }] };
  const journal = { read: () => undefined, keysWithPrefix: () => [] };
  const handle = createController({ session, journal, v2RealityFactory: reality });
  const continueIssue = (continuationTarget) => handle({ action: 'resume', continuationTarget }, { sessionId: session.sessionId });
  assert.equal((await continueIssue('#227')).status, 'not-found');
  await git('remote', 'set-url', '--push', 'origin', 'https://github.com/octo/other.git');
  await assert.rejects(prepareV2Batch(reality, undefined, cwd), /matching GitHub fetch and push origin/);
  await assert.rejects(continueIssue('#227'), /Use a qualified issue reference/);
  assert.equal((await continueIssue('octo/demo#227')).status, 'not-found');
});

test('stable ordering chooses the lowest eligible input ordinal and reports only actual cycle members', () => {
  assert.deepEqual(stableDependencyOrder([4, 2, 1, 3, 5], new Map([[4, [3]], [2, [1]]])),
    { order: [1, 2, 3, 4, 5], cycle: [] });
  assert.deepEqual(stableDependencyOrder([4, 2, 1, 3, 5], new Map([[4, [2]], [2, [1]], [1, [2]], [5, [5]]])),
    { order: [3], cycle: [2, 1, 5] });
});

test('graph unions verified incoming edges and body links; unavailable evidence is not empty', async () => {
  let unknown = false;
  const requests = [];
  const batch = { ...target, base: 'main', issues: [ref(4), ref(3), ref(2)] };
  const io = {
    async readBatchIssue(issue) {
      return { number: issue, url: `https://github.com/octo/demo/issues/${issue}`, state: issue === 8 ? 'closed' : 'open',
        body: issue === 4 ? 'Depends on #2\nDepends on #8' : '' };
    },
    async readBatchPrerequisites(issue) {
      if (unknown && issue === 2) throw new Error('denied');
      return issue === 4 ? [ref(2), ref(9)] : [];
    },
    async readHistoricalBatchDelivery({ issue, base }) { requests.push([issue, base]); return { pr: 42, base }; },
  };
  const graph = await readBatchGraph(batch, [], () => io);
  assert.deepEqual(graph.order, [3, 2, 4]);
  assert.match(graph.holds[4], /\/issues\/9; no verified prerequisite merge/);
  assert.deepEqual(graph.nodes[0].refs[0], { target: ref(2), sources: ['github-blocked-by', 'issue-body'] });
  assert.deepEqual(requests, [[8, 'main']]);
  unknown = true;
  await assert.rejects(readBatchGraph(batch, [], () => io), /unavailable for #2/);
});

test('real GitHub reader consumes every blocked-by page and verifies historical closure and target ancestry', async () => {
  const first = { ...ref(2), number: 2, html_url: 'https://github.com/octo/demo/issues/2',
    repository_url: 'https://api.github.com/repos/octo/demo' };
  const second = { ...first, number: 9, html_url: 'https://github.com/octo/other/issues/9',
    repository_url: 'https://api.github.com/repos/octo/other' };
  const head = 'a'.repeat(40), commit = 'b'.repeat(40), tip = 'c'.repeat(40);
  const closingIssuesReferences = { totalCount: 1, pageInfo: { hasNextPage: false },
    nodes: [{ number: 2, repository: { nameWithOwner: 'octo/demo' } }] };
  const pr = { __typename: 'PullRequest', id: 'PR_3', number: 3, headRefOid: head, baseRefName: 'main', merged: true,
    mergeCommit: { oid: commit }, repository: { nameWithOwner: 'octo/demo' }, closingIssuesReferences };
  let pages = [[first], [second]], closer = pr, compare = { status: 'ahead', merge_base_commit: { sha: commit } };
  const reality = createReality({ ...target, async exec(file, args, options) {
    assert.equal(file, 'gh');
    const endpoint = args[3];
    if (endpoint.includes('/blocked_by?')) {
      assert.deepEqual(args.slice(-2), ['--paginate', '--slurp']);
      return { stdout: JSON.stringify(pages) };
    }
    if (endpoint === 'graphql') {
      const { query, variables } = JSON.parse(options.input);
      assert.equal([...query].filter((x) => x === '{').length, [...query].filter((x) => x === '}').length);
      assert.equal(variables.issue, 2);
      return { stdout: JSON.stringify({ data: { repository: { nameWithOwner: 'octo/demo',
        issue: { number: 2, state: 'CLOSED', timelineItems: { nodes: [{ __typename: 'ClosedEvent', closer }] } } } } }) };
    }
    if (endpoint.endsWith('/git/ref/heads/main')) return { stdout: JSON.stringify({ object: { sha: tip } }) };
    assert.match(endpoint, /\/compare\//);
    return { stdout: JSON.stringify(compare) };
  } });
  assert.deepEqual(await reality.readBatchPrerequisites(4), [ref(2), { ...target, repository: 'octo/other', issue: 9 }]);
  pages = [[]];
  assert.deepEqual(await reality.readBatchPrerequisites(4), []);
  pages = [[first], [first]];
  await assert.rejects(reality.readBatchPrerequisites(4), /Inconsistent/);
  pages = [];
  await assert.rejects(reality.readBatchPrerequisites(4), /Incomplete/);
  const exact = { pr: 3, nodeId: 'PR_3', headSha: head, mergeCommitSha: commit };
  assert.deepEqual(await reality.readHistoricalBatchDelivery({ issue: 2, base: 'main', exact }), { ...exact, base: 'main' });
  assert.equal(await reality.readHistoricalBatchDelivery({ issue: 2, base: 'main', exact: { ...exact, headSha: tip } }), null);
  closer = null; // a manually closed issue is not delivery
  assert.equal(await reality.readHistoricalBatchDelivery({ issue: 2, base: 'main' }), null);
  closer = pr;
  compare = { status: 'diverged', merge_base_commit: { sha: tip } };
  assert.equal(await reality.readHistoricalBatchDelivery({ issue: 2, base: 'main' }), null);
});
