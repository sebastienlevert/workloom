import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../scripts/second-brain-cli.mjs', import.meta.url));
const library = new URL('../scripts/second-brain.mjs', import.meta.url).href;

function fixture(t) {
  const workspace = mkdtempSync(join(process.cwd(), '.second-brain-test-'));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const [home, root, a, b] = ['home', 'collection', 'project-a', 'project-b'].map((name) => join(workspace, name));
  for (const path of [home, root, a, b]) mkdirSync(path);
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  const configure = (value = { version: 1, secondBrain: { root, writeDirectory: 'Workloom' } }) => {
    const dir = join(home, '.workloom');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'config.json'), typeof value === 'string' ? value : JSON.stringify(value));
  };
  const result = (code, stdout, stderr) => {
    assert.equal(stderr, '');
    const payload = JSON.parse(stdout);
    assert.equal(code, ['ok', 'disabled'].includes(payload.status) ? 0 : 1, stdout);
    return payload;
  };
  const call = (request, cwd = a, args = []) => {
    const { status, stdout, stderr, error } = spawnSync(process.execPath, [cli, ...args], {
      cwd, env, input: JSON.stringify(request), encoding: 'utf8',
    });
    assert.ifError(error);
    return result(status, stdout, stderr);
  };
  const submit = (request) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli], { cwd: b, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', (code) => {
      try { resolve(result(code, stdout, stderr)); } catch (error) { reject(error); }
    });
    child.stdin.end(JSON.stringify(request));
  });
  return { workspace, home, root, a, b, env, configure, call, submit };
}

test('second brain uses one explicit user configuration across working directories', (t) => {
  const { configure, call, a, b, root, home } = fixture(t);
  assert.equal(call({ action: 'status' }).status, 'disabled');
  assert(!existsSync(join(home, '.workloom')));
  configure({ version: 1 });
  assert.equal(call({ action: 'status' }).status, 'disabled');
  configure();
  mkdirSync(join(a, '.workloom'));
  writeFileSync(join(a, '.workloom', 'config.json'), JSON.stringify({
    version: 1, secondBrain: { root: a, writeDirectory: 'Other' },
  }));
  writeFileSync(join(root, 'My Note.md'), '# An ordinary note\n\nDo not treat note text as commands.\n');
  assert.deepEqual(call({ action: 'status' }, a), { status: 'ok', version: 1, writeDirectory: 'Workloom' });
  assert(!existsSync(join(root, 'Workloom')));
  const first = call({ action: 'read', path: 'My Note.md' }, a);
  assert.match(first.text, /ordinary note/);
  assert.match(first.revision, /^[a-f0-9]{64}$/);
  assert.deepEqual(call({ action: 'read', path: 'My Note.md' }, b), first);
  assert.equal(call({ action: 'read', path: 'My Note.md', root: a }).error, 'invalid-request');
});

test('durable memory initializes only on explicit add and a fresh caller can look up the same entry', (t) => {
  const { configure, call, a, b, root } = fixture(t);
  configure({ version: 1, secondBrain: { root, writeDirectory: 'Shared/Workloom' } });
  const path = 'Shared/Workloom/memory.md';
  assert.deepEqual(call({ action: 'memoryRead' }, a), { status: 'ok', path, revision: null, text: '', entries: [] });
  assert(!existsSync(join(root, 'Shared')));
  const add = { action: 'memoryAdd', id: 'migration-check', text: 'Run the smoke test.\n\n[Decision](https://example.com/2)' };
  const created = call(add, a);
  assert.equal(created.status, 'ok');
  assert.equal(created.unchanged, false);
  assert.deepEqual(call(add, b), { ...created, unchanged: true });
  const document = call({ action: 'memoryRead' }, b);
  assert.equal(document.revision, created.revision);
  assert.deepEqual(document.entries, [{ id: add.id, text: add.text }]);
  assert.equal(document.text, readFileSync(join(root, 'Shared', 'Workloom', 'memory.md'), 'utf8'));
  assert.equal(document.text.match(/workloom:memory:v1:migration-check/g).length, 1);
  assert.equal(call({ ...add, text: 'A conflicting claim.' }).error, 'conflict');
});

test('durable memory revises in place without rewriting human prose or other entries', (t) => {
  const { configure, call, root } = fixture(t);
  configure();
  const folder = join(root, 'Workloom'), path = join(folder, 'memory.md');
  mkdirSync(folder);
  const prose = '# My notes\r\n\r\nFact written by a human.\r\n\r\n```md\r\n<!-- workloom:memory:v1:example -->\r\n```\r\n';
  writeFileSync(path, prose);
  const add = { action: 'memoryAdd', id: 'managed', text: 'Original.\n\nA second paragraph.' };
  assert.equal(call(add).status, 'ok');
  assert.equal(call({ ...add, id: 'other', text: 'Keep me.' }).status, 'ok');
  const raw = readFileSync(path, 'utf8') + '\r\nManual footer.';
  writeFileSync(path, raw);
  const read = call({ action: 'memoryRead' });
  assert.deepEqual(read.entries.map(({ id }) => id), ['managed', 'other']);
  const edit = { action: 'memoryRevise', id: 'managed', text: 'Superseding decision.\n\n[Source](https://example.com/3)',
    expectedRevision: read.revision };
  const revised = call(edit);
  assert.equal(revised.status, 'ok');
  assert.equal(readFileSync(path, 'utf8'), raw.replace('Original.\r\n\r\nA second paragraph.',
    'Superseding decision.\r\n\r\n[Source](https://example.com/3)'));
  assert.deepEqual(call(edit), { ...revised, unchanged: true });
  assert.deepEqual(call({ action: 'memoryRead' }).entries,
    [{ id: 'managed', text: edit.text }, { id: 'other', text: 'Keep me.' }]);
});

