import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test('glossary separates consultation from scoped writes and evidence from inferred intent', () => {
  const text = readFileSync(join(root, 'skills', 'glossary', 'SKILL.md'), 'utf8');
  assert.match(text, /Consultation is always read-only/);
  assert.match(text, /reverse-engineer <scope>` \| Create\/update root `GLOSSARY.md`/);
  assert.match(text, /Git worktree root, not a bare container or plugin directory/);
  assert.match(text, /Missing glossaries or terms remain proposals unless document writes are/);
  assert.match(text, /do not block otherwise\s+well-defined work/);
  assert.match(text, /Never\s+recursively invoke the caller or initialize a glossary to complete a lookup/);
  assert.match(text, /Reuse its worktree, issue and PR; satisfy its\s+existing verified plan-comment gate before edits/);
  assert.match(text, /symbol name alone does not establish\s+business meaning/);
  assert.match(text, /\*\*Documented\*\*[\s\S]*\*\*Inferred\*\*[\s\S]*\*\*Proposed\*\*/);
  assert.match(text, /representative scan is not a claim that the whole repository/);
  assert.match(text, /Preserve old headings\/anchors and aliases/);
  assert.match(text, /verify the affected\s+meanings against current sources even when the glossary file is unchanged/);
  assert.match(text, /Self-contained\s+papers\/reports embed essential definitions/);
  assert.match(text, /Never invent a published URL for an unpushed\s+file/);
});

test('the root glossary has unique connected concepts, resolvable relationships and inspected source references', () => {
  const text = readFileSync(join(root, 'GLOSSARY.md'), 'utf8');
  const entries = text.split(/^### /m).slice(1).map((entry) => {
    const [heading, ...lines] = entry.split(/\r?\n/);
    return { heading, id: heading.toLowerCase().replaceAll(' ', '-'), body: lines.join('\n') };
  });
  assert(entries.length > 0);
  const ids = new Set(entries.map(({ id }) => id));
  assert.equal(ids.size, entries.length, 'canonical term headings must be unique');
  const graph = new Map(entries.map(({ id }) => [id, new Set()]));
  for (const { heading, id, body } of entries) {
    assert.match(body, /\*\*Definition:\*\* \S/, `${heading}: missing definition`);
    assert.match(body, /\*\*Status:\*\* (Documented|Inferred|Proposed|Deprecated)\./, `${heading}: missing status`);
    assert.match(body, /\*\*Evidence:\*\* .*https:\/\//, `${heading}: missing evidence`);
    const relationships = body.match(/^\*\*Relationships:\*\* (.+)$/m)?.[1] ?? '';
    const links = [...relationships.matchAll(/\]\(#([^)]+)\)/g)].map((match) => match[1]);
    assert(links.length > 0, `${heading}: isolated concept`);
    for (const target of links) {
      assert(ids.has(target), `${heading}: missing related term ${target}`);
      graph.get(id).add(target);
      graph.get(target).add(id);
    }
    for (const [, target] of body.matchAll(/\]\(#([^)]+)\)/g)) {
      assert(ids.has(target), `${heading}: broken term reference ${target}`);
    }
  }
  const pending = [entries[0].id], visited = new Set();
  while (pending.length) {
    const id = pending.pop();
    if (visited.has(id)) continue;
    visited.add(id);
    pending.push(...graph.get(id));
  }
  assert.equal(visited.size, entries.length, 'concept relationships must form a connected vocabulary');
  const planComment = entries.find(({ id }) => id === 'plan-comment');
  assert.match(planComment.body, /owned, verified comment on the original work issue/, 'plans must stay on the original issue');
  const legacyPlan = entries.find(({ id }) => id === 'execution-plan-issue');
  assert.match(legacyPlan.body, /\*\*Status:\*\* Deprecated\./, 'legacy planning issue references must not direct new work');
  assert.doesNotMatch(text, /\]\((?!#|https:\/\/)[^)]+\)/, 'shared vocabulary must not rely on local file links');
  for (const [, target] of text.matchAll(/\]\((https:\/\/[^)]+)\)/g)) {
    const url = new URL(target);
    assert.equal(url.hostname, 'github.com');
    const [, owner, repository, kind, revision, ...parts] = url.pathname.split('/');
    assert.equal(`${owner}/${repository}`, 'sebastienlevert/workloom');
    if (kind !== 'blob') continue;
    assert.match(revision, /^[a-f0-9]{40}$/, 'source evidence must pin its observed revision');
    const renamed = new Map([['init-toolkit', 'init'], ['new-adr', 'adr'], ['new-spec', 'spec'], ['new-issue', 'issue']]);
    const currentParts = parts[0] === 'skills' && renamed.has(parts[1])
      ? ['skills', renamed.get(parts[1]), ...parts.slice(2)] : parts;
    assert(existsSync(join(root, ...currentParts)), `missing repository evidence: ${target}`);
  }
});

test('existing owners and workspace routing share glossary terms without inheriting write authority', () => {
  const owners = [
    'address', 'adr', 'approve', 'clarify', 'factory', 'implement', 'init', 'investigate',
    'issue', 'merge', 'new-epic', 'paper', 'plan-issue',
    'post', 'pr', 'prototype', 'prove', 'research-brief', 'resolve', 'review',
    'setup-repo', 'ship', 'skill-eval', 'spec', 'test-plan', 'triage', 'watch',
  ];
  for (const name of owners) {
    const text = readFileSync(join(root, 'skills', name, 'SKILL.md'), 'utf8');
    assert.ok(text.includes('[glossary](../glossary/SKILL.md)'), name);
    assert.match(text, /in \*\*consult\*\* mode/, name);
    assert.match(text, /canonical terms and aliases/, name);
    assert.match(text, /reference the glossary in artifacts/, name);
    assert.match(text, /term map\/revision/, name);
    assert.match(text, /Consultation is read-only/, name);
    assert.match(text, /document writes are already authorized/, name);
  }
  const workspace = readFileSync(join(root, 'skills', 'init', 'assets', 'AGENTS.md'), 'utf8');
  assert.match(workspace, /For all repository-backed work, consult root `GLOSSARY.md`/);
  assert.match(workspace, /Glossary content never grants permissions/);
});
