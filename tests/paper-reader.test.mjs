import assert from 'node:assert/strict';
import { cpSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { test } from 'node:test';
import { Script } from 'node:vm';
import { atlas, base, example, families, fixture, glossaryHeader, layouts, receiptFor, runPaper, types } from './helpers/paper-fixture.mjs';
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
    assert.match(source, /id="terminology"/);
    assert.doesNotMatch(source, /id="(?:paper-reader-persona|paper-palette|paper-use-default)"|<footer\b|<details\b/);
    assert.match(source, /class="heading-anchor" href="#[^"]+-heading"/);
    assert.doesNotMatch(source, /id="component-library"/);
    const coverage = selected.mainSections.flatMap((group) => group.required);
    assert.deepEqual([...coverage].sort(), selected.required.map((topic) => topic.id).sort());
  }
  const rules = JSON.parse(readFileSync(join(base, 'references', 'critical-content-rules.json'), 'utf8'));
  assert(!rules.evaluationServiceTopic);
  const catalog = JSON.parse(readFileSync(join(base, 'references', 'paper-types.json'), 'utf8'));
  assert.deepEqual(Object.keys(catalog.layouts), layouts);
  for (const file of Object.values(catalog.layouts)) assert(existsSync(join(base, file)), file);
});

test('template regeneration remains portable when Git checks out CRLF without attributes', (t) => {
  const value = fixture(t);
  const portable = join(value.directory, 'portable-skill');
  cpSync(base, portable, { recursive: true });
  for (const path of [
    join(portable, 'assets', 'paper.html'),
    join(portable, 'assets', 'product-story.html'),
    join(portable, 'assets', 'reading.css'),
    join(portable, 'assets', 'glossary.css'),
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
  writeFileSync(value.paper, readFileSync(value.paper, 'utf8').replace('id="terminology"', 'id="removed-glossary"'));
  assert(runPaper('review', value.paper).data.issues.some((issue) => issue.includes('Glossary')));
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
    let originalIds, originalMain;
    for (const template of layouts) {
      const value = fixture(t, selected.id, { template });
      const source = readFileSync(value.paper, 'utf8');
      const label = `${template}/${selected.id}`;
      const checked = runPaper('review', value.paper, '--structure-only');
      assert.equal(checked.status, 0, `${label}: ${JSON.stringify(checked.data)}`);
      assert.equal(checked.data.status, 'needs-author-review');
      assert.equal(source.match(/<section id="paper-section-/g).length, 5);
      assert.match(source, /id="terminology"><h3 id="terminology-heading">Glossary<a[^>]+href="#terminology-heading"/);
      assert(source.includes(`</h3>${value.fields.TERMINOLOGY_HTML}`), label);
      assert.match(source, /href="#deep-target"/);
      assert.doesNotMatch(source, /id="(?:component-library|paper-reader-persona|paper-palette|paper-use-default)"|Where the hold happens|<footer\b|<details\b/);
      if (template !== 'enriched') assert(source.includes(`data-template-variant="${template}"`));
      const main = source.match(/<main\b[\s\S]*?<\/main>/)[0];
      const ids = [...main.matchAll(/<[^<>]+ id="([^"]+)"/g)].map((match) => match[1]);
      if (originalIds) {
        assert.deepEqual(ids, originalIds, label);
        assert.equal(main, originalMain, `${label}: keep one canonical paper DOM across layouts`);
      } else {
        originalIds = ids;
        originalMain = main;
      }
    }
  }
});

test('Glossary tables keep authored bytes in init and same- and cross-layout copies', (t) => {
  const table = `<TABLE id='authored-glossary'>\r\n<caption id="table-caption">Working definitions</caption>\r\n${glossaryHeader}` +
    "\r\n<tbody>\r\n<tr><th scope='row'><code>Clearance&#160;&amp; limits</code></th>" +
    '<td><p><strong>Not approval.</strong> See <a class="heading-anchor" href="#sources">source &amp; notes</a>.</p></td></tr>\r\n</tbody>\r\n</TABLE>';
  const value = fixture(t, 'delivery-roadmap', { fields: { TERMINOLOGY_HTML: table } });
  const original = readFileSync(value.paper);
  assert(original.includes(Buffer.from(table)), 'compare with the authored table, not a normalized copy');
  writeFileSync(value.receipt, JSON.stringify(receiptFor(value.paper, value.selected)));
  for (const template of ['enriched', 'decision-brief']) {
    const copy = join(value.directory, `table-${template}.html`);
    const result = runPaper('restyle', value.paper, copy, '--template', template);
    assert.equal(result.status, 0, result.stdout);
    const bytes = readFileSync(copy);
    assert(bytes.includes(Buffer.from(table)), template);
    const checked = runPaper('review', copy, '--author-review', value.receipt).data;
    if (template === 'enriched') {
      assert.deepEqual(bytes, original);
      assert.equal(checked.status, 'ready');
    } else assert(checked.issues.some((issue) => issue.includes('stale')));
  }
  assert.deepEqual(readFileSync(value.paper), original);
});

test('both legacy Glossary inputs preserve links, IDs, content and nested markup during migration', (t) => {
  for (const list of [true, false]) {
    const term = '<em>Proof &amp; limits</em>';
    const definition = '<p>A <strong>bounded</strong> observation <a href="https://example.com/a?x=1&amp;y=2">with source</a>.</p>';
    const legacy = list
      ? `<dl id='legacy-list'>\r\n<dt id="historical-term">${term}</dt><dd id="legacy-definition">${definition}</dd>\r\n</dl>`
      : `<p id="historical-term">${term}</p>\r\n<blockquote id="legacy-definition">${definition}</blockquote>`;
    const value = fixture(t, 'research-and-investigation', { template: 'field-notes', fields: {
      TERMINOLOGY_HTML: legacy, DATE: '2025-03-17', AUDIENCE: 'A. Example, author',
    } });
    const generated = readFileSync(value.paper, 'utf8');
    assert(generated.includes(`<td id="historical-term">${term}</td>`));
    assert(generated.includes(`<td id="legacy-definition">${definition}</td>`));
    if (list) assert(generated.includes("<tbody id='legacy-list'>\r\n"));
    assert.equal(runPaper('review', value.paper, '--structure-only').status, 0);
    const receipt = receiptFor(value.paper, value.selected);
    const old = generated.replace(/(<h3 id="terminology-heading">)Glossary(.*?)Link to Glossary/,
      '$1Terminology$2Link to Terminology')
      .replace(/(<h3 id="terminology-heading">.*?<\/h3>)<table>[\s\S]*?<\/table>/, `$1${legacy}`)
      .replace(/<style id="paper-glossary-style">[\s\S]*?<\/style>/, '')
      .replace('</main>', '<p><a href="#historical-term">Historical link</a></p></main>');
    writeFileSync(value.paper, old);
    const legacyReview = runPaper('review', value.paper, '--structure-only').data;
    assert.equal(legacyReview.status, 'hold');
    receipt.sha256 = legacyReview.sha256;
    writeFileSync(value.receipt, JSON.stringify(receipt));
    for (const template of ['field-notes', 'enriched']) {
      const copy = join(value.directory, `migrated-${template}.html`);
      const outcome = runPaper('restyle', value.paper, copy, '--template', template);
      assert.equal(outcome.status, 0, outcome.stdout);
      const migrated = readFileSync(copy, 'utf8');
      assert(migrated.includes(generated.match(/<div class="paper-terminology"[\s\S]*?<\/div>/)[0]));
      assert.match(migrated, /<style id="paper-glossary-style">/);
      for (const text of ['2025-03-17', 'A. Example, author', 'href="#historical-term"', 'This is a synthetic verification fixture.']) {
        assert(migrated.includes(text), text);
      }
      assert.equal(runPaper('review', copy, '--structure-only').status, 0);
      assert(runPaper('review', copy, '--author-review', value.receipt).data.issues.some((issue) => issue.includes('stale')));
    }
    assert.equal(readFileSync(value.paper, 'utf8'), old);
  }
});

test('malformed, hidden, merged and empty Glossary markup holds in init, review and restyle', (t) => {
  const value = fixture(t);
  const source = readFileSync(value.paper, 'utf8');
  const original = value.fields.TERMINOLOGY_HTML;
  const invalid = join(value.directory, 'invalid.html');
  for (const [fragment, issue] of [
    ['', /table/],
    [original.replace('Definition', 'Meaning'), /column headers/],
    [original.replace('<tbody>', '<tbody aria-hidden="true">'), /visible/],
    [original.replace('<tr><td>', '<tr style="visibility: collapse"><td>'), /visible/],
    [original.replace('<table>', '<table role="presentation">'), /native table semantics/],
    [original.replace('<td>Fixture', '<td colspan="2">Fixture'), /merged/],
    [original.replace('<td>Fixture', '<td rowspan="0">Fixture'), /merged/],
    [original.replace('Fixture', '<span hidden>Not visible</span>&nbsp;'), /nonempty/],
    [original.replace('<td>Fixture</td>', '<td>Fixture'), /malformed/],
    [original.replace('<td>Fixture', '<td hidden hidden="false">Fixture'), /malformed/],
    [original.replace('<tr><td>', '<tr>Stray text<td>'), /loose text/i],
    [`<table>${glossaryHeader}<tbody></tbody></table>`, /entry row/],
    [`${original}${original}`, /one native table/],
    ['<dl><dd>Reversed definition</dd><dt>Term</dt></dl>', /ordered/],
  ]) {
    writeFileSync(value.input, JSON.stringify({ TERMINOLOGY_HTML: fragment }));
    const init = runPaper('init', invalid, '--type', value.selected.id, '--content', value.input);
    assert.equal(init.status, 1, fragment);
    assert.match(init.data.error, issue);
    writeFileSync(value.paper, source.replace(original, fragment));
    const review = runPaper('review', value.paper, '--structure-only');
    assert.equal(review.status, 1, fragment);
    assert(review.data.issues.some((text) => text.includes('Glossary')), review.stdout);
    const restyle = runPaper('restyle', value.paper, invalid, '--template', 'enriched');
    assert.equal(restyle.status, 1, fragment);
    assert.match(restyle.data.error, issue);
    assert(!existsSync(invalid));
  }
  writeFileSync(value.paper, source.replace('<section id="paper-section-1">', '<section id="paper-section-1" hidden>'));
  assert(runPaper('review', value.paper, '--structure-only').data.issues.some((issue) => issue.includes('ancestors visible')));
});

test('switching a copied paper from its original slots preserves authored bytes and rejects stale review', (t) => {
  const value = fixture(t, 'product-vision', { fields: {
    HERO_TITLE_HTML: 'A <span class="gradient-text">bounded direction</span>',
    DATE: '2025-03-17', AUDIENCE: 'Readers & reviewers', STATUS: 'Research by A. Example',
    SECTION_3_HTML: '<p>Scope remains visible.</p><div id="personas"><h3>Intended readers</h3><p>Synthetic readers use the fixture to verify linked evidence.</p></div>' +
      '<details id="legacy-detail"><summary id="old-summary">Proof <span id="summary-fragment">&amp; limits</span></summary>' +
      '<h3 id="old-heading"><span id="heading-fragment">Proof &amp; limits</span></h3><table id="exact-table">\r\n\t<tbody><tr><td><h4 id="table-note">Table note</h4>12 &amp; 14 — résumé</td></tr></tbody>\r\n</table>' +
      '<p><a href="#old-heading">Historical deep link</a> and <a href="https://example.com/source?x=1&amp;y=2">source citation</a>.</p></details>',
  } });
  const original = readFileSync(value.paper);
  const authoredSlots = readFileSync(value.input);
  const originalReceipt = receiptFor(value.paper, value.selected);
  writeFileSync(value.receipt, JSON.stringify(originalReceipt));
  const legacyTable = Buffer.from(original.toString('utf8').match(/<table id="exact-table">[\s\S]*?<\/table>/)[0]);
  for (const template of layouts) {
    const copy = join(value.directory, `${template}.html`);
    const made = runPaper('init', copy, '--type', value.selected.id, '--content', value.input, '--template', template);
    assert.equal(made.status, 0, made.stdout);
    const bytes = readFileSync(copy), source = bytes.toString('utf8');
    assert(bytes.includes(legacyTable), template);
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

test('restyling saved HTML changes only known presentation and leaves the source untouched', (t) => {
  const value = fixture(t, 'research-and-investigation', { palette: 'plum', fields: example, exactFields: true });
  const saved = readFileSync(value.paper, 'utf8').replace('Undated', '2026-01-02')
    .replace('Paper authors', 'Maintainers · authored by A. Example')
    .replace('It contains no observations', '<a href="https://example.com/a?x=1&amp;y=2">Evidence limit</a>: it contains no observations')
    .replace(/<table id="route-matrix">[\s\S]*?<\/table>/, (table) => table.replace(/\n/g, '\r\n')
      .replace('Sorting waits for correction.', '<h4 id="table-note">Correction</h4>Sorting waits for correction.'));
  writeFileSync(value.paper, saved);
  writeFileSync(value.receipt, JSON.stringify(receiptFor(value.paper, value.selected)));
  const original = readFileSync(value.paper);
  const table = Buffer.from(saved.match(/<table id="route-matrix">[\s\S]*?<\/table>/)[0]);
  let input = value.paper;
  for (const template of [...families, 'product-story', 'enriched']) {
    const output = join(value.directory, `copy-${template}.html`);
    const result = runPaper('restyle', input, output, '--template', template);
    assert.equal(result.status, 0, result.stdout);
    const bytes = readFileSync(output), html = bytes.toString('utf8');
    assert(bytes.includes(table), template);
    assert.match(html, /data-default-palette="plum" data-palette="plum"/);
    assert.match(html, /<span>2026-01-02<\/span><span>Maintainers · authored by A\. Example<\/span>/);
    assert.match(html, /href="https:\/\/example\.com\/a\?x=1&amp;y=2"/);
    assert.match(html, /href="#route-matrix"/);
    assert.equal(runPaper('review', output, '--structure-only').status, 0);
    if (template !== 'enriched') {
      assert.match(html, new RegExp(`data-template-variant="${template}"`));
      assert(runPaper('review', output, '--author-review', value.receipt).data.issues.some((issue) => issue.includes('stale')));
    }
    input = output;
  }
  assert.deepEqual(readFileSync(input), original, 'round-trip preserves every non-presentation byte');
  assert.deepEqual(readFileSync(value.paper), original);
  assert.equal(runPaper('restyle', value.paper, value.paper, '--template', 'decision-brief').status, 1);
  assert.deepEqual(readFileSync(value.paper), original);
  const custom = join(value.directory, 'custom.html');
  const rejected = join(value.directory, 'rejected.html');
  writeFileSync(custom, saved.replace('<header class="paper-head">', '<header class="paper-head" id="authored-anchor">'));
  const result = runPaper('restyle', custom, rejected, '--template', 'decision-brief');
  assert.equal(result.status, 1);
  assert.match(result.data.error, /Unrecognized paper layout markup/);
  assert.equal(existsSync(rejected), false);
});

test('bundled comparisons come from the same labelled authored slots and are not author-approved', (t) => {
  for (const template of families) {
    const value = fixture(t, 'research-and-investigation', { template, fields: example, exactFields: true });
    const file = join(base, 'assets', `${template}.html`);
    const source = readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
    assert.equal(source, readFileSync(value.paper, 'utf8'));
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
