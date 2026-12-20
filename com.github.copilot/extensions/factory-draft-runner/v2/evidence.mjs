import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { digest } from '../journal.mjs';
import { candidateEvidenceVersion, candidateIndex, exactDigest, readCandidateOutcome, readCandidatePanel } from './candidate-store.mjs';
import { sanitizeText } from './sanitize.mjs';
import { correctionClassification, evidenceIdentity } from '../../../../skills/factory/scripts/correction-admission.mjs';

export function reviewDiffProblem(diff, { requireChanges = false } = {}) {
  if (diff == null) return 'unavailable';
  if (diff.problem || typeof diff.truncated !== 'boolean' || !Array.isArray(diff.files)) {
    return 'invalid';
  }
  for (const file of diff.files) {
    if (typeof file !== 'string' || !file.length || file.includes('\0')) return 'invalid';
  }
  if (diff.truncated) return 'truncated';
  if (diff.sections !== undefined) return diff.files.length &&
    verifySections(diff, { legacy: diff.evidenceVersion !== candidateEvidenceVersion }) ? null : 'invalid';
  if (typeof diff.patch !== 'string') return 'invalid';
  const hasPatch = Boolean(diff.patch.trim());
  if (hasPatch !== (diff.files.length > 0)) return 'invalid';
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
export const defaultReviewLenses = Object.freeze(['architecture', 'engineering', 'security']);
export const consolidatedUnit = '@consolidated';
export const reviewUnitLabel = (unit) => unit === consolidatedUnit ? 'Consolidated' : unit;
export const reviewUnits = (lenses, topology) => topology === 'consolidated' ? [consolidatedUnit] : lenses;
export const exactLensCoverage = (actual, expected) => Array.isArray(actual) && actual.length === expected.length &&
  new Set(actual).size === expected.length && actual.every((lens) => expected.includes(lens));
export const validFindingLenses = (actual, expected) => Array.isArray(actual) && actual.length > 0 &&
  exactLensCoverage(actual, expected.filter((lens) => actual.includes(lens)));
export const mergeLensLabels = (first, second) => [...new Set([...first, ...second])].sort();
export const findingLensLabel = ({ lens, lenses }) => lenses?.join(', ') ?? reviewUnitLabel(lens);
export const formatFinding = (finding) => `- [${finding.id}] ${finding.lenses ? `[${findingLensLabel(finding)}] ` : ''}${finding.text}`;
export function explainFinding(finding) {
  const { behavioral: behavior, classification: row, candidate } = finding;
  if (!behavior || !row) return formatFinding(finding);
  return `${formatFinding(finding)}\n  ${row.severity} ${row.kind}, ${candidate?.headSha ?? 'unbound'} at ${row.location}; ` +
    `${behavior.invariant}: ${behavior.trigger}. Expected ${behavior.expected}; observed ${behavior.observed}. ` +
    `Evidence (${row.evidenceKind}) ${row.source}: ${row.observation} [${evidenceIdentity(row)}]. ` +
    `Impact: ${row.impact}. Untested: ${row.untested}. ` +
    (row.kind === 'source' ? `Correction: ${row.correction}. Check: ${row.check}.` :
      `Missing: ${row.missing}. Owner: ${row.owner}. Reopen when: ${row.reopen}.`) +
    (finding.classificationConflict ? ` Competing classification: ${finding.classificationConflict.kind}, ` +
      `${finding.classificationConflict.source}: ${finding.classificationConflict.observation}.` : '');
}

export const reviewLimits = Object.freeze({
  deltaInline: 48_000, fullInline: 160_000, patchBytes: 384_000, sectionBytes: 32_000,
  sections: 20, inventoryBytes: 64_000, promptBytes: 128_000, inlinePromptBytes: 256_000,
  calls: 144, comparisons: 2, related: 2, contextRanges: 2, contextLines: 120,
  blobBytes: 512_000, contextBytes: 24_000, findingBytes: 24_000,
});
export const byteHash = (bytes) => createHash('sha256').update(bytes).digest('hex');
export const validContextPath = (path) => typeof path === 'string' &&
  !/[\0\\]/.test(path) && !path.split('/').some((part) => !part || part === '.' || part === '..');
export const validContextRange = ({ path, start, end } = {}) => validContextPath(path) && Buffer.byteLength(path) <= 1024 &&
  Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 1 && end >= start && end - start < reviewLimits.contextLines;
export const validSourceSelector = ({ path, start = 1, end } = {}) => validContextPath(path) && !/^[A-Za-z]:/.test(path) &&
  Number.isSafeInteger(start) && start >= 1 && (end === undefined || Number.isSafeInteger(end) && end >= start);
export function exactUtf8(bytes) {
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  assert(Buffer.from(text).equals(bytes), 'UTF-8 does not round-trip.');
  return text;
}

export function sectionPatch(bytes, hash, { legacy = true } = {}) {
  const boundaries = [];
  const fileBoundaries = [];
  let fileStart = 0;
  for (let start = 0; start < bytes.length;) {
    const header = bytes.subarray(start, start + 11).toString('ascii');
    if (header === 'diff --git ') {
      fileStart = start;
      boundaries.push({ start, fileStart, hunkStart: null });
      fileBoundaries.push(boundaries.at(-1));
    } else if (header.startsWith('@@ ') || header.startsWith('@@@ ')) {
      boundaries.push({ start, fileStart, hunkStart: start });
    }
    const newline = bytes.indexOf(10, start);
    if (newline < 0) break;
    start = newline + 1;
  }
  const boundaryAt = (entries, offset) => {
    let first = 0, last = entries.length;
    while (first < last) {
      const mid = Math.floor((first + last) / 2);
      if (entries[mid].start <= offset) first = mid + 1;
      else last = mid;
    }
    return entries[first - 1];
  };
  const sections = [];
  for (let start = 0; start < bytes.length;) {
    let end = Math.min(start + reviewLimits.sectionBytes, bytes.length);
    if (end < bytes.length) {
      const minimum = start + reviewLimits.sectionBytes / 2;
      const boundary = [boundaryAt(fileBoundaries, end), boundaryAt(boundaries, end)]
        .find((entry) => entry?.start >= minimum);
      const lineEnd = bytes.lastIndexOf(10, end - 1) + 1;
      end = boundary?.start ?? (lineEnd >= start + reviewLimits.sectionBytes / 2 ? lineEnd : end);
      while ((bytes[end] & 0xc0) === 0x80) end--;
    }
    // Reserve room for the rest even when preferred boundaries are close together.
    const remaining = reviewLimits.sections - sections.length - 1;
    if (legacy && bytes.length - end > remaining * (reviewLimits.sectionBytes - 3)) {
      end = Math.min(start + reviewLimits.sectionBytes, bytes.length);
      while ((bytes[end] & 0xc0) === 0x80) end--;
    }
    if ((legacy && sections.length >= reviewLimits.sections) || end <= start) return null;
    const at = (offset) => {
      const context = boundaryAt(boundaries, offset);
      return context ? [context.fileStart, context.hunkStart] : [null, null];
    };
    const part = bytes.subarray(start, end);
    sections.push({ id: sections.length + 1, start, end, hash: byteHash(part),
      context: [at(start), at(end - 1)], text: exactUtf8(part) });
    start = end;
  }
  assert(verifySections({ sections, bytes: bytes.length, hash }, { legacy }), 'Sectioned patch did not reconstruct exactly.');
  return sections;
}

export function verifySections({ sections, bytes, hash }, { legacy = true } = {}) {
  if (!Array.isArray(sections) || !sections.length || !Number.isSafeInteger(bytes) ||
      legacy && (sections.length > reviewLimits.sections || bytes > reviewLimits.patchBytes)) return false;
  let next = 0;
  const measured = createHash('sha256');
  for (const [index, section] of sections.entries()) {
    if (!section || section.id !== index + 1 || section.start !== next || typeof section.text !== 'string' ||
        !Array.isArray(section.context) || section.context.length !== 2 ||
        section.context.some((point) => !Array.isArray(point) || point.length !== 2 ||
          point.some((offset) => offset !== null && (!Number.isSafeInteger(offset) || offset < 0 || offset >= bytes))) ||
        !Number.isSafeInteger(section.end) || section.end <= next || section.end > bytes) return false;
    const part = Buffer.from(section.text);
    if (part.length !== section.end - next || legacy && part.length > reviewLimits.sectionBytes ||
        part.toString('utf8') !== section.text || byteHash(part) !== section.hash) return false;
    measured.update(part);
    next = section.end;
  }
  return next === bytes && measured.digest('hex') === hash;
}

export const patchManifest = (diff) => ({
  bytes: diff.bytes,
  filesHash: digest(diff.files),
  sections: diff.sections.map(({ text: _text, ...section }) => section),
});

export const reviewDispatchBinding = (panel, lens, section) => digest([
  panel.sequence, panel.mode, panel.fromSha, panel.headSha, panel.baseSha, panel.inputs,
  panel.patchHash, panel.manifest, panel.lenses, lens, section,
  ...(panel.reviewTopology === 'consolidated' ? [panel.reviewTopology] : []),
]);

export const sectionReceiptKey = (sequence, lens, id) => `section-review:${sequence}:${lens}:${id}`;
export const inlineReviewReceiptKey = (sequence) => `inline-review:${sequence}`;
export function reviewCoverage(panel, read) {
  if (panel?.evidenceVersion !== undefined) return null;
  const manifest = panel?.manifest;
  const consolidated = panel?.reviewTopology === 'consolidated';
  if (!Array.isArray(panel?.lenses) || !panel.lenses.length || new Set(panel.lenses).size !== panel.lenses.length) return null;
  const hash = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
  const matches = (receipt, lens, section) => receipt?.binding === reviewDispatchBinding(panel, lens, section) &&
    hash(receipt.promptHash) && hash(receipt.resultHash) &&
    (!consolidated || exactLensCoverage(receipt.lensCoverage, panel.lenses));
  if (!manifest && consolidated) {
    const receipt = read(inlineReviewReceiptKey(panel.sequence));
    if (receipt?.context !== undefined && (!Array.isArray(receipt.context) || !receipt.context.length ||
        receipt.context.length > reviewLimits.contextRanges || !receipt.context.every((range) => range && validContextRange(range) &&
          [panel.fromSha, panel.headSha, panel.baseSha].includes(range.revision) && hash(range.blobHash) && hash(range.rangeHash)))) return null;
    return hash(panel.patchHash) && matches(receipt, consolidatedUnit, null) ? digest([receipt]) : null;
  }
  if (!manifest || !Array.isArray(manifest.sections) || !manifest.sections.length ||
      manifest.sections.length > reviewLimits.sections || !Number.isSafeInteger(manifest.bytes) ||
      manifest.bytes > reviewLimits.patchBytes) return null;
  if (!hash(panel.patchHash) || !hash(manifest.filesHash)) return null;
  let end = 0;
  for (const [index, section] of manifest.sections.entries()) {
    if (section?.id !== index + 1 || section.start !== end || !Number.isSafeInteger(section.end) ||
        section.end <= end || section.end - end > reviewLimits.sectionBytes || !hash(section.hash)) return null;
    end = section.end;
  }
  if (end !== manifest.bytes) return null;
  const receipts = [];
  for (const lens of reviewUnits(panel.lenses, panel.reviewTopology)) {
    for (const section of [...manifest.sections, null]) {
      const receipt = read(sectionReceiptKey(panel.sequence, lens, section?.id ?? 'final'));
      if (!matches(receipt, lens, section)) return null;
      receipts.push(receipt);
    }
  }
  return digest(receipts);
}

export function retainedReviewChain(panel, read, panels, { candidatePanels, candidateReviews } = {}) {
  const chain = [];
  for (let current = panel; current;) {
    const { sequence, mode, baseSha, headSha, inputs, lenses, fromSha, reviewTopology } = current;
    const versioned = current.evidenceVersion !== undefined;
    const review = versioned ? candidateReviews?.get(sequence) : read(`review:${sequence}`);
    if (!versioned && review?.evidenceVersion !== undefined ||
        review?.sequence !== sequence || review.mode !== mode || review.baseSha !== baseSha ||
        review.headSha !== headSha || review.inputs !== inputs || !Array.isArray(review.outstanding) ||
        !Array.isArray(lenses) || !Array.isArray(review.round?.lenses) ||
        digest(reviewUnits(lenses, reviewTopology)) !== digest(review.round.lenses.map(({ lens }) => lens)) ||
        reviewTopology === 'consolidated' && !exactLensCoverage(review.round.lenses[0]?.lensCoverage, lenses) ||
        typeof current.patchHash !== 'string') return null;
    if (versioned || current.manifest || review.coverage || reviewTopology === 'consolidated') {
      const coverage = versioned ? candidatePanels?.get(sequence)?.coverage : reviewCoverage(current, read);
      if (!coverage || review.coverage !== coverage) return null;
    }
    chain.push({ panel: current, review });
    if (mode === 'full') return fromSha === baseSha ? chain : null;
    if (mode !== 'delta') return null;
    const prior = current.predecessor === undefined
      ? panels.findLast((entry) => entry.sequence < sequence)
      : panels.find((entry) => entry.sequence === current.predecessor);
    if (!prior || prior.sequence >= sequence || prior.headSha !== fromSha || prior.baseSha !== baseSha ||
        prior.inputs !== inputs || prior.reviewTopology !== reviewTopology || digest(prior.lenses) !== digest(lenses)) return null;
    current = prior;
  }
  return null;
}

export const outstandingDelivery = (rows) => rows.find(({ intent, outcome }) =>
  (!outcome || outcome.intent !== digest(intent)) &&
  !(intent.operation === 'withdraw' && rows.some((row) => row.intent.operation === 'enqueue' &&
    row.outcome?.entry?.id === intent.entryId && row.settlement?.entryId === intent.entryId &&
    row.settlement.intent === digest(row.intent) && ['merged', 'ejected'].includes(row.settlement.status))));

export function deliveryLedger(journal, scope) {
  const prefix = 'v2:delivery:' + digest([(scope.host ?? 'github.com').toLowerCase(),
    scope.repository.toLowerCase(), scope.issue]) + ':';
  return {
    read() {
      return journal.keysWithPrefix(prefix).filter((key) => key.endsWith(':intent'))
        .map((key) => ({ intent: journal.read(key), outcome: journal.read(key.replace(/:intent$/, ':outcome')),
          settlement: journal.read(key.replace(/:intent$/, ':settlement')) }));
    },
    settleQueue(intent, settlement) {
      const key = prefix + digest([intent.nodeId, 'enqueue', null, intent.authority]) + ':settlement';
      const value = { ...settlement, intent: digest(intent) };
      assert(journal.claim(key, value) || digest(journal.read(key)) === digest(value),
        'Queue settlement differs from durable evidence.');
    },
    reserve(intent) {
      const key = prefix + digest([intent.nodeId, intent.operation, intent.entryId ?? null,
        intent.operation === 'enqueue' ? intent.authority : null]);
      assert(journal.claim(key + ':intent', intent), 'Native delivery was already reserved; reconcile without replaying.');
      return (outcome) => {
        assert(journal.claim(key + ':outcome', { ...outcome, intent: digest(intent) }),
          'Native delivery outcome already exists; reconcile before another effect.');
      };
    },
  };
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
  const partialFindings = new Map();
  for (const [key, receipt] of entries) {
    const match = /^(?:section|inline)-findings:(\d+):/.exec(key);
    if (!match) continue;
    const sequence = Number(match[1]);
    if (!partialFindings.has(sequence)) partialFindings.set(sequence, []);
    partialFindings.get(sequence).push(receipt);
  }
  const candidatePanels = new Map(), candidateReviews = new Map();
  for (const panel of panels) {
    if (panel.evidenceVersion === undefined) continue;
    const index = panel.evidenceVersion === candidateEvidenceVersion
      ? readCandidatePanel(journal.candidateEvidence, itemKey, panel) : { corrupt: true, findings: [] };
    candidatePanels.set(panel.sequence, index);
    const reference = byKey.get(`review:${panel.sequence}`);
    if (reference) {
      try {
        const resolved = readCandidateOutcome(journal.candidateEvidence, itemKey, panel, reference, index);
        if (resolved) candidateReviews.set(panel.sequence, resolved);
        else index.corrupt = true;
      } catch { index.corrupt = true; }
    }
  }
  const assessments = [];
  for (const panel of panels) {
    const { sequence, lenses, reviewTopology } = panel;
    const index = candidatePanels.get(sequence);
    const review = index ? candidateReviews.get(sequence) : byKey.get(`review:${sequence}`);
    const completeChain = retainedReviewChain(panel, (key) => byKey.get(key), panels, { candidatePanels, candidateReviews });
    const verifiedChain = completeChain && !completeChain.some(({ panel }) => rejectedReviews.has(panel.sequence));
    const assessment = byKey.get(`assessment:${sequence}`) ?? byKey.get(`observed-findings:${sequence}`);
    const settled = verifiedChain ? review
      : !index && !rejectedReviews.has(sequence) && !panel.manifest && reviewTopology !== 'consolidated' && panel.mode === 'full' ? assessment : null;
    if (settled) {
      assessments.push(settled);
      continue;
    }
    const partial = [
      ...[assessment, review].filter(Boolean),
      ...reviewUnits(lenses ?? [], reviewTopology).map((lens) => byKey.get(`lens-findings:${sequence}:${lens}`)).filter(Boolean),
      ...(partialFindings.get(sequence) ?? []),
      ...(index ? [{ outstanding: index.findings,
        ...(index.corrupt && { blocker: 'The retained candidate panel is missing, corrupt, or uses an unsupported evidence version.' }) }] : []),
    ];
    const previous = assessments.at(-1);
    if (!partial.length && !(panel.mode === 'delta' && previous?.outstanding?.length)) continue;
    const open = new Map((previous?.outstanding ?? []).map((finding) => [finding.id, finding]));
    for (const receipt of partial) {
      for (const finding of receipt.outstanding ?? []) mergeCandidateFinding(open, finding);
    }
    const outstanding = [...open.values()];
    const blocker = previous?.blocker ?? partial.find((receipt) => receipt.blocker)?.blocker ??
      (!index && Buffer.byteLength(JSON.stringify(outstanding)) > reviewLimits.findingBytes ? 'Interrupted review exceeds the bounded finding ledger.' : undefined);
    assessments.push({ sequence, outstanding, ...(blocker && { blocker }) });
  }
  return {
    writes,
    panels,
    candidatePanels,
    candidateReviews,
    rejectedReviews,
    assessments,
    outcomes: new Map(entries.filter(([key]) => key.startsWith('outcome:')).map(([, value]) => [value.ordinal, value])),
    reviews: entries.filter(([key]) => /^review:\d+$/.test(key))
      .map(([, value]) => value.evidenceVersion === undefined ? value : candidateReviews.get(value.sequence)).filter(Boolean)
      .sort((a, b) => a.sequence - b.sequence),
  };
}

export function verifiedTestExecution(journal, itemKey, receipt) {
  if (!/^test-execution:v1:[a-f0-9]{64}:[1-9]\d*:result$/.test(receipt?.execution ?? '')) return false;
  const result = journal.read(`${itemKey}:${receipt.execution}`);
  const intent = journal.read(`${itemKey}:${receipt.execution.slice(0, -7)}:intent`);
  return result?.ok === true && result.kind === 'passed' && result.executionSettled === true &&
    intent?.binding && receipt.binding && intent.binding.item === itemKey &&
    digest(intent.binding) === digest(receipt.binding) && intent.runId === receipt.runId &&
    intent.attempt === receipt.attempt && Array.isArray(result.passed) && Array.isArray(receipt.passed) &&
    result.passed.length === receipt.passed.length && result.passed.every((label, index) => label === receipt.passed[index]);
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

function addFindings(open, result, text, lenses, candidate) {
  const { lens } = result;
  const clean = sanitizeText(text);
  assert(clean && clean.length <= 4_000, 'Independent blocking findings are absent or exceed the evidence bound.');
  const identity = digest([lens, lenses ? text.trim() : clean]);
  const id = identity.slice(0, 16);
  const observations = Array.isArray(result.observations) ? result.observations : [];
  const matches = observations.filter((row) => row?.finding === text);
  const row = matches.length === 1 ? matches[0] : null;
  const fields = ['invariant', 'trigger', 'expected', 'observed', 'evidence'];
  const behavioral = row && fields.every((key) => typeof row[key] === 'string' && row[key].trim() &&
    row[key].length <= 400) && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(row.invariant) &&
    row.expected !== row.observed
    ? Object.fromEntries(fields.map((key) => [key, boundedText(row[key], 400).trim()])) : null;
  const retained = open.get(id);
  const classificationRequired = result.classificationRequired || observations.some((entry) => Object.hasOwn(entry ?? {}, 'classification')) ||
    retained?.classificationRequired;
  const explicitSeverity = /^\s*(?:\*\*)?(P[012])\b/i.exec(clean)?.[1]?.toUpperCase();
  const proposed = behavioral && correctionClassification(row.classification, sanitizeText);
  const classification = proposed && proposed.kind !== 'improvement' &&
    (!explicitSeverity || explicitSeverity === proposed.severity) ? proposed : null;
  const bound = candidate && (behavioral || retained?.behavioral && digest(candidate) === digest(retained.candidate));
  mergeCandidateFinding(open, { id, lens, text: clean, ...(lenses && { identity, lenses: [...lenses].sort() }),
    ...(bound && { candidate }), ...(behavioral && { behavioral }),
    ...(classificationRequired && { classificationRequired: true }), ...(classification && { classification }) });
}

export function mergeCandidateFinding(open, finding) {
  const prior = open.get(finding.id);
  if (prior && (prior.lenses || finding.lenses)) {
    assert(prior.identity && prior.identity === finding.identity, 'Distinct candidate finding identities collided.');
    finding = { ...finding, lenses: mergeLensLabels(prior.lenses, finding.lenses) };
  }
  if (!finding.behavioral && prior?.behavioral && finding.candidate && digest(finding.candidate) === digest(prior.candidate)) {
    finding = { ...finding, behavioral: prior.behavioral };
  }
  if (!finding.classification && prior?.classification && finding.candidate &&
      digest(finding.candidate) === digest(prior.candidate)) {
    finding = { ...finding, classificationRequired: true, classification: prior.classification };
  }
  if (finding.classification && prior?.classification && finding.candidate &&
      digest(finding.candidate) === digest(prior.candidate)) {
    if (prior.classification.kind !== finding.classification.kind) {
      const [primary, other] = prior.classification.kind === 'external' || finding.classification.kind === 'source'
        ? [prior.classification, finding.classification] : [finding.classification, prior.classification];
      finding = { ...finding, classification: primary, classificationConflict: other };
    } else if (prior.classificationConflict) {
      finding = { ...finding, classificationConflict: prior.classificationConflict };
    }
  }
  open.set(finding.id, finding);
  return finding;
}

export function assessFindings(results, previous, { legacy = true, candidate } = {}) {
  const open = new Map(previous.map((finding) => [finding.id, finding]));
  const resolved = [];
  for (const result of results) {
    for (const disposition of Array.isArray(result.dispositions) ? result.dispositions : []) {
      const finding = open.get(disposition?.id);
      if (finding?.lens === result.lens && disposition.status === 'verified-resolved' &&
          ['clean', 'changes_requested'].includes(result.verdict) &&
          typeof disposition.evidence === 'string' && disposition.evidence.trim()) {
        open.delete(finding.id);
        resolved.push({ id: finding.id, lens: finding.lens, ...(finding.lenses && { lenses: finding.lenses }),
          evidence: boundedText(disposition.evidence, 400),
          ...(finding.behavioral && candidate && { behavioral: finding.behavioral, candidate, failedOn: finding.candidate }) });
      }
    }
    if (['changes_requested', 'conflict'].includes(result.verdict) ||
        (result.lens === consolidatedUnit || result.classificationRequired && result.verdict === 'blocked') && result.findings?.length) {
      const individual = Array.isArray(result.findings) ? result.findings : [];
      const findings = individual.length ? individual : result.verdict === 'conflict' || result.lens === consolidatedUnit
        ? [] : [result.blockingFindings || result.summary];
      for (const entry of findings) {
        if (result.lens === consolidatedUnit) addFindings(open, result, entry.text, entry.lenses, candidate);
        else addFindings(open, result, entry, undefined, candidate);
      }
    }
  }
  const outstanding = [...open.values()];
  assert(!legacy || Buffer.byteLength(JSON.stringify({ outstanding, resolved })) <= reviewLimits.findingBytes,
    'Independent findings exceed the bounded review evidence; manual reconciliation is required.');
  return { outstanding, resolved: resolved.filter(({ id }) => !open.has(id)) };
}

export function reopenedInvariants(outstanding, verifiedReviews, candidate) {
  return outstanding.flatMap((finding) => {
    const behavior = finding.behavioral;
    if (!behavior || finding.candidate?.headSha !== candidate.headSha ||
        finding.candidate?.patchHash !== candidate.patchHash) return [];
    for (const review of verifiedReviews.toReversed()) {
      if (review.headSha === candidate.headSha || review.baseSha !== candidate.baseSha || review.inputs !== candidate.inputs) continue;
      const fix = review.resolved?.find((row) => row.candidate?.headSha === review.headSha &&
        row.failedOn?.headSha !== review.headSha && row.failedOn?.patchHash &&
        ['invariant', 'trigger', 'expected'].every((key) => row.behavioral?.[key] === behavior[key]));
      if (fix) return [{ finding, fix, verifiedAt: review.headSha, url: review.publication.url }];
    }
    return [];
  });
}

export function completeDiff(diff) {
  return reviewDiffProblem(diff) === null;
}

export function indexedCandidate(diff, fromSha, headSha) {
  assert(diff.evidenceVersion === candidateEvidenceVersion && diff.fromSha === fromSha && diff.headSha === headSha,
    'Candidate patch is not bound to the requested revisions and evidence format.');
  const { bytes, hash, inventoryBytes, inventoryHash } = diff;
  assert(Number.isSafeInteger(bytes) && bytes >= 0 && exactDigest(hash) &&
    Number.isSafeInteger(inventoryBytes) && inventoryBytes >= 0 && exactDigest(inventoryHash),
  'Candidate patch or inventory lacks complete byte measurements.');
  const sections = diff.sections ?? (bytes ? sectionPatch(Buffer.from(diff.patch), hash, { legacy: false }) : []);
  assert(bytes ? verifySections({ sections, bytes, hash }, { legacy: false })
    : hash === byteHash(Buffer.alloc(0)), 'Candidate patch did not reconstruct exactly.');
  return { sections, ...candidateIndex({ diff, sections }) };
}

export async function matchesReviewPatch(io, worktree, panel, signal) {
  const measured = await io.readDiff({ worktree, baseSha: panel.fromSha, headSha: panel.headSha,
    maxBytes: panel.mode === 'full' ? reviewLimits.fullInline : reviewLimits.deltaInline,
    evidenceVersion: panel.evidenceVersion, signal });
  if (!completeDiff(measured) || measured.fromSha !== panel.fromSha || measured.headSha !== panel.headSha ||
      (measured.hash ?? byteHash(Buffer.from(measured.patch))) !== panel.patchHash) return false;
  if (panel.evidenceVersion !== candidateEvidenceVersion) {
    return measured.sections && digest(patchManifest(measured)) === digest(panel.manifest);
  }
  const { fields } = indexedCandidate(measured, panel.fromSha, panel.headSha);
  return Object.entries(fields).every(([key, value]) => digest(value) === digest(panel[key]));
}

const broadContractPath = /(?:^|\/)(?:AGENTS\.md|APPROVALS\.(?:md|ya?ml)|CODEOWNERS|package(?:-lock)?\.json|[^/]+\.schema\.json|extension\.json)$|^\.github\/|^skills\/[^/]+\/(?:SKILL\.md$|references\/.*contract\.md$)/i;
export const touchesBroadContract = (files) => files.some((file) => broadContractPath.test(file));
