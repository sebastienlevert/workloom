import { digest } from './journal.mjs';

export const capabilityVersion = 1;
export const unavailableHold = 'The phase is blocked; no verified diagnostic detail is available.';
export const capabilityHold = 'The phase is blocked on a classified prerequisite.';
export const unresolvedCapability = 'The required attempt-bound native evidence is unavailable. Prior dispatch may have effects; no replay was started.';
const capabilities = {
  'decision-only-execution': {
    label: 'Decision-only execution',
    path: 'native-read-only',
    action: 'Host owner: supply a supported read-only observation of runtime enforcement for this phase.',
  },
  'native-phase-access': {
    label: 'Native phase access',
    path: 'native-read-only',
    action: 'Host owner: verify the required native capability and authorized access for this phase.',
  },
};
const categories = {
  'missing-capability': ['capability-absent', 'capability-support'],
  'denied-permission': ['permission-denied', 'authorized-access'],
  policy: ['policy-gate', 'policy-approval', 'Policy owner: resolve the applicable policy on the original candidate.'],
  validation: ['validation-gate', 'passing-validation', 'Validation owner: verify the required checks on the exact candidate.'],
  review: ['review-gate', 'required-review', 'Review owner: obtain the required review evidence for the exact candidate.'],
  scope: ['scope-mismatch', 'original-scope', 'Coordinator: recheck the original issue, plan, authority and base without writing.'],
  candidate: ['candidate-mismatch', 'bound-candidate', 'Coordinator: reconcile the reserved candidate without writing.'],
};
const labels = {
  'capability-absent': 'Capability unavailable', 'permission-denied': 'Permission denied',
  'declaration-only': 'Declaration validation is not runtime enforcement', 'no-observation': 'No supported observation was established',
  'no-native-verifier': 'The runner has no independent native verifier for this attempt',
  'policy-gate': 'Policy gate not satisfied', 'validation-gate': 'Validation gate not satisfied',
  'review-gate': 'Review gate not satisfied', 'scope-mismatch': 'Scope evidence did not match',
  'candidate-mismatch': 'Candidate evidence did not match', 'triage-comparison': 'The checked Triage receipt and private plan inventory differ',
};
const proof = {
  'capability-support': 'supported capability', 'authorized-access': 'authorized access',
  'runtime-enforcement': 'runtime enforcement', 'native-observation': 'read-only native observation',
  'policy-approval': 'applicable policy clearance', 'passing-validation': 'passing validation',
  'required-review': 'required review', 'original-scope': 'original scope verification',
  'bound-candidate': 'bound candidate verification', 'plan-inventory': 'required prerequisite in the private plan inventory',
};
const consumingPhases = new Set(['triage', 'draft-plan', 'draft-critique', 'revalidate-base', 'plan', 'implement', 'validate',
  'review', 'publish-review', 'correct', 'revalidate', 're-review', 'publish-re-review', 'proof', 'assess',
  'ready-check', 'ready', 'verify-ready', 'merge-check', 'ship', 'verify-merge']);
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const exact = (value, fields) => object(value) && Object.keys(value).length === fields.length &&
  fields.every((name) => Object.hasOwn(value, name));
const sha256 = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const capabilityCode = (value) => typeof value === 'string' && Object.hasOwn(capabilities, value);
const diagKeys = ['version', 'kind', 'prerequisite', 'evidence', 'missing'];
const dispositions = {
  'access-unavailable': ['missing-capability', 'denied-permission', 'unverified-enforcement', 'unverified-prerequisite'],
  'gate-blocked': ['missing-capability', 'denied-permission', 'unverified-enforcement', 'unverified-prerequisite',
    'policy', 'validation', 'review'],
  'scope-changed': ['scope'], 'candidate-changed': ['candidate'],
};

