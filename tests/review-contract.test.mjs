import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const read = (file) => readFileSync(join(root, file), 'utf8').replaceAll('\r\n', '\n');
const router = read('skills/review/SKILL.md');
const evidence = read('skills/review/references/evidence.md');
const report = read('skills/review/references/report.md');
const followUp = read('skills/review/references/re-review.md');
const sweep = read('skills/review/references/sweep.md');
const post = read('skills/post/SKILL.md');
const row = (document, name) => {
  const match = document.split('\n').find((line) => line.startsWith('| ' + name + ' |'));
  assert.ok(match, 'Missing mode or lens: ' + name);
  return match;
};
const example = (title) => {
  const body = report.split('### ' + title + '\n\n~~~markdown\n')[1]?.split('\n~~~')[0];
  assert.ok(body, 'Missing packaged Review example: ' + title);
  return body;
};
const reviewSection = (body, heading) =>
  body.split('\n## ' + heading + '\n')[1]?.split('\n## ')[0];

test('a known local change stays advisory and Review links each procedure', () => {
  for (const owner of ['evidence', 'report', 're-review', 'sweep'])
    assert.ok(router.includes('](references/' + owner + '.md)'));
  assert.match(row(router, 'Bare Review'), /known local changes first.*already identified PR.*no target/);
  assert.match(row(router, 'Local changes'), /staged, unstaged and relevant untracked.*baseline.*no post or schedule/);
  assert.match(row(router, 'Exact PR'), /once.*Do not schedule/);
  assert.match(evidence, /unstaged changes against the index.*\n.*untracked files/);
});

test('direct impacts justify lenses even when file paths suggest other work', () => {
  const cases = [
    ['Public interfaces / compatibility', /CLI.*behavior.*Defaults, exit codes/],
    ['Public interfaces / compatibility', /Callers rely on changed API.*existing consumers/],
    ['Integrations / dependencies', /changes across.*service boundary.*failure handling/],
    ['Product / docs / UX', /user-visible experience or documented promise.*Accessibility/],
    ['Operations / performance', /operating behavior changes.*Rollback/],
    ['Specs / instructions', /change what an actor does.*permission assumptions/],
  ];
  for (const [lens, rule] of cases) assert.match(row(evidence, lens), rule);
  assert.match(evidence, /Architecture.*Implementation.*ordinary review/);
  assert.match(evidence, /optional lens, name the concrete changed behavior or dependent\s+consumer.*filename, extension or directory name alone does\s+not add a lens/s);
  assert.match(evidence, /small coherent change, do these checks directly.*delegation is authorized/s);
  assert.match(followUp, /If scope expands, add only the .*lenses.*\n\s+needed for the newly affected behavior/);
});

test('a duplicate cause, confirmed solo defect, and missing check get different dispositions', () => {
  assert.match(report, /same lens and across lenses by violated contract,\s+trigger and causal location/);
  assert.match(report, /one responsible owner\s+and one stable finding ID/);
  assert.match(report, /Keep distinct causes separate.*independent corroboration once; one demonstrated\s+defect is enough/s);
  assert.match(report, /speculative nits\s+separate from verified defects/);
  assert.match(report, /If no actionable finding\s+remains and the reviewed evidence supports a clean result[\s\S]*?remains untested/);
  assert.match(report, /strongest\s+objection tested with its disposition, or the real coverage limit/);
  assert.match(report, /recovery under\s+load was not tested/i);
});