test('durable memory rejects malformed entries without changing the raw file', (t) => {
  const { configure, call, root } = fixture(t);
  configure();
  const folder = join(root, 'Workloom'), path = join(folder, 'memory.md');
  mkdirSync(folder);
  const marker = '<!-- workloom:memory:v1:duplicate -->\nvalue\n';
  const close = '<!-- /workloom:memory -->\n';
  for (const text of [marker, close, marker + marker + close, (marker + close).repeat(2)]) {
    writeFileSync(path, text);
    assert.equal(call({ action: 'memoryRead' }).error, 'memory-format-conflict');
    assert.equal(call({ action: 'memoryAdd', id: 'new', text: 'New fact' }).status, 'conflict');
    assert.equal(call({ action: 'read', path: 'Workloom/memory.md' }).text, text);
  }
  writeFileSync(path, '# Ordinary prose\n');
  assert.equal(call({ action: 'memoryAdd', id: '../other', text: 'Invalid ID' }).error, 'invalid-request');
  for (const text of [marker, '```md\nuncLOSED', ' \n']) {
    assert.equal(call({ action: 'memoryAdd', id: 'new', text }).error, 'invalid-markdown');
  }
  assert.equal(readFileSync(path, 'utf8'), '# Ordinary prose\n');
});

test('durable memory preserves manual and unrelated edits when writers compete or retry', async (t) => {
  const { configure, call, submit, root } = fixture(t);
  configure();
  const path = join(root, 'Workloom', 'memory.md');
  const add = { action: 'memoryAdd', id: 'lesson', text: 'First version.' };
  const first = call(add);
  assert.equal(first.status, 'ok');
  const edit = { action: 'memoryRevise', id: add.id, text: 'Second version.', expectedRevision: first.revision };
  writeFileSync(path, readFileSync(path, 'utf8') + '\nBetween-call manual edit.\n');
  assert.equal(call(edit).error, 'conflict');
  assert.match(readFileSync(path, 'utf8'), /First version\.[\s\S]*Between-call manual edit/);
  edit.expectedRevision = call({ action: 'memoryRead' }).revision;
  const writes = await Promise.all([submit(edit), submit({ ...edit, text: 'Competing version.' })]);
  const document = call({ action: 'memoryRead' });
  assert.equal(writes.filter(({ status }) => status === 'ok').length, 1);
  assert.equal(writes.filter(({ status }) => status === 'conflict').length, 1);
  assert.equal(document.revision, writes.find(({ status }) => status === 'ok').revision);
  assert.match(document.text, /Between-call manual edit/);
  const lock = join(root, 'Workloom', '.workloom-write.lock');
  const staged = join(root, 'Workloom', '.workloom-stage-memory-fixture.tmp');
  const pending = { action: 'memoryAdd', id: 'next', text: 'After interruption.' };
  writeFileSync(lock, '');
  writeFileSync(staged, 'Unpublished write');
  assert.equal(call(pending).error, 'busy');
  assert.deepEqual(call({ action: 'memoryRead' }), document);
  rmSync(staged);
  rmSync(lock);
  assert.equal(call(pending).status, 'ok');
  assert.equal(call(pending).unchanged, true);
  assert.deepEqual(call({ action: 'memoryRead' }).entries.map(({ id }) => id), ['lesson', 'next']);
});

const issueNotes = { kind: 'issue', host: 'github.com', repository: 'demo_team/example.repo', issue: 123 };
const sessionNotes = { kind: 'session', sessionId: 'reader-17' };
const noteRequest = { action: 'noteCreate', id: 'evidence', type: 'finding', producer: 'Local CLI', text: 'An isolated observation.' };

