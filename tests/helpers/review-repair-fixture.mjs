export const assessment = (overrides = {}) => ({
  findingKey: 'pre-start-check', invariant: 'worker-start', severity: 'P1', disposition: 'source',
  location: 'runner.mjs:42', trigger: 'Requested worker has no attestation', expected: 'Refuse the unsafe start',
  observed: 'Worker starts', impact: 'Required ownership gate is bypassed',
  rationale: 'Material compatibility and acceptance regression', limits: 'Host parity is not tested',
  nextCheck: 'Exercise missing and valid attestation at the start entry point', owner: 'Council',
  evidence: { kind: 'contract', source: 'Pinned start entry point trace', version: 'a'.repeat(64) },
  ...overrides,
});

export const outside = assessment({
  disposition: 'external', severity: 'P0', location: 'Native worker binding',
  expected: 'live worker restriction attestation', observed: 'Only a verification path is supported', owner: 'unknown',
  nextCheck: 'Ask the native worker provider for an attributable read-only attestation',
  evidence: { kind: 'verification-path', source: 'Fixture and declaration only' },
});

export const improvement = assessment({
  severity: 'P2', invariant: 'worker-reporting', findingKey: 'clarify-output',
  impact: 'An unclear progress line costs operator time', rationale: 'No required gate relies on this wording',
});
