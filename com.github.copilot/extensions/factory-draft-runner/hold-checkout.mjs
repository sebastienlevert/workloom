import { execFile } from 'node:child_process';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { dirname, join, normalize, parse, relative, resolve, sep, win32 } from 'node:path';
import { promisify } from 'node:util';
import { githubHost, parseGitHubRemote } from '../../../skills/setup-repo/scripts/github-target.mjs';

const run = promisify(execFile);
const windows = process.platform === 'win32';
const key = (path) => windows ? normalize(path).toLowerCase() : normalize(path);
const safeName = (value) => /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/.test(value);
const within = (directory, path) => {
  const suffix = relative(key(directory), key(path));
  return !parse(suffix).root && suffix !== '..' && !suffix.startsWith('..' + sep);
};

export function reservedCheckout(scope, state = 'not-verified') {
  const name = win32.basename(scope.worktree);
  return { branch: scope.branch, ...(safeName(name) ? { name } : {}), state };
}

function plainDirectory(path) {
  const { root } = parse(path);
  if (!root || path.startsWith('\\\\')) throw new Error('Unsupported checkout path');
  let current = root;
  const parts = path.slice(root.length).split(windows ? /[\\/]/ : sep);
  if (parts.some((part) => !part || part === '.' || part === '..')) throw new Error('Invalid checkout path');
  for (const part of parts) {
    current = join(current, part);
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (!stat) return;
    if (!stat.isDirectory() || key(realpathSync.native(current)) !== key(current)) throw new Error('Unsafe checkout location');
  }
  return current;
}

function metadataLine(path) {
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n || stat.size > 4096n || key(realpathSync.native(path)) !== key(path)) return;
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size !== stat.size) return;
    const bytes = Buffer.alloc(Number(stat.size));
    if (readSync(fd, bytes) !== bytes.length) return;
    return /^([^\0\r\n]+)\r?\n?$/.exec(bytes.toString('utf8'))?.[1];
  } finally { closeSync(fd); }
}

export async function observeHoldCheckout(scope, anchor = process.cwd()) {
  const unverified = reservedCheckout(scope);
  try {
    const checkout = plainDirectory(scope.worktree);
    if (!checkout) return reservedCheckout(scope, 'missing');
    const origin = plainDirectory(anchor);
    if (!origin || within(checkout, origin)) return unverified;

    // Resolve metadata only from the session's repository, never from the occupied path.
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)));
    const git = (...args) => run('git', ['--no-pager', '--no-optional-locks', ...args],
      { cwd: origin, env, timeout: 2000, maxBuffer: 32 * 1024, windowsHide: true }).then(({ stdout }) => stdout);
    const common = plainDirectory((await git('rev-parse', '--path-format=absolute', '--git-common-dir')).trim());
    if (!common || within(checkout, common)) return unverified;

    const marker = join(checkout, '.git');
    const pointer = /^gitdir: (.+)$/.exec(metadataLine(marker))?.[1];
    if (!pointer) return unverified;
    const admin = resolve(checkout, pointer);
    if (key(dirname(admin)) !== key(join(common, 'worktrees')) || !plainDirectory(admin)) return unverified;
    const back = metadataLine(join(admin, 'gitdir'));
    const shared = metadataLine(join(admin, 'commondir'));
    if (!back || key(resolve(admin, back)) !== key(marker) || !shared || key(resolve(admin, shared)) !== key(common) ||
      metadataLine(join(admin, 'HEAD')) !== 'ref: refs/heads/' + scope.branch) return unverified;

    const destinations = new Map();
    for (const line of (await git('remote', '-v')).split(/\r?\n/)) {
      const match = /^(\S+)\s+(\S+)\s+\((fetch|push)\)$/.exec(line);
      if (!match) continue;
      const [, name, url, direction] = match;
      const entries = destinations.get(name) ?? { fetch: [], push: [] };
      entries[direction].push(url);
      destinations.set(name, entries);
    }
    const matchesScope = (url) => {
      try {
        const target = parseGitHubRemote(url);
        return target.host === githubHost(scope.host) && target.repository === scope.repository;
      } catch { return false; }
    };
    if (![...destinations.values()].some(({ fetch, push }) =>
      fetch.length && push.length && [...fetch, ...push].every(matchesScope))) return unverified;
    return reservedCheckout(scope, 'present');
  } catch { return unverified; }
}
