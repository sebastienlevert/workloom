import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

function readSkill(root, directory) {
  const path = join(root, 'skills', directory, 'SKILL.md');
  const text = readFileSync(path, 'utf8');
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  assert(match, `${directory}: missing SKILL.md frontmatter`);
  const lines = match[1].split(/\r?\n/);
  const name = match[1].match(/^name:\s*(['"]?)([a-z0-9]+(?:-[a-z0-9]+)*)\1\s*$/m);
  assert(name, `${directory}: missing or invalid skill name`);
  assert.equal(name[2], directory, `${directory}: skill name must match directory`);
  const index = lines.findIndex((line) => /^description:/.test(line));
  assert(index >= 0, `${directory}: missing description`);
  let description = lines[index].replace(/^description:\s*/, '').trim();
  if (/^[>|][+-]?$/.test(description)) {
    description = '';
    for (const line of lines.slice(index + 1)) {
      if (line && !/^\s/.test(line)) break;
      description += ` ${line.trim()}`;
    }
  }
  assert(description.replace(/['"]/g, '').trim(), `${directory}: empty description`);
  return {
    name: name[2],
    description: description.trim().replace(/^(['"])(.*)\1$/, '$2'),
    frontmatter: match[1],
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
