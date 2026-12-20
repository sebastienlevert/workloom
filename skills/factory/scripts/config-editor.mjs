import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync,
  realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { factoryConfigSchema, mergeSettings, parseFactoryRouting, readFactoryConfig, validateFactoryConfig } from './phase-config.mjs';
import { profileByteLimit, readGlobalProfile } from './profile-source.mjs';

const hash = (bytes) => bytes ? createHash('sha256').update(bytes).digest('hex') : null;
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const defaultHome = () => userInfo().homedir;

function target({ scope, homeDirectory = defaultHome, repoRoot }) {
  assert(['global', 'repository'].includes(scope), 'Factory configuration scope must be global or repository');
  if (scope === 'global') {
    const home = resolve(homeDirectory());
    const real = realpathSync.native(home);
    assert(isAbsolute(home) && (process.platform === 'win32' ? real.toLowerCase() === home.toLowerCase() : real === home));
    return { path: join(home, '.workloom', 'factory.json'), label: '~/.workloom/factory.json' };
  }
  assert(typeof repoRoot === 'string' && isAbsolute(repoRoot), 'Repository configuration requires an absolute checkout root');
  const root = resolve(repoRoot);
  const real = realpathSync.native(root);
  assert((process.platform === 'win32' ? real.toLowerCase() === root.toLowerCase() : real === root) && lstatSync(root).isDirectory());
  return { path: join(root, '.workloom', 'factory.json'), label: '.workloom/factory.json' };
}

function verifyDirectory(directory) {
  const entry = lstatSync(directory, { throwIfNoEntry: false });
  if (!entry) return;
  const real = realpathSync.native(directory);
  assert(entry.isDirectory() && !entry.isSymbolicLink() &&
    (process.platform === 'win32' ? real.toLowerCase() === directory.toLowerCase() : real === directory));
}

function read(path) {
  verifyDirectory(dirname(path));
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (!entry) return undefined;
  assert(entry.isFile() && !entry.isSymbolicLink() && entry.size <= profileByteLimit);
  const bytes = readFileSync(path);
  assert(bytes.length === entry.size);
  return bytes;
}

function validatePatch(scope, patch) {
  assert(object(patch), 'Factory configuration patch must be an object');
  const allowed = scope === 'repository' ? ['version', 'phases', 'validation'] : ['version', 'phases', 'validation', 'limits', 'process', 'continuation'];
  assert(Object.keys(patch).every((key) => allowed.includes(key)), 'Factory patch contains a setting outside the selected scope');
  if (patch.version !== undefined) assert.equal(patch.version, 1);
}

function current(scope, path) {
  const bytes = scope === 'global' ? readGlobalProfile(() => dirname(dirname(path))) : read(path);
  const value = bytes ? JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)) : undefined;
  if (value !== undefined) assert(object(value), 'Existing Factory configuration must be an object');
  if (value !== undefined) assert.equal(value.version, 1, 'Existing Factory configuration has an unsupported version');
  if (value !== undefined) validatePatch(scope, value);
  return { bytes, value };
}

function effective(scope, value, patch) {
  const base = scope === 'global' ? readFactoryConfig() : { version: 1, phases: {} };
  const raw = applyPatch(value ?? base, patch);
  const next = scope === 'global' ? mergeSettings(base, raw) : raw;
  if (scope === 'global') validateFactoryConfig(next);
  else parseFactoryRouting(Buffer.from(JSON.stringify(next)));
  return { raw, next };
}

function applyPatch(base, patch) {
  const next = structuredClone(base ?? {});
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) { delete next[key]; continue; }
    if (object(value) && object(next[key])) next[key] = applyPatch(next[key], value);
    else if (object(value)) next[key] = applyPatch({}, value);
    else next[key] = value;
  }
  return next;
}

