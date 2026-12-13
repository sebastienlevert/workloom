import { correctionDigest } from '../../../../skills/factory/scripts/correction-evidence.mjs';
import { digest } from '../journal.mjs';
import { boundedText } from './evidence.mjs';

export const isBlockingFinding = ({ correction }) => !correction ||
  correction.severity !== 'P2' && correction.disposition !== 'advisory';

export function correctionExplanation({ behavioral, correction }) {
  return `[${correction.severity}/${correction.disposition}] ${correction.location} (${behavioral.invariant}). ` +
    `Trigger: ${behavioral.trigger}. Expected: ${behavioral.expected}. Observed: ${behavioral.observed}. ` +
    `Evidence: ${behavioral.evidence}. Severity: ${correction.rationale}. Not tested: ${correction.untested}.` +
    (correction.fix ? ` Correct: ${correction.fix}. Verify: ${correction.verification ??
      `${correction.check.negative} / ${correction.check.positive}`}.` : '') +
    (correction.missing ? ` Missing: ${correction.missing}. Owner: ${correction.owner}. Reopen: ${correction.reopen}.` : '');
}

export function createCorrectionChecks({ reality, checkout, signal, journal, read, keys, prefix, claim,
  hold, verify, testOptions, canExecute }) {
  const root = 'repair-check:v1:';
  function verifySettled() {
    for (const stored of keys(root).filter((entry) => entry.endsWith(':intent'))) {
      const key = stored.slice(prefix.length + 1, -7);
      if (read(`${key}:result`)?.executionSettled !== true) {
        hold('Focused repair-check execution is unverified. Reconcile the original command before any writer or replay.');
      }
    }
  }
  async function verifyChecks({ checks, candidate, wt, stage }) {
    verifySettled();
    if (!journal) hold('Focused repair checks require durable execution ownership.');
    const options = { ...checkout, ...testOptions, headSha: candidate.headSha, baseSha: candidate.baseSha, signal };
    const all = [...new Set(checks.flatMap(({ negative, positive }) => [negative, positive]))];
    const suite = await reality.resolveCorrectionValidation?.({ ...options, selectors: all });
    if (!suite?.ok || suite.validation?.version !== 1) hold('Current admitted focused Test selectors are unavailable; the Test owner must verify them.');
    const labels = [...new Set(checks.flatMap(({ negative, positive }) => stage === 'before' ? [negative] : [negative, positive]))];
    if (all.some((label) => suite.commands.filter((entry) => entry.label === label).length !== 1)) {
      hold('The decisive negative and positive selectors must be present in the admitted Test suite; reconcile with the Test owner.');
    }
    const results = new Map();
    for (const label of labels) {
      const cmd = suite.commands.find((entry) => entry.label === label);
      const binding = { candidate, tree: wt.headTree, suite: digest(suite), stage, command: digest(cmd) };
      const key = `${root}${digest(binding)}`;
      let entry = read(`${key}:result`);
      if (!entry) {
        await verify(wt, candidate);
        canExecute();
        claim(`${key}:intent`, binding);
        const result = await reality.runValidation({ ...options, suite: { ...suite, commands: [cmd] } });
        const failures = checks.filter(({ negative, failure }) => negative === label &&
          typeof result.outputTail === 'string' && result.outputTail.split(/\r?\n/).some((line) => line.trim() === failure));
        entry = { binding, executionSettled: result.executionSettled === true, kind: result.kind ?? (result.ok ? 'passed' : 'unknown'),
          passed: result.ok === true && result.passed?.length === 1 && result.passed[0] === label,
          failures: failures.map(correctionDigest) };
        claim(`${key}:result`, entry);
      }
      if (digest(entry.binding ?? null) !== digest(binding) || digest(read(`${key}:intent`) ?? null) !== digest(binding) ||
          !entry.executionSettled || (stage === 'after' ? !entry.passed || entry.kind !== 'passed' : entry.kind !== 'test-failed')) {
        hold(`Decisive ${stage === 'after' ? 'corrected' : 'original'} candidate check did not produce the required result (${boundedText(label, 160)}); no panel or source retry dispatched.`);
      }
      await verify(wt, candidate);
      results.set(label, { ...entry, command: cmd });
    }
    if (stage === 'after') return [];
    return checks.map((check) => {
      const entry = results.get(check.negative);
      if (!entry.failures.includes(correctionDigest(check))) hold('Original behavior failed for a different or unverified reason; no corrective source dispatched.');
      // Exclude labels, candidate IDs, reviewer-selected failure strings and elapsed time.
      const args = entry.command.args.map((arg) => arg.replaceAll(candidate.headSha, '<head>').replaceAll(candidate.baseSha, '<base>'));
      return { kind: 'reproduced', candidate, check: correctionDigest(check),
        evidence: correctionDigest([entry.command.file, args, entry.command.testSource ?? null]) };
    });
  }
  return { verifySettled, verifyChecks };
}
