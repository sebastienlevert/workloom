import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

const publicHost = 'github.com';
const repoPattern = /^[a-z0-9_-]+\/[a-z0-9_.-]+$/;

export function isCanonicalGitHubRepository(value) {
  return typeof value === 'string' && value.length <= 160 && repoPattern.test(value) &&
    !value.endsWith('/.') && !value.endsWith('/..');
}

export function githubHost(value) {
  if (value === undefined) return publicHost;
  assert(typeof value === 'string' && value.length <= 253 &&
    /^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?(?:\.[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?)*$/i.test(value),
  'Expected a canonical GitHub hostname');
  return value.toLowerCase();
}

export const storedGitHubHost = (value) => githubHost(value) === publicHost ? undefined : githubHost(value);
export const githubRoot = ({ host, repository }) => `https://${githubHost(host)}/${repository}`;
export const githubRepoArg = ({ host, repository }) => `${githubHost(host)}/${repository}`;

export function parseGitHubRemote(remote) {
  assert(typeof remote === 'string' && remote.length <= 512 && !/[\s\\%?#]/.test(remote),
    'Expected an HTTPS or SSH GitHub remote');
  let host, path;
  const scp = /^(?:git@)?([^:/@]+):([^/].*)$/.exec(remote);
  if (scp) [, host, path] = scp;
  else {
    const url = new URL(remote);
    assert(['https:', 'ssh:'].includes(url.protocol) && !url.password &&
      (url.protocol === 'https:' ? !url.username && !url.port : !url.username || url.username === 'git'),
    'Expected an HTTPS or SSH GitHub remote without credentials');
    host = url.hostname;
    path = remote.slice(remote.indexOf('/', remote.indexOf('://') + 3) + 1);
  }
  const repository = path.replace(/\/$/, '').replace(/\.git$/i, '').toLowerCase();
  assert(isCanonicalGitHubRepository(repository), 'Expected exactly owner/repo in the verified GitHub remote');
  return { host: githubHost(host), repository };
}

export function resolveGitHubTarget(remote, explicit) {
  const target = parseGitHubRemote(remote);
  if (explicit !== undefined) {
    const selected = parseGitHubRemote(explicit.replace(/\/(?:issues|pull)\/[1-9]\d*\/?$/, ''));
    assert(selected.host === target.host && selected.repository === target.repository,
      'Explicit target conflicts with the selected repository remote');
  }
  return target;
}

export function ghApiArgs(target, endpoint, ...args) {
  assert(typeof endpoint === 'string' && /^[a-z](?:[a-z0-9_./-]|%[a-f0-9]{2})*(?:\?[^#\s]*)?$/i.test(endpoint) &&
    !endpoint.split('?')[0].split('/').some((part) => ['.', '..'].includes(decodeURIComponent(part))),
  'Use a host-relative GitHub API endpoint');
  return ['api', '--hostname', githubHost(target.host), endpoint, ...args];
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [remote, explicit, ...extra] = process.argv.slice(2);
    assert(remote && !extra.length, 'Usage: github-target.mjs <verified-remote> [explicit-repository-url]');
    const target = resolveGitHubTarget(remote, explicit);
    console.log(JSON.stringify({ ...target, repoArg: githubRepoArg(target), actorArgs: ghApiArgs(target, 'user') }));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
