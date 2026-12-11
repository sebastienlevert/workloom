import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { digest } from '../journal.mjs';
import { sanitizeText } from './sanitize.mjs';

export function reviewDiffProblem(diff, { requireChanges = false } = {}) {
  if (diff == null) return 'unavailable';
  if (diff.problem || typeof diff.truncated !== 'boolean' || !Array.isArray(diff.files)) {
    return 'invalid';
  }
  for (const file of diff.files) {
    if (typeof file !== 'string' || !file.length || file.includes('\0')) return 'invalid';
  }
  if (new Set(diff.files).size !== diff.files.length) return 'invalid';
  if (diff.truncated) return 'truncated';
  if (diff.sections !== undefined) return diff.files.length && verifySections(diff) ? null : 'invalid';
  if (typeof diff.patch !== 'string') return 'invalid';
  const hasPatch = diff.patch.length > 0;
  if (hasPatch !== (diff.files.length > 0) || (hasPatch && !diff.patch.trim())) return 'invalid';
  if (diff.hash !== undefined &&
      (diff.bytes !== Buffer.byteLength(diff.patch) || diff.hash !== byteHash(Buffer.from(diff.patch)))) return 'invalid';
  return requireChanges && !hasPatch ? 'empty' : null;
}

export const issueAcceptance = (issue, number) => {
  assert(issue?.number === number && typeof issue.title === 'string' && typeof issue.body === 'string',
    'Original issue acceptance could not be read completely.');
  return digest([issue.number, issue.title, issue.body]);
};

export const boundedText = (value, limit = 1_500) => sanitizeText(value).slice(0, limit);

export const reviewLimits = Object.freeze({
  deltaInline: 48_000, fullInline: 160_000, patchBytes: 384_000, sectionBytes: 32_000,
  sections: 20, inventoryBytes: 64_000, promptBytes: 128_000, inlinePromptBytes: 256_000,
  calls: 144, comparisons: 2, related: 2, contextRanges: 2, contextLines: 120,
  blobBytes: 512_000, contextBytes: 24_000, findingBytes: 24_000,
});
export const byteHash = (bytes) => createHash('sha256').update(bytes).digest('hex');
export function exactUtf8(bytes) {
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  assert(Buffer.from(text).equals(bytes), 'UTF-8 does not round-trip.');
  return text;
}

export function sectionPatch(bytes, hash) {
  const boundaries = [];
  let fileStart = 0;
  for (let start = 0; start < bytes.length;) {
    const header = bytes.subarray(start, start + 11).toString('ascii');
    if (header === 'diff --git ') {
      fileStart = start;
      boundaries.push({ start, fileStart, hunkStart: null });
    } else if (header.startsWith('@@ ') || header.startsWith('@@@ ')) {
      boundaries.push({ start, fileStart, hunkStart: start });
    }
    const newline = bytes.indexOf(10, start);
    if (newline < 0) break;
    start = newline + 1;
  }
  const sections = [];
  for (let start = 0; start < bytes.length;) {
    let end = Math.min(start + reviewLimits.sectionBytes, bytes.length);
    if (end < bytes.length) {
      const useful = ({ start: offset }) => offset >= start + reviewLimits.sectionBytes / 2 && offset <= end;
      const boundary = boundaries.findLast((entry) => useful(entry) && entry.hunkStart === null) ??
        boundaries.findLast(useful);
      const lineEnd = bytes.lastIndexOf(10, end - 1) + 1;
      end = boundary?.start ?? (lineEnd >= start + reviewLimits.sectionBytes / 2 ? lineEnd : end);
      while ((bytes[end] & 0xc0) === 0x80) end--;
    }
    // Reserve room for the rest even when preferred boundaries are close together.
    const remaining = reviewLimits.sections - sections.length - 1;
    if (bytes.length - end > remaining * (reviewLimits.sectionBytes - 3)) {
      end = Math.min(start + reviewLimits.sectionBytes, bytes.length);
      while ((bytes[end] & 0xc0) === 0x80) end--;
    }
    if (sections.length >= reviewLimits.sections || end <= start) return null;
    const at = (offset) => {
      const context = boundaries.findLast((entry) => entry.start <= offset);
      return context ? [context.fileStart, context.hunkStart] : [null, null];
    };
    const part = bytes.subarray(start, end);
    sections.push({ id: sections.length + 1, start, end, hash: byteHash(part),
      context: [at(start), at(end - 1)], text: exactUtf8(part) });
    start = end;
  }
  assert(verifySections({ sections, bytes: bytes.length, hash }), 'Sectioned patch did not reconstruct exactly.');
  return sections;
}

