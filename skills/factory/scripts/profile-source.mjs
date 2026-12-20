import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fsyncSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readSync,
  realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { ghApiArgs, resolveGitHubTarget } from '../../setup-repo/scripts/github-target.mjs';

export const profileByteLimit = 64 * 1024;
const sha = (value) => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);

export function profileTarget({ host = 'github.com', repository, baseSha }) {
  const target = resolveGitHubTarget(`https://${host}/${repository}`);
  assert(target.host === host && target.repository === repository && sha(baseSha),
    'Factory routing requires the verified canonical target and exact base commit');
  return { ...target, baseSha };
}

function ghRead(args) {
  return JSON.parse(execFileSync('gh', args, {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 32 * 1024 * 1024,
    timeout: 30_000, windowsHide: true,
  }));
}

export function readRepositoryProfile(target, read = ghRead) {
  try {
    const api = (object) => read(ghApiArgs(target, `repos/${target.repository}/git/${object}`));
    const commit = api(`commits/${target.baseSha}`);
    assert(commit.sha === target.baseSha && sha(commit.tree?.sha));
    const entry = (treeSha, name) => {
      const tree = api(`trees/${treeSha}`);
      assert(tree.sha === treeSha && tree.truncated === false && Array.isArray(tree.tree));
      assert(tree.tree.every(({ path }) => typeof path === 'string' && path && !path.includes('/')));
      const matches = tree.tree.filter(({ path }) => path.toLowerCase() === name);
      assert(matches.length <= 1 && (!matches.length || matches[0].path === name));
      return matches[0];
    };
    const directory = entry(commit.tree.sha, '.workloom');
    if (!directory) return undefined;
    assert(directory.type === 'tree' && directory.mode === '040000' && sha(directory.sha));
    const file = entry(directory.sha, 'factory.json');
    if (!file) return undefined;
    assert(file.type === 'blob' && ['100644', '100755'].includes(file.mode) && sha(file.sha) &&
      Number.isSafeInteger(file.size) && file.size >= 0 && file.size <= profileByteLimit);
    const blob = api(`blobs/${file.sha}`);
    assert(blob.sha === file.sha && blob.size === file.size && blob.encoding === 'base64' &&
      typeof blob.content === 'string');
    const encoded = blob.content.replace(/[\r\n]/g, '');
    const bytes = Buffer.from(encoded, 'base64');
    assert(bytes.length === file.size && bytes.toString('base64') === encoded &&
      createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex') === file.sha);
    return bytes;
  } catch {
    throw new Error('Repository Factory routing could not be verified at the trusted base');
  }
}

const stat = (path) => lstatSync(path, { bigint: true, throwIfNoEntry: false });
const sameObject = (before, after) => after && before.dev === after.dev && before.ino === after.ino &&
  before.mode === after.mode;
const sameFile = (before, after) => sameObject(before, after) && before.size === after.size &&
  before.mtimeNs === after.mtimeNs;
const sameSnapshot = (before, after) => sameFile(before, after) && before.ctimeNs === after.ctimeNs;

function readHomeProfile(components, homeDirectory, label) {
  try {
    assert(components.every((component) => !component.endsWith('.') &&
      !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(component)));
    const home = homeDirectory();
    assert(typeof home === 'string' && isAbsolute(home));
    const root = resolve(home);
    const rootReal = realpathSync.native(root);
    assert(process.platform === 'win32' ? rootReal.toLowerCase() === root.toLowerCase() : rootReal === root);
    const parents = [];
    const addDirectory = (path, entry) => {
      assert(entry?.isDirectory() && entry.ino > 0n);
      parents.push([path, entry]);
    };
    const verifyParents = () => {
      for (const [path, expected] of parents) {
        assert(sameObject(expected, stat(path)));
        assert(realpathSync.native(path) === join(rootReal, relative(root, path)));
      }
    };
    addDirectory(root, stat(root));
    let path = root;
    for (const [index, component] of components.entries()) {
      path = join(path, component);
      const entry = stat(path);
      if (entry === undefined) {
        verifyParents();
        assert(stat(path) === undefined);
        verifyParents();
        return undefined;
      }
      const file = index === components.length - 1;
      assert((file ? entry.isFile() : entry.isDirectory()) && entry.ino > 0n);
      const suffix = relative(root, path);
      assert(suffix && !isAbsolute(suffix) && !suffix.startsWith(`..${sep}`) &&
        realpathSync.native(path) === join(rootReal, suffix));
      if (!file) {
        addDirectory(path, entry);
        continue;
      }

      assert(entry.size <= profileByteLimit);
      const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
      try {
        verifyParents();
        const opened = fstatSync(fd, { bigint: true });
        const openedPath = stat(path);
        // Windows can update the change time when the handle is opened.
        assert(sameFile(entry, opened) && sameSnapshot(opened, openedPath) &&
          (process.platform === 'win32' || sameSnapshot(entry, openedPath)));
        const bytes = Buffer.alloc(Number(entry.size));
        for (let offset = 0; offset < bytes.length;) {
          const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
          assert(count > 0);
          offset += count;
        }
        assert(sameSnapshot(opened, fstatSync(fd, { bigint: true })) && sameSnapshot(openedPath, stat(path)));
        verifyParents();
        return bytes;
      } finally {
        closeSync(fd);
      }
    }
  } catch {
    throw new Error(`${label} Factory routing could not be verified under a safe user-home path`);
  }
}

export function readPersonalProfile(target, homeDirectory = () => userInfo().homedir) {
  return readHomeProfile(['.workloom', target.host, ...target.repository.split('/'), 'factory.json'], homeDirectory, 'Personal');
}

export function readGlobalProfile(homeDirectory = () => userInfo().homedir) {
  return readHomeProfile(['.workloom', 'factory.json'], homeDirectory, 'Global');
}

function stableGlobalProfile(homeDirectory) {
  let failure;
  for (let attempt = 0; attempt < 10; attempt++) {
    try { return readGlobalProfile(homeDirectory); }
    catch (error) {
      failure = error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    }
  }
  throw failure;
}

export function initializeGlobalProfile(bytes, homeDirectory = () => userInfo().homedir) {
  try {
    assert(Buffer.isBuffer(bytes) && bytes.length > 0 && bytes.length <= profileByteLimit);
    const existing = stableGlobalProfile(homeDirectory);
    if (existing) return { created: false, bytes: existing };
    const home = resolve(homeDirectory());
    const realHome = realpathSync.native(home);
    assert(isAbsolute(home) && (process.platform === 'win32' ? realHome.toLowerCase() === home.toLowerCase() : realHome === home));
    const directory = join(home, '.workloom');
    if (!stat(directory)) {
      try { mkdirSync(directory, { mode: 0o700 }); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
    }
    const info = stat(directory);
    const realDirectory = realpathSync.native(directory);
    assert(info?.isDirectory() && info.ino > 0n &&
      (process.platform === 'win32' ? realDirectory.toLowerCase() === directory.toLowerCase() : realDirectory === directory));
    const target = join(directory, 'factory.json');
    const temporary = join(directory, `.workloom-factory-${randomUUID()}.tmp`);
    const fd = openSync(temporary, 'wx', 0o600);
    try {
      writeFileSync(fd, bytes);
      fsyncSync(fd);
    } finally { closeSync(fd); }
    let published = false;
    try {
      try { linkSync(temporary, target); published = true; }
      catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }
      const stored = stableGlobalProfile(homeDirectory);
      assert(stored && (stored.equals(bytes) || stat(target)?.isFile()));
      return { created: published && stored.equals(bytes), bytes: stored };
    } finally {
      if (stat(temporary)) unlinkSync(temporary);
    }
  } catch {
    throw new Error('Global Factory routing could not be initialized under a safe user-home path');
  }
}
