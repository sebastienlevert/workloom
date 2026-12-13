import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const skill = (name) => readFileSync(join(root, 'skills', name, 'SKILL.md'), 'utf8');

test('issue creation automatically prepares triage and applies it only after verified publication', () => {
  const text = skill('issue');
  assert.match(text, /Automatically invoke \[triage\][\s\S]*creation mode, prepare\s+phase/);
  assert.match(text, /after research and before publication/);
  assert.match(text, /same triage owner in \*\*creation mode, apply phase\*\*/);
  assert.match(text, /exact\s+newly created issue receipt and prepared assessment/);
  assert.match(text, /only its supported\s+native board priority\/membership or existing priority-label mapping/);
  assert.match(text, /impact\/priority rationale/);
  assert.match(text, /preserve the created issue and\s+reconcile that same issue\/item; never create a replacement/);
  assert.match(text, /Creating an issue is not permission to implement it/);
});

test('creation triage uses board impact and native values without widening advisory authority', () => {
  const text = skill('triage');
  assert.match(text, /Prepare: read-only impact assessment/);
  assert.match(text, /impact, urgency, reach, operational risk and dependency\/unblocking/);
  assert.match(text, /existing priority field\/options or\s+priority labels/);
  assert.match(text, /not selection of the first owner project/);
  assert.match(text, /Respect explicit user priorities as constraints/);
  assert.match(text, /exact creation receipt and original authority/);
  assert.match(text, /gh project item-add/);
  assert.match(text, /gh project item-edit/);
  assert.match(text, /exact item\/project\/field and option IDs/);
  assert.match(text, /Do not change other fields, reorder the board or reprioritize unrelated items/);
  assert.match(text, /Standalone backlog\/review permissions\s+remain unchanged/);
});

test('drafts, missing policy, duplicate delivery and epic creation retain scoped pending behavior', () => {
  const triage = skill('triage'), issue = skill('issue'), epic = skill('new-epic');
  assert.match(triage, /Draft\/proposal and duplicate\/reused issues cause no writes/);
  assert.match(triage, /return \*\*priority pending\*\*/);
  assert.match(triage, /Default to publishing the assessment without invented metadata/);
  assert.match(triage, /priority-label convention remains usable without a board/);
  assert.match(triage, /no complete authorized mapping, make no board\/priority writes/);
  assert.match(triage, /including an item added by project automation/);
  assert.match(triage, /reconcile current native values before\s+continuing/);
  assert.match(triage, /Never blindly retry unknown writes, recreate the issue/);
  assert.match(issue, /not invented labels\/options or a false applied claim/);
  assert.match(epic, /Invoke \[`\/workloom:issue`\][\s\S]*\*\*epic parent\*\*/);
  assert.match(epic, /authorized new child, invoke the same `\/workloom:issue` owner/);
  assert.match(epic, /distinguish requirement priority from project-board priority/);
  const workspace = readFileSync(join(root, 'skills', 'init', 'assets', 'AGENTS.md'), 'utf8');
  assert.match(workspace, /automatically invokes `triage` creation mode/);
});