export function verifySections({ sections, bytes, hash }) {
  if (!Array.isArray(sections) || !sections.length || sections.length > reviewLimits.sections ||
      !Number.isSafeInteger(bytes) || bytes > reviewLimits.patchBytes) return false;
  let next = 0;
  const parts = [];
  for (const [index, section] of sections.entries()) {
    if (!section || section.id !== index + 1 || section.start !== next || typeof section.text !== 'string' ||
        !Array.isArray(section.context) || section.context.length !== 2 ||
        section.context.some((point) => !Array.isArray(point) || point.length !== 2 ||
          point.some((offset) => offset !== null && (!Number.isSafeInteger(offset) || offset < 0 || offset >= bytes))) ||
        !Number.isSafeInteger(section.end) || section.end <= next || section.end > bytes) return false;
    const part = Buffer.from(section.text);
    if (part.length !== section.end - next || part.length > reviewLimits.sectionBytes ||
        part.toString('utf8') !== section.text || byteHash(part) !== section.hash) return false;
    parts.push(part);
    next = section.end;
  }
  return next === bytes && byteHash(Buffer.concat(parts)) === hash;
}

export const reviewChunks = (diff) => diff.sections ?? (diff.bytes ? [
  { id: 1, start: 0, end: diff.bytes, hash: diff.hash, text: diff.patch },
] : []);

export const patchManifest = (diff) => ({
  version: 1,
  bytes: diff.bytes,
  filesHash: digest(diff.files),
  sectioned: Boolean(diff.sections),
  sections: reviewChunks(diff).map(({ text: _text, ...section }) => section),
});

export const reviewDispatchBinding = (panel, lens, section) => digest([
  panel.sequence, panel.prUrl, panel.mode, panel.fromSha, panel.headSha, panel.baseSha, panel.inputs,
  panel.patchHash, panel.manifest, panel.lenses, lens, section,
]);

export const sectionReceiptKey = (sequence, lens, id) => `section-review:${sequence}:${lens}:${id}`;
export function reviewCoverage(panel, read) {
  const manifest = panel?.manifest;
  if (manifest?.version !== 1 || typeof manifest.sectioned !== 'boolean' || !Array.isArray(manifest.sections) ||
      (manifest.sectioned ? !manifest.sections.length : manifest.sections.length !== (manifest.bytes ? 1 : 0)) ||
      manifest.sections.length > reviewLimits.sections || !Number.isSafeInteger(manifest.bytes) ||
      manifest.bytes < 0 || manifest.bytes > reviewLimits.patchBytes || !Array.isArray(panel.lenses) ||
      !panel.lenses.length || new Set(panel.lenses).size !== panel.lenses.length) return null;
  const hash = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
  if (!hash(panel.patchHash) || !hash(manifest.filesHash) ||
      (!manifest.sectioned && panel.patchHash !== (manifest.sections[0]?.hash ?? byteHash(Buffer.alloc(0))))) return null;
  let end = 0;
  for (const [index, section] of manifest.sections.entries()) {
    if (section?.id !== index + 1 || section.start !== end || !Number.isSafeInteger(section.end) ||
        section.end <= end || (manifest.sectioned && section.end - end > reviewLimits.sectionBytes) || !hash(section.hash)) return null;
    end = section.end;
  }
  if (end !== manifest.bytes) return null;
  const receipts = [];
  let discoveryHash;
  for (const lens of panel.lenses) {
    for (const section of manifest.sectioned ? [...manifest.sections, null] : [manifest.sections[0] ?? null]) {
      const id = manifest.sectioned && section ? section.id : 'final';
      const receipt = read(sectionReceiptKey(panel.sequence, lens, id));
      if (receipt?.binding !== reviewDispatchBinding(panel, lens, section) ||
          receipt.filesHash !== manifest.filesHash ||
          receipt.patchHash !== (section?.hash ?? (manifest.bytes === 0 ? panel.patchHash : null)) ||
          !hash(receipt.discoveryHash) || !hash(receipt.promptHash) || !hash(receipt.resultHash) ||
          (discoveryHash && receipt.discoveryHash !== discoveryHash)) return null;
      discoveryHash = receipt.discoveryHash;
      receipts.push(receipt);
    }
  }
  return digest(receipts);
}