test('the packaged mixed Review counts distinct defects under selected lenses and grounds the estimate', () => {
  const body = example('Mixed PR review');
  assert.match(body, /^Reviewed at [0-9a-f]{40,64}\n\nComparison: authored PR delta against \S+ at [0-9a-f]{40,64}/);
  assert.match(body, /Merge confidence: 🔎 ~[0-9]+%\n\nUncalibrated reviewer heuristic:.*timeout test.*reconnect.*COMMENT, not approval/);
  assert.match(reviewSection(body, 'Highlights'), /fallback retains the caller's deadline.*assertion passed on this head/);
  const selected = ['Architecture', 'Implementation', 'Testing'].map((name) =>
    row(evidence, name).split(' | ')[1] + ' ' + name);
  assert.deepEqual(reviewSection(body, 'Reviewers').trim().split('\n'), selected.map((name) => '- ' + name));
  assert.deepEqual([...body.matchAll(/^### (.+)$/gm)].map(([, heading]) => heading), selected);
  assert.match(body, /^## Findings: P0: 0 · P1: 1 · P2: 0 · P3: 1$/m);
  assert.deepEqual([...body.matchAll(/^- \*\*(F\d+) — (P[0-3]):/gm)].map(([, id, priority]) => [id, priority]),
    [['F1', 'P1'], ['F2', 'P3']]);
  assert.match(body, /Implementation corroborated the shared counter path/);
  assert.match(body, /F2 — P3:[^\n]+`src\/retry\.js:57`[^\n]+Return the existing retry-exhaustion reason/);
  assert.match(body, /No retained findings[^\n]+no reconnect-under-load coverage was available/);
});

test('limited evidence omits the estimate and optional surface but keeps lens limits and receipts', () => {
  const limited = example('Limited PR review');
  const mixed = example('Mixed PR review');
  assert.match(limited, /Merge confidence: ⚪ Not assessed\n\nInsufficient evidence:[^\n]+COMMENT, not approval/);
  assert.doesNotMatch(limited, /[0-9]+%/);
  assert.match(reviewSection(limited, 'Highlights'), /No substantiated highlights/);
  assert.match(limited, /^## Findings: P0: 0 · P1: 0 · P2: 0 · P3: 0$/m);
  assert.match(limited, /### 🏛️ Architecture\n- \*\*No retained findings\*\*[^\n]+downstream generated caller was unavailable/);
  assert.match(limited, /### 🛠️ Implementation\n- \*\*No retained findings\*\*[^\n]+no end-to-end invocation was available/);
  const headings = (body) => [...body.matchAll(/^## (.+)$/gm)].map(([, title]) =>
    title.startsWith('Findings: ') ? 'Findings' : title);
  const required = ['Reviewers', 'Highlights', 'Findings', 'Quality checklist'];
  assert.deepEqual(headings(limited), [...required, 'AI disclaimer']);
  assert.deepEqual(headings(mixed), [...required, 'Surface checklist — Retry behavior', 'AI disclaimer']);
  assert.match(reviewSection(limited, 'Quality checklist'), /Requirements: Unavailable[\s\S]+Tests: Not run[\s\S]+CI: Pending/);
  assert.match(reviewSection(mixed, 'Quality checklist'), /Tests: Observed pass — `node --test[^\n]+` on this head \(1 passed\)/);
  assert.match(reviewSection(mixed, 'AI disclaimer'), /AI-assisted[^\n]+not certification/);
  assert.match(report, /Add a generic \*\*Surface checklist\*\*\s+only when the changed contract warrants it/);
});

test('a local overlay labels the baseline and a changed candidate or evidence is not relabeled', () => {
  const local = example('Local overlay opening');
  assert.match(local, /^Reviewed at [0-9a-f]{40,64} \(local HEAD baseline; overlays uncommitted\)/);
  assert.match(local, /staged .*against HEAD, unstaged .*against the index, and untracked/);
  assert.match(report, /If HEAD is unborn or unavailable, say so without\s+inventing a SHA/);
  assert.match(report, /moved head or base, or changed material checks on the same\s+head, requires .*affected reassessment.*not a relabeled report/);
  assert.match(post, /material evidence changed, return the affected review for revalidation\s+instead of relabeling its body/);
});

test('Post keeps a single completed grouped body while selecting only authorized verified threads', () => {
  const groupedHandoff = post.split('## Publish a completed standalone review\n')[1];
  assert.ok(groupedHandoff);
  assert.match(groupedHandoff, /exact Markdown as the review `body`[\s\S]+Do not recalculate confidence, score a second summary/);
  assert.match(row(groupedHandoff, 'Default with findings'), /Exact grouped body.*At most one verified inline thread per actionable finding not already posted/);
  assert.match(row(groupedHandoff, 'Explicit summary-only'), /Same grouped body\s+\| None/);
  assert.match(row(groupedHandoff, 'Completed clean review'), /Same grouped body\s+\| None; do not invent findings or anchors/);
  assert.match(groupedHandoff, /defaulting to `COMMENT` even if checks pass[\s\S]+Approvals and merge require separate authority and native gates/);
  assert.match(groupedHandoff, /format\s+alone does not justify reposting\s+an equivalent review/);
  assert.match(groupedHandoff, /does not apply to a bound Factory panel\. Publish that panel's\s+verified body unchanged/);
});

test('unchanged receipts, moved candidates, and failed queue pages do not repeat or hide effects', () => {
  assert.match(row(router, 'Explicit repository queue'), /one-off sweep does not schedule/);
  assert.match(sweep, /failed later\s+page leaves the sweep incomplete with an unknown remainder/);
  assert.match(sweep, /Skip unchanged work only after successful\s+reads/);
  assert.match(sweep, /1h, 2h, 4h, 12h, then daily.*resets the next interval to \*\*1h/s);
  assert.match(sweep, /one bounded\s+pass.*do not create a child schedule/);
  assert.match(followUp, /identical candidate, scope, findings, feedback\s+and material check evidence, reuse the existing receipt or link/);
  assert.match(followUp, /moved head or base, changed checks on the\s+same head, new feedback or changed scope requires affected reassessment/);
  assert.match(followUp, /If posting was uncertain, let .*Post.* reconcile its\s+receipt before retrying instead of rerunning Review/);
  assert.match(router, /--post.*authorizes .*COMMENT.* for one exact PR.*a completed clean/s);
  assert.match(post, /Recheck the PR head\/base immediately before writing/);
  assert.match(post, /reconcile it before retrying|reconcile before retrying|do not retry blindly|Do not retry|read back/i);
  assert.match(post, /clean review, publish one concise .*COMMENT.*[\s\S]{0,280}omit inline comments rather than inventing findings/);
  assert.match(post, /authorized summary-only Factory review,\s+publish its verified body unchanged/);
});

test('explicit recurring single-PR review retains its exact cadence and publication scope', () => {
  assert.match(row(router, 'Explicit recurring review of one PR'), /sweep\.md#explicit-single-pr-recurrence/);
  const recurrence = sweep.split('## Explicit single-PR recurrence\n')[1]?.split('\n## ')[0];
  assert.ok(recurrence, 'The actual Review route must resolve to its owner procedure');
  assert.match(recurrence, /one verified\s+PR.*supported cadence/s);
  assert.match(recurrence, /requested\s+cadence.*do not.*backoff/is);
  assert.match(recurrence, /Do not publish.*unless.*explicitly authoriz/is);
  assert.match(recurrence, /unsupported[^.]+create no schedule/is);
  assert.match(recurrence, /complete one bounded review or re-review now[\s\S]+If the initial pass is blocked, report the blocker[\s\S]+After the initial pass,[\s\S]+schedule\s+repeats/);
  assert.match(sweep, /run one bounded sweep now\s+under the\s+same scope and report its result before scheduling repeats/);
  assert.match(row(router, 'Exact PR'), /once.*Do not schedule/);
  assert.match(row(router, 'Exact PR with `--watch`'), /sweep\.md#exact-pr-watch/);
});

test('the documented Git comparison separates authored changes and target integration', (t) => {
  const repo = mkdtempSync(join(dirname(root.replace(/[\\/]$/, '')), '.workloom-review-fixture-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trimEnd();
  const optional = (...args) => spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
  const commands = (followUp.match(/git merge-base --all <old-base> <old-head>\ngit merge-base --all <new-base> <new-head>\ngit diff <old-merge-base> <old-head> --\ngit diff <new-merge-base> <new-head> --/)?.[0] ?? '').split('\n');
  assert.equal(commands.length, 4);
  const documented = (index, variables) =>
    git(...commands[index].slice(4).split(' ').map((word) => variables[word] ?? word));
  const compare = (oldBase, oldHead, newBase, newHead) => {
    const values = { '<old-base>': oldBase, '<old-head>': oldHead, '<new-base>': newBase, '<new-head>': newHead };
    const bases = [documented(0, values), documented(1, values)];
    assert.ok(bases.every((base) => /^[0-9a-f]{40,64}$/.test(base)));
    const variables = { ...values, '<old-merge-base>': bases[0], '<new-merge-base>': bases[1] };
    return [documented(2, variables), documented(3, variables)];
  };
  const branch = (name, ref) => git('checkout', '-qb', name, ref);
  const commit = (file, value, message) => {
    writeFileSync(join(repo, file), value + '\n');
    git('add', '--', file);
    git('commit', '-qm', message);
    return git('rev-parse', 'HEAD');
  };

  git('init', '-qb', 'trunk');
  git('config', 'user.name', 'Fixture Author');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  const original = commit('retry.txt', 'retries=2', 'starting contract');
  branch('author', original);
  const initial = commit('retry.txt', 'retries=3', 'update retry limit');
  const linear = commit('retry.txt', 'retries=4', 'adjust retry limit');
  const [before, after] = compare(original, initial, original, linear);
  assert.match(before, /^\+retries=3$/m);
  assert.match(after, /^\+retries=4$/m);

  git('checkout', '-q', 'trunk');
  const target = commit('target.txt', 'target-only', 'independent target change');
  branch('integrated', initial);
  git('merge', '--no-ff', '-qm', 'integrate target', target);
  const integrated = git('rev-parse', 'HEAD');
  assert.match(git('diff', initial, integrated, '--'), /target-only/);
  assert.deepEqual(compare(original, initial, target, integrated), [before, before]);

  branch('rewritten', target);
  git('cherry-pick', initial);
  const rewritten = git('rev-parse', 'HEAD');
  assert.notEqual(rewritten, initial);
  const ranged = optional('range-diff', original + '..' + initial, target + '..' + rewritten);
  if (ranged.status === 0) assert.match(ranged.stdout, / = /);
  assert.deepEqual(compare(original, initial, target, rewritten), [before, before]);

  branch('conflicting-target', original);
  const conflicting = commit('retry.txt', 'retries=5', 'change same setting independently');
  branch('resolved', initial);
  const conflict = optional('merge', '--no-ff', '--no-edit', conflicting);
  assert.equal(conflict.status, 1, conflict.stderr);
  assert.match(git('status', '--porcelain'), /^UU retry\.txt$/m);
  const resolution = commit('retry.txt', 'retries=7', 'resolve conflicting values');
  for (const parent of [initial, conflicting])
    assert.match(git('diff', parent, resolution, '--'), /^\+retries=7$/m);
  const remerged = optional('show', '--remerge-diff', resolution);
  if (remerged.status === 0) assert.match(remerged.stdout, /\+retries=7/);
  assert.match(compare(original, initial, conflicting, resolution)[1], /^\+retries=7$/m);

  branch('reverted', initial);
  git('revert', '--no-edit', initial);
  assert.deepEqual(compare(original, initial, original, git('rev-parse', 'HEAD')), [before, '']);
  assert.throws(() => compare(original, 'unavailable-old-object', original, linear));
  assert.match(followUp, /required comparison fails\s+or evidence is truncated.*fresh review of the verifiable current scope/s);
  assert.match(followUp, /fixed.*partially fixed.*still present.*\n\s+or .*unable to verify.*\n\s+the authored delta is empty/s);
});
