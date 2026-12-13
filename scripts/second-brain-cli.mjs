import { createSecondBrainClient, SecondBrainError } from './second-brain.mjs';

async function stdinRequest() {
  const chunks = [];
  let length = 0;
  for await (const chunk of process.stdin) {
    length += chunk.length;
    if (length > 25 * 1024 * 1024) throw new SecondBrainError('too-large');
    chunks.push(chunk);
  }
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
    return JSON.parse(text);
  } catch {
    throw new SecondBrainError('invalid-request');
  }
}

let result;
try {
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 1 || args[0] !== '--read-only')) throw new SecondBrainError('invalid-request');
  const request = createSecondBrainClient({ access: args.length ? 'read-only' : 'read-write' });
  result = request(await stdinRequest());
} catch (error) {
  const failure = error instanceof SecondBrainError ? error : new SecondBrainError('unavailable');
  result = { status: failure.status, error: failure.code, message: failure.message };
}
if (result.status !== 'ok' && result.status !== 'disabled') process.exitCode = 1;
process.stdout.write(`${JSON.stringify(result)}\n`);