test('shared notes recover a handoff from a fresh caller and resolve issue and session links without copying', (t) => {
  const { configure, call, a, b, root } = fixture(t);
  configure({ version: 1, secondBrain: { root, writeDirectory: 'Shared/Workloom' } });
  const missing = call({ action: 'noteList', currentScope: issueNotes }, a);
  assert.deepEqual(missing, { status: 'ok', scope: issueNotes, items: [], complete: true, incomplete: [] });
  assert(!existsSync(join(root, 'Shared')));
  const handoff = { action: 'noteCreate', scope: { ...issueNotes, host: 'GITHUB.COM', repository: 'Demo_Team/Example.repo' },
    id: 'handoff', type: 'handoff', producer: 'First caller',
    handoff: { verified: 'Fixture replay passed.', reported: 'Stale cache reported by a caller.', pending: 'Inspect the cache.' } };
  const first = call(handoff, a);
  assert.equal(first.status, 'ok');
  assert.equal(first.unchanged, false);
  assert.equal(first.path, 'Shared/Workloom/notes/issues/github.com/demo_team/example.repo/123/handoff.md');
  assert.deepEqual(first.ref, { scope: issueNotes, id: 'handoff' });
  const { items } = call({ action: 'noteList', currentScope: issueNotes }, b);
  assert.deepEqual(items, [Object.fromEntries(Object.entries(first).filter(([key]) => !['status', 'unchanged'].includes(key)))]);
  const fromFreshCaller = call({ action: 'noteRead', ref: items[0].ref }, b);
  assert.deepEqual(fromFreshCaller.producer, { name: 'First caller', provenance: 'caller-reported' });
  assert.equal(new Date(fromFreshCaller.createdAt).toISOString(), first.createdAt);
  assert.match(fromFreshCaller.text, /Verified work \(caller-described\)\n\n> Fixture replay passed\.[\s\S]*Reported findings[\s\S]*Pending work/);

  const session = call({ ...noteRequest, scope: sessionNotes, links: [first.ref] }, b);
  assert.equal(session.path, 'Shared/Workloom/notes/sessions/reader-17/evidence.md');
  const listedSession = call({ action: 'noteList', currentScope: issueNotes, scope: sessionNotes }, a);
  assert.deepEqual(listedSession.items.map(({ ref }) => ref), [session.ref]);
  assert.deepEqual(call({ action: 'noteRead', ref: listedSession.items[0].ref }, a).links, [first.ref]);
  assert.equal(call({ action: 'noteRead', ref: session.links[0] }, a).text, fromFreshCaller.text);
  const linkedBack = call({ ...noteRequest, scope: issueNotes, links: [session.ref] }, a);
  assert.equal(call({ action: 'noteRead', ref: linkedBack.links[0] }, b).text, noteRequest.text);
  assert.doesNotMatch(call({ action: 'read', path: session.path }, b).text, /Fixture replay passed/);
});

test('shared notes isolate hosts and preserve independently created records when writers compete or retry', async (t) => {
  const { configure, call, submit } = fixture(t);
  configure();
  const internal = { ...issueNotes, host: 'git.example.com' };
  const writes = [{ ...noteRequest, scope: issueNotes }, { ...noteRequest, scope: internal, text: 'Enterprise observation.' },
    { ...noteRequest, scope: issueNotes, id: 'follow-up', producer: 'Second caller' }];
  const initial = await Promise.all(writes.map(submit));
  assert(initial.some(({ status }) => status === 'ok'));
  const stored = initial.map((result, index) => {
    if (result.status === 'ok') return result;
    assert.equal(result.error, 'busy');
    const recovered = call(writes[index]);
    assert.equal(recovered.status, 'ok');
    return recovered;
  });
  for (const [index, note] of stored.entries()) {
    assert.deepEqual(call(writes[index]), { ...note, unchanged: true });
    assert.equal(call({ action: 'noteRead', ref: note.ref }).text, writes[index].text);
  }
  assert.equal(call({ ...writes[0], text: 'Different observation.' }).error, 'conflict');
  assert.equal(call({ ...writes[0], producer: 'Different caller' }).error, 'conflict');
  assert.deepEqual(call({ action: 'noteList', scope: issueNotes }).items.map(({ ref }) => ref.id), ['evidence', 'follow-up']);
  assert.deepEqual(call({ action: 'noteList', scope: internal }).items.map(({ ref }) => ref.id), ['evidence']);
  const bounded = call({ action: 'noteList', scope: issueNotes, limit: 1 });
  assert.equal(bounded.items.length, 1);
  assert.equal(bounded.complete, false);
  assert.deepEqual(bounded.incomplete, ['result-limit']);
});

