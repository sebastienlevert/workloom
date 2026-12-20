import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { readSkillInventory } from '../scripts/skill-inventory.mjs';
import { validateMarketplace, validatePortableManifest } from '../scripts/validate-marketplace.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test('every bundled skill can resolve the shared workloom:communicate owner', () => {
  const inventory = readSkillInventory(root);
  const owner = inventory.find(({ name }) => name === 'communicate');
  assert(owner, 'workloom:communicate must be packaged');
  assert.match(owner.body, /`workloom:communicate` owns optional communication/);
  for (const { name, body } of inventory) {
    if (name === owner.name) continue;
    assert.match(body, /^## Shared communication\r?\n\r?\nWhen relevant and authorized, use \[workloom:communicate\]\(\.\.\/communicate\/SKILL\.md\)\r?\nwithin this skill's existing authority and tool access\./m,
      `${name} must reference the shared owner without widening access`);
  }
});

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'workloom-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  for (const path of [
    'plugin.json',
    'agency.json',
    '.github',
    '.claude-plugin',
    '.codex-plugin',
    '.agents',
    'com.github.copilot',
    'skills',
    'README.md',
    'WRITING.md',
  ]) {
    cpSync(join(root, path), join(directory, path), { recursive: true });
  }
  return directory;
}

function editJson(directory, path, edit) {
  const file = join(directory, path);
  const value = JSON.parse(readFileSync(file, 'utf8'));
  edit(value);
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function skillFixture(t, name = 'fixture') {
  mkdirSync(join(root, '.pages'), { recursive: true });
  const directory = mkdtempSync(join(root, '.pages', 'inventory-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const skill = join(directory, 'skills', name);
  mkdirSync(skill, { recursive: true });
  return (text) => {
    writeFileSync(join(skill, 'SKILL.md'), text);
    return readSkillInventory(directory)[0];
  };
}

test('inventory uses YAML-decoded descriptions and preserves raw frontmatter and Markdown', (t) => {
  const read = skillFixture(t);
  const body = '# Instructions\n\n---\nnot: frontmatter\n';
  for (const eol of ['\n', '\r\n']) {
    for (const [source, expected] of [
      ['>\n  First\n  second', 'First second\n'],
      ['|-\n  First\n  second', 'First\nsecond'],
      ['|+\n  First\n  second\n', 'First\nsecond\n\n'],
      ['"Say \\"hi\\"\\nnext"', 'Say "hi"\nnext'],
    ]) {
      const frontmatter = `name: "fixture" # name\ndescription: ${source}`.replaceAll('\n', eol);
      const skill = read(`---${eol}${frontmatter}${eol}---${eol}${body}`);
      assert.equal(skill.description, expected);
      assert.equal(skill.frontmatter, frontmatter);
      assert.equal(skill.body, body);
    }
  }
});

test('inventory checks name and decoded character limits, including significant trailing newlines', (t) => {
  const name = 'a'.repeat(64);
  const read = skillFixture(t, name);
  const description = `${'x'.repeat(1023)}🙂`;
  const compatibility = `${'x'.repeat(499)}🙂`;
  const file = (fields) => `---\nname: ${name}\n${fields}\n---\n`;
  assert.equal(read(file(`description: "${description}"\ncompatibility: "${compatibility}"`)).description, description);
  assert.throws(() => read(file(`description: |\n  ${description}`)), /description.*1024/);
  assert.throws(() => read(file(`description: valid\ncompatibility: "${compatibility}x"`)), /compatibility.*500/);

  for (const invalid of ['a'.repeat(65), 'left--right']) {
    const readInvalid = skillFixture(t, invalid);
    assert.throws(() => readInvalid(`---\nname: ${invalid}\ndescription: valid\n---\n`), /name.*1-64/);
  }
});

test('inventory rejects malformed YAML and invalid metadata rather than coercing values', (t) => {
  const read = skillFixture(t);
  const file = (fields) => `---\n${fields}\n---\n`;
  const valid = 'name: fixture\ndescription: valid';
  assert.equal(read(file(`${valid}\nlicense: MIT\nallowed-tools: Read\nmetadata: { "7": "1.0" }`)).description, 'valid');
  for (const [text, diagnostic] of [
    [`---\n${valid}\n`, /missing .*frontmatter/],
    [file('- name: fixture'), /frontmatter must be a mapping/],
    [file(`true: invalid\n${valid}`), /frontmatter keys must be strings/],
    [file(`${valid}\ndescription: duplicate`), /frontmatter:.*unique/],
    [file('name: fixture\ndescription: [unfinished'), /invalid SKILL\.md frontmatter/],
    [file('name: fixture\ndescription: []'), /description must be a string/],
    [file('name: fixture\ndescription: " "'), /empty description/],
    [file(`${valid}\ncompatibility: ""`), /compatibility must be/],
    [file(`${valid}\nlicense: false`), /license must be a string/],
    [file(`${valid}\nallowed-tools: [Read]`), /allowed-tools must be a string/],
    [file(`${valid}\nmetadata: []`), /metadata must be a mapping/],
    [file(`${valid}\nmetadata: { 7: text }`), /metadata keys must be strings/],
    [file(`${valid}\nmetadata: { version: 1 }`), /metadata\.version must be a string/],
    [file(`${valid}\nother: text`), /unknown .*"other"/],
  ]) assert.throws(() => read(text), diagnostic);
});

test('packaged Factory still advertises its main routing choices', () => {
  const { description } = readSkillInventory(root).find(({ name }) => name === 'factory');
  for (const cue of ['ordered', '--auto', 'sequentially', '--parallel', '--max-agents', 'Flight Deck',
    'subagents', '--runner', '--mode draft', '--mode ready', '--ship', '--merge']) {
    assert(description.includes(cue), `Factory description is missing ${cue}`);
  }
});

function prototypeContract() {
  return readFileSync(join(root, 'skills', 'prototype', 'SKILL.md'), 'utf8').replace(/\s+/g, ' ');
}

test('prototype catalog advertises an app-faithful offline HTML experiment, including static views', () => {
  const { description } = readSkillInventory(root).find(({ name }) => name === 'prototype');
  const readme = readFileSync(join(root, 'README.md'), 'utf8');
  const row = readme.split(/\r?\n/).find((line) => line.startsWith('| [prototype](')) ?? '';
  for (const entry of [description, row]) {
    assert.match(entry, /app-faithful.*offline HTML/);
    assert.match(entry, /static.*click-through.*fixture-backed/);
    assert.match(entry, /one product assumption/);
  }
});

test('prototype resolves the issue and learns the target and its templates before building', () => {
  const text = prototypeContract();
  assert.match(text, /first resolve the canonical issue ID.*If the issue ID is unresolved, stop before authoring the repository artifact.*Before building, inspect the target application's structure.*`prototypes\/<issue-id>\/index\.html` as the primary entry point/);
  assert.match(text, /inspect the target application's structure:.*pages or views.*platform shell.*components.*design tokens.*icons.*navigation.*content conventions.*framework conventions\. Trace representative flows and states/);
  assert.match(text, /Use existing prototypes as examples\..*prototype template in project guidance and repository files.*If a template exists, use it as the starting point\. Do not assume a fixed template filename/);
  assert.match(text, /When live access is both available and authorized, capture relevant native screens and compare the rendered prototype against them before claiming visual or UX parity\. Record the source and scope/);
  assert.match(text, /If live capture is unavailable or not authorized, use accessible repository source and existing prototypes as fallback evidence\. Disclose that limitation and leave native parity unverified/);
  assert.match(text, /Do not invent missing navigation, controls, states or hierarchy/);
});

test('prototype opens offline with shared local assets and optional review links', () => {
  const text = prototypeContract();
  assert.match(text, /`<issue-id>` set to the canonical issue ID.*self-contained HTML with CSS and JavaScript as needed\..*must work offline by opening `index\.html` directly/);
  assert.match(text, /HTML-only does not mean one physical file\. Use repository-local CSS, JavaScript, icons and fixtures; reuse the shell, theme tokens, icons and components across related entry points/);
  assert.match(text, /Do not require a build, CDN, external runtime or network service\. Do not add application dependencies, run the production framework or route the prototype through production entry points/);
  assert.match(text, /observed shell and interaction model, whether web, Windows, CLI or another product surface/);
  assert.match(text, /least fidelity that answers the question: a static representation.*a linear click-through or richer fixture-backed interactions/);
  assert.match(text, /optionally use stable URL parameters to open relevant states, views, modals or themes without a server or external state/);
});

test('prototype verifies the relevant experience and keeps its labels and evidence bounded', () => {
  const text = prototypeContract();
  assert.match(text, /Test \*\*one named assumption\*\*.*Start only on explicit prototype\/mockup\/experiment intent/);
  assert.match(text, /visible \*\*Prototype\*\* label throughout\. Label fixture data, simulated actions, missing functionality and out-of-scope behavior where they appear/);
  assert.match(text, /do not call production APIs or create production side effects/);
  assert.match(text, /Never present stubbed login, saving, payments, API responses or generated output as production behavior/);
  assert.match(text, /interactive prototype, exercise the central flow, affected states and relevant keyboard interactions\. For a static prototype, verify the rendered target state instead of adding fake interactions/);
  assert.match(text, /Check relevant light and dark themes and narrow layouts/);
  assert.match(text, /Capture and inspect relevant screenshots of the current artifact\. Screenshots do not replace behavioral verification\. Reconcile any disagreement between source and screenshots; never present a stale capture as current evidence/);
  assert.match(text, /Return \*\*supported\*\*, \*\*not supported\*\* or \*\*insufficient evidence\*\*/);
  assert.match(text, /`purpose: "prototype"`.*Prototype evidence establishes neither production acceptance nor delivery readiness\..*never satisfy ship's delivery-proof gate/);
  assert.match(text, /do not start it or ship\/merge\/deploy automatically/);
});

test('all native catalogs resolve the same toolkit and discover bundled skills', () => {
  const result = validateMarketplace(root);
  assert(result.skills.includes('init'));
  assert(!result.skills.includes('init-toolkit'));
  const init = readFileSync(join(root, 'skills', 'init', 'SKILL.md'), 'utf8');
  assert.match(init, /\/workloom:init --repo/);
  assert.doesNotMatch(init, /^\/init(?:\s|$)/m);
  assert(result.skills.includes('implement'));
  assert(result.skills.includes('video'));
  for (const name of ['adr', 'issue', 'spec', 'new-epic']) {
    assert(result.skills.includes(name), `${name} must resolve through the shared skill directory`);
  }
  for (const replaced of ['new-adr', 'new-issue', 'new-spec']) {
    assert(!result.skills.includes(replaced), `${replaced} must not remain registered`);
  }
  assert(result.skills.includes('glossary'));
  assert(result.skills.includes('clarify'));
  assert(result.skills.includes('plan-issue'));
  assert(result.skills.includes('prove'));
  assert(result.skills.includes('resolve'));
  assert(result.skills.includes('prototype'));
  assert(result.skills.includes('skill-eval'));
  assert(result.skills.includes('address'));
  assert(result.skills.includes('post'));
  assert(!result.skills.includes('address-pr-feedback'));
  assert(!result.skills.includes('post-pr-comments'));
});

test('marketplace validation rejects a malformed bundled phase profile', (t) => {
  const directory = fixture(t);
  editJson(directory, 'skills/factory/config.json', (config) => {
    config.phases.review.reasoningEffort = 'unsupported';
  });
  assert.throws(() => validateMarketplace(directory), /invalid reasoning effort/);
});

test('marketplace validation rejects the old Factory tool alone or as an alias', (t) => {
  const directory = fixture(t);
  const path = 'com.github.copilot/extensions/factory-draft-runner/extension.json';
  const [current] = JSON.parse(readFileSync(join(directory, path), 'utf8')).tools;
  const old = { ...current, name: 'workloom_factory_draft_runner' };
  for (const tools of [[old], [current, old]]) {
    editJson(directory, path, (extension) => { extension.tools = tools; });
    assert.throws(() => validateMarketplace(directory), /Factory extension must advertise exactly one runner tool/);
  }
});

test('clarify researches facts and gates dependent questions on actual user answers', () => {
  const text = readFileSync(join(root, 'skills', 'clarify', 'SKILL.md'), 'utf8');
  assert.match(text, /Research discoverable facts yourself/);
  assert.match(text, /Do not ask for context already supplied or confirmed/);
  assert.match(text, /Ask a dependent question only after its prerequisites are settled/);
  assert.match(text, /native question tool when available/);
  assert.match(text, /Wait for the user's answers before the next round/);
  assert.match(text, /silence, an empty field, or a skipped question is not assent/);
  assert.match(text, /Surface contradictory answers[\s\S]*rather than\s+silently choosing/);
  assert.match(text, /declines a material question,[\s\S]*\*\*incomplete brief\*\*/);
});

test('clarify requires artifact-specific readiness and confirmation without expanding authority', () => {
  const text = readFileSync(join(root, 'skills', 'clarify', 'SKILL.md'), 'utf8');
  assert.match(text, /\| \*\*ADR\*\* \|[^\n]*alternatives[^\n]*consequences[^\n]*approval evidence/);
  assert.match(text, /\| \*\*Epic\*\* \|[^\n]*initial release[^\n]*completion criteria[^\n]*children/);
  assert.match(text, /\| \*\*Issue\*\* \|[^\n]*actual versus expected[^\n]*acceptance[^\n]*verification/);
  assert.match(text, /Before a complete artifact is drafted, every material gap must be answered/);
  assert.match(text, /deferral prevents the requested outcome[\s\S]*brief remains incomplete/);
  assert.match(text, /Missing reproduction remains \*\*reported\/unverified\*\*/);
  assert.match(text, /confirm or correct this brief before drafting the artifact/);
  assert.match(text, /Confirmation of an incomplete brief does not satisfy readiness/);
  assert.match(text, /confirming this brief\s+does not make it Accepted/);
  assert.match(text, /standalone `\/clarify`, return the brief and stop/);
  assert.match(text, /clarification does not widen them/);
  assert.match(text, /Never recursively invoke the caller/);
});

test('artifact owners share clarify only for material gaps and reuse its confirmed brief', () => {
  for (const name of ['adr', 'new-epic', 'issue']) {
    const text = readFileSync(join(root, 'skills', name, 'SKILL.md'), 'utf8');
    assert.ok(text.includes('[clarify](../clarify/SKILL.md)'), name);
    assert.match(text, /reuse its confirmed brief without restarting\s+the interview/i, name);
    assert.match(text, /Skip\s+clarification when context is already sufficient/, name);
    assert.match(text, /An incomplete brief blocks complete artifact drafting/, name);
  }
  const workspace = readFileSync(join(root, 'skills', 'init', 'assets', 'AGENTS.md'), 'utf8');
  assert.match(workspace, /\| Clarify missing context[^\n]*\| `clarify` \|/);
  assert.match(workspace, /Standalone clarification does not authorize artifact publication/);
});

test('ship and its independent PR owners are discoverable with complete local contracts', () => {
  const result = validateMarketplace(root);
  assert(!result.skills.includes('prepare-pr'), 'readiness must be owned by pr, not a duplicate skill');
  for (const name of ['ship', 'pr', 'review', 'watch', 'address', 'post', 'resolve', 'prove', 'prototype', 'skill-eval', 'test-plan', 'approve', 'merge', 'implement', 'plan-issue', 'factory', 'triage']) {
    assert(result.skills.includes(name), `${name} must be discoverable`);
    const file = join(root, 'skills', name, 'SKILL.md');
    const text = readFileSync(file, 'utf8');
    for (const [, target] of text.matchAll(/\]\(([^)#]+)(?:#[^)]*)?\)/g)) {
      if (/^[a-z]+:/i.test(target)) continue;
      assert(readFileSync(resolve(dirname(file), target), 'utf8').trim(), `${name}: broken local contract ${target}`);
    }
  }
});

test('renamed skills leave no stale routing, policy or bundled contract references', () => {
  const skills = join(root, 'skills');
  const files = ['README.md', 'AGENTS.md', 'APPROVALS.yml', 'docs/factory-guide.md'].map((path) => join(root, path));
  files.push(...readdirSync(skills, { recursive: true })
    .filter((path) => path.endsWith('.md'))
    .map((path) => join(skills, path)));
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    assert.doesNotMatch(text, /address-pr-feedback|post-pr-comments|init-toolkit/, `${file}: stale skill reference`);
    const liveText = text.replaceAll(/https:\/\/github\.com\/sebastienlevert\/workloom\/blob\/[a-f0-9]{40}\/[^\s)]+/g, '');
    assert.doesNotMatch(liveText, /new-(?:adr|issue|spec)\b/i, `${file}: stale authoring owner`);
    if (!file.startsWith(skills)) continue;
    for (const [, target] of text.matchAll(/\]\(([^)#]+)(?:#[^)]*)?\)/g)) {
      if (/^[a-z]+:/i.test(target)) continue;
      assert(readFileSync(resolve(dirname(file), target), 'utf8').trim(), `${file}: broken local contract ${target}`);
    }
  }
});

test('PR creators require closing links for completed issues without closing partial or stacked work early', () => {
  const pr = readFileSync(join(root, 'skills', 'pr', 'SKILL.md'), 'utf8');
  assert.match(pr, /## Issue closure/);
  assert.match(pr, /Every newly published PR MUST have at least one real closing issue/);
  assert.match(pr, /Refs`-only or[\s\S]*issue-less publication does not meet/);
  assert.match(pr, /For every issue the PR fully completes, require[\s\S]*`Closes #ID`[\s\S]*PR body/);
  assert.match(pr, /`Closes owner\/repo#ID`[\s\S]*Repeat the keyword/);
  assert.match(pr, /`Refs #ID`[\s\S]*is not a substitute/);
  assert.match(pr, /Use `Refs #ID` only for related or partial work/);
  assert.match(pr, /Assessment reports[\s\S]*without editing/);
  assert.match(pr, /default branch[\s\S]*non-default-base PR[\s\S]*automatic closure pending/);
  assert.match(pr, /Do not[\s\S]*manually close an issue to work around this limitation/);
  assert.match(pr, /After publication[\s\S]*closingIssuesReferences[\s\S]*no unintended[\s\S]*unavailable[\s\S]*delivery gap/);
  for (const name of ['implement', 'spec', 'adr']) {
    const text = readFileSync(join(root, 'skills', name, 'SKILL.md'), 'utf8');
    assert.ok(text.includes('[issue-closure contract](../pr/SKILL.md#issue-closure)'), name);
    assert.ok(text.includes('Closes #ID'), `${name}: completed issues require closing clauses`);
  }
});

test('PR publication requires Conventional Commit subjects and titles without rewriting history or read-only metadata', () => {
  const pr = readFileSync(join(root, 'skills', 'pr', 'SKILL.md'), 'utf8');
  const conventional = pr.slice(pr.indexOf('## Conventional publication'), pr.indexOf('## Issue closure'));
  assert.match(conventional, /ALWAYS use Conventional Commits for new commit subjects and PR titles/);
  assert.ok(conventional.includes('<type>[optional scope][!]: <description>'));
  assert.match(conventional, /whole PR[\s\S]*not just the latest commit or branch/);
  assert.match(conventional, /assessment and ready-only actions report mismatches without editing/);
  assert.match(conventional, /read back the actual title/);
  assert.match(conventional, /Never rewrite existing history, amend another commit or force-push/);
  for (const name of ['implement', 'spec', 'adr']) {
    const text = readFileSync(join(root, 'skills', name, 'SKILL.md'), 'utf8');
    assert.ok(text.includes('[Conventional Commit contract](../pr/SKILL.md#conventional-publication)'), name);
    assert.match(text, /Conventional Commit title/);
  }
});

test('PR missing-issue publication creates one scoped verified issue but cannot duplicate or close broader work', () => {
  const pr = readFileSync(join(root, 'skills', 'pr', 'SKILL.md'), 'utf8');
  const missing = pr.slice(pr.indexOf('### Missing issue for authorized publication'),
    pr.indexOf('## Publishing:'));
  assert.match(missing, /actual publication request authorizes one scoped delivery-tracking issue/);
  assert.match(missing, /assessment,[\s\S]*ready-only requests and plan\/dry-run modes never grant issue-creation authority/);
  assert.match(missing, /do not create a second tracking issue/);
  assert.match(missing, /actual \[`\/workloom:issue`\][\s\S]*original publication request\/actor/);
  assert.match(missing, /Recover the same[\s\S]*never create a[\s\S]*second copy/);
  assert.match(missing, /open state, full scoped body and receipt/);
  assert.match(missing, /block[\s\S]*publication[\s\S]*Do not silently publish without[\s\S]*an issue/);
  assert.match(missing, /parent feature\/decision remains open/);
  assert.match(missing, /not proof that an issue is already closed or a WIP candidate is validated/);
  const implement = readFileSync(join(root, 'skills', 'implement', 'SKILL.md'), 'utf8');
  assert.match(implement, /Before committing,[\s\S]*original work issue[\s\S]*If none qualifies, block publication; do not create a second delivery/);
  for (const name of ['spec', 'adr']) {
    const text = readFileSync(join(root, 'skills', name, 'SKILL.md'), 'utf8');
    assert.match(text, /including one missing scoped delivery issue/);
    assert.match(text, /before committing\/publishing/);
  }
});

test('Factory defaults shipping to merge while preserving explicit non-merge endpoints', () => {
  const factory = readFileSync(join(root, 'skills', 'factory', 'SKILL.md'), 'utf8');
  const modes = factory.slice(factory.indexOf('### Normalize modes before execution'),
    factory.indexOf('## Per-issue owner chain'));
  const rows = modes.split('\n').filter((line) => line.startsWith('|'));
  const row = (start) => rows.find((line) => line.startsWith(`| ${start} |`)) ?? '';
  assert.match(row('No flags, or `--mode draft` without `--ship`'), /no readying, approval or merge/);
  assert.match(row('`--mode ready` without `--ship`'), /no native approval or merge/);
  assert.match(row('`--ship` without an explicit mode'), /ship --merge[\s\S]*original conditional consent/i);
  assert.match(row('`--ship --mode draft`'), /ship --mode draft --approval off[\s\S]*no readying or merge/);
  assert.match(row('`--ship --mode ready`'), /ship --mode ready --approval off[\s\S]*no merge/);
  assert.match(row('`--merge`, `--ship --merge`, or legacy `--mode merge`'), /ship --merge/);
  assert.match(modes, /non-merge mode combined with `--merge`[\s\S]*reject[\s\S]*before implementation/);
  assert.match(factory, /hand off \*\*immediately after implement's verified draft\*\*/);
  assert.match(factory, /Do not run a separate Factory review\/repair\/readiness pipeline first/);
  assert.doesNotMatch(factory, /gh pr merge|--match-head-commit|Factory may then submit|review` publish the supported approval/);
});

test('Factory preserves sequential completion and cleanup gates while retaining per-issue limits', () => {
  const factory = readFileSync(join(root, 'skills', 'factory', 'SKILL.md'), 'utf8');
  assert.match(factory, /deduplicate aliases[\s\S]*preserving the first occurrence[\s\S]*supplied order/);
  assert.match(factory, /Reject empty, ambiguous or[\s\S]*mixed-repository lists/);
  assert.match(factory, /No execution flag, or `--sequential`[\s\S]*at most one occupied executor slot/);
  assert.match(factory, /Sequential processes one item completely before starting the next/);
  assert.match(factory, /Refresh the actual remote base[\s\S]*before[\s\S]*each new item/);
  assert.match(factory, /each issue its own task[\s\S]*worktree\/branch\/plan-comment\/PR/);
  assert.match(factory, /pause the[\s\S]*batch; do not start the next issue/);
  assert.match(factory, /Actual verified MERGED state and merge commit/);
  assert.match(factory, /queue admission is \*\*queued, not merged\*\*/);
  assert.match(factory, /child already merged[\s\S]*not implemented again/);
  assert.match(factory, /malformed,[\s\S]*missing or mismatched state blocks writes/);
  assert.match(factory, /remaining\s+correction budget, not a fresh allowance/);
  assert.match(factory, /configured correction-cycle[\s\S]*maximum[\s\S]*config\.json/);
  assert.doesNotMatch(factory, /at most two correction/);
  assert.match(factory, /honor explicit finite limits[\s\S]*retain consumed cycles[\s\S]*resume and across a Ship handoff/);
  assert.match(factory, /initial implementation and review-only passes do not consume correction\s+cycles/);
  assert.match(factory, /review-driven improvements[\s\S]*within the recorded maximum[\s\S]*stop as soon as the\s+selected endpoint is satisfied/);
  assert.match(factory, /separate safeguard[\s\S]*same root cause still applies/);
  assert.match(factory, /continuation is unavailable[\s\S]*paused batch[\s\S]*awaiting resume/);
  assert.match(factory, /\[PR issue closure\]\(\.\.\/pr\/SKILL\.md#issue-closure\)/);
});

test('Factory selects native sessions or regular subagents without duplicating or silently replacing workers', () => {
  const factory = readFileSync(join(root, 'skills', 'factory', 'SKILL.md'), 'utf8');
  assert.match(factory, /Flight Deck explicitly selected or verified in use[\s\S]*flight_deck_status[\s\S]*ordinary session in the prepared worktree/);
  assert.match(factory, /Flight Deck not selected or verified in use, even if its plugin is installed[\s\S]*full-capability subagent tool/);
  assert.match(factory, /fresh agent for each independent issue, not a recycled worker pool/);
  assert.match(factory, /Plugin presence alone does not prove native availability/);
  assert.match(factory, /Do not silently fall back to a regular subagent or another CLI/);
  assert.match(factory, /readiness handshake[\s\S]*not implementation/);
  assert.match(factory, /Record[\s\S]*launch receipt[\s\S]*send one bound start message/);
  assert.match(factory, /Never automatically launch a\s+second executor for the same worktree/);
  assert.match(factory, /changed backend or replacement executor requires explicit owner\s+intent and verified prior quiescence/);
});

test('Factory coordinator owns the feature lifecycle through bounded phase workers', () => {
  const file = join(root, 'skills', 'factory', 'references', 'executor-contract.md');
  const executor = readFileSync(file, 'utf8');
  assert.match(executor, /one selected feature end to end/);
  assert.match(executor, /Do not dispatch\s+another feature executor, advance the parent cursor/);
  assert.match(executor, /first\s+turn performs no item writes/);
  assert.match(executor, /Begin only after a matching parent start message and recorded launch identity/);
  assert.match(executor, /host does not expose your own ID[\s\S]*rather than inventing one/);
  assert.match(executor, /start arrives before its receipt is recorded, return \*\*waiting\*\*/);
  assert.match(executor, /functional\/e2e verification/);
  assert.match(executor, /full-plan comment on the selected original issue/);
  assert.match(executor, /original issue and plan-comment receipt/);
  assert.doesNotMatch(executor, /full-plan issue|source\/plan issue/);
  assert.match(executor, /Continue in this executor after implement returns/);
  assert.match(executor, /Do not create another feature coordinator\/session for[\s\S]*post-implementation work/);
  assert.match(executor, /fresh phase workers/);
  assert.match(executor, /context-needed[\s\S]*Bind each to batch\/item ordinal\/slot\/generation/);
  assert.match(executor, /Pause the affected work until the\s+parent replies/);
  assert.match(executor, /parent independently verifies them and alone advances/);
  assert.match(executor, /native merge is queued, report \*\*waiting\*\*, not\s+terminal success/);
  const factory = readFileSync(join(root, 'skills', 'factory', 'SKILL.md'), 'utf8');
  assert.match(factory, /read_agent[\s\S]*write_agent/);
  assert.match(factory, /queue_prompt[\s\S]*get_session_status`\/`get_recent_progress/);
  assert.match(factory, /Only the parent writes the batch\/cursor record/);
  assert.match(factory, /results with batch\/item ordinal\/slot\/generation/);
  assert.match(factory, /finished agent\s+turn or terminal claim alone is not completion/);
});

test('Factory periodically informs the developer without prescribing an update mechanism or cadence', () => {
  const factory = readFileSync(join(root, 'skills', 'factory', 'SKILL.md'), 'utf8');
  const communication = factory.slice(factory.indexOf('## Communicate without taking over execution'),
    factory.indexOf('## Automatic triaged delivery'));
  assert.match(communication, /Periodically keep the developer informed[\s\S]*rather than waiting for terminal results/);
  assert.match(communication, /parent\s+owns these concise updates: progress and current phase, blockers or waiting state,[\s\S]*next steps/);
  assert.match(communication, /distinguishing reported work from verified outcomes/);
  assert.match(communication, /Choose\s+appropriate timing and delivery for the host and task; no fixed mechanism or\s+cadence is required/);
  assert.match(communication, /summarize all occupied slots concisely/);
});

test('Factory parallel execution requires an explicit valid cap independent of delivery authority', () => {
  const factory = readFileSync(join(root, 'skills', 'factory', 'SKILL.md'), 'utf8');
  const execution = factory.slice(factory.indexOf('### Execution mode and agent limit'),
    factory.indexOf('## Select and bind the executor'));
  assert.match(execution, /Execution mode is separate from the draft\/ready\/merge endpoint/);
  assert.match(execution, /`--parallel --max-agents N`[\s\S]*at most N occupied executor slots/);
  assert.match(execution, /positive finite integer[\s\S]*parallel requires an\s+explicit cap/);
  assert.match(execution, /conflicting `--sequential`\/`--parallel`[\s\S]*missing cap,[\s\S]*zero, negative, fractional or unlimited caps[\s\S]*cap without `--parallel`[\s\S]*before any writes or launches/);
  assert.match(execution, /Parallel with a cap of one is valid/);
  assert.match(execution, /Neither the cap nor `--parallel`[\s\S]*grants ready\/merge\s+authority/);
});

test('Factory counts unfinished slots and refills verified capacity without bypassing dependencies or recovery', () => {
  const factory = readFileSync(join(root, 'skills', 'factory', 'SKILL.md'), 'utf8');
  const capacity = factory.slice(factory.indexOf('## Bounded parallel admission and closure'),
    factory.indexOf('### Exclusive merge turn'));
  assert.match(capacity, /reserved\/starting, active, context-needed, waiting,[\s\S]*blocked and cleanup-unknown[\s\S]*CI and merge-queue waits/);
  assert.match(capacity, /Idle turns and terminal claims do not release slots/);
  assert.match(capacity, /same cap for Flight[\s\S]*Deck sessions and regular subagents/);
  assert.match(capacity, /Admit eligible explicit-list items in supplied order/);
  assert.match(capacity, /Do not start an issue with unresolved prerequisites or reorder a blocked explicit[\s\S]*list/);
  assert.match(capacity, /draft PR alone does not satisfy a dependency/);
  assert.match(capacity, /next\s+admission position is separate from the completed-prefix cursor/);
  assert.match(capacity, /Release a slot only after[\s\S]*selected endpoint and owned cleanup[\s\S]*verified[\s\S]*without a whole-wave barrier/);
  assert.match(capacity, /Released executors cannot resume[\s\S]*without a re-reserved slot and verified renewed same-item start/);
  assert.match(factory, /Resume reconciles every admitted item, executor, slot and Ship run/);
  assert.match(factory, /every admitted executor[\s\S]*scoped stop request/);
  assert.match(factory, /verified legacy[\s\S]*single-item record remains sequential with cap one/);
  assert.match(factory, /verified current item into one recorded sequential slot[\s\S]*original executor, generation and start receipts/);
});

test('Parallel Factory closure stays in the exact executor and requires an exclusive reconciled merge turn', () => {
  const factory = readFileSync(join(root, 'skills', 'factory', 'SKILL.md'), 'utf8');
  const turn = factory.slice(factory.indexOf('### Exclusive merge turn'),
    factory.indexOf('## Automatic triaged delivery'));
  assert.match(turn, /one exclusive merge turn at a time[\s\S]*executor ID\/generation, PR and turn ID/);
  assert.match(turn, /same coordinator runs Ship; its started delivery worker runs merge[\s\S]*parent never merges on its behalf/);
  assert.match(turn, /refresh the actual target[\s\S]*current affected review\/tests\/proof/);
  assert.match(turn, /not new consent, permission or a[\s\S]*cross-process GitHub lock/);
  assert.match(turn, /Do not issue another turn while[\s\S]*native queue entry or delivery receipt is unresolved/);
  assert.match(turn, /timestamp cannot release a turn/);
  const executor = readFileSync(join(root, 'skills', 'factory', 'references', 'executor-contract.md'), 'utf8');
  assert.match(executor, /immutable item ordinal\/slot in the parent's admitted-item set/);
  assert.match(executor, /never grant or release[\s\S]*your own turn/i);
  for (const file of ['skills/ship/SKILL.md', 'skills/ship/references/watch-contract.md', 'skills/merge/SKILL.md']) {
    const text = readFileSync(join(root, file), 'utf8');
    assert.match(text, /merge turn[\s\S]*executor generation, PR and turn ID/, file);
    assert.match(text, /refresh(?:ed)? target|refresh\/integrate the latest target/i, file);
    assert.match(text, /queued\/unknown|Queue or unknown/, file);
  }
  const implement = readFileSync(join(root, 'skills', 'implement', 'SKILL.md'), 'utf8');
  assert.match(implement, /own admitted-item membership and reserved slot/);
});

test('Implement and Ship preserve distinct Factory parent and executor bindings without bypassing gates', () => {
  const implement = readFileSync(join(root, 'skills', 'implement', 'SKILL.md'), 'utf8');
  assert.match(implement, /Factory executor contract/);
  assert.match(implement, /stopped or mismatched bindings block writes/);
  assert.match(implement, /parent-prepared task worktree instead of creating a second/);
  assert.match(implement, /satisfying this execution's\s+plan-issue gate/);
  const ship = readFileSync(join(root, 'skills', 'ship', 'SKILL.md'), 'utf8');
  assert.match(ship, /parent session and execution session are\s+distinct/);
  assert.match(ship, /same feature coordinator, not the\s+orchestrator or a replacement coordinator/);
  assert.match(ship, /separate Ship run ID/);
  const watch = readFileSync(join(root, 'skills', 'ship', 'references', 'watch-contract.md'), 'utf8');
  assert.match(watch, /executor identity\/generation\s+and start binding/);
  assert.match(watch, /watch's session is the coordinator, not the original\s+orchestrator/);
  assert.match(watch, /superseded executor blocks new writes/);
  assert.match(watch, /without\s+editing the parent cursor/);
  assert.match(watch, /Legacy same-session bindings remain same-session/);
});

test('Triage next-work selection separates priority from readiness and cannot publish or hide unknown coverage', () => {
  const triage = readFileSync(join(root, 'skills', 'triage', 'SKILL.md'), 'utf8');
  assert.match(triage, /\*\*Next work:\*\*[\s\S]*default \*\*one\*\*[\s\S]*always read-only/);
  assert.match(triage, /Do not combine `--next` with `--publish` or `--setup`/);
  assert.match(triage, /critical but blocked issue remains[\s\S]*critical/);
  assert.match(triage, /higher-priority blocked issue was skipped/);
  assert.match(triage, /authoritative relative order[\s\S]*oldest creation time/);
  assert.match(triage, /New unranked issues must be compared/);
  assert.match(triage, /Failed reads are unknown, not an empty backlog/);
  assert.match(triage, /Automatic admission needs complete or[\s\S]*proven-prefix evidence/);
  assert.match(triage, /every candidate needs a prerequisite[\s\S]*return \*\*blocked\*\*, not empty/);
  assert.match(triage, /Factory `--auto` requests \*\*one\*\*[\s\S]*never publish, enroll items, set up fields/);
  assert.match(triage, /A recommendation is not a full implementation plan or merge permission/);
  assert.match(triage, /## Review feedback[\s\S]*\| Fix \|[\s\S]*\| Clarify \|[\s\S]*\| Defer \|[\s\S]*\| No change \|[\s\S]*\| Needs information \|/);
});

test('Triage publication and vanilla setup use one verified source without fallback or duplicate-write shortcuts', () => {
  const triage = readFileSync(join(root, 'skills', 'triage', 'SKILL.md'), 'utf8');
  assert.match(triage, /`--setup` requires[\s\S]*`--publish`[\s\S]*selected or unambiguously configured Project/);
  assert.match(triage, /read:project[\s\S]*never refresh scopes, switch credentials,[\s\S]*silently fall back/);
  assert.match(triage, /Only with explicit `--publish --setup`[\s\S]*Priority[\s\S]*Triage rank/);
  assert.match(triage, /incompatible field\/name collision is a[\s\S]*blocker/);
  assert.match(triage, /reconcile existing items before retrying/);
  assert.match(triage, /updateProjectV2ItemPosition[\s\S]*Preserve unrelated items/);
  assert.match(triage, /saved view sorted by another field[\s\S]*Never claim the supplied view was reordered/);
  assert.match(triage, /recover[\s\S]*never create a weekly issue/i);
  assert.match(triage, /Preserve content outside it[\s\S]*verify complete[\s\S]*readback/);
  assert.match(triage, /does not reorder GitHub's[\s\S]*default repository issue list/);
  assert.match(triage, /reconcile uncertain writes[\s\S]*do not retry blindly/);
  assert.match(triage, /creates no timer, recurring prompt, daemon/);
});

test('Factory automatic admission stays finite and requires verified completion for replacement slots', () => {
  const factory = readFileSync(join(root, 'skills', 'factory', 'SKILL.md'), 'utf8');
  const automatic = factory.slice(factory.indexOf('## Automatic triaged delivery'),
    factory.indexOf('## Per-issue owner chain'));
  const phases = ['Select', 'Admit', 'Deliver', 'Reselect'];
  const positions = phases.map((name, index) => automatic.indexOf(`${index + 1}. **${name}:**`));
  assert.ok(positions.every((position, index) => position >= 0 && (!index || position > positions[index - 1])));
  assert.match(factory, /`--auto` implies `--ship --merge`/);
  assert.match(factory, /reject `--auto` with an[\s\S]*explicit issue list or draft\/ready mode/);
  assert.match(automatic, /five newly admitted issues[\s\S]*`--limit N`[\s\S]*separate from[\s\S]*correction cycles/);
  assert.match(automatic, /Preserve both counters on resume[\s\S]*failed admission does not refund/);
  assert.match(automatic, /not a future issue list/);
  assert.match(automatic, /no unresolved current item\/child[\s\S]*schemaVersion[\s\S]*complete or proven-prefix/);
  assert.match(automatic, /consume one admission slot before implement's first writes/);
  assert.match(automatic, /tracking issues[\s\S]*active duplicate implementations/);
  assert.match(automatic, /ranking[\s\S]*cannot preempt or replace an active issue/);
  assert.match(automatic, /only after actual verified MERGED state and merge commit,[\s\S]*source acceptance completion[\s\S]*verified child cleanup/);
  assert.match(automatic, /latest triaged next issue, not yesterday's cached second/);
  assert.match(automatic, /parallel mode, only with a verified available slot and admissions unpaused/);
  assert.match(automatic, /Parallel may fill its initial capacity without waiting for a first merge,[\s\S]*every replacement slot still requires verified completion and cleanup/);
  assert.match(factory, /Automatic resume recovers all admitted issues\/children before new triage/);
  assert.match(factory, /interrupted selection\/admission must reconcile the same ordinal/);
});

test('Ship automatic callers bind the admitted candidate rather than delegating live backlog selection', () => {
  const ship = readFileSync(join(root, 'skills', 'ship', 'SKILL.md'), 'utf8');
  const caller = ship.slice(ship.indexOf('### Factory caller contract'), ship.indexOf('An explicit start authorizes'));
  assert.match(caller, /frozen-list cursor or automatic admission ordinal and immutable[\s\S]*triage selection receipt\/fingerprint/);
  assert.match(caller, /Ship cannot select, publish triage, consume a new admission/);
  assert.match(caller, /ranking change does not preempt this admitted child/);
  const watch = readFileSync(join(root, 'skills', 'ship', 'references', 'watch-contract.md'), 'utf8');
  assert.match(watch, /match the admission ordinal and immutable selection[\s\S]*receipt fingerprint/);
  assert.match(watch, /Changed live backlog ranking[\s\S]*does not revoke this already admitted binding/);
  assert.match(watch, /Never select another issue, publish triage or reset the admission counter/);
});

test('Ship explicitly accepts scoped Factory consent and returns terminal results without advancing the batch', () => {
  const ship = readFileSync(join(root, 'skills', 'ship', 'SKILL.md'), 'utf8');
  const caller = ship.slice(ship.indexOf('### Factory caller contract'), ship.indexOf('An explicit start authorizes'));
  assert.match(caller, /original[\s\S]*user's conditional merge consent/);
  assert.match(caller, /Direct Ship invocations use the endpoint normalization above/);
  assert.match(caller, /verified parent batch ID\/state path[\s\S]*frozen-list cursor/);
  assert.match(caller, /recover[\s\S]*same matching child[\s\S]*remaining budget/);
  assert.match(caller, /inactive \*\*caller handoff\*\*[\s\S]*rather than asking/);
  assert.match(caller, /stop only this child's owned jobs[\s\S]*uncertain cleanup/);
  assert.match(caller, /Only the Factory owner[\s\S]*may advance its cursor/);
  const watch = readFileSync(join(root, 'skills', 'ship', 'references', 'watch-contract.md'), 'utf8');
  assert.match(watch, /Factory caller, only when explicitly bound/);
  assert.match(watch, /Before any child write[\s\S]*admitted issue\/item ordinal\/slot\/PR[\s\S]*parent is not stopped or completed/);
  assert.match(watch, /review\/watch\/approval\/merge ticks never\s+start another issue/);
  assert.match(watch, /remaining correction budget is exhausted[\s\S]*never reset that shared[\s\S]*counter/);
});

test('Ship schedules one short checkpoint rather than independent role prompts', () => {
  const ship = readFileSync(join(root, 'skills', 'ship', 'SKILL.md'), 'utf8');
  const prompts = [...ship.matchAll(/^\/every .+$/gm)].map((match) => match[0]);
  assert.equal(prompts.length, 1, 'one native prompt template for every phase');
  assert.match(prompts[0], /^\/every <checkpoint-cadence> Ship checkpoint/);
  assert.match(prompts[0], /run <run-id>, generation <generation>, state <absolute-state-path>/);
  assert.ok(prompts[0].length < 500, 'history and procedures belong in the record/contract');
  assert.match(ship, /at most one active native checkpoint schedule per PR\/run/);
  assert.match(ship, /`--review-every`[\s\S]*`--merge-every`/);
  assert.match(ship, /shortest enabled cadence[\s\S]*do not silently discard a requested shorter cadence/);
  assert.match(ship, /dirty prerequisite[\s\S]*do not wait an\s+extra interval/);
  assert.match(ship, /after work settles/);
  assert.match(ship, /Do not invent self-paced\/one-shot creation fields/);
  assert.match(ship, /queued prompts:[\s\S]*not\s+their display or model-turn overhead/);
  assert.doesNotMatch(ship, /create the review\/watch prompts|Add the approval\s+prompt|Add a merge prompt/);
});

test('Ship checkpoint dispatches due owners sequentially without weakening proof, consent or Factory guards', () => {
  const contract = readFileSync(join(root, 'skills', 'ship', 'references', 'watch-contract.md'), 'utf8');
  const pass = contract.slice(contract.indexOf('## Sequential checkpoint pass'),
    contract.indexOf('## Legacy schedule migration'));
  const phases = ['Resolve/watch', 'Review', 'Prove', 'Readiness/approval', 'Merge', 'Settle/handoff'];
  const positions = phases.map((name, index) => pass.indexOf(`${index + 1}. **${name}:**`));
  assert.ok(positions.every((position, index) => position >= 0 && (!index || position > positions[index - 1])));
  assert.match(pass, /one shared compact snapshot/i);
  assert.match(pass, /only due owners sequentially/);
  assert.match(pass, /Persist phase receipts[\s\S]*unchanged valid evidence is not due work/);
  assert.match(pass, /Self-author contribution is cached unavailable/);
  assert.match(pass, /only with explicit recorded merge authority[\s\S]*every current\s+policy\/native gate/i);
  assert.match(pass, /fails or changes blocks its dependent phases/);
  assert.match(pass, /no pending repair[\s\S]*next\s+bounded pass, never a recursive same-pass/);
  assert.match(pass, /Use original correction limits and the Factory caller contract/);
  assert.match(pass, /exhausted budget blocks new repairs, not completion of review\/proof/);
  assert.match(pass, /Component owners never schedule a checkpoint or resume another Factory issue/);
  assert.match(pass, /stable human-only blocker or an exhausted repair budget[\s\S]*prevents a required repair[\s\S]*cancel owned jobs and report once/);
});

test('Ship rejects stale ticks and cannot replace uncertain or unfinished owned schedules', () => {
  const contract = readFileSync(join(root, 'skills', 'ship', 'references', 'watch-contract.md'), 'utf8');
  assert.match(contract, /Before any GitHub reads\/writes[\s\S]*obsolete\/missing checkpoint[\s\S]*duplicate running pass[\s\S]*nextEligibleAt/);
  assert.match(contract, /reconcile its actual owned execution[\s\S]*timestamp alone cannot release unknown work/);
  assert.match(contract, /A late tick|No catch-up replay/);
  assert.match(contract, /Before starting a pass, record its running pass ID\/generation/);
  const migration = contract.slice(contract.indexOf('## Legacy schedule migration'),
    contract.indexOf('## Cheap probe'));
  assert.match(migration, /same run and original authority/);
  assert.match(migration, /unknown ownership is a blocker/);
  assert.match(migration, /cancel \*\*all verified legacy owned IDs\*\*[\s\S]*verify cancellation[\s\S]*increment generation/);
  assert.match(migration, /uncertain[\s\S]*no replacement create/);
  assert.match(migration, /old component prompt returns\s+locally before any GitHub reads\/writes/);
  assert.match(migration, /No cross-session edits/);
  assert.match(migration, /never resets consumed repair budgets/);
});

test('rejects a legacy extension path in the portable manifest and a missing Copilot entry', (t) => {
  const directory = fixture(t);
  editJson(directory, 'plugin.json', (value) => { value.extensions = './extensions'; });
  assert.throws(() => validateMarketplace(directory), /portable extensions must map namespaces to objects/);
  editJson(directory, 'plugin.json', (value) => { delete value.extensions; });
  rmSync(join(directory, 'com.github.copilot/extensions/factory-draft-runner/extension.mjs'));
  assert.throws(() => validateMarketplace(directory), /Factory extension entry is required/);
});

test('portable manifests validate types without imposing Workloom release or URL conventions', () => {
  const schema = 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json';
  const minimal = { $schema: schema, name: 'acme.tools' };
  validatePortableManifest(minimal);
  validatePortableManifest({
    ...minimal,
    name: 'a'.repeat(64),
    version: 'not-semver',
    description: '',
    homepage: 'not a URL',
    repository: 'not a URL',
    license: 'not SPDX',
    author: { name: 'Acme', email: 'not an email', url: 'not a URL' },
    keywords: ['lint'],
    extensions: { 'com.example.client': { nested: [null, false] } },
  });
  assert.throws(() => validatePortableManifest([]), /plugin\.json must be an object/);
  for (const [fields, diagnostic] of [
    [{ $schema: `${schema}?other` }, /schema/],
    ...['', 'a'.repeat(65), '.acme', 'acme-', 'Acme', 'a--b', 'a..b', 'a\n'].map((name) => [{ name }, /name/]),
    [{ skillPath: './skills' }, /unknown field "skillPath"/],
    [{ version: 1 }, /version must be a string/],
    [{ description: false }, /description must be a string/],
    [{ homepage: null }, /homepage must be a string/],
    [{ repository: {} }, /repository must be a string/],
    [{ license: [] }, /license must be a string/],
    [{ author: ['Acme'] }, /author must be an object/],
    [{ author: { email: 1 } }, /author\.email/],
    [{ author: { handle: 'acme' } }, /author\.handle/],
    [{ keywords: ['lint', 1] }, /keywords must be an array of strings/],
    [{ extensions: { 'not-a-domain': {} } }, /reverse-domain identifier/],
    [{ extensions: { 'com.-example': {} } }, /reverse-domain identifier/],
    [{ extensions: { 'com.example': [] } }, /extensions\.com\.example must be an object/],
  ]) assert.throws(() => validatePortableManifest({ ...minimal, ...fields }), diagnostic);
});

test('agreeing host catalogs cannot make an invalid portable manifest pass', (t) => {
  const directory = fixture(t);
  assert.equal(validateMarketplace(directory).name, 'workloom');
  editJson(directory, 'plugin.json', (value) => { value.keywords = ['skills', false]; });
  assert.throws(() => validateMarketplace(directory), /portable manifest keywords/);
});

test('rejects compatibility-manifest version drift', (t) => {
  const directory = fixture(t);
  editJson(directory, '.claude-plugin/plugin.json', (value) => {
    value.version = '0.0.0';
  });
  assert.throws(() => validateMarketplace(directory), /version drift/);
});

test('rejects divergent Copilot and Claude catalogs', (t) => {
  const directory = fixture(t);
  editJson(directory, '.claude-plugin/marketplace.json', (value) => {
    value.plugins[0].name = 'different-toolkit';
  });
  assert.throws(() => validateMarketplace(directory), /catalogs must match/);
});

test('rejects symlink-only Claude metadata that breaks ordinary Windows checkouts', (t) => {
  const directory = fixture(t);
  const metadata = join(directory, '.claude-plugin');
  rmSync(metadata, { recursive: true });
  symlinkSync(join(directory, '.github', 'plugin'), metadata, 'junction');
  assert.throws(() => validateMarketplace(directory), /real directory, not a symlink/);
});

test('rejects a plugin path that resolves outside the marketplace root', (t) => {
  const directory = fixture(t);
  for (const path of ['.github/plugin/marketplace.json', '.claude-plugin/marketplace.json']) {
    editJson(directory, path, (value) => {
      value.plugins[0].source = '../other-plugin';
    });
  }
  assert.throws(() => validateMarketplace(directory), /repository root/);
});

test('rejects Codex catalog identity and source drift', (t) => {
  for (const [label, edit, expected] of [
    ['identity', (value) => { value.plugins[0].name = 'wrong'; }, /identity drift/],
    ['source', (value) => { value.plugins[0].source.path = './missing'; }, /Codex plugin source/],
  ]) {
    const directory = fixture(t);
    editJson(directory, '.agents/plugins/marketplace.json', edit);
    assert.throws(() => validateMarketplace(directory), expected, label);
  }
});

test('rejects renamed skills and missing descriptions', (t) => {
  for (const [label, edit, expected] of [
    ['name', (text) => text.replace('name: issue', 'name: wrong'), /must match directory/],
    ['description', (text) => text.replace(/description: >[\s\S]*?\n---/, 'description: ""\n---'), /empty description/],
  ]) {
    const directory = fixture(t);
    const file = join(directory, 'skills', 'issue', 'SKILL.md');
    writeFileSync(file, edit(readFileSync(file, 'utf8')));
    assert.throws(() => validateMarketplace(directory), expected, label);
  }
});

test('rejects missing skill entrypoints and undocumented bundled skills', (t) => {
  const directory = fixture(t);
  const skillFile = join(directory, 'skills', 'issue', 'SKILL.md');
  const text = readFileSync(skillFile, 'utf8');
  rmSync(skillFile);
  assert.throws(() => validateMarketplace(directory), /ENOENT/);
  writeFileSync(skillFile, text);
  const readme = join(directory, 'README.md');
  writeFileSync(readme, readFileSync(readme, 'utf8').replaceAll('skills/issue/SKILL.md', 'removed'));
  assert.throws(() => validateMarketplace(directory), /README must link/);
});

test('rejects initialization metadata that loses user discovery or the explicit-intent boundary', (t) => {
  for (const [path, from, to, expected] of [
    ['skills/init/SKILL.md', 'disable-model-invocation: false', 'disable-model-invocation: true', /natural-language discovery/],
    ['skills/init/SKILL.md', 'user-invocable: true', 'user-invocable: false', /retain user invocation/],
    ['skills/init/SKILL.md', 'user-invocable: true', 'user-invocable: "true"', /user-invocable must be a boolean/],
    ['skills/init/SKILL.md', 'Ordinary repository work never', 'Ordinary repository work always', /explicit initialization-intent boundary/],
    ['skills/init/agents/openai.yaml', 'allow_implicit_invocation: true', 'allow_implicit_invocation: false', /Codex natural-language discovery/],
  ]) {
    const directory = fixture(t);
    const file = join(directory, path);
    writeFileSync(file, readFileSync(file, 'utf8').replace(from, to));
    assert.throws(() => validateMarketplace(directory), expected);
  }
});
