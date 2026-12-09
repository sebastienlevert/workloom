import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { isAlias, isMap, isScalar, parseDocument } from 'yaml';

function parseFrontmatter(source, directory) {
  const doc = parseDocument(source);
  const [problem] = [...doc.errors, ...doc.warnings];
  assert(!problem, `${directory}: invalid SKILL.md frontmatter: ${problem?.message}`);

  function valueOf(node) {
    const resolved = isAlias(node) ? node.resolve(doc) : node;
    return isScalar(resolved) ? resolved.value : resolved;
  }

  function mapping(node, field) {
    assert(isMap(node), `${directory}: ${field} must be a mapping`);
    const entries = new Map();
    for (const pair of node.items) {
      const key = valueOf(pair.key);
      assert(typeof key === 'string', `${directory}: ${field} keys must be strings`);
      assert(!entries.has(key), `${directory}: duplicate ${field} key "${key}"`);
      entries.set(key, valueOf(pair.value));
    }
    return entries;
  }

  const fields = mapping(doc.contents, 'frontmatter');
  const name = fields.get('name');
  assert(typeof name === 'string' && name.length <= 64 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name),
    `${directory}: name must be 1-64 lowercase alphanumeric characters with optional single internal hyphens`);
  assert.equal(name, directory, `${directory}: skill name must match directory`);
  const description = fields.get('description');
  assert(typeof description === 'string', `${directory}: description must be a string`);
  assert(description.trim(), `${directory}: empty description`);
  assert([...description].length <= 1024, `${directory}: description must be at most 1024 characters`);

  for (const [field, value] of fields) {
    switch (field) {
      case 'name':
      case 'description':
        break;
      case 'compatibility':
        assert(typeof value === 'string' && value.length > 0 && [...value].length <= 500,
          `${directory}: compatibility must be a string of 1-500 characters`);
        break;
      case 'license':
      case 'allowed-tools':
        assert(typeof value === 'string', `${directory}: ${field} must be a string`);
        break;
      case 'metadata':
        for (const [key, entry] of mapping(value, field)) {
          assert(typeof entry === 'string', `${directory}: metadata.${key} must be a string`);
        }
        break;
      case 'user-invocable':
      case 'disable-model-invocation':
        assert(typeof value === 'boolean', `${directory}: ${field} must be a boolean`);
        break;
      default:
        assert.fail(`${directory}: unknown SKILL.md frontmatter field "${field}"`);
    }
  }

  return {
    name,
    description,
    userInvocable: fields.get('user-invocable'),
    disableModelInvocation: fields.get('disable-model-invocation'),
  };
}

function readSkill(root, directory) {
  const path = join(root, 'skills', directory, 'SKILL.md');
  const text = readFileSync(path, 'utf8');
  const match = text.match(/^---\r?\n((?:[^\n]*\n)*?)---(?:\r?\n|$)/);
  assert(match, `${directory}: missing SKILL.md frontmatter`);
  return {
    ...parseFrontmatter(match[1], directory),
    frontmatter: match[1].replace(/\r?\n$/, ''),
    body: text.slice(match[0].length),
  };
}

export function readSkillInventory(root) {
  const skills = readdirSync(join(root, 'skills'), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
    .map((name) => readSkill(root, name));
  assert(skills.length > 0, 'toolkit must contain skills');
  assert.equal(new Set(skills.map(({ name }) => name)).size, skills.length, 'skill names must be unique');
  return skills;
}
