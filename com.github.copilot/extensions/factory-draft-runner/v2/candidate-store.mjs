import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { digest } from '../journal.mjs';

export const candidateEvidenceVersion = 1;
export const exactDigest = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const sha = (value) => typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);
const count = (value) => Number.isSafeInteger(value) && value >= 0;
const same = (a, b) => digest(a) === digest(b);

function put(store, key, value) {
  assert(store.claim(key, value), 'Candidate evidence already exists; reconcile the original dispatch.');
}

function listRef(values) {
  let root = null;
  for (const value of values) root = digest([root, value]);
  return { count: values.length, root };
}

function writeList(store, key, values) {
  for (const [index, value] of values.entries()) put(store, `${key}:${index}`, value);
  return listRef(values);
}

function readList(store, key, ref) {
  assert(count(ref?.count) && (ref.count ? exactDigest(ref.root) : ref.root === null), 'Invalid candidate evidence index.');
  const values = [];
  let root = null;
  for (let index = 0; index < ref.count; index++) {
    const value = store.read(`${key}:${index}`);
    assert(value !== undefined, 'Missing committed candidate evidence.');
    root = digest([root, value]);
    values.push(value);
  }
  assert(root === ref.root, 'Candidate evidence index does not match its root.');
  return values;
}

const panelKey = (itemKey, panel) => `candidate:${digest([itemKey, panel])}`;
const unitKey = (key, unit, stage) => `${key}:unit:${unit}:${stage}`;
const stagesOf = (panel) => panel.layout === 'sectioned'
  ? [...Array.from({ length: panel.sections.count }, (_, i) => i + 1), 'final'] : ['inline'];

export function inventoryMeasure(files) {
  let bytes = 0;
  const hash = createHash('sha256');
  for (const path of files) {
    assert(typeof path === 'string' && path.length && !path.includes('\0') &&
      Buffer.from(path).toString('utf8') === path, 'Invalid exact candidate path inventory.');
    bytes += Buffer.byteLength(path) + 1;
    hash.update(path).update('\0');
  }
  return { bytes, hash: hash.digest('hex') };
}

export function candidateIndex({ diff, sections }) {
  const inventory = inventoryMeasure(diff.files);
  assert(diff.inventoryHash === undefined ||
    diff.inventoryHash === inventory.hash && diff.inventoryBytes === inventory.bytes, 'Candidate inventory does not match Git.');
  const ranges = sections.map(({ text: _text, ...range }) => range);
  return { fields: { evidenceVersion: candidateEvidenceVersion, layout: diff.sections ? 'sectioned' : 'inline',
    bytes: diff.bytes ?? Buffer.byteLength(diff.patch), inventory,
    files: listRef(diff.files), sections: listRef(ranges) }, ranges };
}

export function writeCandidateIndex(store, itemKey, panel, files, ranges) {
  const key = panelKey(itemKey, panel);
  assert(same(writeList(store, `${key}:files`, files), panel.files));
  assert(same(writeList(store, `${key}:sections`, ranges), panel.sections));
}

function verifyIndex(store, key, panel) {
  assert(panel?.evidenceVersion === candidateEvidenceVersion && count(panel.sequence) && panel.sequence > 0 &&
    panel.manifest === undefined && [undefined, true].includes(panel.onDemand) &&
    count(panel.pr) && panel.pr > 0 && exactDigest(panel.inputs) &&
    ['inline', 'sectioned'].includes(panel.layout) && ['full', 'delta'].includes(panel.mode) &&
    sha(panel.fromSha) && sha(panel.headSha) && sha(panel.baseSha) &&
    (panel.mode === 'full' ? panel.fromSha === panel.baseSha : count(panel.predecessor) && panel.predecessor < panel.sequence) &&
    exactDigest(panel.patchHash) && count(panel.bytes) && Array.isArray(panel.lenses) && panel.lenses.length &&
    panel.lenses.every((lens) => /^[\w-]{1,40}$/.test(lens)) && new Set(panel.lenses).size === panel.lenses.length &&
    [undefined, 'consolidated'].includes(panel.reviewTopology), 'Invalid candidate panel binding.');
  const files = readList(store, `${key}:files`, panel.files);
  const ranges = readList(store, `${key}:sections`, panel.sections);
  assert(same(inventoryMeasure(files), panel.inventory), 'Candidate inventory does not match its exact root.');
  let end = 0;
  for (const [i, range] of ranges.entries()) {
    assert(range.id === i + 1 && range.start === end && count(range.end) && range.end > end &&
      exactDigest(range.hash), 'Candidate patch inventory is not contiguous.');
    end = range.end;
  }
  assert(end === panel.bytes && (panel.layout === 'inline' || ranges.length), 'Incomplete candidate patch inventory.');
  return { files, ranges };
}

