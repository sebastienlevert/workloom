import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import Slugger from 'github-slugger';
import MarkdownIt from 'markdown-it';
import { parse } from 'parse5';
import { readSkillInventory } from './skill-inventory.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repository = 'https://github.com/sebastienlevert/workloom';
const site = new URL('https://sebastienlevert.github.io/workloom/');
const sourceOrigin = 'https://source.invalid';
const href = (path) => `${site.pathname}${path}`;
const skillPage = (name) => `skills/${name}.html`;
const skillSource = (name) => `skills/${name}/SKILL.md`;
const guideSource = 'docs/factory-guide.md';
const guidePage = 'factory.html';
const catalogPage = 'index.html';
const assets = new Map([
  ['site.css', 'docs/pages.css'],
  ['workloom-logo.svg', 'assets/workloom-logo.svg'],
]);
const assetRoutes = new Map([...assets].map(([route, source]) => [source, route]));
const escape = new MarkdownIt().utils.escapeHtml;

function siteOutput(directory) {
  const parent = join(directory, '.pages');
  const output = join(parent, 'workloom');
  for (const path of [parent, output]) {
    const entry = lstatSync(path, { throwIfNoEntry: false });
    assert(!entry || entry.isDirectory(), `${path}: expected a real directory`);
  }
  return output;
}

function sourceLink(path, revision, kind = 'blob') {
  return `${repository}/${kind}/${revision}/${path}`;
}

function renderMarkdown(text, source, routes, directory, revision, subordinate = false) {
  const md = new MarkdownIt({ html: false, linkify: false });
  const slugger = new Slugger();
  const tokens = md.parse(text, {});
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.type === 'heading_open') {
      const title = tokens[i + 1].children.map(({ type, content }) =>
        ['text', 'code_inline', 'image'].includes(type) ? content : '').join('');
      token.attrSet('id', slugger.slug(title) || `section-${i}`);
    }
    if (subordinate && /^heading_(open|close)$/.test(token.type)) {
      token.tag = `h${Math.min(Number(token.tag.slice(1)) + 1, 6)}`;
    }
    for (const child of token.children ?? []) {
      const attribute = { link_open: 'href', image: 'src' }[child.type];
      if (!attribute) continue;
      const target = child.attrGet(attribute);
      if (target.startsWith('#') || /^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(target)) continue;
      const url = new URL(target, `${sourceOrigin}/${source}`);
      const segments = url.pathname.slice(1).split('/').map(decodeURIComponent);
      assert(segments.every((part) => !/[/\\]/.test(part) && part !== '..'),
        `${source}: invalid repository reference ${target}`);
      const path = segments.join('/');
      if (attribute === 'href' && routes.has(path)) {
        child.attrSet(attribute, href(routes.get(path)) + url.search + url.hash);
      } else if (attribute === 'src' && assetRoutes.has(path)) {
        child.attrSet(attribute, href(assetRoutes.get(path)));
      } else {
        const entry = lstatSync(join(directory, path), { throwIfNoEntry: false });
        assert(entry, `${source}: missing repository reference ${target}`);
        const kind = attribute === 'src' ? 'raw' : entry.isDirectory() ? 'tree' : 'blob';
        child.attrSet(attribute, sourceLink(url.pathname.slice(1), revision, kind) + url.search + url.hash);
      }
    }
  }
  return md.renderer.render(tokens, md.options, {});
}

function page({ title, body, source, revision, active }) {
  const nav = (path, label) => `<a href="${href(path)}"${active === path ? ' aria-current="page"' : ''}>${label}</a>`;
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escape(title)} | Workloom</title>
  <link rel="stylesheet" href="${href('site.css')}">
</head>
<body data-source-revision="${revision}">
  <header class="site-header">
    <a class="brand" href="${href('')}"><img src="${href('workloom-logo.svg')}" alt="Workloom" width="150"></a>
    <nav aria-label="Documentation">${nav('', 'Skill catalog')} ${nav(guidePage, 'Factory guide')} <a href="${sourceLink('GLOSSARY.md', revision)}">Glossary on GitHub</a></nav>
  </header>
  <main>${body}</main>
  <footer>
    <a href="${sourceLink(source, revision)}">Page source on GitHub</a>
    <p>Source revision: <a href="${repository}/commit/${revision}"><code>${revision}</code></a></p>
  </footer>
</body>
</html>
`;
}

function checkRevision(revision) {
  assert.match(revision, /^[a-f0-9]{40}$/, 'Source revision must be a full Git commit SHA');
}

export function buildPages(directory, revision) {
  checkRevision(revision);
  const inventory = readSkillInventory(directory);
  const routes = new Map(inventory.map(({ name }) => [skillSource(name), skillPage(name)]));
  routes.set(guideSource, guidePage);
  const pages = new Map();
  const add = (path, details) => pages.set(path, page({ ...details, revision }));
  add(catalogPage, {
    title: 'Skill catalog', source: 'README.md', active: '',
    body: `<h1>Workloom skill catalog</h1>