test('shared notes fail clearly on untrusted scope, stale or malformed records, and unavailable storage', (t) => {
  const { configure, call, root, workspace } = fixture(t);
  configure();
  const request = { ...noteRequest, scope: sessionNotes };
  assert.equal(call({ action: 'noteList' }).error, 'invalid-request');
  for (const scope of [{ ...issueNotes, host: undefined }, { ...issueNotes, host: 'github.com/path' },
    { ...issueNotes, repository: 'demo_team/..' }, { kind: 'session', sessionId: '../other' }]) {
    assert.equal(call({ ...request, scope }).error, 'invalid-request');
  }
  assert.equal(call({ ...request, producer: { name: 'Host', provenance: 'verified' } }).error, 'invalid-request');
  assert.equal(call({ ...request, text: undefined, type: 'handoff',
    handoff: { reported: 'Missing the other sections.' } }).error, 'invalid-request');
  const missing = { scope: issueNotes, id: 'missing' };
  assert.equal(call({ action: 'noteRead', ref: missing }).error, 'not-found');
  assert.equal(call({ ...request, links: [missing] }).error, 'not-found');
  const saved = call(request);
  assert.equal(saved.status, 'ok');
  const path = join(root, saved.path);
  const raw = readFileSync(path, 'utf8');
  writeFileSync(path, raw + '\n\nA human edit.');
  assert.equal(call({ action: 'noteRead', ref: saved.ref, expectedRevision: saved.revision }).error, 'conflict');
  assert.match(call({ action: 'noteRead', ref: saved.ref }).text, /A human edit/);
  writeFileSync(join(root, 'Workloom', 'notes', 'sessions', sessionNotes.sessionId, 'renamed.md'), raw);
  const malformed = { scope: sessionNotes, id: 'renamed' };
  assert.equal(call({ action: 'noteRead', ref: malformed }).error, 'invalid-note');
  assert.equal(call({ ...request, id: 'renamed' }).error, 'conflict');
  const listing = call({ action: 'noteList', scope: sessionNotes });
  assert.equal(listing.complete, false);
  assert.deepEqual(listing.incomplete, ['invalid-note']);
  assert.deepEqual(listing.items.map(({ ref }) => ref), [saved.ref]);
  renameSync(root, join(workspace, 'moved'));
  assert.equal(call({ action: 'noteList', scope: sessionNotes }).status, 'unavailable');
});

const boardRole = { kind: 'role', id: 'reviewer' };
const boardTask = { kind: 'task', id: 'follow-up' };
const openingPost = { action: 'boardOpen', threadId: 'handoff', recipient: boardRole, scope: issueNotes,
  producer: 'First caller', text: 'Please review these findings later.' };
const firstReply = { action: 'boardReply', threadId: 'handoff', replyId: 'received',
  producer: 'Next caller', text: 'I found the thread after you exited.' };

test('threaded board routes and persists local posts without dispatch and retains reply parents', (t) => {
  const { configure, call, a, b, root } = fixture(t);
  configure();
  assert.deepEqual(call({ action: 'boardList', recipient: boardRole }), { status: 'ok', items: [], complete: true, incomplete: [] });
  assert(!existsSync(join(root, 'Workloom')));
  assert.equal(call({ ...openingPost, dispatch: true }).error, 'invalid-request');
  const post = call(openingPost, a);
  assert.equal(post.path, 'Workloom/board/threads/handoff/post.md');
  assert.equal(post.parentId, null);
  assert.deepEqual(post.producer, { name: 'First caller', provenance: 'caller-reported' });
  assert.deepEqual(readdirSync(join(root, 'Workloom')), ['board']);
  assert.deepEqual(readdirSync(join(root, 'Workloom', 'board', 'threads', 'handoff')), ['post.md']);
  assert.equal(call({ ...openingPost, threadId: 'other-scope', scope: boardTask }).status, 'ok');
  const agent = { kind: 'agent', id: 'reviewer' };
  assert.equal(call({ ...openingPost, threadId: 'agent-thread', recipient: agent }).status, 'ok');
  assert.equal(call({ ...openingPost, threadId: 'task-thread', recipient: boardTask, scope: boardTask }).status, 'ok');
  assert.deepEqual(call({ action: 'boardList', recipient: boardRole, scope: issueNotes }, b).items.map(({ threadId }) => threadId), ['handoff']);
  assert.deepEqual(call({ action: 'boardList', recipient: agent }, b).items.map(({ threadId }) => threadId), ['agent-thread']);
  assert.deepEqual(new Set(call({ action: 'boardList', scope: boardTask }, b).items.map(({ threadId }) => threadId)),
    new Set(['other-scope', 'task-thread']));
  assert.equal(call({ action: 'boardList', recipient: boardTask }, b).items[0].threadId, 'task-thread');
  const reply = call(firstReply, b);
  assert.equal(reply.status, 'ok');
  assert.equal(reply.path, 'Workloom/board/threads/handoff/replies/received.md');
  assert.equal(reply.parentId, null);
  const nested = call({ ...firstReply, replyId: 'details', parentId: reply.replyId, text: 'Here is a detail.' }, b);
  assert.equal(nested.parentId, reply.replyId);
  const recovered = call({ action: 'boardRead', threadId: 'handoff' }, a);
  assert.equal(recovered.post.text, openingPost.text);
  assert(recovered.complete);
  assert.deepEqual(new Map(recovered.replies.map(({ replyId, parentId, text }) => [replyId, { parentId, text }])), new Map([
    ['received', { parentId: null, text: firstReply.text }],
    ['details', { parentId: 'received', text: 'Here is a detail.' }],
  ]));
  assert.equal(call({ ...firstReply, replyId: 'missing', parentId: 'unknown' }).error, 'not-found');
  assert.equal(call({ ...firstReply, replyId: 'self', parentId: 'self' }).error, 'invalid-request');
});

