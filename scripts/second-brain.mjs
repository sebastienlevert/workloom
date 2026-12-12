import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync,
  opendirSync, readSync, realpathSync, renameSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { githubHost, isCanonicalGitHubRepository } from '../skills/setup-repo/scripts/github-target.mjs';

const maxFileBytes = 4 * 1024 * 1024;
const maxConfigBytes = 64 * 1024;
const maxScanBytes = 32 * 1024 * 1024;
const lockName = '.workloom-write.lock';
const stagePrefix = '.workloom-stage-';
const readFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const fileStat = { bigint: true, throwIfNoEntry: false };
const windows = process.platform === 'win32';
const markdown = /\.(?:md|markdown)$/i;
const decode = (bytes) => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const samePath = (a, b) => a === b || windows && a.toLowerCase() === b.toLowerCase();
const sameFile = (a, b) => Boolean(a && b && a.dev === b.dev && a.ino === b.ino);
// Windows path and handle stats can report different change times for the same file.
const sameRevision = (a, b, crossStat = false) => sameFile(a, b) && a.size === b.size && a.mtimeNs === b.mtimeNs &&
  (windows && crossStat || a.ctimeNs === b.ctimeNs);
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

const messages = {
  disabled: 'The user has not configured a second brain.',
  'invalid-config': 'The second brain user configuration is invalid.',
  'invalid-request': 'The second brain request is invalid.',
  'outside-write-scope': 'Writes must be inside the configured write directory.',
  'unsafe-path': 'The reference traverses a link, alias, or unsupported file type.',
  'not-found': 'The Markdown document or scope does not exist.',
  'too-large': 'The input or document exceeds the supported size.',
  'invalid-markdown': 'The document is not valid UTF-8 text.',
  'invalid-note': 'The note has invalid or mismatched metadata. Read the raw Markdown before correcting it.',
  unavailable: 'The configured storage is unavailable or changed during the operation.',
  conflict: 'The document changed or the requested destination already exists.',
  'memory-format-conflict': 'Managed memory markers are incomplete or ambiguous. Read the raw Markdown before correcting them.',
  busy: 'Another write is active, or an interrupted write needs reconciliation.',
  'write-unverified': 'The write outcome could not be verified. Read the destination before retrying.',
};

export class SecondBrainError extends Error {
  constructor(code) {
    super(messages[code]);
    this.name = 'SecondBrainError';
    this.code = code;
    this.status = code === 'disabled' ? 'disabled' : ['conflict', 'busy', 'memory-format-conflict'].includes(code) ? 'conflict'
      : ['unavailable', 'write-unverified'].includes(code) ? 'unavailable' : 'error';
  }
}

const fail = (code) => { throw new SecondBrainError(code); };
const storageError = (error) => error instanceof SecondBrainError ? error : new SecondBrainError('unavailable');
const stat = (path) => lstatSync(path, fileStat);
const plainFile = (value) => value?.isFile() && value.nlink === 1n;

const portableId = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const memoryOpen = /^<!-- workloom:memory:v1:([a-z0-9][a-z0-9_-]{0,63}) -->$/;
const memoryClose = '<!-- /workloom:memory -->';
const memoryMarker = /^ {0,3}<!--\s*\/?workloom:memory\b/;
const normalizedMemory = (text) => text.replace(/\r\n?/g, '\n').replace(/\n+$/, '');

function scanMemory(text) {
  const entries = new Map();
  let entry, fence;
  for (const match of text.matchAll(/([^\r\n]*)(\r\n|\n|\r|$)/g)) {
    const [line, content, eol] = match;
    if (!line) break;
    const trimmed = content.replace(/^\uFEFF/, '');
    const code = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(trimmed);
    if (fence) {
      if (code?.[1][0] === fence[0] && code[1].length >= fence.length && !code[2].trim()) fence = undefined;
      continue;
    }
    if (code && (code[1][0] === '~' || !code[2].includes('`'))) {
      fence = code[1];
      continue;
    }
    if (!memoryMarker.test(trimmed)) continue;
    const opening = memoryOpen.exec(trimmed.trim());
    if (opening && !entry && eol && !entries.has(opening[1])) {
      entry = { id: opening[1], start: match.index + line.length, eol };
    } else if (trimmed.trim() === memoryClose && entry) {
      entries.set(entry.id, { ...entry, end: match.index, text: normalizedMemory(text.slice(entry.start, match.index)) });
      entry = undefined;
    } else {
      fail('memory-format-conflict');
    }
  }
  if (entry) fail('memory-format-conflict');
  return { entries, fence };
}

