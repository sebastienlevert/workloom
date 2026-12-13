import assert from 'node:assert/strict';
import { lstatSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { evaluateCorrectionEvidence } from './correction-evidence.mjs';
import {
  processSignals, readFactoryConfig, resolveCorrectionBudget, validateFactoryConfig,
} from './phase-config.mjs';

const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value) => typeof value === 'string' && value.trim().length > 0;
const digest = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value);
const sameDigest = (left, right) => left.toLowerCase() === right.toLowerCase();
const count = (value) => Number.isSafeInteger(value) && value >= 0;
const decision = (action, reason, extra = {}) => ({ action, reason, independentlyVerified: false, ...extra });

function keys(value, allowed, label) {
  assert(object(value), `${label} must be an object`);
  assert(Object.keys(value).every((key) => allowed.includes(key)), `${label} has unknown fields`);
}

function critiqueEvidence(facts) {
  if (facts.critique === undefined) return null;
  const critique = facts.critique;
  keys(critique, ['planFingerprint', 'reviewerId', 'source', 'outcome'], 'Plan critique');
  assert(digest(critique.planFingerprint) && text(critique.source) && text(critique.reviewerId),
    'Plan critique needs a fingerprint, reviewer and source');
  assert(critique.reviewerId !== facts.plannerId, 'Plan critique requires a distinct reviewer');
  assert(['accepted', 'changes-needed', 'blocked'].includes(critique.outcome), 'Unknown critique outcome');
  return sameDigest(critique.planFingerprint, facts.planFingerprint) ? critique : null;
}

export function evaluateFactoryProcess(config, facts) {
  const normalized = validateFactoryConfig(config);
  if (!normalized.process) {
    return decision('legacy', 'Recorded legacy policy must be verified; fresh starts cannot infer an opt-out');
  }
  assert(object(facts) && ['plan', 'correction'].includes(facts.stage), 'Unknown process stage');
  keys(facts, [
    'stage', 'planFingerprint', 'plannerId', 'riskSignals', 'critique',
    ...(facts.stage === 'correction' ? ['budget', 'invariants', 'correctionEvidence'] : []),
  ], 'Process facts');
  assert(digest(facts.planFingerprint) && text(facts.plannerId), 'Current plan fingerprint and planner are required');
  assert(Array.isArray(facts.riskSignals) &&
    facts.riskSignals.every((signal) => processSignals.includes(signal)) &&
    new Set(facts.riskSignals).size === facts.riskSignals.length, 'Risk signals must be explicit, known and unique');
  const critique = critiqueEvidence(facts);
  const required = facts.riskSignals.some((signal) => normalized.process.planCritiqueSignals.includes(signal));
  let budget, evidence;
  if (facts.stage === 'correction') {
    assert(object(facts.budget) && Object.hasOwn(facts.budget, 'maximum') &&
      Object.hasOwn(facts.budget, 'consumed'), 'Corrections require the recorded paired budget');
    budget = resolveCorrectionBudget(normalized, facts.budget);
    if (facts.correctionEvidence) {
      evidence = evaluateCorrectionEvidence({ ...facts.correctionEvidence, remaining: budget.remaining });
      if (!['repair', 'reproduce', 'exhausted'].includes(evidence.action)) return decision(
        evidence.action === 'proceed' ? 'stop' : evidence.action,
        'Evidence admission did not authorize a source repair; follow the recorded disposition.', { budget, evidence });
    }
    if (budget.exhausted) return decision('stop', 'Correction budget exhausted', { budget, ...(evidence && { evidence }) });
  }
  if (facts.critique && !critique && facts.critique.outcome !== 'accepted') {
    return decision('critique', 'A previously negative critique needs current resolution', { budget });
  }
  if (critique?.outcome === 'blocked') return decision('blocked', 'Current plan critique is blocked', { budget });
  if (critique?.outcome === 'changes-needed') return decision('replan', 'Current critique requires plan changes', { budget });

  if (facts.stage === 'correction') {
    assert(Array.isArray(facts.invariants), 'Complete invariant groups are required');
    const ids = new Set(), pending = [];
    let unresolved = false;
    for (const group of facts.invariants) {
      keys(group, ['id', 'corrections', 'unresolved', 'replan'], 'Invariant group');
      assert(text(group.id) && !ids.has(group.id), 'Invariant IDs must be present and unique');
      ids.add(group.id);
      assert(count(group.corrections) && group.corrections <= budget.consumed &&
        typeof group.unresolved === 'boolean', 'Invariant counts/state must match recorded consumption');
      let through = 0;
      if (group.replan !== undefined) {
        const receipt = group.replan;
        keys(receipt, ['invariantId', 'throughCorrections', 'planFingerprint', 'source', 'critiqueSource'], 'Replan receipt');
        assert(receipt.invariantId === group.id && count(receipt.throughCorrections) &&
          receipt.throughCorrections <= group.corrections && digest(receipt.planFingerprint) &&
          text(receipt.source) && text(receipt.critiqueSource), 'Replan receipt is incomplete, foreign or future');
        if (critique?.outcome === 'accepted' && sameDigest(receipt.planFingerprint, facts.planFingerprint) &&
          receipt.critiqueSource === critique.source) through = receipt.throughCorrections;
      }
      if (!group.unresolved) continue;
      unresolved = true;
      if (group.corrections - through >= normalized.process.replanAfterRelatedCorrections) pending.push(group.id);
    }
    if (!unresolved) return decision('stop', 'No unresolved invariant requires source correction', { budget });
    if (pending.length) return decision('replan', 'Related invariant corrections reached the configured threshold', {
      invariants: pending, budget,
    });
  }
  if (required && critique?.outcome !== 'accepted') {
    return decision('critique', 'Risky work requires current accepted plan critique', { budget });
  }
  if (evidence) {
    if (evidence.action !== 'repair') return decision(evidence.action,
      'Evidence admission did not authorize a source repair; follow the recorded disposition.', { budget, evidence });
    assert(facts.invariants.some(({ id, unresolved }) => id === evidence.group.invariant && unresolved),
      'Evidence repair must match an unresolved pinned process group');
    return decision('proceed', 'Current causal evidence and configured process gates admit the selected group; verify owner and checkout separately.',
      { budget, evidence });
  }
  return decision('proceed', 'Process metadata satisfies the configured gate; native authority/evidence remain separate', { budget });
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const [configPath, factsPath, ...extra] = process.argv.slice(2);
    assert(configPath && factsPath && !extra.length, 'Usage: process-gates.mjs <config.json> <facts.json>');
    const entry = lstatSync(factsPath);
    assert(entry.isFile() && !entry.isSymbolicLink(), 'Process facts must be a regular file');
    const facts = JSON.parse(readFileSync(factsPath, 'utf8'));
    console.log(JSON.stringify(evaluateFactoryProcess(readFactoryConfig(configPath), facts)));
  } catch (error) {
    console.error(JSON.stringify(decision('blocked', error.message)));
    process.exitCode = 1;
  }
}