function write(path, bytes, expectedRevision) {
  const directory = dirname(path);
  if (!lstatSync(directory, { throwIfNoEntry: false })) mkdirSync(directory, { mode: 0o700 });
  verifyDirectory(directory);
  assert(hash(read(path)) === expectedRevision, 'Factory configuration changed since preview; inspect again');
  const temporary = join(directory, `.workloom-factory-${randomUUID()}.tmp`);
  const fd = openSync(temporary, 'wx', 0o600);
  try { writeFileSync(fd, bytes); fsyncSync(fd); }
  finally { closeSync(fd); }
  let backup;
  try {
    if (lstatSync(path, { throwIfNoEntry: false })) {
      if (process.platform === 'win32') {
        backup = join(directory, `.workloom-factory-${randomUUID()}.bak`);
        renameSync(path, backup);
        try { renameSync(temporary, path); }
        catch (error) {
          if (!lstatSync(path, { throwIfNoEntry: false })) renameSync(backup, path);
          throw error;
        }
      } else renameSync(temporary, path);
    }
    else {
      try { linkSync(temporary, path); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
      unlinkSync(temporary);
    }
  } finally {
    if (lstatSync(temporary, { throwIfNoEntry: false })) unlinkSync(temporary);
    if (backup && lstatSync(path, { throwIfNoEntry: false }) && read(path)?.equals(bytes)) unlinkSync(backup);
  }
  assert(read(path)?.equals(bytes), 'Factory configuration write could not be verified');
}

export function configureFactory({ action, scope, patch = {}, expectedRevision, confirm = false, homeDirectory, repoRoot, capabilities }) {
  if (action === 'schema') return factoryConfigSchema(capabilities);
  assert(['inspect', 'preview', 'apply'].includes(action), 'Unsupported Factory configuration action');
  const { path, label } = target({ scope, homeDirectory, repoRoot });
  const { bytes, value } = current(scope, path);
  const revision = hash(bytes);
  if (action === 'inspect') {
    const bundled = readFactoryConfig();
    const global = scope === 'repository' ? readGlobalProfile(homeDirectory) : undefined;
    const inherited = global ? mergeSettings(bundled, JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(global))) : bundled;
    validateFactoryConfig(inherited);
    const config = scope === 'global' ? mergeSettings(bundled, value) : value ?? { version: 1, phases: {} };
    if (scope === 'global') validateFactoryConfig(config);
    else if (value) parseFactoryRouting(bytes);
    return { scope, destination: label, revision, config, inherited, ...(value && { stored: value }) };
  }
  validatePatch(scope, patch);
  const { raw, next } = effective(scope, value, patch);
  const encoded = Buffer.from(`${JSON.stringify(raw, null, 2)}\n`);
  assert(encoded.length <= profileByteLimit, 'Factory configuration exceeds its safe size');
  const nextRevision = hash(encoded);
  if (action === 'preview') return { scope, destination: label, revision, nextRevision, config: next };
  assert(confirm === true, 'Factory configuration writes require explicit confirmation');
  assert((expectedRevision === undefined ? revision === null : expectedRevision === revision),
    'Factory configuration changed since preview; inspect again');
  if (revision !== nextRevision) write(path, encoded, revision);
  return { scope, destination: label, revision: nextRevision, unchanged: revision === nextRevision };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const [action, ...args] = process.argv.slice(2);
    const options = {};
    for (let index = 0; index < args.length; index += 2) {
      const key = args[index].replace(/^--/, '');
      assert(['scope', 'home', 'repo-root', 'capabilities', 'input', 'expected', 'confirm'].includes(key), `Unknown option: ${args[index]}`);
      if (key === 'confirm' && (args[index + 1] === undefined || args[index + 1].startsWith('--'))) {
        options[key] = 'true';
        index--;
      } else options[key] = args[index + 1];
    }
    const input = options.input ? JSON.parse(readFileSync(options.input, 'utf8')) : {};
    const { patch, confirm, expectedRevision, ...directPatch } = input;
    const capabilities = options.capabilities ? JSON.parse(readFileSync(options.capabilities, 'utf8')) : undefined;
    const result = configureFactory({ action, scope: options.scope, homeDirectory: options.home ? () => options.home : undefined,
      repoRoot: options['repo-root'], capabilities, patch: patch ?? directPatch,
      expectedRevision: options.expected === 'null' ? null : options.expected ?? expectedRevision,
      confirm: options.confirm === 'true' || confirm === true });
    console.log(JSON.stringify(result));
  } catch (error) {
    console.error(JSON.stringify({ status: 'blocked', error: error.message }));
    process.exitCode = 1;
  }
}
