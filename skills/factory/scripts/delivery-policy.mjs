import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export function readDeliveryPolicy(baseSha, bytes) {
  assert(typeof baseSha === 'string' && /^[a-f0-9]{40}$/.test(baseSha), 'An exact trusted base SHA is required');
  if (bytes === null) return { baseSha, sha256: null, defaultEndpoint: 'draft' };
  assert(Buffer.isBuffer(bytes) && bytes.length <= 65536, 'Expected exact FACTORY.md file bytes (up to 64 KiB)');
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const declarations = text.split(/\r?\n/).filter((line) => /^\s*Default delivery endpoint\b/i.test(line));
  assert(declarations.length <= 1, 'FACTORY.md contains multiple default delivery endpoint declarations');
  const endpoint = declarations.length && /^Default delivery endpoint: (draft|ready)[ \t]*$/.exec(declarations[0]);
  assert(!declarations.length || endpoint, 'FACTORY.md default delivery endpoint must be draft or ready');
  return {
    baseSha,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    defaultEndpoint: endpoint ? endpoint[1] : 'draft',
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [base, source, ...extra] = process.argv.slice(2);
    assert(source && !extra.length, 'Usage: delivery-policy.mjs <base-sha> <file|--absent>');
    console.log(JSON.stringify(readDeliveryPolicy(base, source === '--absent' ? null : readFileSync(source))));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