export function candidateStageWriter(store, itemKey, panel, unit, stage) {
  const key = unitKey(panelKey(itemKey, panel), unit, stage);
  let previous = null, index = 0;
  return {
    beginBatch(batch, blocks) {
      return writeList(store, `${key}:batch:${batch}`, blocks);
    },
    record({ promptHash, findings, page, pieces, final }) {
      const turnKey = `${key}:turn:${index}`;
      const turn = { previous, promptHash, findings: writeList(store, `${turnKey}:finding`, findings),
        page, pieces: writeList(store, `${turnKey}:piece`, pieces), ...(final && { final }) };
      put(store, turnKey, turn);
      previous = digest(turn);
      store.checkpoint(`${key}:cursor`, { count: ++index, root: previous });
      return previous;
    },
  };
}

export function candidatePageId({ binding, previous, batch, batchRef, remaining, pieces }) {
  return digest([binding, previous, batch, batchRef, remaining, listRef(pieces)]);
}

export const candidateStageBinding = (itemKey, panel, unit, stage) => digest([panelKey(itemKey, panel), unit, stage]);

export function writeCandidateRequest(store, itemKey, panel, unit, prompt, inventoryHash) {
  assert(panel.onDemand === true && exactDigest(inventoryHash), 'Candidate inventory was not verified.');
  const key = panelKey(itemKey, panel);
  put(store, `${key}:request:${unit}`, { binding: digest([key, unit]), promptHash: digest(prompt), inventoryHash });
}

function verifyBlocks(panel, ranges, stage, blocks, first) {
  const primary = [];
  const kinds = new Set();
  for (const { bytes, hash, ref } of blocks) {
    assert(count(bytes) && exactDigest(hash), 'Invalid candidate review evidence block.');
    kinds.add(ref?.kind);
    switch (ref?.kind) {
      case 'patch': {
        const range = ranges[ref.id - 1];
        assert(range && ref.id === range.id && ref.start === range.start && ref.end === range.end &&
          bytes === range.end - range.start && ref.hash === range.hash && hash === ref.hash,
        'Candidate page refers to a foreign patch extent.');
        primary.push(ref.id);
        break;
      }
      case 'source':
        assert([panel.fromSha, panel.headSha, panel.baseSha].includes(ref.revision) && sha(ref.object) &&
          exactDigest(ref.pathHash) && exactDigest(ref.blobHash) && count(ref.start) && ref.start >= 1 &&
          count(ref.end) && count(ref.totalLines) && ref.end <= ref.totalLines &&
          (ref.start <= ref.end || ref.start === 1 && ref.end === 0 && ref.totalLines === 0 && bytes === 0) &&
          count(ref.offset) && count(ref.blobBytes) && ref.offset + bytes <= ref.blobBytes && ref.hash === hash,
        'Candidate page refers to a foreign source extent.');
        break;
      case 'inventory':
        assert(ref.bytes === panel.inventory.bytes && ref.hash === panel.inventory.hash, 'Candidate page has a foreign inventory.');
        break;
      case 'manifest':
        assert(ref.count === panel.sections.count && ref.root === panel.sections.root, 'Candidate page has a foreign patch index.');
        break;
      case 'requirements':
      case 'open-findings':
      case 'observations':
        break;
      case 'lookup-status':
        assert(!first, 'Lookup status cannot replace initial candidate evidence.');
        break;
      default:
        assert.fail('Unknown candidate evidence block.');
    }
  }
  if (!first) return;
  assert(kinds.has('requirements') &&
    (!(stage === 1 || stage === 'inline') || kinds.has('inventory') && kinds.has('manifest')) &&
    (stage !== 'final' || kinds.has('observations')) &&
    same(primary, stage === 'inline' ? ranges.map(({ id }) => id) : stage === 'final' ? [] : [stage]),
  'Candidate review omitted required initial evidence.');
}

