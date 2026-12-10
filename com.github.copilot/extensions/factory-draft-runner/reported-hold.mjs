import { digest } from './journal.mjs';

const packageManagers = ['npm', 'pnpm', 'yarn', 'bun'];
const managers = [...packageManagers, 'cargo', 'go', 'dotnet', 'pytest'];
const subscripts = ['test:component', 'test:unit', 'test:integration', 'test:e2e', 'test:browser'];
const scripts = [...subscripts, 'test', 'validate', 'lint', 'typecheck', 'build'];
const categories = { storybook: 'Storybook', unit: 'unit', integration: 'integration',
  browser: 'browser', 'end-to-end': 'end-to-end', component: 'component' };
const services = { postgresql: 'PostgreSQL', mysql: 'MySQL', sqlite: 'SQLite', redis: 'Redis', mongodb: 'MongoDB' };
const legacyStorySuffix = '(?: in [a-z0-9_-]{1,80}\\.stories\\.[jt]sx?)?';
const command = (options = scripts) => '(' + packageManagers.join('|') + ')\\s+(?:run\\s+)?(' + options.join('|') + ')';
const category = '(' + Object.keys(categories).join('|') + ')';
const testGate = new RegExp('^(?:(full|required)\\s+)?(?:test(?:\\s+(?:suite|gate))?\\s*\\(?\\s*)?' +
  command() + '(?:\\s*\\))?\\s+(?:has\\s+)?(?:failed|did not pass)' +
  '(?:\\s+(?:in|at|during|on)\\s+' + command(subscripts) + ')?' +
  '(?:\\s+\\(' + category + '\\s+(?:test|suite|check)\\)|\\s+due to (?:a |an )?(?:pre-existing )?' +
  category + '\\s+(flake|failure)' + legacyStorySuffix + ')?$');
const nestedFlakePattern = new RegExp('^(?:(full|required) )?' + command() +
  ' (?:failed|did not pass) because (?:' + command(subscripts) + '|(' + subscripts.join('|') + ')) ' +
  '(?:had|hit|encountered) (?:an? )?(?:pre-existing )?' + category + ' (flake|failure)' +
  legacyStorySuffix + '$');
const compatible = {
  'test-gate': ['validation'], 'owner-choice': ['policy'], 'policy-approval': ['policy'],
  dependency: ['policy', 'validation', 'review', 'scope'], 'review-evidence': ['review'], 'resume-coverage': ['review'],
  'proof-evidence': ['validation', 'review', 'policy'], 'acceptance-missing': ['scope', 'review', 'policy'],
  'issue-access-denied': ['denied-permission'],
};
const prerequisites = {
  'integration-database-unavailable': ['validation', 'Integration tests failed because the database is unavailable',
    'Restore the test database and obtain passing validation for the exact candidate.'],
  'service-connection-refused': ['validation', null,
    'Restore the reported service connection and recheck the original prerequisite.'],
  'validation-environment-unavailable': ['validation', 'The validation environment is unavailable'],
  'validation-failed': ['validation', 'Required validation did not pass'],
  'architecture-dependency-rule': ['validation', 'The architecture check failed a dependency rule'],
  'typescript-declaration-missing': ['validation', 'TypeScript compilation is blocked by a missing declaration'],
  'node-version-unsupported': ['validation', 'The installed Node.js version does not meet the requirement',
    'Use the repository-required Node.js version and rerun the required gate on the exact candidate.'],
  'issue-closed': ['scope', 'The original issue is closed',
    'Verify whether the issue is already resolved. If work is still required, have the owner reopen the original issue before continuing.'],
  'coverage-threshold-not-met': ['validation', 'The coverage threshold was not met'],
  'branch-coverage-threshold-not-met': ['validation', 'The branch coverage threshold was not met'],
  'reconnect-test-missing': ['review', 'The plan is missing a reconnect test'],
  'required-test-missing': ['review', 'A required test is missing'],
  'review-finding-open': ['review', 'A required review finding remains open'],
  'policy-evidence-missing': ['policy', 'Required policy evidence is missing',
    'Verify the applicable policy and obtain the required evidence.'],
  'owner-decision-missing': ['policy', 'A required owner decision is missing',
    'Record the required decision on the original issue.'],
  'migration-approach-undecided': ['policy', 'No migration approach has been selected',
    'Record the selected migration approach and its acceptance criteria on the original issue.'],
  'target-api-version-missing': ['scope', 'The target API version is unspecified',
    'Record the supported target API version and compatibility requirements on the original issue.'],
  'acceptance-evidence-missing': ['review', 'Required acceptance evidence is missing',
    'Provide the missing verification evidence against the original acceptance criteria.'],
  'dependency-unavailable': ['validation', 'A required dependency is unavailable',
    'Restore the required dependency before continuing.'],
};
const resourceConditions = {
  'disk-space': { exhausted: ['The runner has insufficient disk space',
    'Free or allocate space for the reserved checkout, then rerun the required check.'] },
  'package-lockfile': {
    'out-of-sync': ['The package lockfile is out of sync with the dependency manifest',
      'Reconcile the lockfile with the dependency manifest in the reserved checkout and rerun the required install and validation.'],
    missing: ['The required package lockfile is missing',
      'Restore or generate the required lockfile in the reserved checkout, then rerun the required install and validation.'],
  },
  'package-registry': { unavailable: ['The required package registry is unavailable',
    'Restore access to the required package registry and rerun the required install and validation.'] },
  'environment-variable': { missing: ['A required environment variable is missing',
    'Configure the required variable through the authorized environment, then rerun the required check.'] },
  'test-fixture': { missing: ['A required test fixture is missing',
    'Restore the required test fixture and rerun validation on the exact candidate.'] },
};
const coverage = ['full', 'required', 'reported'];
const access = ['read', 'write', 'unspecified'];
const schemaFields = { coverage, manager: managers, script: scripts, component: subscripts,
  category: Object.keys(categories), cause: ['suspected-flake'], access };
