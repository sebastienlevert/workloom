import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { run } from 'node:test';
import { spec } from 'node:test/reporters';
import { finished } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
if (args.length && (args.length !== 1 || args[0] !== '--ci')) {
  throw new Error('Usage: node scripts/test.mjs [--ci]; use npm run test:full for the exhaustive suite.');
}

const ci = args[0] === '--ci';
const directory = fileURLToPath(new URL('../tests/', import.meta.url));
const contracts = ['factory-config.test.mjs', 'glossary.test.mjs', 'ship-consent.test.mjs', 'writing.test.mjs'];
const lifecycle = [
  'v2 happy path: private Plan, compact logs through a retry, and verified draft despite a throwing sink',
  '#190 reconciles v2 progress and totals with the exact native attempts',
  '#190 resumed observations keep same-label attempts disjoint and never assign ambiguous usage',
  '#190 the existing Build heartbeat reports native credits so far',
  'v2 happy path: publishPlan=true publishes plan comment and merge mode merges exact HEAD',
  '#280 reports exact-attempt Build progress at five-minute boundaries without backfilling',
  '#280 stops Build progress on early settlement, pause, reset, phase exit and replacement',
  '#280 unavailable reporting and a rejected sink preserve successful and failed Build outcomes',
  'v2 hard merge gates: blocks without consent, on APPROVALS.yml denial, and on native rules without modal',
  'v2 controller only admits original human selections and preserves the exact endpoint',
  '#266 native blocked results survive pre-PR and published-candidate checkout holds',
  '#277 validation preserves typed execution failures and finite command deadlines',
  '#277 settled failures still repair once and unchanged passing inputs reuse controller Test',
  '#277 concurrent or unknown validation cannot launch another command for the same worktree',
  '#277 a passing cache entry cannot replace missing execution ownership evidence',
  '#241 automatic recovery shares the active batch member claim with explicit batch resume',
  '#267 #271 start-over uses one fresh admission after exact artifact retirement',
  'an existing serial panel resumes under its original owner bytes and without a scheduling pin',
  'pre-rename public and Enterprise runs resume the original candidate with their pinned owners',
  'a pre-host kickoff resumes against its exact pinned owners, without loosening the digest',
  ...(ci ? [
    '#212 Test resolves exact trusted obligations before executing or reusing a suite',
    '#314 a settled invalid final verdict recovers once on provider ready without replaying Build or Test',
  ] : []),
];

async function check(files, names = []) {
  const remaining = new Set(names);
  const stream = run({
    files: files.map((file) => join(directory, file)),
    concurrency: true,
    ...(names.length && {
      testNamePatterns: names.map((name) => new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`)),
    }),
  });
  stream.on('data', ({ type, data }) => {
    if (type === 'test:fail') process.exitCode = 1;
    if (type === 'test:pass' && !data.nesting && !data.skip && !data.todo) remaining.delete(data.name);
  });
  const report = stream.compose(spec);
  report.pipe(process.stdout, { end: false });
  await finished(report);
  if (remaining.size) {
    console.error(`Required smoke cases did not pass:\n${[...remaining].join('\n')}`);
    process.exitCode = 1;
  }
}

const files = ci ? [...new Set([...contracts, ...readdirSync(directory).filter((file) =>
  file.endsWith('.test.mjs') && !file.startsWith('factory-') && file !== 'paper-browser.test.mjs')])] : contracts;
console.log(`${ci ? 'CI checks' : 'Quick checks'} (full regression suite: npm run test:full)`);
await check(files);
await check(['factory-draft-runner.test.mjs', 'factory-v2-autonomous.test.mjs'], lifecycle);