function segments(value, code = 'invalid-request') {
  if (typeof value !== 'string' || !value.length || value.length > 2_048) fail(code);
  const parts = value.split('/');
  if (parts.length > 64 || parts.some((part) => !part || part === '.' || part === '..' ||
    Buffer.byteLength(part) > 255 || /[\\:*?"<>|\x00-\x1f]|[. ]$/.test(part) ||
    /^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9\u00b9\u00b2\u00b3]|lpt[1-9\u00b9\u00b2\u00b3])(?:\.|$)/i.test(part) ||
    part.toLowerCase() === lockName || part.toLowerCase().startsWith(stagePrefix))) fail(code);
  return parts;
}

function documentPath(value) {
  const parts = segments(value);
  if (!markdown.test(parts.at(-1))) fail('invalid-request');
  return parts;
}

const noteTypes = new Set(['finding', 'progress', 'handoff', 'question']);
const onlyKeys = (value, keys) => object(value) && Object.keys(value).every((key) => keys.includes(key));

function noteScope(input) {
  if (input?.kind === 'session' && onlyKeys(input, ['kind', 'sessionId']) &&
      typeof input.sessionId === 'string' && portableId.test(input.sessionId)) {
    segments(input.sessionId);
    return { kind: 'session', sessionId: input.sessionId };
  }
  if (input?.kind !== 'issue' || !onlyKeys(input, ['kind', 'host', 'repository', 'issue']) ||
      typeof input.host !== 'string' || typeof input.repository !== 'string' || !/^[A-Za-z0-9_./-]+$/.test(input.repository) ||
      !Number.isSafeInteger(input.issue) || input.issue < 1) fail('invalid-request');
  let host;
  try { host = githubHost(input.host); } catch { fail('invalid-request'); }
  const repository = input.repository.toLowerCase();
  if (!isCanonicalGitHubRepository(repository)) fail('invalid-request');
  segments(`${host}/${repository}`);
  return { kind: 'issue', host, repository, issue: input.issue };
}

function noteRef(input) {
  if (!onlyKeys(input, ['scope', 'id']) || typeof input.id !== 'string' || !portableId.test(input.id)) fail('invalid-request');
  segments(`${input.id}.md`);
  return { scope: noteScope(input.scope), id: input.id };
}

function noteLinks(input) {
  if (!Array.isArray(input) || input.length > 16) fail('invalid-request');
  const links = Array.from(input, noteRef);
  if (new Set(links.map((ref) => JSON.stringify(ref))).size !== links.length) fail('invalid-request');
  return links;
}

const noteDirectory = (scope) => scope.kind === 'issue'
  ? ['notes', 'issues', scope.host, ...scope.repository.split('/'), String(scope.issue)]
  : ['notes', 'sessions', scope.sessionId];
const noteProducer = (name) => typeof name === 'string' && name.length <= 200 &&
  name === name.trim() && name.length > 0 && name.isWellFormed() && !/[\x00-\x1f\x7f]/.test(name);

function noteText(text) {
  if (typeof text !== 'string' || !text.trim() || text.includes('\0') || !text.isWellFormed()) fail('invalid-markdown');
  if (Buffer.byteLength(text) > maxFileBytes) fail('too-large');
  return text;
}

function handoffText(input) {
  const sections = [['verified', 'Verified work (caller-described)'], ['reported', 'Reported findings'], ['pending', 'Pending work']];
  if (!onlyKeys(input, sections.map(([key]) => key)) || !sections.every(([key]) => Object.hasOwn(input, key))) fail('invalid-request');
  return sections.map(([key, label]) => `## ${label}\n\n${noteText(input[key]).replace(/\r\n?/g, '\n')
    .split('\n').map((line) => line ? `> ${line}` : '>').join('\n')}`).join('\n\n');
}

function decodeNote(document, expectedRef) {
  const prefix = /^---\r?\n([^\r\n]+)\r?\n---\r?\n\r?\n/.exec(document.text);
  if (!prefix) fail('invalid-note');
  try {
    const { workloomNote, ref, type, producer, createdAt, links } = JSON.parse(prefix[1]);
    if (workloomNote !== 1 || JSON.stringify(noteRef(ref)) !== JSON.stringify(expectedRef) || !noteTypes.has(type) ||
        !noteProducer(producer) || typeof createdAt !== 'string' || new Date(createdAt).toISOString() !== createdAt) fail('invalid-note');
    return { path: document.path, revision: document.revision, ref: expectedRef, type,
      producer: { name: producer, provenance: 'caller-reported' }, createdAt, links: noteLinks(links),
      text: noteText(document.text.slice(prefix[0].length)) };
  } catch { fail('invalid-note'); }
}

