import assert from 'node:assert/strict';
import { cpSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { test } from 'node:test';
import { Script } from 'node:vm';
import { atlas, base, example, families, fixture, layouts, receiptFor, runPaper, types } from './helpers/paper-fixture.mjs';
import { validateMarketplace } from '../scripts/validate-marketplace.mjs';

test('one discoverable paper skill replaces the legacy invocation and has linked local contracts', () => {
  const result = validateMarketplace();
  assert(result.skills.includes('paper'));
  assert(!result.skills.includes('paper-strategist'));
  const source = readFileSync(join(base, 'SKILL.md'), 'utf8');
  for (const [, target] of source.matchAll(/\]\(([^)#]+)(?:#[^)]*)?\)/g)) {
    assert(readFileSync(join(base, target), 'utf8').trim(), target);
  }
});

test('type starters regenerate from one atlas and preserve each outcome without private topic rules', () => {
  assert.equal(runPaper('themes', '--check').status, 0);
  assert.equal(runPaper('templates', '--check').status, 0);
  for (const selected of types) {
    const source = readFileSync(join(base, 'templates', `${selected.id}.html`), 'utf8');
    assert.equal((source.match(/<section id="paper-section-/g) || []).length, 5);
    assert.match(source, /id="terminology"[^>]*><h3 id="terminology-heading"[\s\S]*?<\/h3><table><thead><tr><th scope="col">Term<\/th><th scope="col">Definition<\/th>/);
    assert.doesNotMatch(source, /id="(?:paper-reader-persona|paper-palette|paper-use-default)"|<footer\b|<details\b/);
    assert.match(source, /class="heading-anchor" href="#[^"]+-heading"/);
    assert.doesNotMatch(source, /id="component-library"/);
    const coverage = selected.mainSections.flatMap((group) => group.required);
    assert.deepEqual([...coverage].sort(), selected.required.map((topic) => topic.id).sort());
  }
  const rules = JSON.parse(readFileSync(join(base, 'references', 'critical-content-rules.json'), 'utf8'));
  assert(!rules.evaluationServiceTopic);
});

test('template regeneration remains portable when Git checks out CRLF without attributes', (t) => {
  const value = fixture(t);
  const portable = join(value.directory, 'portable-skill');
  cpSync(base, portable, { recursive: true });
  for (const path of [
    join(portable, 'assets', 'paper.html'),
    join(portable, 'assets', 'product-story.html'),
    join(portable, 'assets', 'layout-comparison.html'),
    join(portable, 'assets', 'enriched-example.html'),
    join(portable, 'assets', 'product-story-example.html'),
    join(portable, 'assets', 'reading.css'),
    join(portable, 'assets', 'product-story.css'),
    ...families.flatMap((layout) => ['css', 'html'].map((suffix) => join(portable, 'assets', `${layout}.${suffix}`))),
    ...types.map((selected) => join(portable, 'templates', `${selected.id}.html`)),
  ]) {
    writeFileSync(path, readFileSync(path, 'utf8').replace(/\r?\n/g, '\r\n'));
  }
  for (const command of ['themes', 'templates']) {
    const result = spawnSync(process.platform === 'win32' ? 'python' : 'python3',
      [join(portable, 'scripts', 'paper.py'), command, '--check'],
      { encoding: 'utf8', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } });
    assert.equal(result.status, 0, `${command}: ${result.stdout}${result.stderr}`);
  }
  const drift = join(portable, 'assets', 'field-notes.css');
  writeFileSync(drift, readFileSync(drift, 'utf8') + '\n/* deliberate drift */\n');
  const result = spawnSync(process.platform === 'win32' ? 'python' : 'python3',
    [join(portable, 'scripts', 'paper.py'), 'templates', '--check'], { encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stdout, /Stale layout example: field-notes\.html/);
});

test('both atlases retain valid executable scripts, generic SVG examples and the complete component catalog', () => {
  for (const file of [atlas, join(base, 'assets', 'product-story.html')]) {
    const source = readFileSync(file, 'utf8');
    for (const [, attrs, script] of source.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)) {
      if (!attrs.includes('application/json')) new Script(script);
    }
    const contract = JSON.parse(source.match(/<script[^>]+id="paper-template-contract"[^>]*>([\s\S]*?)<\/script>/)[1]);
    assert.equal(contract.criticalRules.readerPersona, false);
    assert.equal(contract.criticalRules.nativeSubsections, true);
    for (const component of contract.components) {
      assert(source.includes(`data-template-component="${component}"`), component);
    }
    assert.doesNotMatch(source, /Pensieve|slevert|sharepoint|INC-104|M365-Copilot-Agent-Evals|@microsoft\/vally/i);
    assert.doesNotMatch(source, /<(?:img|image|foreignObject|iframe|footer)\b/i);
    assert.match(source, /<svg\b[^>]*viewBox=/i);
  }
});

test('creation is a draft and unfinished placeholders cannot pass review', (t) => {
  const { directory } = fixture(t);
  const draft = join(directory, 'draft.html');
  const created = runPaper('init', draft, '--type', 'delivery-roadmap', '--palette', 'forest');
  assert.equal(created.data.status, 'draft');
  const checked = runPaper('review', draft);
  assert.equal(checked.data.status, 'hold');
  assert(checked.data.issues.some((issue) => issue.includes('drafting guidance')));
  assert.equal(runPaper('init', draft, '--type', 'delivery-roadmap').status, 1);
});

test('escaped scalar text and inert code remain safe; active HTML slot injection is rejected', (t) => {
  const value = fixture(t, 'product-vision', { fields: { TITLE: '<img src=x onerror=alert(1)>' } });
  assert.match(readFileSync(value.paper, 'utf8'), /&lt;img src=x onerror=alert\(1\)&gt;/);
  const fields = join(value.directory, 'unsafe.json');
  for (const unsafe of ['<script>fetch("https://example.com")</script>', '<p onclick="alert(1)">Text</p>',
    '<img src="https://example.com/image.png">', '<a href="file:///C:/private.md">Local</a>',
    '<svg><use href="https://example.com/diagram.svg#node"></use></svg>',
    '<svg><path fill="url(https://example.com/paint.svg)"></path></svg>']) {
    writeFileSync(fields, JSON.stringify({ SECTION_1_HTML: unsafe }));
    assert.equal(runPaper('init', join(value.directory, 'unsafe.html'), '--type', 'product-vision', '--content', fields).status, 1);
  }
});

test('all seven types require substantive review, not just a successful HTML check', (t) => {
  for (const selected of types) {
    const value = fixture(t, selected.id);
    const source = readFileSync(value.paper, 'utf8');
    assert.match(source, /<header\b[^>]*class="paper-head"[^>]*>[\s\S]*?<h1\b[^>]*>Synthetic paper fixture<\/h1>/);
    assert.doesNotMatch(source, /<footer\b/);
    assert.match(source, /<h3[^>]*>Additional context[\s\S]*?synthetic verification fixture/);
    const incomplete = runPaper('review', value.paper);
    assert.equal(incomplete.data.status, 'needs-author-review', JSON.stringify(incomplete.data));
    assert.equal(incomplete.status, 1);
    const receipt = receiptFor(value.paper, selected);
    writeFileSync(value.receipt, JSON.stringify(receipt));
    assert.equal(runPaper('review', value.paper, '--author-review', value.receipt).data.status, 'ready');
    receipt.checks['type-outcome-1'].status = 'fail';
    writeFileSync(value.receipt, JSON.stringify(receipt));
    assert.equal(runPaper('review', value.paper, '--author-review', value.receipt).data.status, 'hold');
  }
});

test('exact byte hash invalidates a review after content or line-ending changes', (t) => {
  const value = fixture(t);
  const receipt = receiptFor(value.paper, value.selected);
  writeFileSync(value.receipt, JSON.stringify(receipt));
  writeFileSync(value.paper, readFileSync(value.paper, 'utf8').replace(/\n/g, '\r\n'));
  const checked = runPaper('review', value.paper, '--author-review', value.receipt);
  assert(checked.data.issues.some((issue) => issue.includes('stale')));
});

test('conditional coverage and actual browser evidence cannot be silently assumed', (t) => {
  const value = fixture(t, 'architecture-and-convergence');
  const receipt = receiptFor(value.paper, value.selected);
  const conditional = value.selected.conditional[0];
  receipt.conditionalCoverage[conditional.id] = { applies: true, reason: 'The requested fixture now needs this scope.' };
  receipt.browser.mobile = null;
  writeFileSync(value.receipt, JSON.stringify(receipt));
  const checked = runPaper('review', value.paper, '--author-review', value.receipt);
  assert(checked.data.issues.some((issue) => issue.includes(conditional.id)));
  assert(checked.data.issues.some((issue) => issue.includes('mobile')));
});

test('structural holds catch local source links, duplicate/broken IDs, missing terms and extra h2 groups', (t) => {
  for (const [fragment, expected] of [
    ['<a href="../private.md">Local evidence</a>', 'HTTPS'],
    ['<p id="sources">Duplicate</p>', 'duplicate'],
    ['<p id>Malformed identifier</p>', 'Empty'],
    ['<a href="#missing-source">Broken anchor</a>', 'Broken'],
    ['<h2>Sixth major heading</h2>', 'h3/h4'],
    ['<details data-reader-depth="2"><p data-paper-critical="true">Essential caveat</p></details>', 'qualifications'],
  ]) {
    const value = fixture(t);
    writeFileSync(value.paper, readFileSync(value.paper, 'utf8').replace('</main>', fragment + '</main>'));
    const checked = runPaper('review', value.paper, '--structure-only');
    assert(checked.data.issues.some((issue) => issue.includes(expected)), JSON.stringify(checked.data));
  }
  const value = fixture(t);
  writeFileSync(value.paper, readFileSync(value.paper, 'utf8').replace('<td id="fixture-definition">A synthetic test input, not independent evidence or approval.</td>', '<td id="fixture-definition"></td>'));
  assert(runPaper('review', value.paper).data.issues.some((issue) => issue.includes('nonempty definition')));
});

test('core budget includes the argument while leaving genuine visible technical reference available', (t) => {
  const value = fixture(t);
  let source = readFileSync(value.paper, 'utf8');
  const reference = 'reference '.repeat(1600);
  source = source.replace('Synthetic reference only.', reference);
  writeFileSync(value.paper, source);
  assert.equal(runPaper('review', value.paper, '--structure-only').status, 0);
  writeFileSync(value.paper, source.replace('</main>', `<p>${reference}</p></main>`));
  assert(runPaper('review', value.paper).data.issues.some((issue) => issue.includes('Core narrative')));
});

test('all six layouts preserve each outcome, IDs, fragments and definitions across 42 combinations', (t) => {
  for (const selected of types) {
    let originalIds;
    for (const template of layouts) {
      const value = fixture(t, selected.id, { template });
      const source = readFileSync(value.paper, 'utf8');
      const label = `${template}/${selected.id}`;
      const checked = runPaper('review', value.paper, '--structure-only');
      assert.equal(checked.status, 0, `${label}: ${JSON.stringify(checked.data)}`);
      assert.equal(checked.data.status, 'needs-author-review');
      assert.equal(source.match(/<section id="paper-section-/g).length, 5);
      assert.match(source, /<th scope="row" id="fixture-term">Fixture<\/th><td id="fixture-definition">A synthetic test input/);
      assert.match(source, /href="#fixture-definition"/);
      assert.match(source, /href="#deep-target"/);
      assert.doesNotMatch(source, /id="(?:component-library|paper-reader-persona|paper-palette|paper-use-default)"|Where the hold happens|<footer\b|<details\b/);
      if (template !== 'enriched') assert(source.includes(`data-template-variant="${template}"`));
      const main = source.match(/<main\b[\s\S]*?<\/main>/)[0];
      const ids = [...main.matchAll(/<[^<>]+ id="([^"]+)"/g)].map((match) => match[1]);
      if (originalIds) assert.deepEqual(ids, originalIds, label);
      else originalIds = ids;
    }
  }
});

test('terminology tables preserve authored markup and normalize explicit legacy and indented entries', (t) => {
  const table = '<table id="exact-terms">\n <thead><tr><th scope="col">Term</th><th scope="col">Definition</th></tr></thead>\n ' +
    '<tbody><tr><th scope="row" id="term-proof">Proof</th><td id="proof-limit">Read &amp; verify.</td></tr></tbody>\n</table>';
  for (const [input, expected] of [
    [table, table],
    ['<dl id="terms-old"><div id="entry"><dt id="term-proof">Proof</dt><dd id="proof-limit">Read &amp; <a href="#term-proof">verify</a>.</dd></div></dl>',
      '<tr id="entry"><th scope="row" id="term-proof">Proof</th><td id="proof-limit">Read &amp; <a href="#term-proof">verify</a>.</td></tr>'],
    ['<p id="term-proof">Proof</p><blockquote id="proof-limit"><p>Read &amp; verify.</p></blockquote>',
      '<th scope="row" id="term-proof">Proof</th><td><blockquote id="proof-limit"><p>Read &amp; verify.</p></blockquote></td>'],
    ['Proof\n  Read & verify.\n  Keep the limit.\nSource\n\tUse the original.',
      '<tr><th scope="row">Proof</th><td>Read &amp; verify. Keep the limit.</td></tr><tr><th scope="row">Source</th><td>Use the original.</td></tr>'],
  ]) {
    const value = fixture(t, 'product-vision', { fields: { TERMINOLOGY_HTML: input } });
    const source = readFileSync(value.paper, 'utf8');
    assert(source.includes(expected));
    const checked = runPaper('review', value.paper, '--structure-only');
    assert.equal(checked.status, 0, checked.stdout);
    if (input.includes('terms-old')) assert(source.includes('<table id="terms-old">'));
  }
});

test('generation and read-only review reject ambiguous or nonsemantic terminology', (t) => {
  const value = fixture(t);
  const original = readFileSync(value.paper, 'utf8');
  const pattern = /(<div class="paper-terminology" id="terminology">[\s\S]*?<\/h3>)<table>[\s\S]*?<\/table>/;
  for (const [replacement, expected] of [
    ['<dl><dt>Fixture</dt><dd id="fixture-definition">A definition.</dd></dl>', 'semantic Term/Definition table'],
    ['<table><thead><tr><th>Word</th><th>Meaning</th></tr></thead><tbody><tr><td>Fixture</td><td id="fixture-definition">A definition.</td></tr></tbody></table>',
      'Term and Definition column headers'],
    ['<table><thead><tr><th scope="col">Term</th><th scope="col">Definition</th></tr></thead><tbody><tr><th scope="row">Fixture</th><td id="fixture-definition">A definition.</td></tr></tbody>',
      'Close the terminology table'],
    ['<table><thead><tr><th scope="col">Term</th><th scope="col">Definition</th></tr></thead><tbody><tr><th scope="row">Fixture</th><td id="fixture-definition"><span hidden>A hidden definition.</span></td></tr></tbody></table>',
      'both visible'],
  ]) {
    const revised = original.replace(pattern, (_, heading) => heading + replacement);
    writeFileSync(value.paper, revised);
    assert(runPaper('review', value.paper, '--structure-only').data.issues.some(issue => issue.includes(expected)));
    assert.equal(readFileSync(value.paper, 'utf8'), revised, 'review never migrates a saved paper');
  }
  for (const input of ['<dl><dd>Unpaired.</dd><dt>Proof</dt></dl>', 'Term without an indented definition']) {
    writeFileSync(value.input, JSON.stringify({ ...value.fields, TERMINOLOGY_HTML: input }));
    const output = join(value.directory, 'invalid-terms.html');
    assert.equal(runPaper('init', output, '--type', value.selected.id, '--content', value.input).status, 1);
    assert(!existsSync(output));
  }
});

test('authored title, inline formatting and type fallback never come from the output filename', (t) => {
  const value = fixture(t);
  const cases = [
    { file: 'p-019.html', fields: { TITLE: '', HERO_TITLE_HTML: '' }, label: 'Research and investigation draft' },
    { file: 'renamed-a.html', fields: { TITLE: 'Evidence & limits', HERO_TITLE_HTML: '<em>Evidence</em><br> &amp; limits' },
      label: 'Evidence &amp; limits', hero: '<em>Evidence</em><br> &amp; limits' },
    { file: 'other.html', fields: { TITLE: '', HERO_TITLE_HTML: '<em>Product</em> direction' },
      label: 'Product direction', hero: '<em>Product</em> direction' },
    { file: 'paper.html', fields: { TITLE: 'Old title', HERO_TITLE_HTML: '<em>Old title</em>' },
      override: 'New "explicit" title', label: 'New &quot;explicit&quot; title' },
  ];
  for (const { file, fields, override, label, hero } of cases) {
    const output = join(value.directory, `draft-${file}`);
    writeFileSync(value.input, JSON.stringify({ ...value.fields, ...fields }));
    const created = runPaper('init', output, '--type', value.selected.id, '--content', value.input,
      ...(override ? ['--title', override] : []));
    assert.equal(created.status, 0, created.stdout);
    const source = readFileSync(output, 'utf8');
    assert(source.includes(`<title>${label}</title>`));
    assert(source.includes(`<meta name="paper-title" content="${label}">`));
    assert(source.includes(`<meta property="og:title" content="${label}">`));
    assert(source.includes(`id="paper-title">${hero || label}</h1>`));
    const checked = runPaper('review', output, '--structure-only');
    assert.equal(checked.status, 0, checked.stdout);
  }
  writeFileSync(value.input, JSON.stringify({ ...value.fields, HERO_TITLE_HTML: '<em>Different title</em>' }));
  const conflict = runPaper('init', join(value.directory, 'conflicting.html'), '--type', value.selected.id, '--content', value.input);
  assert.match(conflict.data.error, /must express the same title/);
  const original = readFileSync(value.paper, 'utf8');
  const stale = original.replace('<title>Synthetic paper fixture</title>', '<title>paper.html</title>');
  writeFileSync(value.paper, stale);
  const revised = runPaper('review', value.paper, '--structure-only');
  assert(revised.data.issues.some(issue => issue.includes('title metadata')));
  assert.equal(readFileSync(value.paper, 'utf8'), stale);
});

test('switching a copied paper from its original slots preserves authored bytes and rejects stale review', (t) => {
  const value = fixture(t, 'product-vision', { fields: {
    TITLE: 'A bounded direction',
    HERO_TITLE_HTML: 'A <span class="gradient-text">bounded direction</span>',
    DATE: '2025-03-17', AUDIENCE: 'Readers & reviewers', STATUS: 'Research by A. Example',
    SECTION_3_HTML: '<p>Scope remains visible.</p><div id="personas"><h3>Intended readers</h3><p>Synthetic readers use the fixture to verify linked evidence.</p></div>' +
      '<details id="legacy-detail"><summary id="old-summary">Proof <span id="summary-fragment">&amp; limits</span></summary>' +
      '<h3 id="old-heading"><span id="heading-fragment">Proof &amp; limits</span></h3><table id="exact-table">\n\t<tbody><tr><td>12 &amp; 14 — résumé</td></tr></tbody>\n</table>' +
      '<p><a href="#old-heading">Historical deep link</a> and <a href="https://example.com/source?x=1&amp;y=2">source citation</a>.</p></details>',
  } });
  const original = readFileSync(value.paper);
  const authoredSlots = readFileSync(value.input);
  const originalReceipt = receiptFor(value.paper, value.selected);
  writeFileSync(value.receipt, JSON.stringify(originalReceipt));
  const table = Buffer.from(value.fields.SECTION_3_HTML.match(/<table[\s\S]*?<\/table>/)[0]);
  for (const template of layouts) {
    const copy = join(value.directory, `${template}.html`);
    const made = runPaper('init', copy, '--type', value.selected.id, '--content', value.input, '--template', template);
    assert.equal(made.status, 0, made.stdout);
    const bytes = readFileSync(copy), source = bytes.toString('utf8');
    assert(bytes.includes(table), template);
    assert.match(source, /<h1[^>]*>A <span class="gradient-text">bounded direction<\/span><\/h1>/);
    assert.match(source, /<section[^>]*id="legacy-detail"/);
    assert.match(source, /<h3 id="old-summary">Proof &amp; limits<a/);
    for (const alias of ['old-heading', 'summary-fragment', 'heading-fragment']) {
      assert(source.includes(`<span id="${alias}" class="paper-legacy-anchor"`));
    }
    for (const text of ['Scope remains visible.', '2025-03-17', 'Readers &amp; reviewers', 'Research by A. Example',
      'href="#old-heading">Historical deep link', 'href="https://example.com/source?x=1&amp;y=2">source citation',
      'This is a synthetic verification fixture.']) {
      assert(source.includes(text), text);
    }
    if (template === 'enriched') assert.deepEqual(bytes, original, 'explicit enriched matches the unchanged default');
    else assert(runPaper('review', copy, '--author-review', value.receipt).data.issues.some((issue) => issue.includes('stale')));
  }
  const invalid = join(value.directory, 'invalid.html');
  const rejected = runPaper('init', invalid, '--type', value.selected.id, '--template', 'made-up');
  assert.equal(rejected.status, 2);
  assert.match(rejected.stderr, /invalid choice.*made-up/);
  assert.equal(existsSync(invalid), false);
  assert.equal(runPaper('init', value.paper, '--type', value.selected.id, '--template', 'field-notes').status, 1);
  assert.deepEqual(readFileSync(value.paper), original);
  assert.deepEqual(readFileSync(value.input), authoredSlots);
  assert.doesNotMatch(original.toString('utf8'), /<details\b|<summary\b|<footer\b/);
  const inline = join(value.directory, 'inline.json');
  writeFileSync(inline, JSON.stringify({ HERO_TITLE_HTML: '<section>Invalid title structure</section>' }));
  assert.equal(runPaper('init', join(value.directory, 'invalid.html'), '--type', 'product-vision', '--content', inline).status, 1);
});

test('bundled comparisons come from the same labelled authored slots and are not author-approved', (t) => {
  const bridge = /<script id="paper-chooser-preview">[\s\S]*?<\/script>/;
  for (const template of layouts) {
    const value = fixture(t, 'research-and-investigation', { template, fields: example, exactFields: true });
    const file = join(base, 'assets', `${template}${families.includes(template) ? '' : '-example'}.html`);
    const source = readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
    const generated = readFileSync(value.paper, 'utf8');
    assert.match(source, bridge);
    assert.doesNotMatch(generated, bridge);
    assert(source.replace(bridge, '') === generated, `${template}: the chooser bridge is the only preview-specific markup`);
    assert.match(source, /Synthetic example/);
    assert.equal(runPaper('review', file, '--structure-only').data.status, 'needs-author-review');
  }
});

test('normalizing legacy IDs cannot turn escaped attribute data into executable markup', (t) => {
  const value = fixture(t, 'product-vision', { fields: {
    SECTION_3_HTML: '<p>Explicitly synthetic context.</p><details><summary id="safe&quot; onmouseover=&quot;alert(1)">A safe title</summary>' +
      '<h3 id="old&quot; onfocus=&quot;alert(2)">A safe title</h3><p>Actual content survives.</p></details>',
  } });
  const source = readFileSync(value.paper, 'utf8');
  assert.match(source, /href="#safe&amp;quot;|href="#safe&quot;/);
  assert.doesNotMatch(source, /(?:id|href)="[^"]*"\s+on(?:mouseover|focus)="/);
});

test('malformed receipt structures return a hold instead of an exception', (t) => {
  const value = fixture(t);
  for (const receipt of [[], { checks: [], conditionalCoverage: [], browser: [] }]) {
    writeFileSync(value.receipt, JSON.stringify(receipt));
    assert.equal(runPaper('review', value.paper, '--author-review', value.receipt).data.status, 'hold');
  }
});

test('headings and empty coverage aliases cannot stand in for actual overview or required content', (t) => {
  const value = fixture(t);
  const source = readFileSync(value.paper, 'utf8');
  writeFileSync(value.paper, source.replace(/<div id="findings">[\s\S]*?<\/div>/, '<div id="findings"><h3>Findings</h3></div>'));
  assert(runPaper('review', value.paper).data.issues.some((issue) => issue.includes('findings')));
  writeFileSync(value.paper, source.replace(/<section id="paper-section-2">[\s\S]*?<\/section>/,
    '<section id="paper-section-2"><h2>Summary</h2><details data-reader-depth="2"><p id="summary">Hidden argument</p></details></section>'));
  assert(runPaper('review', value.paper).data.issues.some((issue) => issue.includes('useful overview')));
});

test('checklists start unapproved and can be regenerated only for the explicitly named file', (t) => {
  const value = fixture(t);
  assert.equal(runPaper('review', value.paper, '--checklist', value.receipt).data.status, 'needs-author-review');
  const checklist = JSON.parse(readFileSync(value.receipt, 'utf8'));
  assert(Object.values(checklist.checks).every((answer) => answer.status === 'needs-review'));
  assert.equal(checklist.browser.mobile, null);
  assert.equal(runPaper('review', value.paper, '--checklist', value.receipt).status, 1);
  assert.equal(runPaper('review', value.paper, '--checklist', value.receipt, '--overwrite-checklist').data.status, 'needs-author-review');
  assert.equal(runPaper('review', value.paper, '--checklist', value.paper, '--overwrite-checklist').status, 1);
  assert.match(readFileSync(value.paper, 'utf8'), /<!doctype html>/i);
});
