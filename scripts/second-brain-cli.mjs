import { openSecondBrain, SecondBrainError } from './second-brain.mjs';

const requests = {
  status: [],
  read: ['path'],
  search: ['scope', 'query', 'limit', 'maxEntries'],
  create: ['path', 'text'],
  update: ['path', 'text', 'expectedRevision'],
  memoryRead: [],
  memoryAdd: ['id', 'text'],
  memoryRevise: ['id', 'text', 'expectedRevision'],
  noteCreate: ['scope', 'id', 'type', 'producer', 'text', 'handoff', 'links'],
  noteList: ['scope', 'currentScope', 'limit', 'maxEntries'],
  noteRead: ['ref', 'expectedRevision'],
  boardOpen: ['threadId', 'recipient', 'scope', 'producer', 'text'],
  boardReply: ['threadId', 'replyId', 'parentId', 'producer', 'text'],
  boardRead: ['threadId', 'limit', 'maxEntries'],
  boardList: ['recipient', 'scope', 'limit', 'maxEntries'],
};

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
  if (process.argv.length !== 2) throw new SecondBrainError('invalid-request');
  const request = await stdinRequest();
  if (!request || typeof request !== 'object' || Array.isArray(request) ||
      typeof request.action !== 'string' || !Object.hasOwn(requests, request.action)) {
    throw new SecondBrainError('invalid-request');
  }
  const { action, ...input } = request;
  if (Object.keys(input).some((key) => !requests[action].includes(key))) throw new SecondBrainError('invalid-request');
  const store = openSecondBrain();
  const data = action === 'read' ? store.read(input.path) : store[action](input);
  result = { status: 'ok', ...data };
} catch (error) {
  const failure = error instanceof SecondBrainError ? error : new SecondBrainError('unavailable');
  process.exitCode = failure.status === 'disabled' ? 0 : 1;
  result = { status: failure.status, error: failure.code, message: failure.message };
}
process.stdout.write(`${JSON.stringify(result)}\n`);
