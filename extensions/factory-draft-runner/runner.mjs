import assert from 'node:assert/strict';
import { isAbsolute, win32 } from 'node:path';
import { evaluateFactoryProcess } from '../../skills/factory/scripts/process-gates.mjs';
import { digest } from './journal.mjs';

const sha = (value) => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const fingerprint = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const bounded = (value, max = 160) => typeof value === 'string' && value.trim().length > 0 &&
  value.length <= max && !/[\x00-\x1f]/.test(value);
const positive = (value) => Number.isSafeInteger(value) && value > 0;
const distinct = (from, to) => from !== to;
const likelyRef = (value) => bounded(value) && /^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/.test(value) &&
  !value.includes('..') && value.split('/').every((part) => part && !part.startsWith('.') && !part.endsWith('.lock')) &&
  !value.endsWith('.');

export function bindScope(input) {
  assert(input?.endpoint === 'draft' && input.backend === 'subagent' &&
    bounded(input.repository) && /^[a-z0-9-]+\/[a-z0-9_.-]+$/.test(input.repository) &&
    positive(input.issue) && bounded(input.actor) && /^[a-zA-Z0-9-]+$/.test(input.actor) &&
    bounded(input.authorityRef) && likelyRef(input.base) && sha(input.baseSha) &&
    likelyRef(input.branch) && distinct(input.branch, input.base) &&
    bounded(input.worktree, 1024) && (isAbsolute(input.worktree) || /^[a-zA-Z]:[\\/]/.test(input.worktree) &&
      win32.isAbsolute(input.worktree)), 'One bound GitHub issue, base, isolated checkout and draft-only authority are required');
  const { repository, issue, actor, authorityRef, base, baseSha, branch, worktree, endpoint, backend } = input;
  return { repository, issue, actor, authorityRef, base, baseSha, branch, worktree, endpoint, backend };
}

export const issueKey = ({ repository, issue }) => `kickoff:${repository}#${issue}`;
export const phases = [
  { id: 'triage', title: 'Triage', profile: 'planning', skill: 'triage',
    work: 'Assess this exact issue for readiness; read GitHub and verify actor/base/acceptance, ownership and checkout prereqs. Do not select another issue or mutate anything.' },
  { id: 'plan', title: 'Plan', profile: 'planning', skill: 'plan-issue',
    work: 'Publish and verify the full plan on the original issue with planId equal to attemptId. Return its canonical comment URL, ID, SHA-256 body fingerprint and explicit list of process risk signals.' },
  { id: 'critique', title: 'Plan critique', profile: 'review', skill: 'review',
    work: 'Read the exact plan and challenge its invariants and coverage using the Factory process contract. No GitHub writes. Pass only if accepted; otherwise return blocked.' },
  { id: 'implement', title: 'Implement', profile: 'implementation', skill: 'implement',
    work: 'Use the exact prepared branch/worktree destination, verified original plan and any accepted critique. Create or recover only this worktree, implement, validate, push and publish one draft. Return its canonical number, head and complete validation receipt reference; return blocked if a prerequisite changed. Do not repair via another attempt.' },
  { id: 'review', title: 'Review', profile: 'review', skill: 'review',
    work: 'Review the bound draft and required checks at the exact head/base. Advisory only; pass only when no actionable findings remain. Return the stable review evidence reference.' },
  { id: 'proof', title: 'Prove', profile: 'proof', skill: 'prove',
    work: 'Run Prove on the exact candidate and verify its published delivery proof with the existing checker. Proof marker uses attemptId. Return the canonical verified proof comment and result proven. No source changes.' },
  { id: 'assess', title: 'Verify draft', profile: 'delivery', skill: 'pr',
    work: 'Use PR assessment only. Independently re-read GitHub for the exact draft, head/base, original issue closing link and actual validation and current proof receipts. Verify review evidence and no pending owned effects; no writes or readying. Pass only for the verified draft endpoint.' },
];

const commentLink = (scope, path, receipt) =>
  positive(receipt.commentId) &&
  receipt.url === `https://github.com/${scope.repository}/${path}#issuecomment-${receipt.commentId}`;