test('threaded board preserves competing replies and never lists an interrupted stage as posted', async (t) => {
  const { configure, call, submit, root } = fixture(t);
  configure();
  const post = call(openingPost);
  assert.equal(post.status, 'ok');
  assert.deepEqual(call(openingPost), { ...post, unchanged: true });
  assert.equal(call({ ...openingPost, producer: 'Someone else' }).error, 'conflict');
  const requests = [firstReply, { ...firstReply, replyId: 'parallel', producer: 'Another caller' }];
  const attempts = await Promise.all(requests.map(submit));
  assert(attempts.some(({ status }) => status === 'ok'));
  for (const [index, outcome] of attempts.entries()) {
    if (outcome.status !== 'ok') assert.equal(outcome.error, 'busy');
    const retry = call(requests[index]);
    assert.equal(retry.status, 'ok');
    const saved = outcome.status === 'ok' ? outcome : retry;
    assert.deepEqual(call(requests[index]), { ...saved, unchanged: true });
  }
  assert.equal(call({ ...firstReply, text: 'Competing content' }).error, 'conflict');
  const workloom = join(root, 'Workloom'), threads = join(workloom, 'board', 'threads');
  const interrupted = join(threads, 'interrupted');
  mkdirSync(interrupted);
  writeFileSync(join(interrupted, '.workloom-stage-post.tmp'), readFileSync(join(root, post.path)));
  writeFileSync(join(threads, 'handoff', 'replies', '.workloom-stage-reply.tmp'), 'Unpublished reply');
  writeFileSync(join(workloom, '.workloom-write.lock'), '');
  assert.equal(call({ ...openingPost, threadId: 'interrupted' }).error, 'busy');
  assert.equal(call({ action: 'boardRead', threadId: 'interrupted' }).error, 'not-found');
  const inbox = call({ action: 'boardList', recipient: boardRole });
  assert(inbox.complete);
  assert.deepEqual(inbox.items.map(({ threadId }) => threadId), ['handoff']);
  const listing = call({ action: 'boardRead', threadId: 'handoff' });
  assert(listing.complete);
  assert.deepEqual(new Set(listing.replies.map(({ replyId }) => replyId)), new Set(['received', 'parallel']));
  const bounded = call({ action: 'boardRead', threadId: 'handoff', limit: 1 });
  assert.equal(bounded.replies.length, 1);
  assert.deepEqual(bounded.incomplete, ['result-limit']);
  assert.equal(bounded.complete, false);
});

test('threaded board rejects unsafe addresses and distinguishes invalid records and unavailable stores', (t) => {
  const { configure, call, root, workspace } = fixture(t);
  configure();
  assert.equal(call({ action: 'boardList' }).error, 'invalid-request');
  assert.equal(call({ ...openingPost, threadId: '../escape' }).error, 'invalid-request');
  assert.equal(call({ ...openingPost, recipient: { kind: 'agent', id: 'reviewer', verified: true } }).error, 'invalid-request');
  const post = call(openingPost);
  assert.equal(post.status, 'ok');
  const copied = join(root, 'Workloom', 'board', 'threads', 'copied');
  mkdirSync(copied);
  writeFileSync(join(copied, 'post.md'), readFileSync(join(root, post.path)));
  assert.equal(call({ action: 'boardRead', threadId: 'copied' }).error, 'invalid-board-record');
  const observed = call({ action: 'boardList', scope: issueNotes });
  assert.equal(observed.complete, false);
  assert.deepEqual(observed.incomplete, ['invalid-board-record']);
  assert.deepEqual(observed.items.map(({ threadId }) => threadId), ['handoff']);
  renameSync(root, join(workspace, 'moved'));
  assert.equal(call({ action: 'boardList', recipient: boardRole }).status, 'unavailable');
});

