import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const bindingFields = ['batchId', 'parentSessionId', 'parentGeneration', 'itemOrdinal',
  'slotId', 'executorGeneration', 'tabId', 'sessionId', 'processInstanceId', 'ownerGeneration'];
const identifier = (value) => typeof value === 'string' && /^[a-zA-Z0-9._:-]{1,160}$/.test(value);
const count = (value) => Number.isSafeInteger(value) && value >= 0;
const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);
const decision = (action, extra = {}) => ({ action, observationsVerified: false, ...extra });

function object(value, label) {
  assert(value !== null && typeof value === 'object' && !Array.isArray(value), `${label} must be an object`);
}

function normalizeBinding(binding) {
  object(binding, 'Status binding');
  assert(Object.keys(binding).length === bindingFields.length, 'Complete exact status binding is required');
  const normalized = {};
  for (const key of bindingFields) {
    const value = binding[key];
    if (['itemOrdinal', 'ownerGeneration'].includes(key)) {
      assert(count(value) && value > 0, `Invalid ${key}`);
      normalized[key] = value;
    } else {
      const id = ['parentGeneration', 'executorGeneration'].includes(key) && count(value) && value > 0
        ? String(value) : value;
      assert(identifier(id), `Invalid ${key}`);
      normalized[key] = id;
    }
  }
  return normalized;
}

function validateLedgerValues(value) {
  assert(count(value.maximum) && value.maximum > 0 && count(value.consumed),
    'Recorded paired status budget is required');
  assert((value.prNumber === null && value.head === null) ||
    (count(value.prNumber) && value.prNumber > 0 && typeof value.head === 'string' &&
      /^[a-f0-9]{40}$/.test(value.head)),
  'Recorded candidate must be absent or a complete PR/head pair');
}

export function prepareFactoryStatus(status) {
  object(status, 'Factory status');
  assert(Object.keys(status).every((key) => [
    'version', 'id', 'sequence', 'binding', 'phase', 'kind', 'maximum', 'consumed', 'prNumber', 'head', 'summary',
  ].includes(key)), 'Factory status has unknown fields');
  assert(status.version === 1 && identifier(status.id) && count(status.sequence) && status.sequence > 0,
    'Versioned event identity and sequence are required');
  assert(['ready', 'progress', 'context-needed', 'blocked', 'terminal'].includes(status.kind),
    'Unknown Factory status kind');
  assert(identifier(status.phase) && typeof status.summary === 'string' &&
    status.summary.trim().length > 0 && status.summary.length <= 512,
  'A bounded phase and status summary are required');
  validateLedgerValues(status);
  const packet = {
    version: 1, id: status.id, sequence: status.sequence, binding: normalizeBinding(status.binding),
    phase: status.phase, kind: status.kind, maximum: status.maximum, consumed: status.consumed,
    prNumber: status.prNumber, head: status.head, summary: status.summary,
  };
  const fingerprint = createHash('sha256').update(JSON.stringify(packet)).digest('hex');
  return {
    packet, fingerprint,
    reportSummary: `Factory status ${packet.id} sequence ${packet.sequence} sha256 ${fingerprint}: ${packet.summary}`,
    observationsVerified: false,
  };
}

function captured(prepared, observation) {
  const status = prepared.packet;
  const records = Array.isArray(observation?.items) ? observation.items : [observation];
  const matches = records.filter((item) => item?.metadata?.tabId === status.binding.tabId);
  if (matches.length !== 1) return false;
  const record = matches[0], native = record.nativeProcess, report = record.report;
  const taskState = status.kind === 'terminal' ? 'completed'
    : ['blocked', 'context-needed'].includes(status.kind) ? 'blocked' : 'working';
  return record.metadata.sessionId === status.binding.sessionId &&
    native?.processInstanceId === status.binding.processInstanceId &&
    native.ownerGeneration === status.binding.ownerGeneration &&
    record.reportStale === false && record.reportConversationMismatch === false &&
    record.reportProcessMismatch === false && report?.operationId === status.id &&
    report.tabId === status.binding.tabId &&
    report.sessionId === status.binding.sessionId &&
    report.processInstanceId === status.binding.processInstanceId &&
    report.summary === prepared.reportSummary && report.taskState === taskState &&
    (status.kind !== 'terminal' || (report.artifactsComplete === true && Array.isArray(report.artifacts)));
}

function parentMatches(status, parent) {
  object(parent, 'Parent status record');
  assert(count(parent.revision) && parent.revision < Number.MAX_SAFE_INTEGER,
    'Recorded parent revision is required');
  validateLedgerValues(parent);
  return same(normalizeBinding(parent.binding), status.binding);
}

function differences(status, parent) {
  return [
    ...(status.maximum !== parent.maximum ? ['maximum'] : []),
    ...(status.consumed > parent.consumed ? ['consumed'] : []),
    ...(status.prNumber !== parent.prNumber || status.head !== parent.head ? ['candidate'] : []),
  ];
}

