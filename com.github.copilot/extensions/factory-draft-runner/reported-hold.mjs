import { digest } from './journal.mjs';

const managers = ['npm', 'pnpm', 'yarn', 'bun'];
const subscripts = ['test:component', 'test:unit', 'test:integration', 'test:e2e', 'test:browser'];
const scripts = [...subscripts, 'test', 'validate', 'lint', 'typecheck', 'build'];
const categories = { storybook: 'Storybook', unit: 'unit', integration: 'integration',
  browser: 'browser', 'end-to-end': 'end-to-end', component: 'component' };
const command = (options = scripts) => '(' + managers.join('|') + ')\\s+(?:run\\s+)?(' + options.join('|') + ')';
const category = '(' + Object.keys(categories).join('|') + ')';
const testGate = new RegExp('^(?:(full|required)\\s+)?(?:test(?:\\s+(?:suite|gate))?\\s*\\(?\\s*)?' +
  command() + '(?:\\s*\\))?\\s+(?:has\\s+)?(?:failed|did not pass)' +
  '(?:\\s+(?:in|at|during|on)\\s+' + command(subscripts) + ')?' +
  '(?:\\s+\\(' + category + '\\s+(?:test|suite|check)\\)|\\s+due to (?:a |an )?(?:pre-existing )?' +
  category + '\\s+(flake|failure)(?: in [a-z0-9_-]{1,80}\\.stories\\.[jt]sx?)?)?$');
const compatible = {
  'test-gate': 'validation', 'owner-choice': 'policy', 'policy-approval': 'policy',
  dependency: null, 'review-evidence': 'review', 'resume-coverage': 'review', 'proof-evidence': null,
  'acceptance-missing': null, 'issue-access-denied': 'denied-permission',
};
const coverage = ['full', 'required', 'reported'];
const access = ['read', 'write', 'unspecified'];
const schemaFields = { coverage, manager: managers, script: scripts, component: subscripts,
  category: Object.keys(categories), cause: ['suspected-flake'], access };
const currentKinds = Object.keys(compatible).filter((kind) => !['owner-choice', 'resume-coverage'].includes(kind));
const typedReason = 'See currentBlocker.';
export const currentBlockerSchema = {
  type: 'object', required: ['kind'], additionalProperties: false,
  properties: Object.fromEntries(Object.entries({ kind: currentKinds, ...schemaFields })
    .map(([key, values]) => [key, { type: 'string', enum: values }])),
};
export const currentBlockerInstructions = [
  `For a concrete prerequisite still unsatisfied at settlement, optionally give reason "${typedReason}" and a currentBlocker object.`,
  'Use kind "acceptance-missing" for missing acceptance criteria or "issue-access-denied" with access "read", "write" or "unspecified".',
  'Use "test-gate" with coverage "full", "required" or "reported", manager, script and optionally component, category and cause "suspected-flake" (requires category).',
  'Use "policy-approval", "dependency", "review-evidence", or "proof-evidence" for missing approval, a dependency that must merge, missing required independent review, or missing current-head proof, respectively. These kinds take no extra fields.',
  'Never classify a resolved, historical or uncertain failure as a current blocker. Omit currentBlocker when no code fits. Do not include filenames, raw logs or credentials.',
].join(' ');