function readBytes(path, observed, limit) {
  if (!plainFile(observed)) fail('unsafe-path');
  if (observed.size > BigInt(limit)) fail('too-large');
  const fd = openSync(path, readFlags);
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (!sameRevision(opened, observed, true) || !plainFile(opened)) fail('unavailable');
    const buffer = Buffer.alloc(Number(opened.size) + 1);
    let used = 0;
    while (used < buffer.length) {
      const read = readSync(fd, buffer, used, buffer.length - used, null);
      if (!read) break;
      used += read;
    }
    if (BigInt(used) !== opened.size || !sameRevision(opened, fstatSync(fd, { bigint: true })) ||
        !sameRevision(opened, stat(path), true)) fail('unavailable');
    return buffer.subarray(0, used);
  } finally {
    closeSync(fd);
  }
}

function userConfig() {
  const directory = join(homedir(), '.workloom');
  const file = join(directory, 'config.json');
  const folder = stat(directory);
  if (!folder) fail('disabled');
  if (!folder.isDirectory() || folder.isSymbolicLink()) fail('invalid-config');
  const observed = stat(file);
  if (!observed) fail('disabled');
  if (!plainFile(observed)) fail('invalid-config');
  let config;
  try {
    config = JSON.parse(decode(readBytes(file, observed, maxConfigBytes)).trim());
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof TypeError || error?.code === 'too-large') fail('invalid-config');
    throw error;
  }
  if (!sameFile(folder, stat(directory))) fail('unavailable');
  if (!object(config) || config.version !== 1) fail('invalid-config');
  if (!Object.hasOwn(config, 'secondBrain')) fail('disabled');
  const value = config.secondBrain;
  if (!object(value) || typeof value.root !== 'string' || !isAbsolute(value.root) || value.root.includes('\0') ||
      windows && !/^[A-Za-z]:[\\/]|^\\\\(?![?.]\\)[^\\]+\\[^\\]+/.test(value.root)) fail('invalid-config');
  return { configuredRoot: resolve(value.root), writeParts: segments(value.writeDirectory, 'invalid-config') };
}

