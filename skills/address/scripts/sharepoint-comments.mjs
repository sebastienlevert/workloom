import { spawnSync } from 'node:child_process';
import { accessSync, closeSync, constants, fstatSync, ftruncateSync, openSync, readFileSync,
  realpathSync, statSync, writeSync } from 'node:fs';
import { basename, isAbsolute, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Script } from 'node:vm';
import { isDeepStrictEqual } from 'node:util';

function requireProof(condition, reason) {
  if (!condition) throw new Error(reason);
}

const exactString = (value) => typeof value === 'string' && value.length > 0 && value.trim() === value;
const itemId = (id) => Number.isSafeInteger(id) && id > 0 ? String(id) : id;

function https(value) {
  requireProof(exactString(value) && /^https:\/\//i.test(value) && !/[\\\x00-\x20\x7f]/.test(value),
    'Expected an exact HTTPS URL');
  let url;
  try { url = new URL(value); } catch { throw new Error('Expected an exact HTTPS URL'); }
  requireProof(!url.username && !url.password && !url.port, 'Unverified HTTPS URL authority');
  return url;
}

const sharepointHost = (host) => /\.(sharepoint\.com|sharepoint\.us|sharepoint\.de|sharepoint\.cn)$/.test(host);
const oneDriveCloudHost = (host) => host === 'onedrive.cloud.microsoft';

export function target({ request }) {
  requireProof(request?.addressComments === true, 'An explicit request to address file comments is required');
  requireProof(!request.otherSelectors?.length && !request.options?.length,
    'Mixed selectors, GitHub options and watch are not supported for SharePoint');
  requireProof(!(request.commentId !== undefined && request.commentPermalink !== undefined), 'Choose one comment selector');
  if (request.commentId !== undefined) requireProof(exactString(request.commentId), 'Expected an exact comment ID');
  if (request.commentPermalink !== undefined) https(request.commentPermalink);
  const { sharingUrl } = request;
  const url = https(sharingUrl);
  requireProof(sharepointHost(url.hostname) || oneDriveCloudHost(url.hostname) ||
    ['1drv.ms', 'onedrive.live.com'].includes(url.hostname),
    'Expected a SharePoint or OneDrive sharing URL');
  const token = `u!${Buffer.from(sharingUrl, 'utf8').toString('base64url')}`;
  return { sharingUrl, driveItemPath: `/shares/${token}/driveItem` };
}

function filePath(url) {
  let parts;
  try { parts = url.pathname.split('/').map(decodeURIComponent); }
  catch { throw new Error('Unverifiable file URL path'); }
  requireProof(parts.every((part) => !/[\\/]/.test(part)), 'Unverifiable file URL path');
  return parts.join('/');
}

export function bind({ request, driveItem, site }) {
  const { sharingUrl } = target({ request });
  const { name, webUrl, sharepointIds, file } = driveItem ?? {};
  const siteUrl = sharepointIds?.siteUrl ?? driveItem?.siteUrl;
  const listId = sharepointIds?.listId;
  const listItemId = itemId(sharepointIds?.listItemId);
  requireProof(exactString(name) && !/[\\/]/.test(name) && exactString(webUrl) && exactString(siteUrl) &&
    (driveItem.siteUrl === undefined || driveItem.siteUrl === siteUrl) &&
    exactString(listId) && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(listId) &&
    exactString(listItemId) && /^[1-9]\d*$/.test(listItemId), 'Missing or invalid drive item metadata');
  const document = https(webUrl);
  const verifiedSite = https(siteUrl);
  const sitePath = filePath(verifiedSite).replace(/\/$/, '');
  const documentPath = filePath(document);
  const supportedSite = sharepointHost(verifiedSite.hostname) ||
    (oneDriveCloudHost(verifiedSite.hostname) && /^\/[^/]+$/.test(sitePath));
  requireProof(supportedSite && !verifiedSite.search && !verifiedSite.hash &&
    document.origin === verifiedSite.origin && documentPath.startsWith(`${sitePath}/`) &&
    documentPath.split('/').at(-1) === name, 'File metadata does not bind to the verified site and filename');
  requireProof(!driveItem.folder && /\.html?$/i.test(name) && typeof file?.mimeType === 'string' &&
    file.mimeType.toLowerCase() === 'text/html',
    'Unsupported or unverified file type (only HTML is supported)');
  const binding = { sharingUrl, name, webUrl, siteUrl, listId, listItemId };
  if (site === undefined) return { binding, siteKeyRequest: { siteUrl } };
  requireProof(exactString(site?.siteKey), 'Missing verified site key');
  return { binding, commentsRequest: { siteKey: site.siteKey, listId, itemId: listItemId } };
}

