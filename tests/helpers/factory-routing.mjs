import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

export function routingGit({ host = 'github.com', repository, baseSha }, contents) {
  const root = '1'.repeat(40);
  const folder = '2'.repeat(40);
  const bytes = contents === undefined ? undefined : Buffer.from(contents);
  const oid = bytes && createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
  const prefix = `repos/${repository}/git`;
  const endpoints = {
    [`${prefix}/commits/${baseSha}`]: { sha: baseSha, tree: { sha: root } },
    [`${prefix}/trees/${root}`]: { sha: root, truncated: false, tree: bytes
      ? [{ path: '.workloom', type: 'tree', mode: '040000', sha: folder }] : [] },
    [`${prefix}/trees/${folder}`]: { sha: folder, truncated: false, tree: bytes
      ? [{ path: 'factory.json', type: 'blob', mode: '100644', sha: oid, size: bytes.length }] : [] },
    [`${prefix}/blobs/${oid}`]: bytes && { sha: oid, size: bytes.length, encoding: 'base64', content: bytes.toString('base64') },
  };
  const calls = [];
  return { endpoints, calls, readGit(args) {
    assert.deepEqual(args.slice(0, 3), ['api', '--hostname', host]);
    assert.equal(args.length, 4);
    calls.push(args[3]);
    assert(Object.hasOwn(endpoints, args[3]), 'Unexpected GitHub endpoint');
    return structuredClone(endpoints[args[3]]);
  } };
}
