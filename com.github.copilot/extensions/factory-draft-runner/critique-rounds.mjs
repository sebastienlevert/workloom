import { digest } from './journal.mjs';

export const critiqueRoundsVersion = 3;
export const roundUnavailable = 'The full private critique could not be represented safely; recover the missing review evidence before publication.';
export const roundExternal = 'The private critique needs a decision, evidence or access outside this run. See the exact-run critique page for the condition and next step.';
export const roundBudget = 'The shared correction budget is exhausted. See the exact-run critique page; no further revision is authorized.';
export const roundStalled = 'Private plan feedback did not converge within the existing guards. See the exact-run critique page; a material change is needed before further work.';
export const writerBlocked = 'The Plan Issue writer could not resolve the private feedback with existing access. See the exact-run critique page for the condition and next step.';
export const roundAccess = 'The controller could not verify the private critique worker settlement and permission evidence; no revision was authorized.';
const accessNextStep = 'Reconcile the exact critique access or settlement evidence before allowing another revision.';
const redacted = '[Redacted: sensitive or private detail]';
const unavailable = '[Unavailable: reviewer did not supply evidence]';
const dispositions = new Set(['resolved', 'open']);
const keys = (value, fields) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === fields.length && fields.every((key) => Object.hasOwn(value, key));
const causePattern = /^[a-z0-9][a-z0-9.-]{0,79}$/;
const normalize = (value) => value.normalize('NFKC').replace(/\s+/gu, ' ').trim();
const credentialField = /\b(?:[\w-]*[-_])?(?:token|secret|password|passphrase|api[-_ ]?key|credential|authorization)s?(?:[-_][\w-]+)?["']?\s*[:=]/iu;
const sensitive = /[\p{Cc}\p{Cf}]|[\uD800-\uDFFF]|(?:\b(?:bearer|basic)\s+\S+|\b(?:token|secret|password|passphrase|api[-_ ]?key|credential|authorization)s?\s*[:=]|(?:gh[pousr]_|github_pat_|sk-|xox[baprs]-|AKIA|ASIA|eyJ)[\w-]+)|:\/\/[^/\s]*@|https?:\/\/\S*[?#]\S*(?:[=&]|token)|\x60{3}|(?:system|assistant|user|tool)(?: message| transcript)?:\s|<!--|(?:[A-Za-z]:[\\/]|\/(?:home|Users|tmp|var)\/)\S+/iu;
const maxRoundBytes = 6000;
const maxEntries = 12;
const bytes = (value) => Buffer.byteLength(JSON.stringify(value), 'utf8');
const text = (value, plans, optional = false) => {
  if (optional && value === null) return unavailable;
  if (typeof value !== 'string' || !value.trim() || Buffer.byteLength(value, 'utf8') > 1024) throw new Error('Unrepresentable review field');
  if (value === unavailable || value === redacted) return value;
  const plain = normalize(value);
  // A copied draft can appear in a larger sentence, not just in a fenced quote.
  const words = plain.toLowerCase().match(/\S+/gu) ?? [];
  if (sensitive.test(value) || sensitive.test(plain) || credentialField.test(plain) ||
      /\b(?:raw transcript|verbatim private plan)\b/i.test(plain) ||
      /\b(?=[A-Za-z0-9_-]{32,}\b)(?![a-f0-9]{40}\b|[a-f0-9]{64}\b)(?=[A-Za-z0-9_-]*[0-9])[A-Za-z0-9_-]+\b/i.test(plain) ||
      plans.some((plan) => (plain.length >= 32 && plan.includes(plain.toLowerCase())) ||
        words.some((_, index) => index + 8 <= words.length && plan.includes(words.slice(index, index + 8).join(' '))))) return redacted;
  return plain;
};
const material = (value) => value !== redacted && value !== unavailable;
const semantics = (s) => s.toLowerCase().replace(/[\p{P}\p{S}\s]+/gu, ' ').trim();
const contentId = (item) => digest([semantics(item.observation), semantics(item.impact)]);
const metadata = (attempt, handoff) => ({
  version: 1, attemptId: attempt.attemptId, binding: attempt.binding, handoffFingerprint: handoff.fingerprint,
  repository: attempt.scope.repository, issue: attempt.scope.issue, baseSha: handoff.baseSha,
  revision: attempt.inputs.privatePlanning?.revision ?? 1, planFingerprint: handoff.planFingerprint,
});
const priorIds = (attempt) => (attempt.inputs.privatePlanning?.open ?? []).map(({ id }) => id);
const planTexts = (attempt) => [attempt.inputs['draft-plan']?.body].filter(Boolean).map((body) => normalize(body).toLowerCase());

export function reviewAccounting(value, attempt) {
  return accounting(value, priorIds(attempt), planTexts(attempt), false, 512);
}

export function writerCondition(value, attempt) {
  if (!keys(value, ['condition', 'nextStep'])) throw new Error('Invalid writer hold');
  const plans = planTexts(attempt);
  return { condition: text(value.condition, plans), nextStep: text(value.nextStep, plans) };
}

export function assertPrivateDraft(body, attempt) {
  const privatePlan = attempt.inputs.privatePlanning;
  const round = privatePlan?.latest;
  const details = [...(privatePlan?.open ?? []), ...(round?.findings ?? []), ...(round?.advisories ?? [])]
    .flatMap(({ id, observation, impact, resolution, evidence }) => [id, observation, impact, resolution, evidence]);
  const candidate = normalize(body).toLowerCase();
  if (details.some((value) => material(value) && value.length >= 36 && candidate.includes(value.toLowerCase())) ||
      candidate.includes(redacted.toLowerCase())) throw new Error('Publishable plan contains private review text');
}

function accounting(value, ids, plans, independent, limit = 1024) {
  if (!Array.isArray(value) || value.length !== ids.length || new Set(value.map((entry) => entry?.id)).size !== ids.length)
    throw new Error('Incomplete finding accounting');
  return ids.map((id) => {
    const entry = value.find((item) => item?.id === id);
    if (!keys(entry, ['id', 'state', 'evidence']) || !dispositions.has(entry.state))
      throw new Error('Invalid finding accounting');
    if (typeof entry.evidence !== 'string' || Buffer.byteLength(entry.evidence) > limit) throw new Error('Unrepresentable finding accounting');
    const evidence = text(entry.evidence, plans);
    if (independent && entry.state === 'resolved' && !material(evidence)) throw new Error('Resolution is not verifiable');
    return { id, state: entry.state, evidence };
  });
}

function entry(item, plans) {
  if (!keys(item, ['cause', 'observation', 'impact', 'resolution', 'evidence']) ||
      typeof item.cause !== 'string' || !causePattern.test(item.cause))
    throw new Error('Invalid finding or advisory');
  const cause = item.cause === 'redacted-invariant' || material(text(item.cause, plans)) ? item.cause : 'redacted-invariant';
  const value = { cause, observation: text(item.observation, plans), impact: text(item.impact, plans),
    resolution: text(item.resolution, plans), evidence: text(item.evidence, plans, true) };
  return { id: contentId(value), ...value };
}

function canonicalRound(raw, attempt, handoff, saved, accessHold = false) {
  if (!keys(raw, saved ? [...Object.keys(metadata(attempt, handoff)), 'verdict', 'findings', 'advisories', 'dispositions', 'condition', 'nextStep', 'outstanding']
    : ['verdict', 'findings', 'advisories', 'dispositions', 'condition', 'nextStep']) ||
    !['accepted', 'revise', 'assess', 'external', ...(saved ? ['unavailable'] : [])].includes(raw.verdict) ||
    !Array.isArray(raw.findings) || !Array.isArray(raw.advisories) || raw.findings.length + raw.advisories.length > maxEntries)
    throw new Error('Invalid review contract');
  const plans = planTexts(attempt);
  const ids = priorIds(attempt);
  const scrub = (item) => {
    if (!saved) return entry(item, plans);
    const { id, ...fields } = item;
    const safe = entry(fields, plans);
    if (id !== safe.id) throw new Error('Changed review finding');
    return safe;
  };
  const findings = raw.findings.map(scrub);
  const advisories = raw.advisories.map(scrub);
  if (new Set(findings.map(({ id }) => id)).size !== findings.length ||
    new Set(advisories.map(({ id }) => id)).size !== advisories.length) throw new Error('Duplicate review entry');
  const dispositions = raw.verdict === 'unavailable' && raw.dispositions.length === 0 ? [] : accounting(raw.dispositions, ids, plans, true);
  const condition = raw.condition === null ? null : text(raw.condition, plans);
  const nextStep = raw.nextStep === null ? null : text(raw.nextStep, plans);
  const unresolved = ids.some((id) => dispositions.find((item) => item.id === id)?.state !== 'resolved');
  if (raw.verdict === 'accepted' && (findings.length || unresolved) ||
      findings.some(({ id }) => dispositions.some((item) => item.id === id && item.state === 'resolved')) ||
      ['revise', 'assess'].includes(raw.verdict) && !findings.length && !unresolved ||
      raw.verdict === 'external' && (!condition || !nextStep) ||
      raw.verdict !== 'external' && raw.verdict !== 'unavailable' && (condition !== null || nextStep !== null))
    throw new Error('Review verdict contradicts its evidence');
  const missing = findings.some((item) => ![item.observation, item.impact, item.resolution].every(material)) ||
    raw.verdict === 'external' && (![condition, nextStep].every(material));
  const outstanding = [...new Set([...ids.filter((id) => !dispositions.some((item) =>
    item.id === id && item.state === 'resolved' && !missing && raw.verdict !== 'unavailable')), ...findings.map(({ id }) => id)])];
  const safe = { ...metadata(attempt, handoff), verdict: missing ? 'unavailable' : raw.verdict, findings, advisories, dispositions,
    condition: missing ? condition ?? roundUnavailable : condition,
    nextStep: missing ? nextStep ?? 'Provide the missing or redacted material evidence privately.' : nextStep, outstanding };
  const withAccessHold = (saved || accessHold) && safe.verdict === 'external' &&
    condition === roundAccess && nextStep === accessNextStep;
  // Count the underlying round, not the controller's fixed access annotation.
  const bounded = withAccessHold ? { ...safe, verdict: 'revise', condition: null, nextStep: null } : safe;
  if (bytes(bounded) > maxRoundBytes) throw new Error('Review exceeds the complete-round transport limit');
  if (saved && digest(safe) !== digest(raw)) throw new Error('Changed review round');
  return safe;
}

const unavailableRound = (attempt, handoff, message) => ({ ...metadata(attempt, handoff), verdict: 'unavailable',
  findings: [], advisories: [], dispositions: [], condition: `${roundUnavailable} ${message}.`,
  nextStep: 'Provide one complete bounded review, with any unavailable or redacted evidence explicitly identified.',
  outstanding: priorIds(attempt) });

export function privateRound(attempt, handoff, response, saved) {
  const { receipt, reason, status } = response;
  if (saved) return canonicalRound(receipt.review, attempt, handoff, true);
  try {
    if (receipt) {
      const safe = canonicalRound(receipt.review, attempt, handoff, false);
      if (receipt.accepted !== (receipt.review.verdict === 'accepted') || status !== 'passed')
        throw new Error('Review status mismatch');
      return safe;
    }
    const prose = text(reason, planTexts(attempt));
    return canonicalRound({ verdict: 'assess', findings: [{ cause: 'reviewer-prose', observation: prose,
      impact: 'The reviewer did not separately supply the impact; assess the objection as stated.',
      resolution: 'Assess the objection with existing access or specify the decision, evidence or access needed.',
      evidence: null }], advisories: [], dispositions: priorIds(attempt).map((id) =>
      ({ id, state: 'open', evidence: 'No independent disposition supplied in the prose reply.' })),
    condition: null, nextStep: null }, attempt, handoff, false);
  } catch (error) {
    const detail = ['Unrepresentable review field', 'Review exceeds the complete-round transport limit', 'Incomplete finding accounting',
      'Resolution is not verifiable', 'Duplicate review entry', 'Review verdict contradicts its evidence'].includes(error.message)
      ? error.message : 'Review contract is incomplete or inconsistent';
    return unavailableRound(attempt, handoff, detail);
  }
}

export function roundReceipt(attempt, handoff, response, saved = false) {
  const { receipt, status, reason } = response;
  if (status === 'passed') {
    if (!receipt || receipt.baseSha !== handoff.baseSha || receipt.planFingerprint !== handoff.planFingerprint ||
        !Object.keys(receipt).every((key) => ['baseSha', 'planFingerprint', 'accepted', 'source', 'review', 'capabilityCheck'].includes(key))) return;
    if (!saved && attempt.capabilityProtocol && receipt.capabilityCheck !== digest(attempt.inputs['draft-plan'].capabilityAssessment)) return;
  } else if (status !== 'blocked' || receipt || typeof reason !== 'string' || !reason.trim()) return;
  const review = privateRound(attempt, handoff, response, saved);
  const capabilityCheck = receipt?.capabilityCheck ?? (status === 'blocked' && attempt.capabilityProtocol
    ? digest(attempt.inputs['draft-plan']?.capabilityAssessment) : undefined);
  return { baseSha: handoff.baseSha, planFingerprint: handoff.planFingerprint, accepted: review.verdict === 'accepted',
    source: 'Controller-verified private critique handoff', ...(capabilityCheck !== undefined ? { capabilityCheck } : {}), review };
}

export function holdRound(attempt, handoff, receipt) {
  const { findings, advisories, dispositions } = receipt.review;
  const fields = ({ id, ...item }) => item;
  const review = canonicalRound({
    verdict: 'external',
    findings: findings.map(fields),
    advisories: advisories.map(fields),
    dispositions,
    condition: roundAccess,
    nextStep: accessNextStep,
  }, attempt, handoff, false, true);
  return { ...receipt, accepted: false, review };
}

export function recordRound(state, round) {
  const previous = [...state.open.keys()];
  if (round.verdict !== 'unavailable') {
    for (const item of round.dispositions) if (item.state === 'resolved') state.open.delete(item.id);
    for (const item of round.findings) {
      if (!state.causes.has(item.id)) state.causes.set(item.id, item.cause);
      state.open.set(item.id, item);
    }
  }
  state.latest = round;
  const current = [...state.open.keys()].sort();
  const identity = digest(current);
  const causes = [...new Set(current.map((id) => state.causes.get(id)))];
  const repeated = state.seen.has(identity) || previous.length === current.length &&
    current.every((id) => previous.includes(id));
  state.seen.add(identity);
  return { causes, repeated };
}
