import assert from 'node:assert/strict';
import { panelBodyHold, panelBodyLimit } from '../../../../skills/factory/scripts/review-panel.mjs';
import { digest } from '../journal.mjs';
import { candidateEvidenceVersion, readCandidateOutcome } from './candidate-store.mjs';
import { sanitizeText } from './sanitize.mjs';

const hash = /^[a-f0-9]{64}$/;
const sha = /^[a-f0-9]{40}$/;
const findingId = /^(?:[a-f0-9]{16}|[a-f0-9]{64})$/;
const lensLabel = /^[\w-]{1,40}$/;
const safePath = (path) => typeof path === 'string' && path.length <= 120 &&
  !/\b(?:gh[pousr]_|github_pat_|npm_|sk-|xox[baprs]-|AKIA|ASIA|eyJ)[\w-]+/i.test(path) &&
  path.split('/').every((part) => /^[a-z0-9_.-]+$/i.test(part) && !['.', '..'].includes(part));
export const publicReviewVersion = 1;
export const reviewIntentKey = /^review-intent:[a-f0-9]{64}:[a-f0-9]{64}$/;
export const reviewIntentPrefix = ({ pr, headSha, baseSha, inputs }) =>
  `review-intent:${digest([pr, headSha, baseSha, inputs])}:`;

export function publicReviewPaths(files, inventory) {
  const paths = files.filter((path) => inventory.has(path) && safePath(path)).sort().slice(0, 5);
  return { paths, omitted: files.length - paths.length };
}

export function renderPublicReview({ pr, headSha, baseSha, mode, fromSha, projection, sections, lenses,
  open, resolved, advisory, testPassed }) {
  assert(Number.isSafeInteger(pr) && pr > 0 && [headSha, baseSha, fromSha].every((value) => sha.test(value)) &&
    (mode === 'delta' || mode === 'full' && fromSha === baseSha) &&
    Number.isSafeInteger(sections) && sections > 0 && Array.isArray(projection?.paths) &&
    projection.paths.length <= 5 && projection.paths.every(safePath) &&
    Number.isSafeInteger(projection.omitted) && projection.omitted >= 0,
  'Public review is missing exact comparison coverage.');
  assert(lenses.length && lenses.every(({ labels, verdict }) => labels.length && labels.every((lens) => lensLabel.test(lens)) &&
    ['clean', 'changes_requested', 'conflict', 'blocked'].includes(verdict)) &&
    [...open, ...resolved].every(({ id, labels }) => findingId.test(id) && labels.length && labels.every((lens) => lensLabel.test(lens))),
  'Public review is missing verified lens or finding identities.');
  const blocked = lenses.some(({ verdict }) => ['conflict', 'blocked'].includes(verdict));
  const changes = open.length || lenses.some(({ verdict }) => verdict === 'changes_requested');
  const recommendation = blocked ? 'Insufficient evidence to proceed: at least one lens reported a blocker or conflicting evidence.'
    : changes ? 'Changes recommended: the panel reported blocking findings.'
      : 'No blocking P0/P1 findings: the panel completed the comparison below and reported no blocking findings.';
  const list = (items) => items.map(({ id, labels }) => `- [${id}] (${labels.join(', ')})`);
  const body = [
    `## Factory v2 Independent Review (PR #${pr}, head \`${headSha}\`, base \`${baseSha}\`)`,
    `Recommendation: ${recommendation}`, '',
    `Scope: ${mode === 'full' ? 'full authored comparison' : 'authored delta'} from \`${fromSha}\` to \`${headSha}\`. ` +
      `The panel covered the verified inventory and all ${sections} comparison ${sections === 1 ? 'section' : 'sections'}.`,
    projection.paths.length ? `Changed-path sample: ${projection.paths.map((path) => `\`${path}\``).join(', ')}.`
      : 'Changed-path sample: no paths eligible for public display.',
    `Paths omitted: ${projection.omitted} (outside the current PR inventory, unsafe to display, or beyond the sample).`,
    '', 'Lens coverage for this comparison:',
    ...lenses.map(({ labels, verdict }) => `- ${labels.join(', ')}: ${verdict.replaceAll('_', ' ')}.`),
    ...(open.length ? ['', '### Blocking Findings (P0/P1)', ...list(open)] : []),
    ...(resolved.length ? ['', '### Independently verified fixes', ...list(resolved)] : []),
    ...(changes || blocked || resolved.length || advisory ? ['', 'Finding and advisory details not supported by public evidence remain in the private review.'] : []),
    '', testPassed ? 'Checks: the controller recorded passing Test results on this exact candidate. Review does not establish additional test coverage.'
      : 'Checks: this review does not establish test execution. Consult separate validation evidence.',
  ].join('\n');
  assert(Buffer.byteLength(body) <= panelBodyLimit, panelBodyHold);
  return body;
}

export function validateReviewIntent(key, intent, panels) {
  const { marker, bodyHash } = intent ?? {};
  if (!/^<!-- workloom:v2-review:[a-f0-9]{64} -->$/.test(marker ?? '') || !hash.test(bodyHash ?? '') ||
      !key.endsWith(`:${digest(marker)}`)) return;
  const matching = panels.filter((panel) => panel.evidenceVersion === candidateEvidenceVersion &&
    key === `${reviewIntentPrefix(panel)}${digest(marker)}`);
  return intent.prepared ? matching.find((panel) => panel.sequence === intent.prepared.review?.sequence) : matching.at(-1);
}

export function preparedReview(journal, itemKey, intent, panel, index) {
  const prepared = intent.prepared;
  if (prepared?.version !== 1 || typeof prepared.body !== 'string' ||
      digest(sanitizeText(prepared.body)) !== intent.bodyHash || !panel || index?.corrupt || !index?.coverage) return;
  const marker = `<!-- workloom:v2-review:${digest([panel.headSha, panel.baseSha, panel.inputs, prepared.body,
    panel.mode, panel.fromSha, panel.patchHash, panel.evidenceVersion, panel.sequence, index.coverage])} -->`;
  if (marker !== intent.marker) return;
  return readCandidateOutcome(journal.candidateEvidence, itemKey, panel, prepared.review, index);
}

export function reviewWasLaunched(journal, key, intent) {
  const launch = journal.read(`${key}:launched`);
  if (launch && launch.intent !== digest(intent)) throw new Error('Review publication launch binding changed.');
  return Boolean(launch);
}

export function historicalReview(journal, key, intent) {
  const receipt = journal.read(`${key}:historical`);
  if (!receipt) return false;
  if (receipt.intent !== digest(intent) || !sha.test(receipt.target ?? '')) {
    throw new Error('Historical review publication binding changed.');
  }
  return true;
}