function projectLegacy(reason) {
  if (typeof reason !== 'string' || reason.length > 1024 || /[^\x20-\x7e]/.test(reason)) return;
  // Match the entire legacy statement; a later clause can retract or qualify a failure.
  const text = reason.trim().toLowerCase().replace(/\x60/g, '').replace(/[.!?]$/, '');
  const gate = testGate.exec(text);
  if (gate) {
    const [, extent, manager, script, componentManager, component, suite, causalSuite, cause] = gate;
    if (componentManager && componentManager !== manager) return;
    return { kind: 'test-gate', coverage: extent ?? 'reported', manager, script, ...(component && { component }),
      ...(suite || causalSuite ? { category: suite ?? causalSuite } : {}),
      ...(cause === 'flake' && { cause: 'suspected-flake' }) };
  }
  if (/^(?:issue |the (?:original )?issue(?:'s)? )?acceptance criteria (?:are missing|are absent|were not provided)$/.test(text))
    return { kind: 'acceptance-missing' };
  const denied = /^(?:permission denied (?:to |while (?:trying to )?)(read(?:ing)?|writ(?:e|ing))(?: to)? the (?:original )?issue|issue (?:(read|write) )?(?:access|permission) (?:was |is )?denied|issue-access permission denial)$/.exec(text);
  if (denied) {
    const operation = denied[1] ?? denied[2];
    return { kind: 'issue-access-denied', access: operation ? operation.startsWith('read') ? 'read' : 'write' : 'unspecified' };
  }
  if (/^(?:issue #[1-9]\d* leaves owner consent open: )?may one confirmation dispatch every eligible request in a bounded recovery window, or must the owner approve each held request individually$/.test(text))
    return { kind: 'owner-choice' };
  if (/^(?:the )?plan (?:lacks coverage for|does not cover|omits) an interrupted write followed by (?:resume|reconciliation)$/.test(text))
    return { kind: 'resume-coverage' };
  if (/^(?:(?:maintainer sign[- ]off|policy approval) (?:is )?(?:missing|required|pending)|(?:missing|required|pending) (?:maintainer sign[- ]off|policy approval))$/.test(text))
    return { kind: 'policy-approval' };
  if (/^(?:blocking )?dependenc(?:y|ies) (?:must merge first|(?:is|are|remain(?:s)?) (?:open|unmerged))$/.test(text))
    return { kind: 'dependency' };
  if (/^(?:(?:missing|required|pending) (?:independent )?review (?:evidence|receipt)|(?:independent )?review (?:evidence|receipt) (?:is )?(?:missing|required|pending))$/.test(text))
    return { kind: 'review-evidence' };
  if (/^(?:(?:missing|required) (?:exact|current)[ -]head proof|(?:exact|current)[ -]head proof (?:is )?(?:missing|required))$/.test(text))
    return { kind: 'proof-evidence' };
}

function validSlots(slots, diagnostic) {
  if (!slots || typeof slots !== 'object' || Array.isArray(slots) ||
    !Object.hasOwn(slots, 'kind') || typeof slots.kind !== 'string' || !Object.hasOwn(compatible, slots.kind) ||
    diagnostic && diagnostic.kind !== compatible[slots.kind]) return false;
  if (slots.kind === 'issue-access-denied') {
    return Object.keys(slots).length === 2 && Object.hasOwn(slots, 'access') && access.includes(slots.access);
  }
  if (slots.kind !== 'test-gate') return Object.keys(slots).length === 1;
  return ['coverage', 'manager', 'script'].every((key) => Object.hasOwn(slots, key)) &&
    Object.keys(slots).every((key) => key === 'kind' || key !== 'access' && Object.hasOwn(schemaFields, key) &&
      schemaFields[key].includes(slots[key])) && (slots.cause === undefined || slots.category !== undefined);
}

const reference = (attempt, token, slots) =>
  digest([attempt.attemptId, attempt.binding, attempt.scope.baseSha, token, slots]);

export function bindReportedHold(attempt, token, reason, diagnostic, currentBlocker) {
  const slots = currentBlocker === undefined ? projectLegacy(reason)
    : reason === typedReason && currentKinds.includes(currentBlocker?.kind) ? currentBlocker : undefined;
  if (validSlots(slots, diagnostic)) return { version: 1, slots, reference: reference(attempt, token, slots) };
}

export function verifyReportedHold(attempt, value, diagnostic, token) {
  return value?.version === 1 && Object.keys(value).length === 3 && validSlots(value.slots, diagnostic) &&
    typeof value.reference === 'string' && /^[a-f0-9]{64}$/.test(value.reference) &&
    (token === undefined || value.reference === reference(attempt, token, value.slots));
}

export function reportedHoldText(value, owner) {
  const slots = value?.slots;
  if (!validSlots(slots)) return;
  const prefix = owner + ' worker reports';
  switch (slots.kind) {
    case 'test-gate': {
      const cmd = (script) => slots.manager + (slots.manager === 'npm' && script !== 'test' ? ' run ' : ' ') + script;
      return prefix + ': ' + (slots.coverage === 'reported' ? '' : slots.coverage + ' ') + cmd(slots.script) + ' failed' +
        (slots.component ? ' in ' + cmd(slots.component) : '') +
        (slots.category ? ' (' + (slots.cause ? 'suspected ' : '') + categories[slots.category] +
          (slots.cause ? ' flake)' : ' test)') : '') + '.';
    }
    case 'owner-choice': return prefix + ' an unresolved owner decision: one confirmation for all eligible requests in the bounded recovery window, or separate approval for each held request.';
    case 'resume-coverage': return prefix + ' missing coverage of an interrupted write followed by resume.';
    case 'policy-approval': return prefix + ' missing policy approval or maintainer sign-off.';
    case 'dependency': return prefix + ' a blocking dependency that must merge first.';
    case 'review-evidence': return prefix + ' missing required independent review evidence.';
    case 'proof-evidence': return prefix + ' missing exact-head proof.';
    case 'acceptance-missing': return prefix + ' that acceptance criteria are missing from the original issue.';
    case 'issue-access-denied': return prefix + ' denied ' +
      (slots.access === 'unspecified' ? '' : slots.access + ' ') + 'access to the original issue.';
  }
}

export function reportedHoldAction(value) {
  if (!validSlots(value?.slots)) return;
  return {
    'owner-choice': 'Record the owner’s choice on the original issue.',
    'test-gate': 'Inspect the reserved checkout and obtain a passing full gate there before seeking authorized continuation.',
    'resume-coverage': 'Resolve the interrupted-write and resume coverage gap before implementation.',
    dependency: 'Resolve the blocking dependency on the original issue.',
    'policy-approval': 'Obtain the applicable policy approval on the original candidate.',
    'review-evidence': 'Obtain the required independent review for the exact candidate.',
    'proof-evidence': 'Recover the proof for the exact candidate head.',
    'acceptance-missing': 'Add verifiable acceptance criteria to the original issue.',
    'issue-access-denied': 'Restore the required access for the bound actor on the original issue.',
  }[value?.slots?.kind];
}
