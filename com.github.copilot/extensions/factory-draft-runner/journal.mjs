import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const limit = 64 * 1024;

export function openJournal(workspacePath) {
  const files = join(workspacePath, 'files');
  const directory = join(files, 'workloom-draft-runner-v1');
  for (const path of [workspacePath, files, directory]) {
    try { mkdirSync(path); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    assert(lstatSync(path).isDirectory(), 'Journal directory must be a real directory');
  }
  const file = (key) => join(directory, `${digest(key)}.json`);
  function readFile(path) {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) return undefined;
    assert(stat.isFile() && stat.size <= limit, 'Journal entry is not a bounded regular file');
    return JSON.parse(readFileSync(path, 'utf8'));
  }
  function readEntry(key) {
    const entry = readFile(file(key));
    if (!entry) return;
    assert(entry.version === 1 && entry.key === key && entry.hash === digest(entry.value),
      'Journal entry is corrupt or does not match its key');
    return entry;
  }
  return {
    pathFor: file,
    readEntry,
    read: (key) => readEntry(key)?.value,
    keysWithPrefix(prefix) {
      const names = readdirSync(directory);
      assert(names.length <= 10_000, 'Journal exceeds the bounded recovery scan');
      return names.filter((name) => /^[a-f0-9]{64}\.json$/.test(name)).flatMap((name) => {
        const path = join(directory, name);
        const entry = readFile(path);
        assert(entry && typeof entry.key === 'string' && path === file(entry.key), 'Journal record identity is unknown');
        if (!entry.key.startsWith(prefix)) return [];
        assert(entry.version === 1 && entry.hash === digest(entry.value), 'Journal record is corrupt');
        return [entry.key];
      });
    },
    claim(key, value) {
      const bytes = JSON.stringify({ version: 1, key, hash: digest(value), value });
      assert(Buffer.byteLength(bytes) <= limit, 'Journal entry exceeds its bound');
      let fd;
      try { fd = openSync(file(key), 'wx', 0o600); }
      catch (error) { if (error.code === 'EEXIST') return false; throw error; }
      // A partially written entry is a hold, not an absent intent that can be replayed.
      try { writeFileSync(fd, bytes); fsyncSync(fd); } finally { closeSync(fd); }
      return true;
    },
  };
}
