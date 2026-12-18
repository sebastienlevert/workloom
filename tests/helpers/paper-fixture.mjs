import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
export const base = join(root, 'skills', 'paper');
export const atlas = join(base, 'assets', 'paper.html');
export const types = JSON.parse(readFileSync(join(base, 'references', 'paper-types.json'), 'utf8')).types;
export const families = ['editorial-journal', 'evidence-atlas', 'decision-brief', 'field-notes'];
export const layouts = ['enriched', 'product-story', ...families];
export const example = JSON.parse(readFileSync(join(base, 'assets', 'layout-example.json'), 'utf8'));

export function runPaper(...args) {
  const result = spawnSync(process.platform === 'win32' ? 'python' : 'python3',
    [join(base, 'scripts', 'paper.py'), ...args], {
      cwd: root, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
    });
  assert(!result.error, result.error?.message);
  assert.equal(result.signal, null, result.stderr);
  return { ...result, data: result.stdout ? JSON.parse(result.stdout) : null };
}

export function fixture(t, identifier = 'research-and-investigation', options = {}) {
  const directory = join(root, `.paper-fixture-${randomUUID()}`);
  mkdirSync(directory);
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const selected = types.find((type) => type.id === identifier);
  const fields = options.exactFields ? { ...options.fields } : {
    TITLE: 'Synthetic paper fixture',
    DESCRIPTION: 'A labelled fixture for paper behavior, not product evidence.',
    BRAND: 'Paper',
    DEK: 'This synthetic fixture makes no delivery, funding or approval claim.',
    STATUS: 'Synthetic',
    DATE: 'Undated',
    AUDIENCE: 'Test readers',
    SIDEBAR_NOTE: selected.goal,
    FOOTER_HTML: '<p>This is a synthetic verification fixture.</p>',
    TERMINOLOGY_HTML: '<dl><dt id="fixture-term">Fixture</dt><dd id="fixture-definition">A synthetic test input, not independent evidence or approval.</dd></dl>',
  };
  if (!options.exactFields) selected.mainSections.forEach((group, index) => {
    fields[`SECTION_${index + 1}_HEADING`] = group.title;
    fields[`SECTION_${index + 1}_HTML`] = '<p>This is a synthetic fixture. Scope and uncertainty remain visible.</p>' +
      group.required.filter((id) => id !== 'terminology').map((id) => {
        const topic = selected.required.find((item) => item.id === id);
        return `<div id="${id}"><h3>${topic.title}</h3><p>This synthetic content tests ${id} coverage, not a real capability.</p></div>`;
      }).join('');
  });
  if (!options.exactFields) fields.SECTION_3_HTML += '<details data-reader-depth="1" id="depth-one"><summary>Supporting detail</summary>' +
    '<p>Optional synthetic supporting detail.</p><details data-reader-depth="2" data-paper-reference="true" id="depth-two">' +
    '<summary>Technical reference</summary><p id="deep-target">Synthetic reference only.</p></details></details>' +
    '<p><a href="#deep-target">Read the technical reference</a></p>' +
    '<pre id="fixture-code"><code class="language-json">{\n  "sample": true\n}</code></pre>' +
    '<figure class="architecture" id="fixture-diagram"><div class="diagram-wrapper"><svg class="diagram" viewBox="0 0 640 180" role="img" aria-label="Synthetic local to remote flow">' +
    '<rect x="12" y="12" width="270" height="130" rx="8" fill="var(--cp-surface-soft)" stroke="var(--cp-border)"></rect>' +
    '<text x="35" y="85" fill="var(--cp-text)">Local definition</text><path d="M282 77h64" stroke="var(--cp-link)"></path>' +
    '<rect x="346" y="12" width="280" height="130" rx="8" fill="var(--cp-surface-soft)" stroke="var(--cp-border)"></rect>' +
    '<text x="365" y="85" fill="var(--cp-text)">Synthetic processing</text></svg></div><figcaption>Illustration only; nothing is transmitted.</figcaption></figure>';
  if (!options.exactFields && !options.fields?.TERMINOLOGY_HTML) {
    fields.SECTION_1_HTML += '<p><a href="#fixture-definition">Fixture definition</a></p>';
  }
  if (!options.exactFields) Object.assign(fields, options.fields);
  const input = join(directory, 'fields.json');
  const paper = join(directory, 'paper.html');
  writeFileSync(input, JSON.stringify(fields));
  const generated = runPaper('init', paper, '--type', identifier, '--content', input, '--palette', options.palette || 'azure',
    ...(options.template ? ['--template', options.template] : []));
  assert.equal(generated.status, 0, generated.stdout + generated.stderr);
  const receipt = join(directory, 'review.json');
  return { directory, input, paper, receipt, selected, fields };
}

export function receiptFor(paper, selected) {
  const checked = runPaper('review', paper, '--structure-only');
  assert.equal(checked.status, 0, JSON.stringify(checked.data));
  assert.equal(checked.data.status, 'needs-author-review');
  return {
    sha256: checked.data.sha256,
    type: selected.id,
    checks: Object.fromEntries(checked.data.rubric.map(({ id }) => [id, {
      status: 'pass',
      rationale: 'This labelled synthetic fixture exercises review completeness; it does not claim independent truth verification.',
      anchors: ['#paper-section-1', '#sources'],
    }])),
    conditionalCoverage: Object.fromEntries(selected.conditional.map(({ id }) => [id, {
      applies: false, reason: 'The synthetic fixture does not request this conditional scope.',
    }])),
    browser: { offline: true, desktop: true, mobile: true, keyboard: true, readerControls: true },
  };
}
