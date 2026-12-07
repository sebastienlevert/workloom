import { pathToFileURL } from 'node:url';
import { loadScenarios, runScenario } from '../tests/helpers/factory-scenarios.mjs';

export async function runScenarioCli(args, load = loadScenarios) {
  try {
    const catalog = load();
    const [name, ...extra] = args;
    if (extra.length || (name !== '--all' && !catalog.has(name))) {
      throw new Error(`Usage: node scripts/factory-scenarios.mjs <${[...catalog.keys(), '--all'].join('|')}>`);
    }
    for (const fixture of name === '--all' ? catalog.values() : [catalog.get(name)]) {
      const { terminal, counts, trace } = await runScenario(fixture);
      console.log(`${fixture.name}: ${terminal.status}${terminal.reason ? ` (${terminal.phase}: ${terminal.reason})` : ''}`);
      for (const row of trace) {
        const subject = row.candidate
          ? `${row.candidate.repository}#${row.candidate.pr} head=${row.candidate.head} base=${row.candidate.baseSha}`
          : row.planFingerprint ? `plan=${row.planFingerprint}` : '';
        console.log(`  ${row.text} [${row.id} ${row.mode}]${subject ? ` ${subject}` : ''}${row.lens ? ` binding=${row.binding}` : ''}`);
      }
      console.log(`  simulated effects: ${Object.entries(counts).map(([effect, count]) => `${effect}=${count}`).join(', ')}`);
    }
    return 0;
  } catch (error) {
    console.error(error.message);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await runScenarioCli(process.argv.slice(2));
}