export function openSecondBrain() {
  try {
    const { configuredRoot, writeParts } = userConfig();
    const identity = stat(configuredRoot);
    if (!identity || !identity.isDirectory()) fail(identity?.isSymbolicLink() ? 'unsafe-path' : 'unavailable');
    const root = realpathSync(configuredRoot);
    if (!sameFile(identity, stat(root))) fail('unavailable');

    function verifyRoot() {
      if (!sameFile(identity, stat(configuredRoot)) || !sameFile(identity, stat(root)) ||
          !samePath(realpathSync(configuredRoot), root)) fail('unavailable');
    }

    function verifyDirectory(path, expected) {
      verifyRoot();
      if (!sameFile(expected, stat(path)) || !samePath(realpathSync(path), path)) fail('unavailable');
    }

    function directory(parts, create = false) {
      verifyRoot();
      let path = root, info = identity;
      for (const part of parts) {
        const next = join(path, part);
        let child = stat(next);
        if (!child && create) {
          verifyDirectory(path, info);
          try { mkdirSync(next, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
          child = stat(next);
        }
        if (!child) fail('not-found');
        if (!child.isDirectory() || child.isSymbolicLink() || !samePath(realpathSync(next), next)) fail('unsafe-path');
        path = next;
        info = child;
      }
      return { path, info };
    }

    function readDocument(parts) {
      const parent = directory(parts.slice(0, -1));
      const path = join(parent.path, parts.at(-1));
      const observed = stat(path);
      if (!observed) fail('not-found');
      if (!plainFile(observed) || !samePath(realpathSync(path), path)) fail('unsafe-path');
      const bytes = readBytes(path, observed, maxFileBytes);
      verifyDirectory(parent.path, parent.info);
      let text;
      try { text = decode(bytes); } catch { fail('invalid-markdown'); }
      if (text.includes('\0')) fail('invalid-markdown');
      return { path: parts.join('/'), revision: hash(bytes), text };
    }

    function search(options = {}) {
      if (!object(options)) fail('invalid-request');
      const { scope = '', query = '', limit = 25, maxEntries = 2_000 } = options;
      const prefix = scope === '' ? [] : segments(scope);
      if (typeof query !== 'string' || query.length > 1_000 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100 ||
          !Number.isSafeInteger(maxEntries) || maxEntries < 1 || maxEntries > 10_000) fail('invalid-request');
      const start = directory(prefix);
      const needle = query.toLowerCase();
      const matches = [];
      const incomplete = new Set();
      const pending = [{ parts: prefix, ...start }];
      let entries = 0, bytes = 0;
      scan: while (pending.length) {
        const parent = pending.pop();
        let handle;
        try {
          verifyDirectory(parent.path, parent.info);
          handle = opendirSync(parent.path);
          for (let entry; (entry = handle.readSync());) {
            if (++entries > maxEntries) { incomplete.add('entry-limit'); break scan; }
            if (entry.isSymbolicLink()) continue;
            const parts = [...parent.parts, entry.name];
            const ref = parts.join('/');
            try { segments(ref); } catch {
              if (!entry.name.toLowerCase().startsWith(stagePrefix) && entry.name.toLowerCase() !== lockName &&
                  (entry.isDirectory() || markdown.test(entry.name))) incomplete.add('unsupported-reference');
              continue;
            }
            try {
              if (entry.isDirectory()) {
                pending.push({ parts, ...directory(parts) });
                continue;
              }
              if (!entry.isFile() || !markdown.test(entry.name)) continue;
              if (bytes + maxFileBytes > maxScanBytes) { incomplete.add('byte-limit'); break scan; }
              const { text, revision } = readDocument(parts);
              bytes += Buffer.byteLength(text);
              if (needle && !ref.toLowerCase().includes(needle) && !text.toLowerCase().includes(needle)) continue;
              if (matches.length === limit) { incomplete.add('result-limit'); break scan; }
              matches.push({ path: ref, revision });
            } catch (error) {
              incomplete.add(error?.code === 'too-large' ? 'document-limit' : 'unreadable');
            }
          }
        } catch {
          incomplete.add('unreadable');
        } finally {
          handle?.closeSync();
        }
      }
      verifyRoot();
      matches.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
      return { matches, complete: !incomplete.size, incomplete: [...incomplete] };
    }

    function write(request, updating) {
      if (!object(request)) fail('invalid-request');
      const { path, text, expectedRevision } = request;
      if (updating ? typeof expectedRevision !== 'string' || !/^[0-9a-f]{64}$/.test(expectedRevision)
        : expectedRevision !== undefined) fail('invalid-request');
      const requested = documentPath(path);
      if (requested.length <= writeParts.length ||
          writeParts.some((part, i) => !samePath(part, requested[i]))) fail('outside-write-scope');
      if (typeof text !== 'string' || text.includes('\0') || !text.isWellFormed()) fail('invalid-markdown');
      if (Buffer.byteLength(text) > maxFileBytes) fail('too-large');
      const parts = [...writeParts, ...requested.slice(writeParts.length)];
      const content = Buffer.from(text);
      const revision = hash(content);
      let writeDir;
      try { writeDir = directory(writeParts, !updating); }
      catch (error) { if (updating && error?.code === 'not-found') fail('conflict'); throw error; }
      const lock = join(writeDir.path, lockName);
      let lockFd;
      try { lockFd = openSync(lock, 'wx', 0o600); }
      catch (error) { if (error.code === 'EEXIST') fail('busy'); throw error; }
      let lockInfo, scratch, scratchInfo, parent, published = false;
      const inspect = () => {
        try { return readDocument(parts); } catch (error) { if (error?.code !== 'not-found') throw error; }
      };
      try {
        lockInfo = fstatSync(lockFd, { bigint: true });
        const checkLock = () => {
          verifyDirectory(writeDir.path, writeDir.info);
          if (!sameFile(lockInfo, stat(lock))) fail('unavailable');
        };
        checkLock();
        const before = inspect();
        if (before?.revision === revision) return { path: before.path, revision, unchanged: true };
        if (expectedRevision === undefined ? Boolean(before) : before?.revision !== expectedRevision) fail('conflict');
        parent = directory(parts.slice(0, -1), expectedRevision === undefined);
        const target = join(parent.path, parts.at(-1));
        scratch = join(parent.path, `${stagePrefix}${randomUUID()}.tmp`);
        verifyDirectory(parent.path, parent.info);
        const fd = openSync(scratch, 'wx', 0o600);
        try {
          scratchInfo = fstatSync(fd, { bigint: true });
          verifyDirectory(parent.path, parent.info);
          if (!sameFile(scratchInfo, stat(scratch))) fail('unavailable');
          writeFileSync(fd, content);
          fsyncSync(fd);
        } finally { closeSync(fd); }
        checkLock();
        verifyDirectory(parent.path, parent.info);
        if (!sameFile(scratchInfo, stat(scratch))) fail('unavailable');
        if (expectedRevision === undefined) {
          try { linkSync(scratch, target); } catch (error) { if (error.code === 'EEXIST') fail('conflict'); throw error; }
          published = true;
          unlinkSync(scratch);
        } else {
          if (inspect()?.revision !== expectedRevision) fail('conflict');
          renameSync(scratch, target);
          published = true;
        }
        if (inspect()?.revision !== revision) fail('write-unverified');
        return { path: parts.join('/'), revision, unchanged: false };
      } catch (error) {
        if (published) fail('write-unverified');
        throw error;
      } finally {
        try {
          if (scratchInfo) {
            verifyDirectory(parent.path, parent.info);
            if (sameFile(scratchInfo, stat(scratch))) unlinkSync(scratch);
          }
        } catch (error) {
          if (published) fail('write-unverified');
          throw error;
        } finally {
          try {
            closeSync(lockFd);
            verifyDirectory(writeDir.path, writeDir.info);
            if (!sameFile(lockInfo, stat(lock))) fail('unavailable');
            unlinkSync(lock);
          } catch (error) {
            if (published) fail('write-unverified');
            throw error;
          }
        }
      }
    }

    const memoryPath = [...writeParts, 'memory.md'].join('/');
    function readMemory() {
      let file;
      try { file = readDocument([...writeParts, 'memory.md']); }
      catch (error) {
        if (error?.code !== 'not-found') throw error;
        file = { path: memoryPath, revision: null, text: '' };
      }
      return { file, ...scanMemory(file.text) };
    }

    function writeMemory(request, updating) {
      if (!object(request) || typeof request.id !== 'string' || !portableId.test(request.id) ||
          (updating ? typeof request.expectedRevision !== 'string' || !/^[0-9a-f]{64}$/.test(request.expectedRevision)
            : request.expectedRevision !== undefined)) fail('invalid-request');
      const { id, expectedRevision } = request;
      if (typeof request.text !== 'string' || !request.text.trim() || request.text.includes('\0') ||
          !request.text.isWellFormed()) fail('invalid-markdown');
      const text = normalizedMemory(request.text);
      if (text.split('\n').some((line) => memoryMarker.test(line))) fail('invalid-markdown');
      if (scanMemory(text).fence) fail('invalid-markdown');

      const { file, entries, fence } = readMemory();
      const entry = entries.get(id);
      if (entry?.text === text) return { path: file.path, id, revision: file.revision, unchanged: true };
      let proposed;
      if (updating) {
        if (!entry || file.revision !== expectedRevision) fail('conflict');
        proposed = file.text.slice(0, entry.start) + text.replaceAll('\n', entry.eol) + entry.eol + file.text.slice(entry.end);
      } else {
        if (entry) fail('conflict');
        if (fence) fail('memory-format-conflict');
        const eol = /\r\n|\n|\r/.exec(file.text)?.[0] ?? '\n';
        const prefix = file.revision === null ? '# Memory' : file.text;
        const separator = !prefix ? '' : /[\r\n]$/.test(prefix) ? eol : eol + eol;
        proposed = `${prefix}${separator}<!-- workloom:memory:v1:${id} -->${eol}` +
          `${text.replaceAll('\n', eol)}${eol}${memoryClose}${eol}`;
      }
      const result = write({ path: memoryPath, text: proposed,
        ...(file.revision !== null && { expectedRevision: file.revision }) }, file.revision !== null);
      return { ...result, id };
    }

    const noteParts = (ref) => [...writeParts, ...noteDirectory(ref.scope), `${ref.id}.md`];
    function readNote(ref, expectedRevision) {
      const document = readDocument(noteParts(ref));
      if (expectedRevision !== undefined && expectedRevision !== document.revision) fail('conflict');
      return decodeNote(document, ref);
    }

    function createNote(request) {
      if (!object(request)) fail('invalid-request');
      const { type, producer, links: rawLinks = [], text: rawText, handoff } = request;
      const ref = noteRef({ scope: request.scope, id: request.id });
      if (!noteTypes.has(type) || !noteProducer(producer) ||
          (type === 'handoff' ? rawText !== undefined : handoff !== undefined)) fail('invalid-request');
      const text = noteText(type === 'handoff' ? handoffText(handoff) : rawText);
      const links = noteLinks(rawLinks);
      const retry = () => {
        let note;
        try { note = readNote(ref); } catch (error) {
          if (error.code === 'not-found') return;
          if (error.code === 'invalid-note') fail('conflict');
          throw error;
        }
        const { text: storedText, ...summary } = note;
        if (type !== note.type || producer !== note.producer.name || storedText !== text ||
            JSON.stringify(links) !== JSON.stringify(note.links)) fail('conflict');
        return { ...summary, unchanged: true };
      };
      const existing = retry();
      if (existing) return existing;
      for (const link of links) readNote(link);
      const createdAt = new Date().toISOString();
      const metadata = { workloomNote: 1, ref, type, producer, createdAt, links };
      try {
        const result = write({ path: noteParts(ref).join('/'), text: `---\n${JSON.stringify(metadata)}\n---\n\n${text}` }, false);
        return { ...result, ref, type, producer: { name: producer, provenance: 'caller-reported' }, createdAt, links };
      } catch (error) {
        if (error.code === 'conflict') {
          const settled = retry();
          if (settled) return settled;
        }
        throw error;
      }
    }

    function listNotes(request) {
      if (!object(request)) fail('invalid-request');
      const { scope, currentScope, limit = 25, maxEntries = 2_000 } = request;
      const selected = noteScope(scope === undefined ? currentScope : scope);
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 ||
          !Number.isSafeInteger(maxEntries) || maxEntries < 1 || maxEntries > 10_000) fail('invalid-request');
      const items = [], incomplete = new Set();
      let parent;
      try { parent = directory([...writeParts, ...noteDirectory(selected)]); } catch (error) {
        if (error.code === 'not-found') return { scope: selected, items, complete: true, incomplete: [] };
        throw error;
      }
      let entries = 0, bytes = 0;
      verifyDirectory(parent.path, parent.info);
      const handle = opendirSync(parent.path);
      try {
        for (let entry; (entry = handle.readSync());) {
          if (++entries > maxEntries) { incomplete.add('entry-limit'); break; }
          const id = entry.name.endsWith('.md') ? entry.name.slice(0, -3) : '';
          if (!portableId.test(id)) continue;
          if (bytes + maxFileBytes > maxScanBytes) { incomplete.add('byte-limit'); break; }
          try {
            const ref = noteRef({ scope: selected, id });
            const document = readDocument(noteParts(ref));
            bytes += Buffer.byteLength(document.text);
            const { text: _text, ...summary } = decodeNote(document, ref);
            if (items.length === limit) { incomplete.add('result-limit'); break; }
            items.push(summary);
          } catch (error) {
            if (error.code === 'unavailable') throw error;
            incomplete.add(error.code === 'invalid-note' ? 'invalid-note' : 'unreadable');
          }
        }
      } finally { handle.closeSync(); }
      verifyDirectory(parent.path, parent.info);
      items.sort((a, b) => a.ref.id < b.ref.id ? -1 : a.ref.id > b.ref.id ? 1 : 0);
      return { scope: selected, items, complete: !incomplete.size, incomplete: [...incomplete] };
    }

    const operation = (fn) => (...args) => {
      try { return fn(...args); } catch (error) { throw storageError(error); }
    };
    return Object.freeze({
      status: operation(() => {
        verifyRoot();
        try { directory(writeParts); } catch (error) { if (error?.code !== 'not-found') throw error; }
        return { version: 1, writeDirectory: writeParts.join('/') };
      }),
      read: operation((path) => readDocument(documentPath(path))),
      search: operation(search),
      create: operation((request) => write(request, false)),
      update: operation((request) => write(request, true)),
      memoryRead: operation(() => {
        const { file, entries } = readMemory();
        return { ...file, entries: [...entries.values()].map(({ id, text }) => ({ id, text })) };
      }),
      memoryAdd: operation((request) => writeMemory(request, false)),
      memoryRevise: operation((request) => writeMemory(request, true)),
      noteCreate: operation(createNote),
      noteList: operation(listNotes),
      noteRead: operation((request) => {
        if (!object(request) || (request.expectedRevision !== undefined &&
            (typeof request.expectedRevision !== 'string' || !/^[0-9a-f]{64}$/.test(request.expectedRevision)))) fail('invalid-request');
        return readNote(noteRef(request.ref), request.expectedRevision);
      }),
    });
  } catch (error) {
    throw storageError(error);
  }
}