<p>Explore the skills Workloom bundles for GitHub Copilot CLI, Claude Code, and Codex.</p>
<p>New to Factory? <a href="${href(guidePage)}">Follow the Factory guide</a> from a single issue to a bounded batch.</p>
<ul class="catalog">
${inventory.map(({ name, description }) =>
    `  <li><a data-skill="${name}" href="${href(skillPage(name))}">${name}</a><p>${escape(description)}</p></li>`).join('\n')}
</ul>`,
  });
  for (const { name, description, body } of inventory) {
    const source = skillSource(name);
    add(skillPage(name), {
      title: name, source,
      body: `<h1>${name}</h1>
<p>${escape(description)}</p>
<p>Ask your host to use Workloom’s <code>${name}</code> skill. In GitHub Copilot CLI, invoke <code>/workloom:${name}</code> after installing Workloom. The source below documents supported arguments and examples.</p>
${name === 'factory' ? `<p><a href="${href(guidePage)}">Walk through a Factory run</a>.</p>` : ''}
${renderMarkdown(body, source, routes, directory, revision, true)}`,
    });
  }
  add(guidePage, {
    title: 'Factory guide', source: guideSource, active: guidePage,
    body: renderMarkdown(readFileSync(join(directory, guideSource), 'utf8'), guideSource, routes, directory, revision),
  });

  const output = siteOutput(directory);
  rmSync(output, { recursive: true, force: true });
  mkdirSync(join(output, 'skills'), { recursive: true });
  for (const [path, content] of pages) writeFileSync(join(output, path), content);
  for (const [name, path] of assets) copyFileSync(join(directory, path), join(output, name));
  return pages.size;
}

function* nodes(node) {
  yield node;
  for (const child of node.childNodes ?? []) yield* nodes(child);
}

export function validatePages(directory, revision) {
  checkRevision(revision);
  const output = siteOutput(directory);
  const skills = readSkillInventory(directory).map(({ name }) => name);
  const paths = [catalogPage, guidePage, ...skills.map(skillPage)];
  assert.deepEqual(readdirSync(output).sort(), [catalogPage, guidePage, 'skills', ...assets.keys()].sort(),
    'Unexpected site files or missing page/asset');
  assert.deepEqual(readdirSync(join(output, 'skills')).sort(), skills.map((name) => `${name}.html`).sort(),
    'Missing or unexpected skill page');

  const anchors = new Map();
  const references = [];
  const catalog = new Map();
  for (const path of paths) {
    const file = join(output, path);
    assert(lstatSync(file).isFile(), `${path}: not a regular page file`);
    const ids = new Set();
    const document = parse(readFileSync(file, 'utf8'));
    anchors.set(path, ids);
    for (const node of nodes(document)) {
      if (!node.attrs) continue;
      const attributes = Object.fromEntries(node.attrs.map(({ name, value }) => [name, value]));
      if (node.tagName === 'body') assert.equal(attributes['data-source-revision'], revision, `${path}: source revision`);
      if ('id' in attributes) {
        assert(!ids.has(attributes.id), `${path}: duplicate id #${attributes.id}`);
        ids.add(attributes.id);
      }
      if (path === catalogPage && 'data-skill' in attributes) {
        const skill = attributes['data-skill'];
        assert(!catalog.has(skill), `${path}: duplicate catalog entry for ${skill}`);
        catalog.set(skill, attributes.href);
      }
      for (const attribute of ['href', 'src']) {
        if (attribute in attributes) references.push([path, attributes[attribute]]);
      }
    }
  }
  assert.deepEqual(catalog, new Map(skills.map((name) => [name, href(skillPage(name))])), 'Catalog links do not match the skill inventory');
  for (const asset of assets.keys()) assert(lstatSync(join(output, asset)).isFile(), `${asset}: not a regular asset file`);
  for (const [path, reference] of references) {
    const url = new URL(reference, new URL(path, site));
    if (url.origin !== site.origin) continue;
    const diagnostic = `${path}: ${reference}`;
    assert(url.pathname.startsWith(site.pathname), `${diagnostic} is outside ${site.pathname}`);
    const target = decodeURIComponent(url.pathname.slice(site.pathname.length)) || catalogPage;
    assert(anchors.has(target) || assets.has(target), `${diagnostic} has no site target`);
    if (url.hash) assert(anchors.get(target)?.has(decodeURIComponent(url.hash.slice(1))), `${diagnostic} has no matching fragment`);
  }
  return paths.length;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const revision = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
    const command = process.argv[2];
    assert(['build', 'validate'].includes(command), 'Usage: node scripts/pages.mjs build|validate');
    const count = (command === 'build' ? buildPages : validatePages)(root, revision);
    console.log(`Workloom Pages ${command}: ${count} pages at ${revision}`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