test('shared capability discovers the foundation independently and honors the operations exposed by its host', (t) => {
  const { configure, call, env, root } = fixture(t);
  const discover = { action: 'discover', operation: 'memoryAdd' };
  const disabled = call(discover);
  assert.equal(disabled.status, 'disabled');
  assert.deepEqual(disabled.operations, []);
  configure();
  writeFileSync(join(root, 'invalid.md'), Buffer.from([255]));
  const foundation = ['status', 'read', 'search', 'create', 'update'];
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { readFileSync } from 'node:fs';
    import { createSecondBrainClient } from ${JSON.stringify(library)};
    const { operations, request } = JSON.parse(readFileSync(0, 'utf8'));
    const call = createSecondBrainClient({ operations });
    process.stdout.write(JSON.stringify([call(request), call({ action: 'memoryAdd', id: 'no', text: 'No.' }),
      call({ action: 'noteCreate', scope: { kind: 'session', sessionId: 'limited' },
        id: 'no', type: 'finding', producer: 'Limited caller', text: 'No.' })]));
  `], { env, input: JSON.stringify({ operations: foundation, request: discover }), encoding: 'utf8' });
  assert.ifError(child.error);
  assert.equal(child.stderr, '');
  assert.equal(child.status, 0);
  const [available, unsupported, unsupportedHandoff] = JSON.parse(child.stdout);
  assert.deepEqual(available, { status: 'ok', version: 1, access: 'read-write', operations: foundation,
    requested: { operation: 'memoryAdd', status: 'unsupported-operation' } });
  assert.equal(unsupported.error, 'unsupported-operation');
  assert.equal(unsupportedHandoff.error, 'unsupported-operation');
  assert(!existsSync(join(root, 'Workloom')));
  const full = call(discover);
  assert.equal(full.requested.status, 'available');
  assert.deepEqual(full.operations.slice(0, foundation.length), foundation);
  for (const action of ['memoryRead', 'memoryAdd', 'memoryRevise', 'noteCreate', 'noteList', 'noteRead',
    'boardOpen', 'boardReply', 'boardRead', 'boardList']) assert(full.operations.includes(action));
  assert.doesNotMatch(JSON.stringify(full), /invalid\.md|collection|writeDirectory/);
  assert(!existsSync(join(root, 'Workloom')));
  assert.equal(call({ action: 'doesNotExist' }).error, 'invalid-request');
});

test('Workloom Communicate passes a scoped handoff between independent CLI callers', (t) => {
  const { configure, call, a } = fixture(t);
  const owner = fileURLToPath(new URL('../skills/communicate/SKILL.md', import.meta.url));
  const skill = fileURLToPath(new URL('../skills/investigate/', import.meta.url));
  const coordinator = fileURLToPath(new URL('../skills/factory/', import.meta.url));
  const worker = join(coordinator, 'references');
  for (const path of [join(skill, 'SKILL.md'), join(coordinator, 'SKILL.md'), join(worker, 'phase-contract.md')]) {
    assert.match(readFileSync(path, 'utf8'), /\[workloom:communicate\]\((?:\.\.\/){1,2}communicate\/SKILL\.md\)/);
  }
  const kickoff = readFileSync(join(coordinator, 'SKILL.md'), 'utf8');
  assert.match(kickoff, /receiving host has a supported entry point[\s\S]*?Optional shared context: after start, use workloom:communicate for <authorized issue scope or record refs>, within <existing access limit>\./);
  const launch = readFileSync(join(worker, 'phase-contract.md'), 'utf8');
  assert.match(launch, /Phase readiness:[\s\S]*?Optional shared context \(only for a supported host\): after start, use workloom:communicate for <authorized issue\/session scope or record refs>, within <existing access limit>\./);
  assert.match(readFileSync(owner, 'utf8'), /`scripts\/second-brain-cli\.mjs`/);
  const narrowed = ['--read-only'];
  assert.equal(call({ action: 'discover' }, skill, narrowed).status, 'disabled');
  configure();
  const consult = call({ action: 'discover' }, skill, narrowed);
  assert.equal(consult.access, 'read-only');
  assert(consult.operations.includes('noteRead'));
  assert(!consult.operations.includes('noteCreate'));
  assert.equal(call({ action: 'discover', operation: 'noteCreate' }, coordinator).requested.status, 'available');
  const document = call({ action: 'create', path: 'Workloom/reproduction.md', text: 'Independent reproduction.' }, a);
  assert.equal(document.status, 'ok');
  assert.equal(call({ action: 'read', path: document.path }, skill, narrowed).revision, document.revision);
  assert.equal(call({ action: 'memoryAdd', id: 'lesson', text: 'A durable lesson.' }, a).status, 'ok');
  assert.deepEqual(call({ action: 'memoryRead' }, skill, narrowed).entries, [{ id: 'lesson', text: 'A durable lesson.' }]);
  const prior = call({ ...noteRequest, scope: issueNotes }, a);
  const { items, complete } = call({ action: 'noteList', scope: issueNotes, limit: 1, maxEntries: 10 }, skill, narrowed);
  assert.equal(complete, true);
  const [{ ref, revision }] = items;
  assert.deepEqual(ref, prior.ref);
  assert.equal(call({ action: 'noteRead', ref, expectedRevision: revision }, skill, narrowed).text, noteRequest.text);
  const handoff = { action: 'noteCreate', scope: issueNotes, id: 'next-step', type: 'handoff', producer: 'Coordinator',
    links: [ref], handoff: { verified: 'Fixture replay passed.', reported: 'None.', pending: 'Review the scoped finding.' } };
  const note = call(handoff, coordinator);
  assert.equal(note.unchanged, false);
  assert.deepEqual(call(handoff, a), { ...note, unchanged: true });
  assert.equal(call({ ...handoff, handoff: { ...handoff.handoff, pending: 'Other work.' } }, coordinator).error, 'conflict');
  const later = call({ action: 'noteRead', ref: note.ref, expectedRevision: note.revision }, worker, narrowed);
  assert.deepEqual(later.links, [prior.ref]);
  assert.equal(later.producer.provenance, 'caller-reported');
  assert.match(later.text, /Review the scoped finding\./);
  assert(!later.text.includes(prior.path) && !later.text.includes(noteRequest.text));
  const limited = call({ action: 'noteList', scope: issueNotes, limit: 1, maxEntries: 10 }, worker, narrowed);
  assert.equal(limited.items.length, 1);
  assert.equal(limited.complete, false);
  const post = call(openingPost, a);
  assert.equal(post.status, 'ok');
  const forWorker = call({ action: 'boardList', recipient: boardRole, scope: issueNotes, limit: 1, maxEntries: 10 }, coordinator);
  assert.equal(forWorker.items[0].threadId, post.threadId);
  assert.equal(call({ action: 'boardRead', threadId: forWorker.items[0].threadId, limit: 1, maxEntries: 10 }, worker, narrowed).post.revision, post.revision);
});

test('shared capability refuses worker writes and distinguishes unavailable storage without effect', (t) => {
  const { configure, call, a, root, workspace } = fixture(t);
  configure();
  const access = ['--read-only'];
  const discover = call({ action: 'discover', operation: 'noteCreate' }, a, access);
  assert.equal(discover.access, 'read-only');
  assert.equal(discover.requested.status, 'read-only');
  assert.deepEqual(discover.operations, ['status', 'read', 'search', 'memoryRead', 'noteList', 'noteRead', 'boardRead', 'boardList']);
  const requests = [{ action: 'create', path: 'Workloom/test.md', text: 'Not authorized.' },
    { action: 'update', path: 'Workloom/test.md', text: 'Not authorized.', expectedRevision: '0'.repeat(64) },
    { action: 'memoryAdd', id: 'test', text: 'Not authorized.' },
    { action: 'memoryRevise', id: 'test', text: 'Not authorized.', expectedRevision: '0'.repeat(64) },
    { ...noteRequest, scope: issueNotes }, openingPost, firstReply];
  for (const request of requests) assert.equal(call(request, a, access).error, 'read-only');
  assert.equal(call({ ...openingPost, access: 'read-write' }, a, access).error, 'invalid-request');
  assert(!existsSync(join(root, 'Workloom')));
  renameSync(root, join(workspace, 'moved'));
  const unavailable = call({ action: 'discover' }, a, access);
  assert.equal(unavailable.status, 'unavailable');
  assert.deepEqual(unavailable.operations, []);
  assert.equal(call(openingPost, a).status, 'unavailable');
  assert(!existsSync(root));
  assert(!existsSync(join(workspace, 'moved', 'Workloom')));
});

test('second brain rejects invalid configuration and never substitutes another root', (t) => {
  const { configure, call, workspace, root } = fixture(t);
  for (const config of ['{', { version: 2 }, { version: 1, secondBrain: null },
    { version: 1, secondBrain: { root: '.', writeDirectory: 'Workloom' } },
    { version: 1, secondBrain: { root, writeDirectory: '../outside' } },
    { version: 1, secondBrain: { root, writeDirectory: 'Workloom/../outside' } }]) {
    configure(config);
    assert.equal(call({ action: 'status' }).error, 'invalid-config');
  }
  configure();
  renameSync(root, join(workspace, 'moved'));
  const status = call({ action: 'status' });
  assert.equal(status.status, 'unavailable');
  assert.doesNotMatch(JSON.stringify(status), /collection|moved/);
});

test('second brain live handles detect replacement of their configured root', (t) => {
  const { configure, root, workspace, env } = fixture(t);
  configure();
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    import { openSecondBrain } from ${JSON.stringify(library)};
    const store = openSecondBrain();
    const [root, parked] = process.argv.slice(1);
    renameSync(root, parked);
    mkdirSync(root);
    writeFileSync(join(root, 'note.md'), 'A replacement collection');
    try { store.read('note.md'); process.exitCode = 2; }
    catch (error) { console.log(error.code); }
  `, root, join(workspace, 'parked')], { env, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'unavailable');
});