export function retainedReviewChain(panel, read, panels) {
  const chain = [];
  for (let current = panel; current;) {
    const { sequence, mode, baseSha, headSha, inputs, lenses, fromSha } = current;
    const review = read(`review:${sequence}`);
    if (review?.sequence !== sequence || review.mode !== mode || review.baseSha !== baseSha ||
        review.headSha !== headSha || review.inputs !== inputs || !Array.isArray(review.outstanding) ||
        !Array.isArray(review.round?.lenses) || digest(lenses) !== digest(review.round.lenses.map(({ lens }) => lens)) ||
        typeof current.patchHash !== 'string') return null;
    const coverage = reviewCoverage(current, read);
    if (!coverage || review.coverage !== coverage) return null;
    chain.push({ panel: current, review });
    if (mode === 'full') return fromSha === baseSha ? chain : null;
    if (mode !== 'delta') return null;
    const prior = current.predecessor === undefined
      ? panels.findLast((entry) => entry.sequence < sequence)
      : panels.find((entry) => entry.sequence === current.predecessor);
    if (!prior || prior.sequence >= sequence || prior.prUrl !== current.prUrl || prior.headSha !== fromSha || prior.baseSha !== baseSha ||
        prior.inputs !== inputs || digest(prior.lenses) !== digest(lenses)) return null;
    current = prior;
  }
  return null;
}

export function readItemEvidence(journal, itemKey) {
  const prefix = `${itemKey}:`;
  const entries = journal.keysWithPrefix(prefix).map((key) => [key.slice(prefix.length), journal.read(key)]);
  const writes = entries.filter(([key]) => /^write:\d+$/.test(key)).map(([, value]) => value)
    .sort((a, b) => a.ordinal - b.ordinal);
  const panels = entries.filter(([key]) => /^panel:\d+$/.test(key)).map(([, value]) => value)
    .sort((a, b) => a.sequence - b.sequence);
  const byKey = new Map(entries);
  const rejectedReviews = new Set();
  for (const [key, receipt] of entries) {
    const match = /^rejected-review:(\d+)$/.exec(key);
    if (!match) continue;
    const sequence = Number(match[1]);
    const panel = byKey.get(`panel:${sequence}`);
    assert(panel?.sequence === sequence && digest(panel) === receipt?.panelHash,
      'Rejected review receipt does not match its original panel.');
    rejectedReviews.add(sequence);
  }
  const sectionFindings = new Map();
  for (const [key, receipt] of entries) {
    const match = /^section-findings:(\d+):/.exec(key);
    if (!match) continue;
    const sequence = Number(match[1]);
    if (!sectionFindings.has(sequence)) sectionFindings.set(sequence, []);
    sectionFindings.get(sequence).push(receipt);
  }
  const assessments = [];
  for (const panel of panels) {
    const { sequence, lenses } = panel;
    const review = byKey.get(`review:${sequence}`);
    const completeChain = retainedReviewChain(panel, (key) => byKey.get(key), panels);
    const verifiedChain = completeChain && !completeChain.some(({ panel }) => rejectedReviews.has(panel.sequence));
    const assessment = byKey.get(`assessment:${sequence}`) ?? byKey.get(`observed-findings:${sequence}`);
    const settled = verifiedChain ? review : null;
    if (settled) {
      assessments.push(settled);
      continue;
    }
    const partial = [
      ...[assessment, review].filter(Boolean),
      ...(lenses ?? []).map((lens) => byKey.get(`lens-findings:${sequence}:${lens}`)).filter(Boolean),
      ...(sectionFindings.get(sequence) ?? []),
    ];
    const previous = assessments.at(-1);
    if (!partial.length && !(panel.mode === 'delta' && previous?.outstanding?.length)) continue;
    const open = new Map((previous?.outstanding ?? []).map((finding) => [finding.id, finding]));
    for (const receipt of partial) {
      for (const finding of receipt.outstanding ?? []) open.set(finding.id, finding);
    }
    const outstanding = [...open.values()];
    const blocker = previous?.blocker ?? partial.find((receipt) => receipt.blocker)?.blocker ??
      (Buffer.byteLength(JSON.stringify(outstanding)) > reviewLimits.findingBytes ? 'Interrupted review exceeds the bounded finding ledger.' : undefined);
    assessments.push({ sequence, outstanding, ...(blocker && { blocker }) });
  }
  return {
    writes,
    panels,
    rejectedReviews,
    assessments,
    outcomes: new Map(entries.filter(([key]) => key.startsWith('outcome:')).map(([, value]) => [value.ordinal, value])),
    reviews: entries.filter(([key]) => /^review:\d+$/.test(key)).map(([, value]) => value)
      .sort((a, b) => a.sequence - b.sequence),
  };
}

