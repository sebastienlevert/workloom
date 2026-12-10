import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { dirname, join, normalize, parse, relative, resolve, sep, win32 } from 'node:path';
import { promisify } from 'node:util';
import { githubHost, parseGitHubRemote } from '../../../skills/setup-repo/scripts/github-target.mjs';
import { boundedReportRead } from './reporting-budget.mjs';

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

async function plainDirectory(path, signal) {
  const { root } = parse(path);
  if (!root || path.startsWith('\\\\')) throw new Error('Unsupported checkout path');
  let current = root;
  const parts = path.slice(root.length).split(windows ? /[\\/]/ : sep);
  if (parts.some((part) => !part || part === '.' || part === '..')) throw new Error('Invalid checkout path');
  for (const part of parts) {
    signal.throwIfAborted();
    current = join(current, part);
    let stat;
    try { stat = await lstat(current); }
    catch (error) { if (error.code === 'ENOENT') return; throw error; }
    signal.throwIfAborted();
    if (!stat.isDirectory() || key(await realpath(current)) !== key(current)) throw new Error('Unsafe checkout location');
  }
  return current;
}

async function metadataLine(path, signal) {
  signal.throwIfAborted();
  const stat = await lstat(path, { bigint: true });
  signal.throwIfAborted();
  if (!stat.isFile() || stat.nlink !== 1n || stat.size > 4096n || key(await realpath(path)) !== key(path)) return;
  signal.throwIfAborted();
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    signal.throwIfAborted();
    const opened = await file.stat({ bigint: true });
    if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size !== stat.size) return;
    signal.throwIfAborted();
    const bytes = Buffer.alloc(Number(stat.size));
    if ((await file.read(bytes, 0, bytes.length, 0)).bytesRead !== bytes.length) return;
    return /^([^\0\r\n]+)\r?\n?$/.exec(bytes.toString('utf8'))?.[1];
  } finally { await file.close(); }
}

export async function observeHoldCheckout(scope, anchor = process.cwd()) {
  const unverified = reservedCheckout(scope);
  try {
    return await boundedReportRead((signal) => inspectCheckout(scope, anchor, signal)) ?? unverified;
  } catch { return unverified; }
}

async function inspectCheckout(scope, anchor, signal) {
  const checkout = await plainDirectory(scope.worktree, signal);
  if (!checkout) return reservedCheckout(scope, 'missing');
  const origin = await plainDirectory(anchor, signal);
  if (!origin || within(checkout, origin)) return;

  // Resolve metadata only from the session's repository, never from the occupied path.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)));
  const git = (...args) => run('git', ['--no-pager', '--no-optional-locks', ...args],
    { cwd: origin, env, signal, maxBuffer: 32 * 1024, windowsHide: true }).then(({ stdout }) => stdout);
  const common = await plainDirectory((await git('rev-parse', '--path-format=absolute', '--git-common-dir')).trim(), signal);
  if (!common || within(checkout, common)) return;

  const marker = join(checkout, '.git');
  const pointer = /^gitdir: (.+)$/.exec(await metadataLine(marker, signal))?.[1];
  if (!pointer) return;
  const admin = resolve(checkout, pointer);
  if (key(dirname(admin)) !== key(join(common, 'worktrees')) || !await plainDirectory(admin, signal)) return;
  const back = await metadataLine(join(admin, 'gitdir'), signal);
  const shared = await metadataLine(join(admin, 'commondir'), signal);
  if (!back || key(resolve(admin, back)) !== key(marker) || !shared || key(resolve(admin, shared)) !== key(common) ||
    await metadataLine(join(admin, 'HEAD'), signal) !== 'ref: refs/heads/' + scope.branch) return;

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
    fetch.length && push.length && [...fetch, ...push].every(matchesScope))) return;
  const registered = reservedCheckout(scope, 'present');
  try {
    const status = await git('--git-dir', admin, '--work-tree', checkout,
      '-c', 'core.fsmonitor=false', 'status', '--porcelain=v1', '--untracked-files=normal', '--ignore-submodules=all');
    return { ...registered, changes: status.length ? 'present' : 'none' };
  } catch { return registered; }
}
