import assert from 'node:assert/strict';
import { lstatSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readFactoryConfig } from '../skills/factory/scripts/phase-config.mjs';
import { buildPolicyRuntime } from './build-policy-runtime.mjs';
import { readSkillInventory } from './skill-inventory.mjs';

const schema = 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json';
const defaultRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const manifestTextFields = ['version', 'description', 'homepage', 'repository', 'license'];
const manifestFields = new Set(['$schema', 'name', 'author', 'keywords', 'extensions', ...manifestTextFields]);
const domainLabel = '[a-z0-9](?:[a-z0-9-]*[a-z0-9])?';
const reverseDomain = new RegExp(`^${domainLabel}(?:\\.${domainLabel})+$`, 'i');

function readJson(root, path) {
  const file = join(root, path);
  assert(lstatSync(file).isFile(), `${path} must be a regular file`);
  return JSON.parse(readFileSync(file, 'utf8'));
}

export function validatePortableManifest(manifest) {
  assert(isObject(manifest), 'portable plugin.json must be an object');
  assert.equal(manifest.$schema, schema, 'portable manifest schema ($schema)');
  assert(typeof manifest.name === 'string' && manifest.name.length <= 64 &&
    /^(?!.*(?:--|\.\.))[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(manifest.name),
    'portable manifest name must be 1-64 lowercase ASCII characters, with alphanumeric ends and no repeated periods or hyphens');
  for (const field of Object.keys(manifest)) {
    assert(manifestFields.has(field), `portable manifest has unknown field "${field}"`);
  }
  for (const field of manifestTextFields) {
    if (Object.hasOwn(manifest, field)) {
      assert(typeof manifest[field] === 'string', `portable manifest ${field} must be a string`);
    }
  }
  if (Object.hasOwn(manifest, 'author')) {
    assert(isObject(manifest.author), 'portable manifest author must be an object');
    for (const [key, value] of Object.entries(manifest.author)) {
      assert(['name', 'email', 'url'].includes(key) && typeof value === 'string',
        `portable manifest author.${key} must be a permitted string field`);
    }
  }
  if (Object.hasOwn(manifest, 'keywords')) {
    assert(Array.isArray(manifest.keywords) && manifest.keywords.every((item) => typeof item === 'string'),
      'portable manifest keywords must be an array of strings');
  }
  if (Object.hasOwn(manifest, 'extensions')) {
    assert(isObject(manifest.extensions), 'portable extensions must map namespaces to objects');
    for (const [key, value] of Object.entries(manifest.extensions)) {
      assert(reverseDomain.test(key), `portable extensions namespace "${key}" must be a reverse-domain identifier`);
      assert(isObject(value), `portable extensions.${key} must be an object`);
    }
  }
}

export function validateMarketplace(root = defaultRoot) {
  const manifest = readJson(root, 'plugin.json');
  validatePortableManifest(manifest);

  readFactoryConfig(join(root, 'skills', 'factory', 'config.json'));
  for (const directory of ['.github/plugin', '.claude-plugin', '.codex-plugin', '.agents/plugins']) {
    const entry = lstatSync(join(root, directory));
    assert(
      entry.isDirectory() && !entry.isSymbolicLink(),
      `${directory} must be a real directory, not a symlink`
    );
  }

  assert.match(manifest.name, /^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'Workloom release name must be lowercase kebab-case');
  assert(/^\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.+-]+)?$/.test(manifest.version), 'Workloom release version is required');
  assert(manifest.description?.trim(), 'plugin description is required');

  const extension = 'com.github.copilot/extensions/factory-draft-runner';
  assert(lstatSync(join(root, extension, 'extension.mjs'), { throwIfNoEntry: false })?.isFile(),
    'Factory extension entry is required in the Copilot namespace');
  const { tools } = readJson(root, `${extension}/extension.json`);
  assert.deepEqual(Array.isArray(tools) ? tools.map((tool) => tool?.name) : tools, ['workloom_factory_runner'],
    'Factory extension must advertise exactly one runner tool');

  for (const path of ['.claude-plugin/plugin.json', '.codex-plugin/plugin.json']) {
    const compatibility = readJson(root, path);
    for (const field of ['name', 'version', 'description', 'author', 'repository']) {
      assert.deepEqual(compatibility[field], manifest[field], `${path}: ${field} drift`);
    }
  }
  assert.equal(readJson(root, '.codex-plugin/plugin.json').skills, './skills/');

  const github = readJson(root, '.github/plugin/marketplace.json');
  const claude = readJson(root, '.claude-plugin/marketplace.json');
  assert.deepEqual(claude, github, 'Copilot and Claude catalogs must match');
  assert(github.name?.trim(), 'marketplace name is required');
  assert(github.owner?.name?.trim(), 'marketplace owner is required');
  assert.equal(github.metadata.version, manifest.version, 'catalog version drift');
  assert.equal(github.plugins.length, 1, 'this catalog distributes one shared toolkit');
  const entry = github.plugins[0];
  for (const field of ['name', 'version', 'description', 'author']) {
    assert.deepEqual(entry[field], manifest[field], `catalog ${field} drift`);
  }
  assert.equal(entry.source, './', 'plugin source must resolve to the repository root');

  const codex = readJson(root, '.agents/plugins/marketplace.json');
  assert.equal(codex.name, github.name, 'Codex marketplace identity drift');
  assert(codex.interface.displayName?.trim(), 'Codex display name is required');
  assert.equal(codex.plugins.length, 1);
  assert.equal(codex.plugins[0].name, manifest.name, 'Codex plugin identity drift');
  assert.deepEqual(
    codex.plugins[0].source,
    { source: 'local', path: './' },
    'Codex plugin source must resolve to the repository root'
  );
  assert.deepEqual(codex.plugins[0].policy, {
    installation: 'AVAILABLE',
    authentication: 'ON_INSTALL',
  });
  assert.equal(codex.plugins[0].category, 'Productivity');
  assert.deepEqual(readJson(root, 'agency.json').engines, ['copilot', 'claude', 'codex']);

  const inventory = readSkillInventory(root);
  const readme = readFileSync(join(root, 'README.md'), 'utf8');
  for (const { name, userInvocable, disableModelInvocation, body } of inventory) {
    if (name === 'init') {
      assert.equal(userInvocable, true, 'init must retain user invocation');
      assert.equal(disableModelInvocation, false, 'init must support explicit natural-language discovery');
      assert.match(body, /ordinary repository work never\s+authorizes initialization\./i, 'init must retain the explicit initialization-intent boundary');
      const policy = readFileSync(join(root, 'skills', name, 'agents', 'openai.yaml'), 'utf8');
      assert.match(policy, /^policy:\r?\n  allow_implicit_invocation: true\s*$/m, 'init must support Codex natural-language discovery');
    }
    assert(
      readme.includes(`skills/${name}/SKILL.md`),
      `README must link to the ${name} skill`
    );
  }
  return { name: manifest.name, version: manifest.version, skills: inventory.map(({ name }) => name) };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const result = validateMarketplace();
    buildPolicyRuntime({ check: true });
    console.log(`${result.name} ${result.version}: ${result.skills.length} skills; marketplace checks passed.`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