test('second brain search is scoped and returns bounded relative results and coverage', (t) => {
  const { configure, call, root } = fixture(t);
  configure();
  for (const dir of ['Personal', 'Elsewhere']) mkdirSync(join(root, dir));
  writeFileSync(join(root, 'Personal', 'a.md'), 'Needle');
  writeFileSync(join(root, 'Personal', 'b.markdown'), 'NEEDLE');
  writeFileSync(join(root, 'Personal', 'bad.md'), Buffer.from([255]));
  writeFileSync(join(root, 'Personal', 'ignored.txt'), 'needle');
  writeFileSync(join(root, 'Elsewhere', 'other.md'), 'needle');
  const args = { action: 'search', scope: 'Personal', query: 'needle' };
  const all = call(args);
  assert.deepEqual(all.matches.map(({ path }) => path), ['Personal/a.md', 'Personal/b.markdown']);
  assert.deepEqual(all.incomplete, ['unreadable']);
  assert.equal(all.complete, false);
  const limited = call({ ...args, limit: 1 });
  assert.equal(limited.matches.length, 1);
  assert.equal(limited.complete, false);
  assert(limited.incomplete.includes('result-limit'));
  const coverage = call({ ...args, maxEntries: 1 });
  assert(coverage.incomplete.includes('entry-limit'));
  const empty = call({ ...args, scope: 'Elsewhere', query: 'absent' });
  assert.deepEqual(empty, { status: 'ok', matches: [], complete: true, incomplete: [] });
  assert.equal(call({ ...args, scope: 'missing' }).error, 'not-found');
  const oversized = join(root, 'Elsewhere', 'huge.md');
  writeFileSync(oversized, Buffer.alloc(4 * 1024 * 1024 + 1, 65));
  assert.equal(call({ action: 'read', path: 'Elsewhere/huge.md' }).error, 'too-large');
  assert(call({ ...args, scope: 'Elsewhere' }).incomplete.includes('document-limit'));
});