const keysAre = (value, keys) => Object.keys(value).every((key) => keys.includes(key));

function validateReceipt(attempt, result) {
  const { phase, scope, inputs } = attempt;
  assert(result && result.attemptId === attempt.attemptId && result.binding === attempt.binding &&
    ['passed', 'blocked', 'unknown'].includes(result.status) &&
    keysAre(result, ['attemptId', 'binding', 'status', 'reason', 'receipt']), 'Missing or foreign worker result');
  if (result.status !== 'passed') {
    assert(bounded(result.reason, 1024), 'A bounded blocker is required');
    return { status: result.status, reason: result.reason };
  }
  const r = result.receipt;
  assert(r && typeof r === 'object' && !Array.isArray(r) && r.baseSha === scope.baseSha,
    'Receipt is stale, incomplete or has a different base');
  const exact = (keys) => keysAre(r, ['baseSha', ...keys]);
  const current = () => r.pr === inputs.implement.pr && r.head === inputs.implement.head;
  const checks = {
    triage: () => exact(['ready']) && r.ready === true,
    plan: () => exact(['commentId', 'url', 'fingerprint', 'riskSignals']) &&
      commentLink(scope, `issues/${scope.issue}`, r) && fingerprint(r.fingerprint) && Array.isArray(r.riskSignals) &&
      r.riskSignals.length <= 3 && r.riskSignals.every((value) => ['concurrency', 'lifecycle', 'process-boundary'].includes(value)) &&
      new Set(r.riskSignals).size === r.riskSignals.length,
    critique: () => exact(['planFingerprint', 'source', 'accepted']) &&
      r.planFingerprint === inputs.plan.fingerprint && bounded(r.source, 512) && r.accepted === true,
    implement: () => exact(['pr', 'url', 'head', 'planFingerprint', 'branch', 'draft', 'validation']) &&
      positive(r.pr) && r.url === `https://github.com/${scope.repository}/pull/${r.pr}` &&
      sha(r.head) && r.planFingerprint === inputs.plan.fingerprint && r.branch === scope.branch &&
      r.draft === true && bounded(r.validation, 512),
    review: () => exact(['pr', 'head', 'source', 'clean']) && current() && r.clean === true && bounded(r.source, 512),
    proof: () => exact(['pr', 'head', 'commentId', 'url', 'result']) && current() &&
      commentLink(scope, `pull/${r.pr}`, r) && r.result === 'proven',
    assess: () => exact(['pr', 'head', 'closingIssue', 'draft', 'planFingerprint', 'proofCommentId', 'verified']) &&
      current() && r.closingIssue === scope.issue && r.draft === true && r.verified === true &&
      r.planFingerprint === inputs.plan.fingerprint && r.proofCommentId === inputs.proof.commentId,
  };
  assert(checks[phase](), `Incomplete or mismatched ${phase} receipt`);
  return { status: 'passed', receipt: r };
}

function planGate(runId, config, inputs) {
  return evaluateFactoryProcess(config, {
    stage: 'plan', plannerId: `${runId}:plan`, planFingerprint: inputs.plan.fingerprint,
    riskSignals: inputs.plan.riskSignals,
    ...(inputs.critique ? { critique: { planFingerprint: inputs.critique.planFingerprint,
      reviewerId: `${runId}:critique`, source: inputs.critique.source, outcome: 'accepted' } } : {}),
  });
}

function makeAttempt({ runId, scope, configFingerprint }, phase, inputs, select) {
  const attempt = { attemptId: `${runId}:${phase.id}`, phase: phase.id, scope, configFingerprint,
    inputs: { ...inputs }, selection: select(phase.profile) };
  attempt.binding = digest(attempt);
  return attempt;
}

