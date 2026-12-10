import { execFile } from 'node:child_process';
import { lstatSync, realpathSync } from 'node:fs';
import { normalize, parse, sep, win32 } from 'node:path';
import { promisify } from 'node:util';
import { githubHost, parseGitHubRemote } from '../../../skills/setup-repo/scripts/github-target.mjs';

const run = promisify(execFile);
const windows = process.platform === 'win32';
const key = (path) => windows ? normalize(path).toLowerCase() : normalize(path);
const safeName = (value) => /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/.test(value);

export function reservedCheckout(scope, state = 'not-verified') {
  const name = win32.basename(scope.worktree);
  return { branch: scope.branch, ...(safeName(name) ? { name } : {}), state };
}

export async function observeHoldCheckout(scope) {
  const path = scope.worktree;
  const unverified = reservedCheckout(scope);
  try {
    const { root } = parse(path);
    if (!root || path.startsWith('\\\\')) return unverified;
    let current = root;
    const parts = path.slice(root.length).split(windows ? /[\\/]/ : sep);
    if (parts.some((part) => !part || part === '.' || part === '..')) return unverified;
    for (const part of parts) {
      current += (current.endsWith(sep) ? '' : sep) + part;
      const stat = lstatSync(current, { throwIfNoEntry: false });
      if (!stat) return reservedCheckout(scope, 'missing');
      if (!stat.isDirectory() || stat.isSymbolicLink() || key(realpathSync(current)) !== key(current)) return unverified;
    }
    const marker = lstatSync(current + sep + '.git', { throwIfNoEntry: false });
    if (!marker || marker.isSymbolicLink() || !(marker.isDirectory() || marker.isFile())) return unverified;
    const git = (...args) => run('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args],
      { cwd: current, timeout: 2000, maxBuffer: 32 * 1024, windowsHide: true }).then(({ stdout }) => stdout);
    const ident = (await git('rev-parse', '--show-toplevel', '--symbolic-full-name', 'HEAD')).trim().split(/\r?\n/);
    if (ident.length !== 2 || key(ident[0]) !== key(current) || ident[1] !== 'refs/heads/' + scope.branch) return unverified;
    const remotes = (await git('remote', '-v')).split(/\r?\n/);
    if (!remotes.some((remote) => {
      try {
        const url = /^[^\s]+\s+([^\s]+)\s+\(fetch\)$/.exec(remote)?.[1];
        const target = parseGitHubRemote(url);
        return target.host === githubHost(scope.host) && target.repository === scope.repository;
      } catch { return false; }
    })) return unverified;
    const changes = await git('status', '--porcelain=v1', '--untracked-files=normal', '--ignore-submodules=all', '--no-renames');
    return reservedCheckout(scope, changes.trim() ? 'local-changes' : 'present');
  } catch { return unverified; }
}
