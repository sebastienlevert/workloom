import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync,
  readSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const limit = 64 * 1024;
const encodedRecord = (key, value) => JSON.stringify({ version: 1, key, hash: digest(value), value });
export const journalRecordFits = (key, value) => Buffer.byteLength(encodedRecord(key, value)) <= limit;

export function openJournal(workspacePath) {
  const { claim, read, checkpoint, pathFor } = openRecords(workspacePath, 'workloom-candidate-evidence-v1');
  return { ...openRecords(workspacePath, 'workloom-draft-runner-v1'),
    holdReports: openRecords(workspacePath, 'workloom-draft-runner-reports-v1'),
    candidateEvidence: { claim, read, checkpoint, pathFor } };
}

function openRecords(workspacePath, name) {
  const files = join(workspacePath, 'files');
  const directory = join(files, name);
  function checkDirectory(create = false) {
    for (const path of [workspacePath, files, directory]) {
      let stat = lstatSync(path, { throwIfNoEntry: false });
      if (!stat) {
        if (!create) return false;
        try { mkdirSync(path); } catch (error) { if (error.code !== 'EEXIST') throw error; }
        stat = lstatSync(path);
      }
      assert(stat.isDirectory(), 'Journal directory must be a real directory');
    }
    return true;
  }
  const file = (key) => join(directory, `${digest(key)}.json`);
  function readFile(path) {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) return undefined;
    assert(stat.isFile() && stat.size <= limit, 'Journal entry is not a bounded regular file');
    const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const opened = fstatSync(fd);
      assert(opened.isFile() && opened.size <= limit && opened.ino === stat.ino && opened.dev === stat.dev,
        'Journal entry changed before opening');
      const data = Buffer.allocUnsafe(opened.size + 1);
      let used = 0;
      while (used < data.length) {
        const read = readSync(fd, data, used, data.length - used, null);
        if (!read) break;
        used += read;
      }
      assert(used === opened.size, 'Journal entry changed while reading');
      return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data.subarray(0, used)));
    } finally { closeSync(fd); }
  }
  function readEntry(key) {
    if (!checkDirectory()) return;
    const entry = readFile(file(key));
    if (!entry) return;
    assert(entry.version === 1 && entry.key === key && entry.hash === digest(entry.value),
      'Journal entry is corrupt or does not match its key');
    return entry;
  }
  function entryNames() {
    if (!checkDirectory()) return [];
    const names = readdirSync(directory);
    assert(names.length <= 10_000, 'Journal exceeds the bounded recovery scan');
    return names.filter((name) => /^[a-f0-9]{64}\.json$/.test(name));
  }
  function identifiedEntry(name) {
    const path = join(directory, name);
    const entry = readFile(path);
    assert(entry && typeof entry.key === 'string' && path === file(entry.key), 'Journal record identity is unknown');
    return entry;
  }
  function verify(entry) {
    assert(entry.version === 1 && entry.hash === digest(entry.value), 'Journal record is corrupt');
  }
  return {
    pathFor: file,
    readEntry,
    read: (key) => readEntry(key)?.value,
    keysWithPrefix(prefix) {
      return entryNames().flatMap((name) => {
        const entry = identifiedEntry(name);
        if (!entry.key.startsWith(prefix)) return [];
        verify(entry);
        return [entry.key];
      });
    },
    scanEntries(matches) {
      const entries = [];
      let incomplete = false;
      for (const name of entryNames()) {
        try {
          const entry = identifiedEntry(name);
          if (matches(entry.key)) {
            verify(entry);
            entries.push(entry);
          }
        } catch { incomplete = true; }
      }
      return { entries, incomplete };
    },
    claim(key, value) {
      const bytes = encodedRecord(key, value);
      assert(Buffer.byteLength(bytes) <= limit, 'Journal entry exceeds its bound');
      checkDirectory(true);
      let fd;
      try { fd = openSync(file(key), 'wx', 0o600); }
      catch (error) { if (error.code === 'EEXIST') return false; throw error; }
      // A partially written entry is a hold, not an absent intent that can be replayed.
      try { writeFileSync(fd, bytes); fsyncSync(fd); } finally { closeSync(fd); }
      return true;
    },
    claimAtomic(key, value) {
      const bytes = encodedRecord(key, value);
      assert(Buffer.byteLength(bytes) <= limit, 'Journal entry exceeds its bound');
      checkDirectory(true);
      const pending = join(directory, `${randomUUID()}.pending`);
      const fd = openSync(pending, 'wx', 0o600);
      try {
        try { writeFileSync(fd, bytes); fsyncSync(fd); } finally { closeSync(fd); }
        // Publish only a complete record, without overwriting a competing claim.
        linkSync(pending, file(key));
        return true;
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        return false;
      } finally {
        unlinkSync(pending);
      }
    },
    checkpoint(key, value) {
      const bytes = encodedRecord(key, value);
      assert(Buffer.byteLength(bytes) <= limit, 'Journal entry exceeds its bound');
      checkDirectory(true);
      // A single admitted worker owns each cursor. A failed replacement leaves its old checkpoint intact.
      readEntry(key);
      const pending = join(directory, `${randomUUID()}.pending`);
      const fd = openSync(pending, 'wx', 0o600);
      try {
        try { writeFileSync(fd, bytes); fsyncSync(fd); } finally { closeSync(fd); }
        renameSync(pending, file(key));
      } catch (error) {
        try { unlinkSync(pending); } catch { /* Never treat an incomplete checkpoint as committed. */ }
        throw error;
      }
    },
  };
}
