import assert from 'node:assert/strict';
import test from 'node:test';
import { safeReviewDetail, validationForReview } from '../com.github.copilot/extensions/factory-draft-runner/v2/review-evidence.mjs';

test('#357 validation evidence distinguishes exact checks from missing exhaustive and packaged proof', () => {
  const head = 'a'.repeat(40), base = 'b'.repeat(40);
  const quick = validationForReview({ ok: true, passed: ['git diff --check', 'npm run validate', 'npm test'], receipt: 'receipt' }, head, base);
  assert.deepEqual(quick, { headSha: head, baseSha: base, receipt: 'receipt',
    passed: ['git diff --check', 'npm run validate', 'npm test'], omitted: 0, exhaustive: false, packaged: false });
  const complete = validationForReview({ ok: true, passed: ['npm run test:full', 'npm run test:packaged-entry-point'] }, head, base);
  assert.equal(complete.exhaustive, true);
  assert.equal(complete.packaged, true);
  assert.equal(validationForReview({ ok: true, passed: ['node --test tests/one.test.mjs'] }, head, base).exhaustive, false);
  assert.equal(validationForReview({ ok: false, passed: [] }, head, base), null);
  assert.equal(validationForReview({ ok: true, passed: Array.from({ length: 20 }, (_, index) => `check-${index}`) }, head, base).omitted, 4);
});

test('#357 safe review blockers retain actionable evidence without private excerpts or paths', () => {
  const privatePlan = 'A distinctive private implementation sentence must stay out of public reviews.';
  const privateReview = { evidence: 'PRIVATE_REVIEW_SENTINEL' };
  assert.equal(safeReviewDetail('Exact-head validation results were not supplied.', [privatePlan, privateReview]),
    'Exact-head validation results were not supplied.');
  assert.equal(safeReviewDetail('The Plan says PRIVATE_REVIEW_SENTINEL.', [privatePlan, privateReview]), null);
  assert.equal(safeReviewDetail('A distinctive private implementation sentence must stay out of public reviews.', privatePlan), null);
  assert.equal(safeReviewDetail('Missing at "C:\\Users\\Jane Doe\\private\\file.md".', []),
    'Missing at [REDACTED: local path].');
  assert.equal(safeReviewDetail('ghp_1234567890abcdefghijklmnopqrstuvwx', []), null);
  assert.equal(safeReviewDetail('x'.repeat(1_000), []).length, 300);
});
