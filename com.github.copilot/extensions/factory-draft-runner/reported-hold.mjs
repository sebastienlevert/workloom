import { digest } from './journal.mjs';

const managers = 'npm|pnpm|yarn|bun';
const subscripts = 'test:(?:component|unit|integration|e2e|browser)';
const scripts = subscripts + '|test|validate|lint|typecheck|build';
const testScripts = new RegExp('^(?:' + scripts + ')$');
const componentScripts = new RegExp('^' + subscripts + '$');
const categories = { storybook: 'Storybook', unit: 'unit', integration: 'integration',
  browser: 'browser', 'end-to-end': 'end-to-end', component: 'component' };
const command = (options = scripts) => '\\b(' + managers + ')\\s+(?:run\\s+)?(' + options + ')\\b(?![\\w:-])';
const fullGate = new RegExp('\\b(full|required)\\s+(?:test(?:\\s+(?:suite|gate))?\\s*\\(?\\s*)?' +
  command() + '[\\s)]*(?:has\\s+)?(?:failed|did not pass)\\b', 'g');
const componentGate = new RegExp('\\b(?:in|at|during|on)\\s+' + command(subscripts), 'g');
const category = new RegExp('\\b(' + Object.keys(categories).join('|') + ')\\s+(?:test|suite|check|failure)\\b', 'g');
const credential = /\b(?:passcode|password|passphrase|secret|token|credential|authorization|recovery phrase|(?:api|access|private)[ -]?key)s?\b|\b(?:gh[pousr]_|github_pat_|sk-|xox[baprs]-|AKIA|ASIA|eyJ)[\w-]+|[a-z0-9_+=-]{24,}/i;
const unsafe = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}<>[\]{}|\\\/@&*~]|(?:^|\s)(?:[-+>]\s|#{1,6}\s)|\b(?:https?|ssh|file|data|mailto|www)[.:]|\b(?:trace|debug|info|warn|error|fatal):/iu;
const contrary = /\b(?:not|never|no|without|isn't|wasn't|didn't|would|might|could|may|previously|historical(?:ly)?|example|hypothetical|actually|instead|passed|succeeded)\b/;
const compatible = {
  'test-gate': 'validation', 'owner-choice': 'policy', 'policy-approval': 'policy',
  dependency: null, 'review-evidence': 'review', 'resume-coverage': 'review', 'proof-evidence': null,
};
const unique = (values) => [...new Map(values.map((item) => [JSON.stringify(item), item])).values()];

function project(reason) {
  if (typeof reason !== 'string' || reason.length > 1024 || unsafe.test(reason) || credential.test(reason)) return;
  const clauses = reason.toLowerCase().replace(/\x60/g, '')
    .split(/[.!?;](?:\s+|$)/).map((clause) => clause.trim());
  const details = [];
  for (const clause of clauses) {
    const gates = [...clause.matchAll(fullGate)], components = [...clause.matchAll(componentGate)];
    const names = unique([...clause.matchAll(category)].map((match) => match[1]));
    if (gates.length === 1 && components.length <= 1 && names.length <= 1 &&
      !contrary.test(clause.replace('did not pass', 'failed')) &&
      (!names.length || (components[0]?.index ?? -1) < clause.lastIndexOf(names[0])) &&
      (!components.length || components[0][1] === gates[0][2] && components[0].index > gates[0].index)) {
      details.push({ kind: 'test-gate', coverage: gates[0][1], manager: gates[0][2], script: gates[0][3],
        ...(components.length ? { component: components[0][2] } : {}), ...(names.length ? { category: names[0] } : {}) });
    }
    if (/\b(?:one|single)\s+(?:owner\s+)?(?:confirmation|approval|consent)\b/.test(clause) &&
      /\b(?:all|every)\s+eligible\s+requests?\b/.test(clause) && /\bbounded\s+recovery\s+window\b/.test(clause) &&
      /\b(?:or|versus|vs)\b/.test(clause) &&
      /\b(?:(?:approve|confirm)\s+each\s+held\s+request\s+individually|(?:separate|individual|per-request)\s+(?:owner\s+)?(?:approval|confirmation|consent)\s+for\s+each\s+held\s+request)\b/.test(clause) &&
      !/\b(?:not|never|already|resolved|decided|approved|instead|neither|unrelated)\b/.test(clause)) details.push({ kind: 'owner-choice' });
    const affirmative = clause.replace('does not cover', 'omits');
    if (contrary.test(affirmative)) continue;
    if (/\b(?:plan|tests?|coverage)\b/.test(clause) &&
      /\b(?:missing|lacks?|omits?|fails? to (?:cover|test))\b/.test(affirmative) &&
      /\binterrupted\s+write\b.*\b(?:resume|resuming|reconciliation)\b/.test(clause)) details.push({ kind: 'resume-coverage' });
    if (/\b(?:maintainer sign[- ]off|policy approval)\b.*\b(?:missing|required|pending)\b|\b(?:missing|required|pending)\s+(?:maintainer sign[- ]off|policy approval)\b/.test(clause))
      details.push({ kind: 'policy-approval' });
    if (/\b(?:blocking\s+)?dependenc(?:y|ies)\s+(?:must merge first|(?:is|are|remain(?:s)?) (?:open|unmerged))\b/.test(clause))
      details.push({ kind: 'dependency' });
    if (/\b(?:missing|required|pending)\s+(?:independent\s+)?review\s+(?:evidence|receipt)\b|\b(?:independent\s+)?review\s+(?:evidence|receipt)\s+(?:is\s+)?(?:missing|required|pending)\b/.test(clause))
      details.push({ kind: 'review-evidence' });
    if (/\b(?:missing|required)\s+(?:exact|current)[ -]head\s+proof\b|\b(?:exact|current)[ -]head\s+proof\s+(?:is\s+)?(?:missing|required)\b/.test(clause))
      details.push({ kind: 'proof-evidence' });
  }
  const [detail, other] = unique(details);
  if (!detail || other) return;
  // Another mention of the gate can qualify or contradict the apparent failure.
  if (detail.kind === 'test-gate' && clauses.filter((clause) =>
    new RegExp('\\b' + detail.manager + '\\s+(?:run\\s+)?(?:' +
      [detail.script, detail.component].filter(Boolean).join('|') + ')\\b').test(clause)).length > 1) return;
  if (detail.kind !== 'test-gate' && clauses.some((clause) => /\b(?:already|no longer|actually|instead)\b/.test(clause))) return;
  return detail;
}

function validSlots(slots, diagnostic) {
  if (!slots || typeof slots !== 'object' || typeof slots.kind !== 'string' || !Object.hasOwn(compatible, slots.kind) ||
    diagnostic && diagnostic.kind !== compatible[slots.kind]) return false;
  if (slots.kind !== 'test-gate') return Object.keys(slots).length === 1;
  return Object.keys(slots).every((key) => ['kind', 'coverage', 'manager', 'script', 'component', 'category'].includes(key)) &&
    ['full', 'required'].includes(slots.coverage) && managers.split('|').includes(slots.manager) &&
    typeof slots.script === 'string' && testScripts.test(slots.script) &&
    (slots.component === undefined || typeof slots.component === 'string' && componentScripts.test(slots.component)) &&
    (slots.category === undefined || typeof slots.category === 'string' && Object.hasOwn(categories, slots.category));
}

const reference = (attempt, token, slots) =>
  digest([attempt.attemptId, attempt.binding, attempt.scope.baseSha, token, slots]);

export function bindReportedHold(attempt, token, reason, diagnostic) {
  const slots = project(reason);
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
      return prefix + ': ' + slots.coverage + ' ' + cmd(slots.script) + ' failed' +
        (slots.component ? ' in ' + cmd(slots.component) : '') + (slots.category ? ' (' + categories[slots.category] + ' test)' : '') + '.';
    }
    case 'owner-choice': return prefix + ' an unresolved owner decision: one confirmation for all eligible requests in the bounded recovery window, or separate approval for each held request.';
    case 'resume-coverage': return prefix + ' missing coverage of an interrupted write followed by resume.';
    case 'policy-approval': return prefix + ' missing policy approval or maintainer sign-off.';
    case 'dependency': return prefix + ' a blocking dependency that must merge first.';
    case 'review-evidence': return prefix + ' missing required independent review evidence.';
    case 'proof-evidence': return prefix + ' missing exact-head proof.';
  }
}

export function reportedHoldAction(value) {
  return {
    'owner-choice': 'Record the owner’s choice on the original issue.',
    'test-gate': 'Inspect the reserved checkout and obtain a passing full gate there before seeking authorized continuation.',
    'resume-coverage': 'Resolve the interrupted-write and resume coverage gap before implementation.',
    dependency: 'Resolve the blocking dependency on the original issue.',
    'policy-approval': 'Obtain the applicable policy approval on the original candidate.',
    'review-evidence': 'Obtain the required independent review for the exact candidate.',
    'proof-evidence': 'Recover the proof for the exact candidate head.',
  }[value?.slots?.kind];
}
