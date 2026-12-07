import assert from 'node:assert/strict';
import { digest } from './journal.mjs';

export const baseMovementVersion = 1;
export const baseRevalidation = {
  id: 'revalidate-base', title: 'Revalidate the private planning base', profile: 'planning', skill: 'triage',
  work: 'Independently verify this exact same-target advance and readiness on the original GitHub provider, read-only.',
};

const sha = (value, length) => typeof value === 'string' &&
  value.length === length && /^[a-f0-9]+$/.test(value);
const exact = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
const baselineKeys = ['acceptance', 'dependencies', 'access', 'destination', 'policy'];
export const validBaseBaseline = (value) => exact(value, baselineKeys) &&
  baselineKeys.every((key) => sha(value[key], 64));
export const sameBaseBaseline = (before, after) => validBaseBaseline(before) && validBaseBaseline(after) &&
  baselineKeys.every((key) => before[key] === after[key]);

export function baseObservation(attempt, receipt) {
  const { phase, scope, baseMovement } = attempt;
  if (baseMovement !== baseMovementVersion || !['draft-plan', 'draft-critique', 'plan'].includes(phase) ||
      !exact(receipt, ['version', 'disposition', 'baseSha', 'observedSha', 'noWriteAttempted', 'source']) ||
      receipt.version !== baseMovementVersion || receipt.disposition !== 'base-moved' ||
      receipt.baseSha !== scope.baseSha || !sha(receipt.observedSha, 40) || receipt.observedSha === scope.baseSha ||
      receipt.noWriteAttempted !== true || typeof receipt.source !== 'string' ||
      !receipt.source.trim() || receipt.source.length > 512 || /[\x00-\x1f]/.test(receipt.source)) return;
  return receipt;
}

export const scopeAtBase = (scope, baseSha, policy = scope.deliveryPolicy) => ({ ...scope, baseSha,
  ...(scope.deliveryPolicy ? { deliveryPolicy: { ...policy, baseSha } } : {}) });

const unstamp = (policy) => {
  if (!policy) return null;
  const { baseSha, sha256, policySha256, ...requirements } = policy;
  return requirements;
};

export function sameTriageRequirements(before, after) {
  if (before.validationMode !== after.validationMode ||
      before.validationInvocation !== after.validationInvocation) return false;
  return digest(unstamp(before.deliveryPolicy)) === digest(unstamp(after.deliveryPolicy)) &&
    digest(unstamp(before.panelPolicy)) === digest(unstamp(after.panelPolicy));
}

export const baseTransitionKey = (runId, previous) => `${runId}:base-transition:${digest(previous)}`;

export function recordBaseTransition(journal, runId, transition, write, seen, verifiedKeys) {
  const key = baseTransitionKey(runId, transition.predecessor);
  const saved = journal.read(key);
  if (saved === undefined) {
    const observed = new Set([key, ...seen, ...verifiedKeys, ...[
      'entered', 'report-start', 'private-critique-retry-v1',
      'human-input:reconcile', 'human-input:reconcile:settled', 'human-input:blocked', 'human-input:blocked:settled',
    ].map((suffix) => `${runId}:${suffix}`)]);
    assert(journal.keysWithPrefix(`${runId}:`).every((name) => observed.has(name)),
      'A base transition is missing or competing.');
    if (write) {
      try { journal.claim(key, transition); }
      catch (error) {
        if (journal.read(key) === undefined) throw error;
      }
    } else if (journal.read(key) === undefined) {
      return;
    }
  }
  const recorded = journal.read(key);
  assert(recorded && digest(recorded) === digest(transition), 'The reserved base transition differs or is incomplete.');
  seen.add(key);
  return { ...transition, fingerprint: digest(transition) };
}

export function verifyTransitionFrontier(journal, runId, seen) {
  assert(journal.keysWithPrefix(`${runId}:base-transition:`).every((name) => seen.has(name)),
    'An unexplained base transition exists beyond the verified frontier.');
}
