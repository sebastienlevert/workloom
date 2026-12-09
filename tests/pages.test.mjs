import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { buildPages, validatePages } from '../scripts/pages.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const revision = 'a'.repeat(40);
const newer = 'b'.repeat(40);

function fixture(t) {
  mkdirSync(join(root, '.pages'), { recursive: true });
  const directory = mkdtempSync(join(root, '.pages', 'fixture-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function put(directory, path, text) {
  const file = join(directory, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

function skill(directory, name, description, body = '') {
  put(directory, `skills/${name}/SKILL.md`, `---\nname: ${name}\ndescription: >\n  ${description}\n---\n${body}`);
}

function siteFixture(t) {
  const directory = fixture(t);
  put(directory, 'docs/factory-guide.md', '# Factory guide\n\nSee [alpha](../skills/alpha/SKILL.md#run-it).');
  put(directory, 'docs/pages.css', 'body { margin: 0; }');
  put(directory, 'assets/workloom-logo.svg', '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
  put(directory, 'README.md', '# Fixture');
  skill(directory, 'alpha', 'Original description.', '## Run it\n\n[README](../../README.md)\n\n```\n/foo <args>\n```\n\n<script>doNotRun()</script>');
  return { directory, output: join(directory, '.pages', 'workloom') };
}

test('build discovers added, edited, renamed and removed skills and clears stale output', (t) => {
  const { directory, output } = siteFixture(t);
  const read = (path) => readFileSync(join(output, path), 'utf8');
  assert.equal(buildPages(directory, revision), 3);
  assert.equal(validatePages(directory, revision), 3);
  assert.match(read('index.html'), /<a data-skill="alpha" href="\/workloom\/skills\/alpha\.html">alpha<\/a>/);
  const alpha = read('skills/alpha.html');
  assert.match(alpha, /\/workloom:alpha/);
  assert.match(alpha, /\/foo &lt;args&gt;/);
  assert.match(alpha, /&lt;script&gt;doNotRun/);
  assert.doesNotMatch(alpha, /<script[>\s]/i);
  assert(alpha.includes(`https://github.com/sebastienlevert/workloom/blob/${revision}/README.md`));
  assert.match(read('factory.html'), /href="\/workloom\/skills\/alpha\.html#run-it"/);

  skill(directory, 'beta', 'Additional skill.');
  skill(directory, 'alpha', 'Updated description.', '## Run it');
  assert.equal(buildPages(directory, newer), 4);
  assert.equal(validatePages(directory, newer), 4);
  assert.match(read('index.html'), /Updated description/);
  assert.match(read('index.html'), /data-skill="beta"/);
  assert.doesNotMatch(read('index.html'), /Original description/);
  assert(read('skills/alpha.html').includes(newer));

  renameSync(join(directory, 'skills/beta'), join(directory, 'skills/renamed'));
  skill(directory, 'renamed', 'Renamed skill.');
  rmSync(join(directory, 'skills/alpha'), { recursive: true });
  put(directory, 'docs/factory-guide.md', '# Updated guide\n\n[Renamed](../skills/renamed/SKILL.md).');
  assert.equal(buildPages(directory, newer), 3);
  assert.equal(validatePages(directory, newer), 3);
  assert.match(read('index.html'), /data-skill="renamed"/);
  assert.doesNotMatch(read('index.html'), /data-skill="(?:alpha|beta)"/);
  for (const old of ['alpha', 'beta']) assert.throws(() => read(`skills/${old}.html`), { code: 'ENOENT' });
});

test('catalog and skill pages render decoded YAML descriptions as text', (t) => {
  const { directory, output } = siteFixture(t);
  put(directory, 'skills/alpha/SKILL.md',
    '---\nname: alpha\ndescription: "Read <em>this</em>\\n& that"\n---\n## Run it\n');
  buildPages(directory, revision);
  assert.equal(validatePages(directory, revision), 3);
  for (const path of ['index.html', 'skills/alpha.html']) {
    assert.match(readFileSync(join(output, path), 'utf8'), /<p>Read &lt;em&gt;this&lt;\/em&gt;\n&amp; that<\/p>/);
  }
});

test('validator rejects missing pages and assets, invalid project paths, and broken fragments', (t) => {
  const { directory, output } = siteFixture(t);
  const cases = [
    ['skills/alpha.html', null, /Missing or unexpected skill page/],
    ['site.css', null, /missing page\/asset/],
    ['factory.html', ['#run-it', '#missing'], /factory\.html: .*#missing has no matching fragment/],
    ['index.html', ['href="/workloom/site.css"', 'href="/site.css"'], /index\.html: \/site\.css is outside \/workloom\//],
    ['index.html', ['href="/workloom/site.css"', 'href="/workloom/nonexistent.css"'], /index\.html: \/workloom\/nonexistent\.css has no site target/],
  ];
  for (const [page, replacement, expected] of cases) {
    buildPages(directory, revision);
    const file = join(output, page);
    if (replacement) writeFileSync(file, readFileSync(file, 'utf8').replace(...replacement));
    else rmSync(file);
    assert.throws(() => validatePages(directory, revision), expected);
  }
});

const workflow = parse(readFileSync(join(root, '.github/workflows/pages.yml'), 'utf8'));

test('only successful exact-revision main pushes can feed the serialized privileged deploy job', () => {
  const { build, deploy } = workflow.jobs;
  const mainPush = "github.event_name == 'push' && github.ref == 'refs/heads/main'";
  assert.deepEqual(workflow.on, { pull_request: null, push: { branches: ['main'] } });
  assert.deepEqual(workflow.permissions, { contents: 'read' });
  assert.equal(build.permissions, undefined);
  assert.equal(build.concurrency, undefined);
  const checkout = build.steps.find((step) => step.uses?.startsWith('actions/checkout@'));
  assert.equal(checkout.with.ref, '${{ github.sha }}');
  assert.equal(checkout.with['persist-credentials'], false);
  const gate = build.steps.find((step) => step.run?.includes('npm run pages:validate'));
  const upload = build.steps.find((step) => step.uses?.startsWith('actions/upload-pages-artifact@'));
  assert.match(gate.run, /git rev-parse HEAD[\s\S]*GITHUB_SHA[\s\S]*npm run pages:build\nnpm run pages:validate/);
  assert(build.steps.indexOf(gate) < build.steps.indexOf(upload));
  assert.equal(gate['continue-on-error'], undefined);
  assert.equal(upload.if, mainPush);
  assert.equal(upload.with.path, '.pages/workloom');
  assert.equal(upload.with.name, build.outputs.artifact);
  assert.match(build.steps.find((step) => step.id === 'artifact').run, /\$\{GITHUB_RUN_ID\}-\$\{GITHUB_RUN_ATTEMPT\}/);
  assert.equal(deploy.needs, 'build');
  assert.equal(deploy.if, mainPush);
  assert.deepEqual(deploy.permissions, { contents: 'read', pages: 'write', 'id-token': 'write' });
  assert.equal(deploy.environment.name, 'github-pages');
  // An old job arriving late can queue, but must not eject a newer pending deploy.
  assert.deepEqual(deploy.concurrency, { group: 'workloom-pages-deploy', queue: 'max' });
  const [freshness, publish] = deploy.steps;
  assert.equal(deploy.steps.length, 2);
  assert.equal(freshness.id, 'freshness');
  assert.match(publish.uses, /^actions\/deploy-pages@[0-9a-f]{40}$/);
  assert.equal(publish.if, "steps.freshness.outputs.current == 'true'");
  assert.equal(publish.with.artifact_name, '${{ needs.build.outputs.artifact }}');
});

test('the freshness gate accepts current main only, rejects obsolete arrivals, and fails closed on unreadable state', (t) => {
  const directory = fixture(t);
  const output = join(directory, 'output');
  const { run } = workflow.jobs.deploy.steps.find((step) => step.id === 'freshness');
  const script = `gh() {
  [[ "$*" == "api repos/fixture/workloom/git/ref/heads/main --jq .object.sha" ]] || return 2
  [[ "$TIP" != "unavailable" ]] || return 1
  printf '%s\\n' "$TIP"
}
${run}`;
  const bash = process.platform === 'win32'
    ? resolve(execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim(), '../../../bin/bash.exe')
    : 'bash';
  for (const [tip, expectedExit, expectedOutput] of [
    [revision, 0, 'current=true\n'],
    [newer, 0, ''],
    ['not-a-sha', 1, ''],
    ['unavailable', 1, ''],
  ]) {
    writeFileSync(output, '');
    const result = spawnSync(bash, ['--noprofile', '--norc', '-eo', 'pipefail', '-c', script], {
      cwd: directory, encoding: 'utf8',
      env: { ...process.env, TIP: tip, GITHUB_SHA: revision, GITHUB_REPOSITORY: 'fixture/workloom', GITHUB_OUTPUT: 'output' },
    });
    assert.ifError(result.error);
    assert.equal(result.status, expectedExit, result.stderr);
    assert.equal(readFileSync(output, 'utf8').replace(/\r\n/g, '\n'), expectedOutput);
  }
});
