import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ghApiArgs, githubRepoArg, githubRoot, parseGitHubRemote, resolveGitHubTarget } from '../skills/setup-repo/scripts/github-target.mjs';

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

test('HTTPS and SSH preserve the EMU owner in verified targets and API routes', () => {
  const repository = 'owner_emu/my.repo';
  for (const host of ['github.com', 'git.example.test']) {
    const root = `https://${host}/${repository}`;
    for (const remote of [`https://${host}/Owner_EMU/My.Repo.git`, `git@${host}:${repository}.git`]) {
      assert.deepEqual(parseGitHubRemote(remote), { host, repository });
      const target = resolveGitHubTarget(remote, `${root}/issues/7`);
      assert.equal(githubRepoArg(target), `${host}/${repository}`);
      assert.deepEqual(ghApiArgs(target, `repos/${target.repository}/issues/7`),
        ['api', '--hostname', host, `repos/${repository}/issues/7`]);
      assert.throws(() => resolveGitHubTarget(remote, root.replace('owner_emu', 'owner-emu')), /conflicts/);
    }
  }
});

test('remote parsing rejects malformed repository path segments with EMU owners', () => {
  for (const path of ['/repo', 'owner_emu/', 'owner_emu/.', 'owner_emu/..', 'owner_emu/../repo',
    'owner_emu/extra/repo', 'owner emu/repo', 'owner!emu/repo', 'owner_emu/repo\u0000',
    `owner_emu/${'r'.repeat(151)}`]) {
    assert.throws(() => parseGitHubRemote(`https://github.com/${path}`), undefined, JSON.stringify(path));
  }
});