export function itemProgress(item, maximum) {
  const consumed = item.writes.filter((write) => write.ordinal > 0).length;
  const fullPanels = item.panels.filter((panel) => panel.mode === 'full').length;
  const deltaPanels = item.panels.filter((panel) => panel.mode === 'delta').length;
  return {
    repairs: { maximum, consumed, remaining: Math.max(0, maximum - consumed) },
    reviewPanels: { full: fullPanels, delta: deltaPanels, latest: item.panels.at(-1)?.mode ?? null,
      reason: item.panels.at(-1)?.reason ?? null },
  };
}

function addFindings(open, lens, text) {
  const clean = sanitizeText(text);
  assert(clean && clean.length <= 4_000, 'Independent blocking findings are absent or exceed the evidence bound.');
  const id = digest([lens, clean]).slice(0, 16);
  open.set(id, { id, lens, text: clean });
}

export function assessFindings(results, previous) {
  const open = new Map(previous.map((finding) => [finding.id, finding]));
  const resolved = [];
  for (const result of results) {
    for (const disposition of Array.isArray(result.dispositions) ? result.dispositions : []) {
      const finding = open.get(disposition?.id);
      if (finding?.lens === result.lens && disposition.status === 'verified-resolved' &&
          ['clean', 'changes_requested'].includes(result.verdict) &&
          typeof disposition.evidence === 'string' && disposition.evidence.trim()) {
        open.delete(finding.id);
        resolved.push({ id: finding.id, lens: finding.lens, evidence: boundedText(disposition.evidence, 400) });
      }
    }
    if (result.verdict === 'changes_requested') {
      const individual = Array.isArray(result.findings) ? result.findings : [];
      const findings = individual.length ? individual : [result.blockingFindings || result.summary];
      for (const text of findings) addFindings(open, result.lens, text);
    }
  }
  const outstanding = [...open.values()];
  assert(Buffer.byteLength(JSON.stringify({ outstanding, resolved })) <= reviewLimits.findingBytes,
    'Independent findings exceed the bounded review evidence; manual reconciliation is required.');
  return { outstanding, resolved: resolved.filter(({ id }) => !open.has(id)) };
}

export function completeDiff(diff) {
  return reviewDiffProblem(diff) === null;
}

const broadContractPath = /(?:^|\/)(?:AGENTS\.md|APPROVALS\.(?:md|ya?ml)|CODEOWNERS|package(?:-lock)?\.json|[^/]+\.schema\.json|extension\.json)$|^\.github\/|^skills\/[^/]+\/(?:SKILL\.md$|references\/.*contract\.md$)/i;
export const touchesBroadContract = (files) => files.some((file) => broadContractPath.test(file));