function verifyContinuation(nextLink, binding, request) {
  requireProof(exactString(nextLink), 'Broken comment continuation');
  // Only accept a native route with the full tuple or a site-bound REST comments link.
  const nativePath = '/sharepoint/get_comments';
  const siteUrl = binding.siteUrl.replace(/\/$/, '');
  const restPath = `${siteUrl}/_api/web/lists(guid'${binding.listId}')/items(${binding.listItemId})/comments`;
  const [route, query] = nextLink.split(/\?(.*)/s);
  const native = route === nativePath;
  const rest = route.toLowerCase() === restPath.toLowerCase() &&
    (!oneDriveCloudHost(new URL(siteUrl).hostname) || route.startsWith(`${siteUrl}/`));
  requireProof(native || rest, 'Comment continuation does not bind to the same file');
  requireProof(exactString(query) && !/[#?]/.test(query), 'Broken comment continuation');
  try { decodeURIComponent(query); } catch { throw new Error('Broken comment continuation'); }
  const parameters = new URLSearchParams(query);
  const accepted = new Set(['$skiptoken', 'skiptoken', '$skip']);
  let cursor = 0;
  for (const [key, value] of parameters) {
    if (native && Object.hasOwn(request, key)) {
      requireProof(value === request[key], 'Comment continuation does not bind to the same file');
    } else {
      requireProof(accepted.has(key) && exactString(value), 'Unverifiable comment continuation parameters');
      cursor++;
    }
    requireProof(parameters.getAll(key).length === 1, 'Ambiguous comment continuation parameters');
  }
  requireProof(cursor === 1 && (!native || Object.keys(request).every((key) => parameters.has(key))),
    'Comment continuation does not bind to the same file and cursor');
  const [key, value] = [...parameters].find(([name]) => accepted.has(name));
  return `${key.replace(/^\$/, '')}=${value}`;
}

function selectComment(request, { sharingUrl, webUrl }) {
  if (request.commentId !== undefined) return request.commentId;
  if (request.commentPermalink === undefined) return undefined;
  const [address, fragment] = request.commentPermalink.split(/(#.*)/s);
  const [path, query] = address.split(/\?(.*)/s);
  const fields = query?.split('&') ?? [];
  const ids = fields.filter((field) => new URLSearchParams(field).has('commentId'));
  requireProof(ids.length === 1, 'Unverifiable comment permalink');
  const id = new URLSearchParams(ids[0]).get('commentId');
  const rest = fields.filter((field) => field !== ids[0]);
  const file = `${path}${rest.length ? `?${rest.join('&')}` : ''}${fragment ?? ''}`;
  requireProof(exactString(id) && (file === webUrl || file === sharingUrl),
    'Comment permalink does not bind to the same file');
  return id;
}

export function collect({ request, driveItem, site, pages = [], concernById = {} }) {
  const { binding, commentsRequest } = bind({ request, driveItem, site });
  requireProof(commentsRequest, 'Missing verified site key');
  const selected = selectComment(request, binding);
  const records = new Map();
  const cursors = new Set();
  let nextLink = null;
  for (const [index, page] of pages.entries()) {
    requireProof((index === 0 || nextLink !== null) && page?.requestLink === nextLink && Array.isArray(page.value),
      'Incomplete or broken comment pagination');
    nextLink = page.nextLink;
    if (nextLink !== null) {
      const cursor = verifyContinuation(nextLink, binding, commentsRequest);
      requireProof(!cursors.has(cursor), 'Repeated comment continuation');
      cursors.add(cursor);
    }
    for (const comment of page.value) {
      const { text, anchoredText, author, createdDateTime, isResolved } = comment ?? {};
      const id = itemId(comment?.id);
      requireProof(exactString(id) && typeof text === 'string' && (anchoredText === null || typeof anchoredText === 'string') &&
        (exactString(author) || (author && typeof author === 'object' && !Array.isArray(author) && Object.keys(author).length)) &&
        exactString(createdDateTime) && Number.isFinite(Date.parse(createdDateTime)) && typeof isResolved === 'boolean',
      'Incomplete comment evidence');
      const record = { id, text, anchoredText, author, createdDateTime, isResolved };
      requireProof(!records.has(id) || isDeepStrictEqual(records.get(id), record), 'Conflicting comment records');
      records.set(id, record);
    }
  }
  if (!pages.length || nextLink !== null) return { binding, commentsRequest, nextLink, complete: false };
  requireProof(selected === undefined || records.has(selected), 'Exact comment not present on the verified file');
  const comments = selected === undefined ? [...records.values()] : [records.get(selected)];
  const groups = new Map();
  for (const { id, isResolved } of comments) {
    if (isResolved) continue;
    const key = Object.hasOwn(concernById, id) ? concernById[id] : id;
    requireProof(exactString(key), 'Invalid concern evidence');
    // An ungrouped ID must not collide with an explicitly assigned concern key.
    const group = Object.hasOwn(concernById, id) ? `concern:${key}` : `comment:${id}`;
    groups.set(group, [...(groups.get(group) ?? []), id]);
  }
  return { binding, complete: true, comments, concerns: [...groups.values()] };
}

function editablePath(binding, { root, relativePath, candidates } = {}) {
  requireProof(exactString(root) && isAbsolute(root) && exactString(relativePath) &&
    Array.isArray(candidates) && candidates.length === 1 && exactString(candidates[0]) && isAbsolute(candidates[0]),
  'No unique editable OneDrive working copy');
  const parts = relativePath.split(/[\\/]/);
  requireProof(parts.every((part) => part && part !== '.' && part !== '..' && !part.includes(':')) &&
    parts.at(-1) === binding.name, 'Working copy does not match the verified filename and Pensieve-relative path');
  try {
    const boundRoot = realpathSync(root);
    const path = realpathSync(candidates[0]);
    requireProof(relative(boundRoot, path).split(sep).join('/') === parts.join('/') && basename(path) === binding.name &&
      statSync(path).isFile(), 'Working copy does not match the verified filename and Pensieve-relative path');
    accessSync(path, constants.R_OK | constants.W_OK);
    return path;
  } catch (error) {
    if (error.code) throw new Error('No existing editable OneDrive working copy');
    throw error;
  }
}

export function workingCopy(input) {
  const scope = collect(input);
  requireProof(scope.complete, 'Complete comment coverage is required before binding the working copy');
  return { path: editablePath(scope.binding, input.copy) };
}

function validateHtml(source, expectedSections) {
  const validator = fileURLToPath(new URL('./sharepoint-html.py', import.meta.url));
  const checked = spawnSync(process.env.PYTHON || 'python', [validator], {
    input: Buffer.from(JSON.stringify({ source, expectedSections })), maxBuffer: 8 * 1024 * 1024, timeout: 15_000,
  });
  requireProof(!checked.error && checked.status === 0, 'HTML structure, anchor or section order validation failed');
  const scripts = JSON.parse(checked.stdout.toString('utf8'));
  for (const { type, text } of scripts) {
    try {
      if (type === 'json') JSON.parse(text);
      else if (type === 'module') {
        const syntax = spawnSync(process.execPath, ['--check', '--input-type=module'], {
          input: Buffer.from(text), timeout: 5_000,
        });
        requireProof(!syntax.error && syntax.status === 0, 'Invalid JavaScript module');
      } else new Script(type === 'handler' ? `(function(event) {\n${text}\n})` : text);
    } catch { throw new Error('Embedded JSON or JavaScript syntax validation failed'); }
  }
  return { ok: true, checks: ['HTML structure', 'unique IDs and anchors', 'section order', 'embedded JSON and JavaScript syntax'] };
}

function scopedEdits(source, changes, inScope) {
  requireProof(Array.isArray(changes) && changes.length > 0, 'No scoped edits supplied');
  const spans = changes.map(({ ids, before, after }) => {
    requireProof(Array.isArray(ids) && ids.length && ids.every((id) => inScope.has(id)) &&
      typeof before === 'string' && before && typeof after === 'string' && before !== after,
    'Edit exceeds comment scope or does not change content');
    const start = source.indexOf(before);
    requireProof(start >= 0 && source.indexOf(before, start + 1) === -1, 'Edit location is missing or ambiguous');
    return { start, end: start + before.length, after };
  }).sort((a, b) => b.start - a.start);
  for (const [index, span] of spans.entries()) {
    requireProof(index === 0 || span.end <= spans[index - 1].start, 'Scoped edits overlap');
    source = source.slice(0, span.start) + span.after + source.slice(span.end);
  }
  return source;
}

export function edit(input) {
  const { request, copy, changes, expectedSections } = input;
  const scope = collect(input);
  requireProof(scope.complete, 'Complete comment coverage is required before editing');
  requireProof(request.editLocal === true, 'Local edit authority is not verified');
  requireProof(Array.isArray(expectedSections) && expectedSections.every(exactString), 'Expected HTML section order is required');
  const path = editablePath(scope.binding, copy);
  const fd = openSync(path, 'r+');
  try {
    const bytes = readFileSync(fd);
    const source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    const updated = scopedEdits(source, changes, new Set(scope.concerns.flat()));
    const validation = validateHtml(updated, expectedSections);
    // Recheck identity and bytes after validation so the patch does not overwrite intervening edits.
    const opened = fstatSync(fd), current = statSync(path);
    requireProof(opened.dev === current.dev && opened.ino === current.ino && readFileSync(path).equals(bytes),
      'Working copy changed during validation');
    const output = Buffer.from(updated);
    for (let offset = 0; offset < output.length;) {
      const written = writeSync(fd, output, offset, output.length - offset, offset);
      requireProof(written > 0, 'Local write could not be completed');
      offset += written;
    }
    ftruncateSync(fd, output.length);
    requireProof(readFileSync(path).equals(output), 'Local write could not be verified');
    return { changes: { path: copy.relativePath, ids: [...new Set(changes.flatMap(({ ids }) => ids))] }, validation };
  } finally { closeSync(fd); }
}

const reasons = new Set(['partial', 'blocked', 'rejected', 'ambiguous', 'unverified']);

function disposition({ id, isResolved }, { assessments, result, fixture }) {
  if (isResolved && !fixture?.attempted(id)) return { id, state: 'already resolved' };
  const assessment = assessments && Object.hasOwn(assessments, id) && assessments[id];
  if (assessment?.disposition !== 'addressed' || !exactString(assessment.evidence)) {
    return { id, state: 'open', reason: reasons.has(assessment?.disposition) ? assessment.disposition : 'unverified' };
  }
  if (result?.validation?.ok !== true) return { id, state: 'open', reason: 'successful validation required' };
  if (!fixture) return { id, state: 'open', reason: 'resolution unavailable' };
  return { id, state: 'eligible' };
}

function summarize(result, rows) {
  return { changes: result?.changes ?? null, validation: result?.validation ?? null,
    resolved: rows.filter(({ state }) => state === 'resolved').map(({ id }) => id),
    alreadyResolved: rows.filter(({ state }) => state === 'already resolved').map(({ id }) => id),
    openOrUnverified: rows.filter(({ state }) => state === 'open' || state === 'unverified') };
}

export function report(input) {
  const scope = collect(input);
  requireProof(scope.complete, 'Complete comment coverage is required before reporting dispositions');
  const { assessments, result } = input;
  return summarize(result, scope.comments.map((comment) => disposition(comment, { assessments, result })));
}

// Test adapter only: the CLI has no operation, network adapter or provider write for resolution.
export async function resolveFixture(input, native, attempts) {
  const { binding, complete, comments } = collect(input);
  requireProof(complete, 'Complete comment coverage is required before resolution');
  const file = JSON.stringify([binding.siteUrl, binding.listId, binding.listItemId, binding.webUrl]);
  const key = (id) => JSON.stringify([file, id]);
  const attempted = (id) => attempts.has(key(id));
  const rows = [];
  for (const comment of comments) {
    const row = disposition(comment, { ...input, fixture: native && { attempted } });
    const { id } = row;
    if (row.state !== 'eligible') { rows.push(row); continue; }
    if (input.request.resolveComments !== true) {
      rows.push({ id, state: 'open', reason: 'resolution authority not verified' });
      continue;
    }
    const same = (evidence) => evidence?.file === file && evidence.id === id;
    const unverified = { id, state: 'unverified', reason: 'resolution receipt or positive read-back not verified' };
    try {
      if (!attempted(id)) {
        const before = await native.read({ file, id });
        if (!same(before) || typeof before.isResolved !== 'boolean') { rows.push(unverified); continue; }
        if (!attempted(id)) {
          if (before.isResolved) { rows.push({ id, state: 'already resolved' }); continue; }
          const entry = {};
          attempts.set(key(id), entry);
          entry.receipt = await native.resolve({ file, id });
        }
      }
      const entry = attempts.get(key(id));
      const valid = (receipt) => same(receipt) && exactString(receipt.operationId);
      if (!valid(entry.receipt)) entry.receipt = await native.reconcile({ file, id });
      const after = await native.read({ file, id });
      rows.push(valid(entry.receipt) && same(after) && after.isResolved === true ? { id, state: 'resolved' } : unverified);
    } catch { rows.push(unverified); }
  }
  return summarize(input.result, rows);
}

const operations = { target, bind, collect, workingCopy, edit, report };

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { op, input } = JSON.parse(readFileSync(0, 'utf8'));
    requireProof(Object.hasOwn(operations, op), 'Unknown SharePoint helper operation');
    process.stdout.write(`${JSON.stringify(operations[op](input))}\n`);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