export async function runDraft({ binding, config, select, journal, dispatch, signal, progress = () => {} }) {
  const { runId, scope } = binding;
  const inputs = {};
  for (const phase of phases) {
    signal?.throwIfAborted();
    if (['critique', 'implement'].includes(phase.id)) {
      const gate = planGate(runId, config, inputs);
      if (phase.id === 'critique' && gate.action === 'proceed') continue;
      if (gate.action !== (phase.id === 'critique' ? 'critique' : 'proceed')) {
        return { status: 'blocked', phase: phase.id, reason: gate.reason };
      }
    }
    const attempt = makeAttempt(binding, phase, inputs, select);
    const key = attempt.attemptId;
    const cached = journal.read(`${key}:result`);
    const existing = journal.read(`${key}:intent`);
    if (existing !== undefined) assert(existing === attempt.binding, 'Attempt inputs changed');
    if (cached !== undefined) assert(existing === attempt.binding, 'Result has no original intent');
    let result = cached;
    if (cached === undefined) {
      const isNew = journal.claim(`${key}:intent`, attempt.binding);
      const mode = isNew ? 'execute' : 'reconcile';
      const hold = (reason, status = isNew ? 'interrupted' : 'blocked') => {
        progress({ phase, attempt, mode, status, reason });
        return { status, phase: phase.id, reason };
      };
      // Never let a second caller mistake an in-progress write for an absent operation.
      if (!isNew && existing === undefined) {
        return hold('An existing dispatch reserved the attempt; no duplicate worker was started.', 'interrupted');
      }
      const reconcileKey = `${key}:reconcile`;
      if (!isNew && !journal.claim(reconcileKey, attempt.binding)) {
        return hold('Previous reconciliation is unresolved; no write replay');
      }
      const response = await dispatch(phase, attempt, mode);
      signal?.throwIfAborted();
      try {
        if (response == null) return hold('No verified outcome; original dispatch remains reserved');
        const checked = validateReceipt(attempt, response);
        if (checked.status === 'unknown') return hold(checked.reason);
        result = { attemptId: attempt.attemptId, binding: attempt.binding, ...checked };
      } catch {
        return hold('Worker returned invalid or stale evidence; no write replay');
      }
      assert(journal.claim(`${key}:result`, result), 'Outcome already recorded; stop concurrent processing');
      progress({ phase, attempt, ...result, mode });
      if (phase.id === 'plan' && result.status === 'passed' &&
        planGate(runId, config, { plan: result.receipt }).action === 'proceed') {
        progress({ phase: phases.find(({ id }) => id === 'critique'), status: 'skipped' });
      }
    }

    const checked = validateReceipt(attempt, result);
    if (checked.status !== 'passed') return { ...checked, phase: phase.id };
    inputs[phase.id] = checked.receipt;
  }
  return { status: 'verified-draft', repository: scope.repository, issue: scope.issue,
    url: inputs.implement.url, head: inputs.assess.head, base: scope.baseSha,
    plan: inputs.plan.url, proof: inputs.proof.url };
}

export function readTimeline({ binding, config, select, journal }) {
  const inputs = {};
  const timeline = [];
  let pastFrontier = false;
  for (const phase of phases) {
    if (pastFrontier) {
      timeline.push({ phase, status: 'pending', candidate: inputs.implement });
      continue;
    }
    if (phase.id === 'critique' && planGate(binding.runId, config, inputs).action === 'proceed') {
      timeline.push({ phase, status: 'skipped' });
      continue;
    }
    const attempt = makeAttempt(binding, phase, inputs, select);
    const key = attempt.attemptId;
    const intent = journal.read(`${key}:intent`);
    const stored = journal.read(`${key}:result`);
    if (intent !== undefined || stored !== undefined) {
      assert(intent === attempt.binding, 'Timeline receipt does not match its original attempt');
    }
    const mode = journal.read(`${key}:reconcile`) ? 'reconcile' : 'execute';
    if (stored !== undefined) {
      const outcome = validateReceipt(attempt, stored);
      timeline.push({ phase, attempt, ...outcome, mode });
      if (outcome.status === 'passed') inputs[phase.id] = outcome.receipt;
      else pastFrontier = true;
    } else {
      timeline.push({ phase, attempt, status: intent ? 'awaiting-evidence' : 'pending', mode });
      pastFrontier = true;
    }
  }
  return timeline;
}
