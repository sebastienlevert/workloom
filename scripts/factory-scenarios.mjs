import { loadScenario, runScenario, scenarioNames } from '../tests/helpers/factory-scenario.mjs';

try {
  const [selection, ...rest] = process.argv.slice(2);
  if (!selection || rest.length) throw new Error('Usage: node scripts/factory-scenarios.mjs <name|--all>');
  const names = scenarioNames();
  const selected = selection === '--all' ? names : [selection];
  if (!selected.length) throw new Error('Factory scenario catalog is empty');
  for (const name of selected) {
    const { trace, terminal } = await runScenario(name, loadScenario(name, names));
    console.log(`PASS ${name}: ${terminal.status} ${terminal.candidate ?? `${terminal.phase}: ${terminal.reason}`}`);
    for (const row of trace) console.log(`  ${row}`);
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
