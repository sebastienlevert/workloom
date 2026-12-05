import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const read = (file) => readFileSync(join(root, file), 'utf8');
const contract = read('skills/implement/references/task-usage.md');

test('implementation and delivery owners make task usage part of default progress', () => {
  assert.match(contract, /applies by default[\s\S]*Implement, Factory and Ship/);
  assert.match(contract, /milestones, periodically[\s\S]*delivery or terminal blocked\/stopped/);
  assert.match(contract, /No opt-in[\s\S]*flag is required/);
  assert.match(contract, /AIC unavailable: host exposes no authorized credit meter/);
  for (const file of ['skills/implement/SKILL.md', 'skills/factory/SKILL.md', 'skills/ship/SKILL.md']) {
    const text = read(file);
    assert.match(text, /task-usage\.md/, file);
    assert.match(text, /elapsed/, file);
    assert.match(text, /AI Credits|AIC/, file);
    assert.match(text, /partial\/stale\/unavailable|source\/as-of\/coverage/, file);
  }
  for (const file of ['AGENTS.md', 'AGENTS.repo.md']) {
    assert.match(read(`skills/init/assets/${file}`), /automatic task usage check-ins/, file);
  }
});

test('native AIC accounting preserves boundaries and cannot be estimated from tokens', () => {
  assert.match(contract, /Recover the[\s\S]*same start and baseline on resume or an owner handoff/);
  assert.match(contract, /new unrelated task in a reused conversation MUST have a separate boundary/);
  assert.match(contract, /baseline captured late is not whole-task usage/);
  assert.match(contract, /Do not assume that conversation and usage[\s\S]*turn indexes are equivalent/);
  assert.match(contract, /AI Credits MUST come from advertised, authorized native credit metering/);
  assert.match(contract, /10\^9 nano-AIU = 1 AIC/);
  assert.match(contract, /round only the final display/);
  assert.match(contract, /Do not estimate AIC from tokens, model prices, dollars, request multipliers/);
  assert.match(contract, /Tokens are requested diagnostics[\s\S]*not the headline or a silent fallback/);
  assert.match(contract, /complete, partial, stale or[\s\S]*unavailable/);
  assert.match(contract, /MUST NOT become zero, negative deltas or estimated counts/);
  assert.match(contract, /`--usage-output-file` is final session JSON, not a live feed/);
});

test('exact feature executors retain usage and parent rollups cannot count them twice', () => {
  const executor = read('skills/factory/references/executor-contract.md');
  assert.match(executor, /Task usage <feature binding\/reference, original start/);
  assert.match(executor, /Retain the feature's original task usage binding/);
  assert.match(executor, /source\/as-of and partial\/stale\/unavailable coverage/);
  assert.match(contract, /exactly bound executor[\s\S]*scopes/);
  assert.match(contract, /inclusive total to its children again/);
  assert.match(contract, /each event\/receipt[\s\S]*once/);
  assert.match(contract, /cumulative snapshots replace older snapshots; do not sum them together/);
  assert.match(contract, /Parallel wall-clock durations MUST NOT be summed/);
  assert.match(read('skills/ship/references/watch-contract.md'), /\| Task usage \|[\s\S]*Retain across owners\/resume/);
});

test('usage reports remain observational without new workers, private reads or work gates', () => {
  assert.match(contract, /not proof of completed work, permission,[\s\S]*approval, a spending cap or a gate/);
  assert.match(contract, /No metric threshold or reporting failure may block implementation by itself/);
  assert.match(contract, /Do not spawn a reporting-only model\/agent, add a[\s\S]*schedule/);
  assert.match(contract, /scrape private stores, expose[\s\S]*credentials, change identities\/settings/);
  assert.match(contract, /absent[\s\S]*adapter reports unavailable, not an invented API/);
  assert.match(read('skills/ship/references/watch-contract.md'), /Usage creates no extra checkpoint\/wake/);
  assert.match(read('skills/ship/SKILL.md'), /selected periodic usage check-in while work is genuinely[\s\S]*pending/);
  assert.match(read('skills/ship/references/watch-contract.md'), /Legacy missing usage alone is unavailable, not malformed work authority/);
});