const currentKinds = [...Object.keys(compatible).filter((kind) => !['owner-choice', 'resume-coverage'].includes(kind)),
  'current-prerequisite', 'resource-condition'];
const coverageCodes = ['coverage-threshold-not-met', 'branch-coverage-threshold-not-met'];
export const currentBlockerSchema = {
  type: 'object', required: ['kind'], additionalProperties: false,
  properties: Object.fromEntries(Object.entries({ kind: currentKinds, ...schemaFields })
    .map(([key, values]) => [key, { type: 'string', enum: values }]).concat([
      ['code', { type: 'string', enum: Object.keys(prerequisites) }],
      ['threshold', { type: 'number', minimum: 0, maximum: 100 }],
      ['service', { type: 'string', enum: Object.keys(services) }],
      ['dependencyIssue', { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER }],
      ['resource', { type: 'string', enum: Object.keys(resourceConditions) }],
      ['condition', { type: 'string', enum: [...new Set(Object.values(resourceConditions).flatMap(Object.keys))] }],
    ])),
};
export const currentBlockerInstructions = [
  'For a concrete prerequisite still unsatisfied at settlement, give a currentBlocker object from the schema and set reason to "See currentBlocker.".',
  'Use kind "acceptance-missing" for missing acceptance criteria or "issue-access-denied" with access "read", "write" or "unspecified".',
  'Use "test-gate" with coverage "full", "required" or "reported", manager, script and optionally component, category and cause "suspected-flake" (requires category). For cargo, go, dotnet and pytest use script "test". Do not include test filenames.',
  'Use "dependency" for a dependency that must merge; optionally give dependencyIssue as the verified issue number in the original repository only. Use "policy-approval", "review-evidence", or "proof-evidence" for missing approval, missing required independent review, or missing current-head proof. Those three kinds take no extra fields.',
  `For other supported causes use kind "current-prerequisite" with one of these exact codes: ${Object.keys(prerequisites).join(', ')}. For "service-connection-refused", give service from the schema, never a hostname or instance. For a coverage threshold code only, optionally give the required threshold as a number from 0 through 100 with at most two decimal places.`,
  'If no specific blocker code fits, use kind "resource-condition" with only a resource and one of its supported conditions: ' +
    Object.entries(resourceConditions).map(([resource, conditions]) => `${resource} (${Object.keys(conditions).join(' or ')})`).join(', ') + '.',
  'Never include raw text, private identifiers, paths, logs, links, commands, or credentials in currentBlocker. Never classify a resolved, historical or uncertain failure as current. Omit currentBlocker if neither a specific code nor a resource condition fits safely.',
].join(' ');

