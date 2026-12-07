import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ghApiArgs, githubRepoArg, githubRoot, resolveGitHubTarget } from '../skills/setup-repo/scripts/github-target.mjs';

test('verified HTTPS and SSH targets route auth, REST and GraphQL to the selected host', () => {
  for (const remote of ['https://git.example.test/My-Org/My.Repo.git', 'git@git.example.test:My-Org/My.Repo.git',
    'ssh://git@git.example.test:2222/My-Org/My.Repo.git']) {
    const target = resolveGitHubTarget(remote, 'https://git.example.test/my-org/my.repo/pull/12');
    assert.equal(githubRepoArg(target), 'git.example.test/my-org/my.repo');
    assert.equal(githubRoot(target), 'https://git.example.test/my-org/my.repo');
    const calls = [];
    const record = (...args) => calls.push(ghApiArgs(target, ...args));
    record('user');
    record('repos/my-org/my.repo/pulls/12');
    record('graphql', '-f', 'query={viewer{login}}');
    assert.deepEqual(calls, [
      ['api', '--hostname', 'git.example.test', 'user'],
      ['api', '--hostname', 'git.example.test', 'repos/my-org/my.repo/pulls/12'],
      ['api', '--hostname', 'git.example.test', 'graphql', '-f', 'query={viewer{login}}'],
    ]);
    assert.throws(() => ghApiArgs(target, 'https://github.com/repos/my-org/my.repo'), /host-relative/);
    assert.throws(() => ghApiArgs(target, 'repos/%2e%2e/pulls/12'), /host-relative/);
  }
  assert.throws(() => resolveGitHubTarget('git@git.example.test:my-org/my.repo',
    'https://github.com/my-org/my.repo'), /conflicts/);
  for (const remote of ['https://user@git.example.test/my-org/my.repo', 'git@git.example.test:my-org/../my.repo']) {
    assert.throws(() => resolveGitHubTarget(remote));
  }
});
