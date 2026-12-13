import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import MarkdownIt from 'markdown-it';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const read = (path) => readFileSync(join(root, path), 'utf8');
const spec = read('skills/spec/SKILL.md');
const adr = read('skills/adr/SKILL.md');
const shared = read('skills/spec/references/reverse-engineering.md');
const recovery = (text) => text.split(/^## /m)[1];

test('both recovery owners separate scope and write authority from ordinary authoring', () => {
  for (const [name, body, fallback] of [
    ['spec', spec, 'specs/README.md'],
    ['adr', adr, 'adr/README.md'],
  ]) {
    const text = recovery(body);
    assert(text.includes(`/workloom:${name} --reverse-engineer [--scope <capability>] [--draft | --write]`));
    assert.match(text, /Without `--scope`, inventory the entire authorized repository/);
    assert.match(text, /With a scope,\s+(?:cover|recover) .*capability/);
    assert.match(text, /If no convention applies/);
    assert(text.includes(`\`${fallback}\``));
    assert.match(text, /`--draft` or chat-only request takes precedence/);
    assert.match(text, /reuse the bound issue, worktree and PR/);
    assert.match(text, /one\s+draft PR against one\s+qualifying\s+closing\s+issue/);
  }
  assert.match(shared, /pinned revision[\s\S]*committed `HEAD`[\s\S]*full SHA/);
  assert.match(shared, /read-only: no edits \(including indexes\), worktrees,\s+branches, commits, issue\/PR creation, comments, or publication/);
  assert.match(shared, /Reuse governing records\s+and update their existing navigation/);
  assert.match(shared, /fallback location and index\s+only when no applicable convention exists/);
  assert.match(shared, /mark other\s+capabilities out of scope/);
  assert.match(shared, /Track source and delivery\s+revisions separately/);
});

test('recovery preserves conflicting contracts and does not infer ADR approval from shipped behavior', () => {
  assert.match(recovery(spec), /observed behavior at the source revision/);
  assert.match(recovery(spec), /Keep \*\*approved requirements\*\* separate/);
  assert.match(recovery(spec), /show both with evidence; do not rewrite the requirement/);
  assert.match(recovery(adr), /identifiers, statuses, index\s+and supersession links/);
  assert.match(recovery(adr), /Keep an existing status unless actual decision evidence/);
  assert.match(recovery(adr), /neither implementation nor a merged PR establishes acceptance/);
  assert.match(recovery(adr), /If explanations conflict, cite both and keep the conflict open/);
  assert.match(recovery(adr), /Mark unrecorded alternatives as unrecorded/);
  assert.match(recovery(adr), /Cite explicit architectural approval or mark it missing\/unavailable/);
});

const markdown = new MarkdownIt();
const links = (text) => markdown.parse(text, {}).flatMap(({ children }) =>
  (children ?? []).filter(({ type }) => type === 'link_open').map((token) => token.attrGet('href')));
const git = (args, input) => execFileSync('git', args, { cwd: root, encoding: 'utf8', input, stdio: ['pipe', 'pipe', 'pipe'] });

test('README discovers both complete indexes and each recovered document links to pinned evidence', () => {
  const rootLinks = links(read('README.md'));
  const shallow = git(['rev-parse', '--is-shallow-repository']).trim() === 'true';
  const references = new Map();
  for (const directory of ['specs', 'adr']) {
    assert(rootLinks.includes(`${directory}/README.md`));
    const indexLinks = links(read(`${directory}/README.md`));
    const entries = readdirSync(join(root, directory)).filter((name) => name.endsWith('.md') && name !== 'README.md');
    assert(entries.length > 1, `${directory} should have focused records`);
    for (const name of entries) {
      assert(indexLinks.includes(name), `${name} has no index link`);
      const path = `${directory}/${name}`;
      const fileLinks = links(read(path));
      const evidence = fileLinks.filter((target) => target.startsWith('https://github.com/sebastienlevert/workloom/blob/'));
      assert(evidence.length > 0, `${path} has no pinned file evidence`);
      for (const target of evidence) {
        const match = new URL(target).pathname.match(/^\/sebastienlevert\/workloom\/blob\/([a-f0-9]{40})\/(.+)$/);
        assert(match, `${path}: evidence must pin a full revision: ${target}`);
        const [, revision, source] = match;
        const object = `${revision}:${decodeURIComponent(source)}`;
        assert(!/[\r\n\0]/.test(object), `${path}: malformed evidence path: ${target}`);
        references.set(object, { revision, target });
      }
    }
    for (const name of ['README.md', ...entries]) {
      const file = join(root, directory, name);
      for (const target of links(readFileSync(file, 'utf8'))) {
        if (/^https?:|^#/.test(target)) continue;
        assert(readFileSync(resolve(dirname(file), target.split('#')[0]), 'utf8').trim(), `${name}: ${target}`);
      }
    }
  }

  // Check every distinct reference in one Git process. Packaging CI may lack the historical commits.
  const commitQueries = shallow ? [...new Set([...references.values()].map(({ revision }) => `${revision}^{commit}`))] : [];
  const queries = [...commitQueries, ...references.keys()];
  const answers = git(['cat-file', '--batch-check=%(objecttype)'], `${queries.join('\n')}\n`).trimEnd().split(/\r?\n/);
  assert.equal(answers.length, queries.length);
  const types = new Map(queries.map((query, i) => [query, answers[i]]));
  for (const [object, { revision, target }] of references) {
    const commit = `${revision}^{commit}`;
    if (shallow && types.get(commit) === `${commit} missing`) continue;
    assert.equal(types.get(object), 'blob', target);
  }
});