const prerequisite = (code, threshold) => ({ kind: 'current-prerequisite', code,
  ...(threshold === undefined ? {} : { threshold }) });
const resourceCondition = (resource, condition) => ({ kind: 'resource-condition', resource, condition });

function projectLegacy(reason) {
  if (typeof reason !== 'string' || reason.length > 1024 || /[^\x20-\x7e]/.test(reason)) return;
  // Match the entire legacy statement; a later clause can retract or qualify a failure.
  const text = reason.trim().replace(/\x60/g, '').replace(/[.!?]$/, '').toLowerCase();
  const gate = testGate.exec(text);
  if (gate) {
    const [, extent, manager, script, componentManager, component, suite, causalSuite, cause] = gate;
    if (componentManager && componentManager !== manager) return;
    return { kind: 'test-gate', coverage: extent ?? 'reported', manager, script, ...(component && { component }),
      ...(suite || causalSuite ? { category: suite ?? causalSuite } : {}),
      ...(cause === 'flake' && { cause: 'suspected-flake' }) };
  }
  const nestedFlake = nestedFlakePattern.exec(text);
  if (nestedFlake) {
    const [, extent, manager, script, componentManager, qualified, bare, suite, cause] = nestedFlake;
    if (componentManager && componentManager !== manager) return;
    return { kind: 'test-gate', coverage: extent ?? 'reported', manager, script, component: qualified ?? bare,
      category: suite, ...(cause === 'flake' && { cause: 'suspected-flake' }) };
  }
  const nativeTest = /^(?:(full|required) )?(cargo test|go test|dotnet test|pytest) (?:failed|did not pass)$/.exec(text);
  if (nativeTest) return { kind: 'test-gate', coverage: nativeTest[1] ?? 'reported', manager: nativeTest[2].split(' ')[0], script: 'test' };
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
  const dependency = /^(?:(?:the )?implementation depends on issue #([1-9]\d{0,15}) being merged|issue #([1-9]\d{0,15}) must merge first)$/.exec(text);
  if (dependency) return { kind: 'dependency', dependencyIssue: Number(dependency[1] ?? dependency[2]) };
  if (/^(?:(?:missing|required|pending) (?:independent )?review (?:evidence|receipt)|(?:independent )?review (?:evidence|receipt) (?:is )?(?:missing|required|pending))$/.test(text))
    return { kind: 'review-evidence' };
  if (/^(?:(?:missing|required) (?:exact|current)[ -]head proof|(?:exact|current)[ -]head proof (?:is )?(?:missing|required))$/.test(text))
    return { kind: 'proof-evidence' };
  if (/^(?:the )?(?:original )?issue is closed$/.test(text)) return prerequisite('issue-closed');
  if (/^(?:the )?target api version (?:is missing|is unspecified|has not been specified)$/.test(text))
    return prerequisite('target-api-version-missing');
  if (/^(?:the )?owner (?:must|needs to) (?:choose|decide on) (?:a|the) migration approach$/.test(text))
    return prerequisite('migration-approach-undecided');
  if (text === 'integration tests failed because the database is unavailable')
    return prerequisite('integration-database-unavailable');
  const refused = /^([a-z]{1,16}) connection (?:was |is )?refused$/.exec(text);
  if (refused && Object.hasOwn(services, refused[1]))
    return { ...prerequisite('service-connection-refused'), service: refused[1] };
  if (/^(?:the )?plan is missing a reconnect test$/.test(text)) return prerequisite('reconnect-test-missing');
  if (/^(?:the )?architecture ?check failed (?:a|the) dependency rule$/.test(text))
    return prerequisite('architecture-dependency-rule');
  if (text === 'typescript compilation failed because a declaration is missing')
    return prerequisite('typescript-declaration-missing');
  if (/^node(?:\.js)? \d{1,3} is required but node(?:\.js)? \d{1,3} is installed$/.test(text))
    return prerequisite('node-version-unsupported');
  if (/^(?:enospc: )?(?:no space left on (?:the )?device|(?:the )?disk is full|out of disk space|insufficient disk space)$/.test(text))
    return resourceCondition('disk-space', 'exhausted');
  if (/^(?:npm ci (?:failed|is blocked) (?:because |due to ))?(?:an? |the )?(?:out-of-sync (?:package )?lockfile(?: (?:prevented|prevents|is blocking) npm ci)?|(?:package(?:-lock\.json| lockfile)|lockfile) is out of sync(?: with (?:the dependency manifest|package\.json))?)$/.test(text))
    return resourceCondition('package-lockfile', 'out-of-sync');
  const coverageGap = /^(branch )?coverage (?:(?:is |was )?below (?:the )?(?:required )?(\d{1,3}(?:\.\d{1,2})?)% threshold|threshold (?:was |is )?not met)$/.exec(text);
  if (coverageGap) {
    const [, branch, threshold] = coverageGap;
    return prerequisite(coverageCodes[branch ? 1 : 0], threshold === undefined ? undefined : Number(threshold));
  }
}

function validSlots(slots, diagnostic) {
  if (!slots || typeof slots !== 'object' || Array.isArray(slots) ||
    !Object.hasOwn(slots, 'kind') || typeof slots.kind !== 'string') return false;
  if (slots.kind === 'resource-condition') {
    const { resource, condition } = slots;
    return (!diagnostic || diagnostic.kind === 'validation') && Object.keys(slots).length === 3 &&
      Object.hasOwn(slots, 'resource') && typeof resource === 'string' && Object.hasOwn(resourceConditions, resource) &&
      Object.hasOwn(slots, 'condition') && typeof condition === 'string' && Object.hasOwn(resourceConditions[resource], condition);
  }
  if (slots.kind === 'current-prerequisite') {
    const { code, threshold } = slots;
    if (!Object.hasOwn(slots, 'code') || typeof code !== 'string' || !Object.hasOwn(prerequisites, code) ||
      diagnostic && diagnostic.kind !== prerequisites[code][0]) return false;
    if (code === 'service-connection-refused') return Object.keys(slots).length === 3 &&
      Object.hasOwn(slots, 'service') && typeof slots.service === 'string' && Object.hasOwn(services, slots.service);
    return Object.keys(slots).every((key) => ['kind', 'code', 'threshold'].includes(key)) &&
      (!Object.hasOwn(slots, 'threshold') || coverageCodes.includes(code) && typeof threshold === 'number' &&
        threshold >= 0 && threshold <= 100 && /^\d+(?:\.\d{1,2})?$/.test(String(threshold)));
  }
  if (!Object.hasOwn(compatible, slots.kind) || diagnostic && !compatible[slots.kind].includes(diagnostic.kind)) return false;
  if (slots.kind === 'issue-access-denied') {
    return Object.keys(slots).length === 2 && Object.hasOwn(slots, 'access') && access.includes(slots.access);
  }
  if (slots.kind === 'dependency' && Object.hasOwn(slots, 'dependencyIssue'))
    return Object.keys(slots).length === 2 && Number.isSafeInteger(slots.dependencyIssue) && slots.dependencyIssue > 0;
  if (slots.kind !== 'test-gate') return Object.keys(slots).length === 1;
  return ['coverage', 'manager', 'script'].every((key) => Object.hasOwn(slots, key)) &&
    Object.keys(slots).every((key) => key === 'kind' ||
      key !== 'access' && Object.hasOwn(schemaFields, key) && schemaFields[key].includes(slots[key])) &&
    (slots.cause === undefined || slots.category !== undefined) &&
      (packageManagers.includes(slots.manager) || slots.script === 'test' && slots.component === undefined);
}

const reference = (attempt, token, slots) =>
  digest([attempt.attemptId, attempt.binding, attempt.scope.baseSha, token, slots]);

function omitStoryFile(slots) {
  if (slots?.kind !== 'test-gate' || slots.category !== 'storybook' || !Object.hasOwn(slots, 'testFile')) return slots;
  const { testFile: _private, ...safe } = slots;
  return safe;
}

export function bindReportedHold(attempt, token, reason, diagnostic, currentBlocker) {
  const legacy = reason === 'See currentBlocker.' ? undefined : projectLegacy(reason);
  const slots = currentBlocker === undefined ? legacy : omitStoryFile(currentBlocker);
  if (!validSlots(slots, diagnostic) || currentBlocker !== undefined && !currentKinds.includes(slots.kind)) return;
  // Accept an old prose reason alongside the structure only if both project to the same current blocker.
  if (currentBlocker !== undefined && reason !== 'See currentBlocker.' &&
    (!legacy || Object.keys(legacy).length !== Object.keys(slots).length ||
     Object.entries(legacy).some(([key, value]) => slots[key] !== value))) return;
  return { version: 1, slots, reference: reference(attempt, token, slots) };
}

export function saveReportedHold(journal, receipt, detail) {
  if (!validSlots(detail?.slots)) return;
  try { journal.holdReports.claim(digest(receipt), detail); }
  catch { /* Display evidence is not required for settlement. */ }
}

export function readReportedHold(journal, attempt, receipt, token) {
  if (receipt.status !== 'blocked' || receipt.receipt !== undefined || !token) return;
  try {
    const detail = journal.holdReports.read(digest(receipt));
    return verifyReportedHold(attempt, detail, receipt.diagnostic, token);
  } catch { /* A missing or damaged report must not change the verified outcome. */ }
}

export function verifyReportedHold(attempt, value, diagnostic, token) {
  if (!token || value?.version !== 1 || Object.keys(value).length !== 3) return;
  const slots = omitStoryFile(value.slots);
  if (validSlots(slots, diagnostic) && value.reference === reference(attempt, token, value.slots)) {
    // Keep the original binding for readback but never return the old filename.
    return { version: 1, slots, reference: value.reference };
  }
}

export function reportedHoldText(value, owner) {
  const slots = value?.slots;
  if (!validSlots(slots)) return;
  const prefix = owner + ' worker reports';
  switch (slots.kind) {
    case 'test-gate': {
      const cmd = (script) => slots.manager === 'pytest' ? 'pytest' :
        slots.manager + (slots.manager === 'npm' && script !== 'test' ? ' run ' : ' ') + script;
      return prefix + ': ' + (slots.coverage === 'reported' ? '' : slots.coverage + ' ') + cmd(slots.script) + ' failed' +
        (slots.component ? ' in ' + cmd(slots.component) : '') +
        (slots.category ? ' (' + (slots.cause ? 'suspected ' : '') + categories[slots.category] +
          (slots.cause ? ' flake)' : ' test)') : '') + '.';
    }
    case 'owner-choice': return prefix + ' an unresolved owner decision: one confirmation for all eligible requests in the bounded recovery window, or separate approval for each held request.';
    case 'resume-coverage': return prefix + ' missing coverage of an interrupted write followed by resume.';
    case 'policy-approval': return prefix + ' missing policy approval or maintainer sign-off.';
    case 'dependency': return prefix + (slots.dependencyIssue
      ? ' that dependency issue #' + slots.dependencyIssue + ' in this repository must merge first.'
      : ' a blocking dependency that must merge first.');
    case 'review-evidence': return prefix + ' missing required independent review evidence.';
    case 'proof-evidence': return prefix + ' missing exact-head proof.';
    case 'acceptance-missing': return prefix + ' that acceptance criteria are missing from the original issue.';
    case 'issue-access-denied': return prefix + ' denied ' +
      (slots.access === 'unspecified' ? '' : slots.access + ' ') + 'access to the original issue.';
    case 'resource-condition': return prefix + ': ' + resourceConditions[slots.resource][slots.condition][0] + '.';
    case 'current-prerequisite':
      if (slots.code === 'service-connection-refused') return prefix + ': ' + services[slots.service] + ' connection was refused.';
      return prefix + ': ' + (slots.threshold === undefined ? prerequisites[slots.code][1]
        : (slots.code === coverageCodes[1] ? 'Branch coverage' : 'Coverage') +
          ' is below the required ' + slots.threshold + '% threshold') + '.';
  }
}

export function reportedHoldAction(value) {
  if (!validSlots(value?.slots)) return;
  if (value.slots.kind === 'resource-condition') return resourceConditions[value.slots.resource][value.slots.condition][1];
  if (value.slots.kind === 'dependency' && value.slots.dependencyIssue)
    return 'Verify that dependency issue #' + value.slots.dependencyIssue + ' has been resolved by its required merge before continuing.';
  if (value.slots.kind === 'current-prerequisite') {
    const [domain, , action] = prerequisites[value.slots.code];
    return action ?? {
      validation: 'Resolve the reported failure and obtain passing validation for the exact candidate.',
      review: 'Address the reported gap and obtain the required review for the exact candidate.',
    }[domain];
  }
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