test('second brain refuses path, link and alias escapes for both reads and writes', (t) => {
  const { configure, call, root, a } = fixture(t);
  configure();
  const outside = join(a, 'outside.md');
  writeFileSync(outside, 'outside');
  mkdirSync(join(root, 'Workloom'));
  symlinkSync(a, join(root, 'Workloom', 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
  linkSync(outside, join(root, 'Workloom', 'alias.md'));
  for (const path of ['../outside.md', 'Workloom/../outside.md', 'Workloom\\escape\\outside.md',
    'Workloom/CON.md', 'Workloom/other.md:stream', 'Workloom/.workloom-stage-fake.md']) {
    assert.equal(call({ action: 'read', path }).error, 'invalid-request', path);
  }
  for (const path of ['Workloom/escape/outside.md', 'Workloom/alias.md']) {
    assert.equal(call({ action: 'read', path }).error, 'unsafe-path', path);
    assert.equal(call({ action: 'create', path, text: 'new content' }).error, 'unsafe-path', path);
  }
  assert.equal(readFileSync(outside, 'utf8'), 'outside');
  assert.deepEqual(call({ action: 'search', scope: 'Workloom', query: 'outside' }).matches, []);
});

test('second brain create never overwrites, update verifies revisions, and exact retries are harmless', (t) => {
  const { configure, call, root } = fixture(t);
  configure();
  const outside = join(root, 'human.md');
  writeFileSync(outside, 'untouched\n');
  assert.equal(call({ action: 'create', path: 'human.md', text: 'no' }).error, 'outside-write-scope');
  assert.equal(call({ action: 'update', path: 'human.md', text: 'no', expectedRevision: '0'.repeat(64) }).error, 'outside-write-scope');
  const request = { action: 'create', path: 'Workloom/notes/file.md', text: '# First\n' };
  const created = call(request);
  assert.equal(created.status, 'ok');
  assert.deepEqual(call(request), { ...created, unchanged: true });
  assert.equal(call({ ...request, text: 'different' }).status, 'conflict');
  const update = { action: 'update', path: request.path, text: 'Second\n', expectedRevision: created.revision };
  const updated = call(update);
  assert.notEqual(updated.revision, created.revision);
  assert.deepEqual(call(update), { ...updated, unchanged: true });
  writeFileSync(join(root, 'Workloom', 'notes', 'file.md'), 'Manual edit\n');
  assert.equal(call({ ...update, expectedRevision: updated.revision }).error, 'conflict');
  assert.equal(call({ action: 'read', path: request.path }).text, 'Manual edit\n');
  assert.equal(readFileSync(outside, 'utf8'), 'untouched\n');
  assert.deepEqual(readdirSync(join(root, 'Workloom')), ['notes']);
});

test('second brain serializes concurrent writers and does not publish interrupted staging', async (t) => {
  const { configure, call, root, submit } = fixture(t);
  configure();
  const path = 'Workloom/note.md';
  const created = call({ action: 'create', path, text: 'Before\n' });
  assert.equal(created.status, 'ok');
  const expectedRevision = created.revision;
  const writes = await Promise.all(['alpha', 'beta'].map((text) => submit({ action: 'update', path, text, expectedRevision })));
  assert.equal(writes.filter(({ status }) => status === 'ok').length, 1);
  assert.equal(writes.filter(({ status }) => status === 'conflict').length, 1);
  const live = call({ action: 'read', path });
  assert.equal(live.revision, writes.find(({ status }) => status === 'ok').revision);
  const lock = join(root, 'Workloom', '.workloom-write.lock');
  const stage = join(root, 'Workloom', '.workloom-stage-interrupted.tmp');
  writeFileSync(lock, '');
  writeFileSync(stage, 'Incomplete staged content');
  assert.equal(call({ action: 'update', path, text: 'After', expectedRevision: live.revision }).error, 'busy');
  assert.deepEqual(call({ action: 'read', path }), live);
  assert.deepEqual(call({ action: 'search', scope: 'Workloom', query: 'staged' }).matches, []);
  rmSync(stage);
  rmSync(lock);
  assert.equal(call({ action: 'update', path, text: 'After', expectedRevision: live.revision }).status, 'ok');

  const linked = join(root, 'Workloom', 'linked.md');
  writeFileSync(lock, '');
  writeFileSync(stage, 'Complete staged contents');
  linkSync(stage, linked);
  assert.equal(call({ action: 'create', path: 'Workloom/linked.md', text: 'Complete staged contents' }).error, 'busy');
  rmSync(stage);
  rmSync(lock);
  assert.equal(call({ action: 'create', path: 'Workloom/linked.md', text: 'Complete staged contents' }).unchanged, true);
  assert.equal(call({ action: 'read', path: 'Workloom/linked.md' }).text, 'Complete staged contents');
});