export function workerDiagnostic(value, disposition) {
  if (!exact(value, diagKeys) || value.version !== capabilityVersion || typeof disposition !== 'string' ||
    !Object.hasOwn(dispositions, disposition) || !dispositions[disposition].includes(value.kind)) return;
  const { kind, prerequisite, evidence, missing } = value;
  if (kind === 'unverified-enforcement') {
    if (prerequisite !== 'decision-only-execution' || !['declaration-only', 'no-observation'].includes(evidence) ||
      missing !== 'runtime-enforcement') return;
  } else if (kind === 'unverified-prerequisite') {
    if (!capabilityCode(prerequisite) || (disposition === 'access-unavailable' && prerequisite !== 'native-phase-access') ||
      evidence !== 'no-observation' || missing !== 'native-observation') return;
  } else {
    const rule = Object.hasOwn(categories, kind) && categories[kind];
    if (!rule || evidence !== rule[0] || missing !== rule[1] ||
      !(rule[2] ? prerequisite === kind : capabilityCode(prerequisite))) return;
  }
  return { version: capabilityVersion, kind, prerequisite, evidence, missing };
}

const reference = (attempt, token) => digest([attempt.attemptId, attempt.binding, token]);
export function bindWorkerDiagnostic(attempt, token, value, disposition) {
  if (!attempt.capabilityProtocol) return;
  const checked = workerDiagnostic(value, disposition);
  if (checked) return { ...checked, disposition, reference: reference(attempt, token) };
}

export function verifyWorkerDiagnostic(attempt, value, token) {
  if (!attempt.capabilityProtocol || !exact(value, [...diagKeys, 'disposition', 'reference']) ||
    !sha256(value.reference) || token !== undefined && value.reference !== reference(attempt, token)) return;
  const { disposition, reference: evidenceRef, ...codes } = value;
  if (workerDiagnostic(codes, disposition)) return { ...codes, disposition, reference: evidenceRef };
}

export function validAssessment(value, { draft = false, acceptance } = {}) {
  const keys = ['acceptanceSha256', 'prerequisites', ...(draft ? ['deliverables'] : [])];
  return exact(value, keys) && sha256(value.acceptanceSha256) &&
    (acceptance === undefined || value.acceptanceSha256 === acceptance) &&
    Array.isArray(value.prerequisites) && value.prerequisites.length <= 8 &&
    value.prerequisites.every((item) => exact(item, ['capability', 'phase', ...(draft ? ['path'] : [])]) &&
      capabilityCode(item.capability) && consumingPhases.has(item.phase) &&
      (!draft || ['unavailable', capabilities[item.capability].path].includes(item.path))) &&
    new Set(value.prerequisites.map(({ capability, phase }) => `${capability}:${phase}`)).size === value.prerequisites.length &&
    (!draft || Array.isArray(value.deliverables) && value.deliverables.length <= Object.keys(capabilities).length &&
      value.deliverables.every((item) => exact(item, ['capability', 'check']) && capabilityCode(item.capability) &&
        item.check === 'post-implementation') &&
      new Set(value.deliverables.map(({ capability }) => capability)).size === value.deliverables.length);
}

export function missingInventory(triage, draft) {
  return triage.prerequisites.find(({ capability, phase }) => !draft.prerequisites.some((item) =>
    item.capability === capability && item.phase === phase));
}

export function inventoryDiagnostic(attempt, capability) {
  return { version: capabilityVersion, kind: 'unverified-prerequisite', prerequisite: capability,
    evidence: 'triage-comparison', missing: 'plan-inventory', reference: reference(attempt, 'inventory') };
}

export function unavailablePathDiagnostic(attempt, capability) {
  const enforcement = capability === 'decision-only-execution';
  return { version: capabilityVersion, kind: enforcement ? 'unverified-enforcement' : 'unverified-prerequisite',
    prerequisite: capability, evidence: 'no-observation', missing: enforcement ? 'runtime-enforcement' : 'native-observation',
    reference: reference(attempt, 'path') };
}

