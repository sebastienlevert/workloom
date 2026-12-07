import { digest } from './journal.mjs';

const wrap = (script, prefix = '') => `${prefix}@'\n${script}\n'@ | node -`;
const copyPath = ({ receipts }) => receipts?.[0]?.evidence?.[0];

function probePair(attempt, packet, first, second) {
  const { fingerprint, ...start } = packet;
  const { binding, ...unbound } = attempt;
  const original = copyPath(start)?.hash;
  if (start.receipts?.[0]?.name !== 'triage' || !/^[a-f0-9]{64}$/.test(original) ||
    digest(start) !== fingerprint || digest(unbound) !== binding || digest(attempt.inputs) !== packet.inputsFingerprint) return false;

  const receipt = /"receipts":\[\{"name":"triage","evidence":\[\{"key":"[^"\\]+","hash":"([a-f0-9]+)"/;
  const firstHash = receipt.exec(first)?.[1];
  const copied = receipt.exec(second)?.[1];
  const withoutThree = (hash, i) => hash.slice(0, i) + hash.slice(i + 3);
  // Both copies agree with the original outside the same three-character span.
  if (firstHash?.length !== 64 || copied?.length !== 61 ||
    !Array.from({ length: 62 }, (_, i) => i).some((i) =>
      withoutThree(original, i) === copied && withoutThree(firstHash, i) === copied)) return false;
  const firstPacket = structuredClone(start);
  copyPath(firstPacket).hash = firstHash;
  const altered = structuredClone(start);
  copyPath(altered).hash = copied;
  const attemptLiteral = JSON.stringify(unbound).replaceAll('\\', '\\\\');
  const secondLiteral = JSON.stringify({ ...altered, fingerprint });
  if ([attemptLiteral, secondLiteral].some((value) => /`|\$\{/.test(value)) || secondLiteral.includes('\\')) return false;
  const expectedFirst = wrap([
    "const crypto = require('node:crypto');",
    "const sha=x=>crypto.createHash('sha256').update(JSON.stringify(x),'utf8').digest('hex');",
    'const attempt=JSON.parse(`' + attemptLiteral + '`);',
    `const packet=${JSON.stringify(firstPacket)};`,
    `packet.receipts[0].evidence[0].hash='${copied}';`,
    "const verified=packet.version===1&&attempt.phaseStartProtocol===1&&packet.runId===packet.itemId&&packet.attemptId===`${packet.runId}:${packet.phase}`&&packet.label===`${packet.attemptId}:${packet.mode}`&&packet.attemptId===attempt.attemptId&&packet.phase===attempt.phase&&packet.mode==='execute'&&packet.intentHash===packet.reservationHash&&sha(attempt)===packet.binding&&sha(attempt.inputs)===packet.inputsFingerprint&&sha(packet)==='" + fingerprint + "';",
    'console.log(JSON.stringify({verified,attempt:sha(attempt),inputs:sha(attempt.inputs),packet:sha(packet)})); if(!verified)process.exitCode=1;',
  ].join('\n'), "$ErrorActionPreference='Stop'; ");
  const expectedSecond = wrap([
    "const {createHash}=require('node:crypto');",
    'const text=`' + secondLiteral + '`;',
    'const {fingerprint,...start}=JSON.parse(text);',
    "const computed=createHash('sha256').update(JSON.stringify(start),'utf8').digest('hex');",
    'console.log(JSON.stringify({verified:computed===fingerprint,computed,receiptLengths:start.receipts.map(r=>r.evidence.map(e=>(e.hash??e.fingerprint).length))}));',
  ].join('\n'));
  return first === expectedFirst && second === expectedSecond;
}

export function verifiedImplementHashProbes(events, attempt, packet) {
  if (events.length !== 6) return;
  const ids = new Set();
  const commands = [];
  for (let i = 0; i < events.length; i += 3) {
    const [message, start, completed] = events.slice(i, i + 3);
    const { toolRequests, serverTools, content } = message.data ?? {};
    if (message.type !== 'assistant.message' || content !== '' || !Array.isArray(toolRequests) ||
      toolRequests.length !== 1 || serverTools !== undefined && !(Array.isArray(serverTools) && !serverTools.length)) return;
    const [request] = toolRequests;
    const args = request?.arguments;
    if (request?.type !== 'function' || request.name !== 'powershell' ||
      typeof request.toolCallId !== 'string' || !request.toolCallId || ids.has(request.toolCallId) ||
      !args || typeof args.command !== 'string' || args.command.length > 16_384 ||
      Object.keys(args).some((key) => !['command', 'description', 'mode', 'initial_wait'].includes(key)) ||
      args.mode !== undefined && args.mode !== 'sync' ||
      start.type !== 'tool.execution_start' || start.data?.toolCallId !== request.toolCallId ||
      start.data?.toolName !== request.name || start.data?.mcpServerName ||
      digest(start.data?.arguments ?? null) !== digest(args) ||
      completed.type !== 'tool.execution_complete' || completed.data?.toolCallId !== request.toolCallId ||
      completed.data?.success !== true || completed.data?.error) return;
    ids.add(request.toolCallId);
    commands.push(args.command.replaceAll('\r\n', '\n'));
  }
  if (probePair(attempt, packet, ...commands)) return { hashProbeEventIds: events.map(({ id }) => id) };
}
