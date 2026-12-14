import { digest } from '../journal.mjs';
import { candidateEvidenceVersion, readCandidateOutcome } from './candidate-store.mjs';
import { sanitizeText } from './sanitize.mjs';

const hash = /^[a-f0-9]{64}$/;
const sha = /^[a-f0-9]{40}$/;
export const reviewIntentKey = /^review-intent:[a-f0-9]{64}:[a-f0-9]{64}$/;
export const reviewIntentPrefix = ({ pr, headSha, baseSha, inputs }) =>
  `review-intent:${digest([pr, headSha, baseSha, inputs])}:`;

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