function readStage(store, panel, ranges, key, unit, stage, binding, findings) {
  const cursor = store.read(`${key}:cursor`);
  if (!cursor) return null;
  assert(count(cursor.count) && cursor.count > 0 && exactDigest(cursor.root), 'Invalid candidate review cursor.');
  let previous = null, batch = -1, batchRef, blocks, blockIndex, offset, remaining = 0, final;
  for (let i = 0; i < cursor.count; i++) {
    const turnKey = `${key}:turn:${i}`;
    const turn = store.read(turnKey);
    assert(!final && turn?.previous === previous && exactDigest(turn.promptHash), 'Incomplete candidate review turn chain.');
    for (const finding of readList(store, `${turnKey}:finding`, turn.findings)) findings.push(finding);
    const pieces = readList(store, `${turnKey}:piece`, turn.pieces);
    if (turn.page === null) {
      assert(!turn.final && !pieces.length && i === cursor.count - 1, 'Invalid interrupted candidate review turn.');
      previous = digest(turn);
      break;
    }
    const page = turn.page;
    assert(page && (page.batch === batch || page.batch === batch + 1), 'Candidate review page is out of order.');
    if (page.batch !== batch) {
      assert(remaining === 0 && (!blocks || blockIndex === blocks.length), 'Candidate review skipped a pending page.');
      batch = page.batch;
      batchRef = page.root;
      blocks = readList(store, `${key}:batch:${batch}`, batchRef);
      verifyBlocks(panel, ranges, stage, blocks, batch === 0);
      blockIndex = offset = 0;
      remaining = blocks.reduce((sum, { bytes }) => sum + bytes, 0);
    } else assert(same(page.root, batchRef));
    assert(pieces.length, 'Candidate review page contains no evidence reference.');
    for (const piece of pieces) {
      const block = blocks[blockIndex];
      assert(block && piece.index === blockIndex && piece.offset === offset && count(piece.bytes) &&
        (piece.bytes > 0 || block.bytes === 0) && exactDigest(piece.hash) && offset + piece.bytes <= block.bytes,
      'Candidate review page has a gap, overlap or foreign evidence.');
      offset += piece.bytes;
      remaining -= piece.bytes;
      if (offset === block.bytes) {
        if (piece.offset === 0) assert(piece.hash === block.hash, 'Candidate review page has a different evidence hash.');
        blockIndex++;
        offset = 0;
      }
    }
    const pending = { bytes: remaining, blocks: blocks.length - blockIndex };
    assert(same(page.remaining, pending), 'Candidate review page has different remaining coverage.');
    assert(page.id === candidatePageId({ binding, previous, batch, batchRef, remaining: pending, pieces }) &&
      page.ack === page.id,
    'Candidate review page acknowledgement is missing or foreign.');
    if (turn.final) {
      const expected = unit === '@consolidated' ? panel.lenses : [unit];
      assert(pending.blocks === 0 && exactDigest(turn.final.resultHash) &&
        same(turn.final.coverage, expected), 'Incomplete final candidate reviewer coverage.');
      final = turn.final;
    }
    previous = digest(turn);
  }
  assert(previous === cursor.root, 'Candidate review cursor does not match the committed turns.');
  return final ? previous : null;
}

export function readCandidatePanel(store, itemKey, panel) {
  const key = panelKey(itemKey, panel);
  const findings = [];
  try {
    const { files, ranges } = verifyIndex(store, key, panel);
    let complete = true, root = digest([key, 'coverage']);
    for (const unit of panel.reviewTopology === 'consolidated' ? ['@consolidated'] : panel.lenses) {
      if (panel.onDemand === true) {
        const request = store.read(`${key}:request:${unit}`);
        if (!request) complete = false;
        else {
          assert(request.binding === digest([key, unit]) && exactDigest(request.promptHash) && exactDigest(request.inventoryHash),
            'Candidate evidence request is not bound to the verified panel.');
          root = digest([root, request]);
        }
      }
      for (const stage of stagesOf(panel)) {
        const tail = readStage(store, panel, ranges, unitKey(key, unit, stage), unit, stage,
          candidateStageBinding(itemKey, panel, unit, stage), findings);
        if (!tail) complete = false;
        root = digest([root, unit, stage, tail]);
      }
    }
    return { files, ranges, findings, coverage: complete ? root : null };
  } catch {
    return { findings, coverage: null, corrupt: true };
  }
}

export function writeCandidateOutcome(store, itemKey, panel, { round, outstanding, resolved, advisories }) {
  const key = `${panelKey(itemKey, panel)}:outcome`;
  const { files, deltaFiles, lenses, ...rest } = round;
  assert(same(listRef(files), panel.files), 'Candidate outcome inventory differs from its dispatch.');
  const data = { round: rest, lenses: writeList(store, `${key}:lens`, lenses),
    outstanding: writeList(store, `${key}:open`, outstanding), resolved: writeList(store, `${key}:resolved`, resolved),
    ...(advisories?.length && { advisories: writeList(store, `${key}:advisory`, advisories) }),
    ...(deltaFiles && { delta: writeList(store, `${key}:delta`, deltaFiles) }) };
  put(store, key, data);
  return digest(data);
}

export function readCandidateOutcome(store, itemKey, panel, reference, index) {
  const key = `${panelKey(itemKey, panel)}:outcome`;
  if (!index.coverage || reference?.evidenceVersion !== candidateEvidenceVersion ||
      reference.coverage !== index.coverage || !exactDigest(reference.outcome) ||
      !['sequence', 'pr', 'mode', 'baseSha', 'headSha', 'inputs'].every((field) => reference[field] === panel[field])) return null;
  const data = store.read(key);
  assert(data && digest(data) === reference.outcome, 'Candidate outcome does not match its retained root.');
  return { ...reference, outstanding: readList(store, `${key}:open`, data.outstanding),
    resolved: readList(store, `${key}:resolved`, data.resolved),
    ...(data.advisories && { advisories: readList(store, `${key}:advisory`, data.advisories) }),
    round: { ...data.round, files: index.files, lenses: readList(store, `${key}:lens`, data.lenses),
      ...(data.delta && { deltaFiles: readList(store, `${key}:delta`, data.delta) }) } };
}