function noNativeVerifier(attempt, capability, boundary) {
  // The native API cannot verify either capability independently. A worker's
  // declaration of a read-only path does not establish runner support.
  return { ...unavailablePathDiagnostic(attempt, capability), evidence: 'no-native-verifier',
    reference: reference(attempt, boundary) };
}

export function publicationCapabilityDiagnostic(attempt) {
  if (!attempt.capabilityProtocol || attempt.phase !== 'plan') return;
  const required = attempt.inputs['draft-plan']?.capabilityAssessment?.prerequisites[0];
  if (required) return { ...noNativeVerifier(attempt, required.capability, 'publication-feasibility'), consumingPhase: required.phase };
}

export function runtimeCapabilityDiagnostic(attempt, receipt) {
  if (!attempt.capabilityProtocol) return;
  const { inputs, phase } = attempt;
  const refreshedAssessment = phase === 'revalidate-base' ? receipt?.triage?.capabilityAssessment : receipt?.capabilityAssessment;
  const required = [inputs.triage?.capabilityAssessment, inputs['draft-plan']?.capabilityAssessment,
    inputs.plan?.capabilityAssessment, refreshedAssessment]
    .flatMap((assessment) => assessment?.prerequisites ?? []).find((item) => item.phase === phase);
  if (required) return noNativeVerifier(attempt, required.capability, 'runtime-verification');
}

// Only controller-built or revalidated records reach this presentation boundary.
export function projectDiagnostic(value) {
  if (!value) return;
  const { disposition, consumingPhase, ...codes } = value;
  const { kind, prerequisite, evidence, missing } = codes;
  const capability = capabilities[prerequisite];
  const preflight = evidence === 'no-native-verifier';
  const provenance = disposition ? 'worker-reported' : preflight ? 'controller-gate' : 'checked-assessment';
  const actor = disposition ? 'Worker reports' : preflight ? 'Controller could not verify' : 'Checked planning evidence shows';
  let subject = capability?.label ?? ({ policy: 'Policy', validation: 'Validation', review: 'Review',
    scope: 'Original scope', candidate: 'Bound candidate' })[prerequisite];
  if (preflight && consumingPhases.has(consumingPhase)) subject += ` (required by ${consumingPhase})`;
  const action = ({
    'plan-inventory': 'Planning owner: reconcile the exact private plan with the Triage prerequisite before publication.',
    'capability-support': 'Host owner: verify that the required capability is supported for this phase.',
    'authorized-access': 'Permission owner: reconcile authorized phase access without widening scope or bypassing controls.',
  })[missing] ?? capability?.action ?? categories[kind][2];
  return { ...codes, provenance, message: `${actor}: ${subject}. ${labels[evidence]}. Missing evidence: ${proof[missing]}.`, action };
}

export const holdDiagnosticSchema = {
  type: 'object', properties: {
    version: { const: capabilityVersion }, kind: { type: 'string' }, prerequisite: { type: 'string' },
    evidence: { type: 'string' }, missing: { type: 'string' },
  },
};

export const diagnosticInstructions =
  'On a settled substantive hold only, optionally return holdDiagnostic {version:1, kind, prerequisite, evidence, missing} alongside the existing status, reason and start/handoff token. Never use it for uncertain effects, unusable starts/handoffs, base movement, or recovery eligibility. For unverified decision-only enforcement use unverified-enforcement, decision-only-execution, declaration-only or no-observation, runtime-enforcement. For unavailable native observation use unverified-prerequisite, native-phase-access, no-observation, native-observation. For capability absence use missing-capability, decision-only-execution or native-phase-access, capability-absent, capability-support; for actual denial use denied-permission, the capability, permission-denied, authorized-access. Other tuples (kind and prerequisite, evidence, missing): policy/policy-gate/policy-approval; validation/validation-gate/passing-validation; review/review-gate/required-review; scope/scope-mismatch/original-scope; candidate/candidate-mismatch/bound-candidate. Use the corresponding blocked disposition outside private Critique. Do not supply raw evidence IDs, provenance or prose in the diagnostic.';