export function acknowledgeFactoryStatus(status, parent, observation) {
  const prepared = prepareFactoryStatus(status);
  if (!parentMatches(prepared.packet, parent)) return decision('ignore', { reason: 'Foreign parent/item binding' });
  const previous = parent.statusAck;
  if (previous !== undefined) {
    object(previous, 'Recorded status acknowledgement');
    assert(count(previous.sequence) && previous.sequence > 0 &&
      identifier(previous.id) && /^[a-f0-9]{64}$/.test(previous.fingerprint) &&
      ['received', 'applied'].includes(previous.stage) && previous.version === 1 &&
      count(previous.recordRevision) && previous.recordRevision > 0 &&
      previous.recordRevision <= parent.revision &&
      same(normalizeBinding(previous.binding), prepared.packet.binding),
    'Recorded acknowledgement is incomplete');
    validateLedgerValues(previous);
    if ((previous.id === status.id && (previous.sequence !== status.sequence ||
      previous.fingerprint !== prepared.fingerprint)) || previous.sequence > status.sequence ||
      (previous.sequence === status.sequence &&
      (previous.id !== status.id || previous.fingerprint !== prepared.fingerprint))) {
      return decision('ignore', { reason: 'Stale or conflicting status event' });
    }
    if (previous.sequence === status.sequence && previous.stage === 'applied') {
      return confirmFactoryStatus(status, parent).action === 'confirmed'
        ? decision('reuse', { acknowledgement: previous })
        : decision('ignore', { reason: 'Applied acknowledgement no longer matches the parent record' });
    }
  }
  if (!captured(prepared, observation)) {
    return decision('pending-capture', { reason: 'Verify exact native report/readback; do not replay unknown delivery' });
  }
  const missing = differences(prepared.packet, parent);
  const acknowledgement = {
    version: 1, id: status.id, sequence: status.sequence, fingerprint: prepared.fingerprint,
    binding: prepared.packet.binding, stage: missing.length ? 'received' : 'applied',
    recordRevision: parent.revision + 1,
    maximum: parent.maximum, consumed: parent.consumed, prNumber: parent.prNumber, head: parent.head,
  };
  if (previous?.sequence === status.sequence && previous.stage === 'received' && missing.length) {
    return decision('reuse', { acknowledgement: previous, missing });
  }
  return decision(missing.length ? 'reconcile' : 'acknowledge', {
    acknowledgement, missing,
    parentUpdate: { ...parent, revision: acknowledgement.recordRevision, statusAck: acknowledgement },
  });
}

export function confirmFactoryStatus(status, parent) {
  const prepared = prepareFactoryStatus(status);
  if (!parentMatches(prepared.packet, parent)) return decision('ignore', { reason: 'Foreign parent/item binding' });
  const ack = parent.statusAck;
  if (!ack) return decision('waiting', { reason: 'No persisted parent acknowledgement' });
  let ackBinding;
  try {
    ackBinding = normalizeBinding(ack.binding);
  } catch {
    return decision('ignore', { reason: 'Incomplete acknowledgement binding' });
  }
  if (ack.version !== 1 || ack.id !== status.id || ack.sequence !== status.sequence ||
    ack.fingerprint !== prepared.fingerprint || !same(ackBinding, prepared.packet.binding) ||
    !count(ack.recordRevision) || ack.recordRevision === 0 || ack.recordRevision > parent.revision) {
    return decision('ignore', { reason: 'Stale, unpersisted or altered acknowledgement' });
  }
  if (ack.stage === 'received') return decision('waiting', { reason: 'Captured and received; parent reconciliation pending' });
  if (ack.stage !== 'applied' || differences(prepared.packet, parent).length ||
    ['maximum', 'consumed', 'prNumber', 'head'].some((key) => ack[key] !== parent[key])) {
    return decision('ignore', { reason: 'Parent has not applied this exact status' });
  }
  return decision('confirmed', { stage: 'applied' });
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const [operation, path, ...extra] = process.argv.slice(2);
    assert(path && !extra.length, 'Usage: status-confirmation.mjs <prepare|acknowledge|confirm> <input.json>');
    const entry = lstatSync(path);
    assert(entry.isFile() && !entry.isSymbolicLink() && entry.size <= 65536,
      'Input must be a bounded regular JSON file');
    const input = JSON.parse(readFileSync(path, 'utf8'));
    const output = operation === 'prepare' ? prepareFactoryStatus(input)
      : operation === 'acknowledge' ? acknowledgeFactoryStatus(input.status, input.parent, input.observation)
        : operation === 'confirm' ? confirmFactoryStatus(input.status, input.parent) : null;
    assert(output, 'Unknown status operation');
    console.log(JSON.stringify(output));
  } catch (error) {
    console.error(JSON.stringify({ action: 'blocked', error: error.message }));
    process.exitCode = 1;
  }
}
