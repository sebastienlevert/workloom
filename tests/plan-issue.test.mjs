import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const skill = (name) => readFileSync(join(root, 'skills', name, 'SKILL.md'), 'utf8');

test('plan-issue posts the complete plan on the original issue without creating or editing issues', () => {
  const text = skill('plan-issue');
  assert.match(text, /exact \*\*original work issue\*\*/);
  assert.match(text, /Never create an issue in this skill/);
  assert.match(text, /Missing or ambiguous targets require\s+input and block publication/);
  assert.match(text, /Preserve the issue's original body and requirements/);
  assert.match(text, /Reject a pull-request resource as the original issue target/);
  assert.match(text, /Recheck current issue\/actor\/scope immediately before POST or PATCH/);
  assert.match(text, /POST[\s\S]*issues\/<issue-number>\/comments/);
  assert.match(text, /workloom:plan:<plan-id>/);
  assert.match(text, /complete body, fingerprint and update time/);
  assert.match(text, /Draft\/propose\/plan-only\/dry-run[\s\S]*without GitHub writes/);
  assert.doesNotMatch(text, /gh issue create|gh issue edit|new implementation execution always gets/);
});

test('plan updates and recovery reuse the exact owned comment rather than the latest comment or issue body', () => {
  const text = skill('plan-issue');
  assert.match(text, /same owned comment[\s\S]*exact\s+ID, not another comment/);
  assert.match(text, /complete pagination/);
  assert.match(text, /matching task\/marker\/author\/content, not position or newest/);
  assert.match(text, /foreign authors or conflicting manual edits\s+require reconciliation/);
  assert.match(text, /PATCH `repos\/<owner>\/<repo>\/issues\/comments\/<comment-id>`/);
  assert.match(text, /Never use `--edit-last`, overwrite the issue body/);
  assert.match(text, /failed\/unknown\s+update blocks the next affected edit batch/);
  assert.match(text, /Preserve historical bodies and issue links/);
  assert.match(text, /do not manufacture a replacement/);
});

test('implementation, Factory, PR provenance and routing use one work issue plus its plan comment', () => {
  const implement = skill('implement'), factory = skill('factory'), pr = skill('pr');
  assert.match(implement, /no issue exists[\s\S]*\/workloom:issue[\s\S]*one actual work item before planning/);
  assert.match(implement, /original issue and verified plan-comment receipt before/);
  assert.match(implement, /update and verify that same comment before editing/);
  assert.match(implement, /original issue and verified plan-comment\s+permalink/);
  assert.match(factory, /plan-comment ID\/permalink\/author\/fingerprint/);
  assert.match(factory, /Do not create a separate planning issue/);
  assert.match(pr, /plan-comment permalink as\s+provenance, not a separate issue to close/);
  for (const text of [implement, factory, pr]) {
    assert.doesNotMatch(text, /new execution-plan issue|new full-plan issue|source and plan issue/i);
  }
  const workspace = readFileSync(join(root, 'skills', 'init', 'assets', 'AGENTS.md'), 'utf8');
  assert.match(workspace, /Plan-issue never creates an\s+issue or edits its body/);
  assert.match(workspace, /same owned comment by ID/);
});
