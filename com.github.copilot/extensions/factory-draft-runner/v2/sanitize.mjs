const privateKeyBlock = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const bearerAuth = /\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const urlBasicAuth = /\b(https?:\/\/[^/\s:@]+:)([^/\s@]+)(@)/gi;
const knownToken = /\b(?:gh[pousr]_|github_pat_|npm_|sk-[A-Za-z0-9-]*|xox[baprs]-|AKIA[0-9A-Z]{8}|ASIA[0-9A-Z]{8}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})[A-Za-z0-9._-]*\b/g;
const credentialKey = /^(?:[a-z\d]+_)*(?:token|secret|password|passphrase|api_?key|credential|authorization)s?(?:_[a-z\d]+)*$/i;

function isCredentialKey(raw) {
  const normalized = raw
    .replace(/([A-Z])([A-Z][a-z])/g, '$1_$2')
    .replace(/([a-z\d])([A-Z])/g, '$1_$2')
    .replace(/[-\s]+/g, '_');
  return credentialKey.test(raw) || credentialKey.test(normalized);
}

/**
 * Redacts recognizable secrets at outbound boundaries (GitHub comments, logs,
 * reports) without discarding otherwise valid engineering prose or citations.
 */
export function sanitizeText(value) {
  if (typeof value !== 'string') return '';
  let text = value
    .replace(privateKeyBlock, '[REDACTED: private key]')
    .replace(bearerAuth, '$1 [REDACTED]')
    .replace(urlBasicAuth, '$1[REDACTED]$3')
    .replace(knownToken, '[REDACTED: token]');
  text = text.replace(
    /(\b(?:api keys?|[A-Za-z\d_-]+)["']?\s*[:=]\s*["']?)([^\s"',;)}\]]+)/gi,
    (match, prefix, secretValue) => {
      const key = prefix.replace(/["']?\s*[:=]\s*["']?$/, '').trim();
      if (!isCredentialKey(key)) return match;
      if (/^\[REDACTED/i.test(secretValue)) return match;
      return `${prefix}[REDACTED]`;
    }
  );
  return text;
}

const diagnosticLimit = 300;
const redacted = /\[REDACTED(?:[^\]]*)\]/gi;
const privateMarker = /\b(?:[A-Z][A-Z0-9]*[_-][A-Z0-9_-]{3,}|(?:PRIVATE|SECRET|INTERNAL|CONFIDENTIAL|SENSITIVE)[A-Z0-9_-]{3,})\b/g;
const namedPrivateMarker = /\b(?:private|secret|internal|confidential|sensitive)[_-][A-Z0-9_-]{3,}\b/gi;
const localRoot = String.raw`(?<![A-Za-z0-9_:/])(?:[A-Za-z]:[\\/] | \\\\[^\\/\s]+[\\/] | ~[\\/] | /(?:Users|home|tmp|var|private|mnt|workspace|workspaces|app|repo)/)`.replaceAll(' ', '');
const quotedPath = new RegExp(`(["'\x60])${localRoot}[^"'\x60\\r\\n]+\\1`, 'gi');
const wholePath = new RegExp(`^${localRoot}(?:[^\\r\\n]*[\\\\/][^\\s]+|[^\\r\\n]*\\.[A-Za-z0-9]{1,10})$`, 'i');
const barePath = new RegExp(`${localRoot}[^\\s"'\x60<>|,;)}\\]]+?(?=[.!?;]?(?:\\s|$)|[)"'\x60<>|,;)}\\]])`, 'gi');

function diagnosticText(value) {
  return sanitizeText(value).replace(quotedPath, '[REDACTED: local path]')
    .replace(wholePath, '[REDACTED: local path]').replace(barePath, '[REDACTED: local path]').replace(/[\p{Cc}\p{Cf}]/gu, ' ')
    .replace(/\s+/gu, ' ').trim();
}

const comparable = (value) => value.toLowerCase().replace(/[`*_]/g, '').replace(/\s+/gu, ' ').trim();

function privateStrings(value, output = []) {
  if (typeof value === 'string') output.push(value);
  else if (Array.isArray(value)) value.forEach((entry) => privateStrings(entry, output));
  else if (value && typeof value === 'object') Object.values(value).forEach((entry) => privateStrings(entry, output));
  return output;
}

function repeatsPrivate(reason, evidence) {
  const reasonText = comparable(reason);
  for (const source of privateStrings(evidence)) {
    for (const line of source.split(/\r?\n/)) {
      const text = comparable(line.replace(/^\s*(?:#{1,6}|[-*+>]|(?:\d+[.)]))\s+/, ''));
      if (text.length >= 18 && reasonText.includes(text)) return true;
      for (const marker of [...line.match(privateMarker) ?? [], ...line.match(namedPrivateMarker) ?? []]) {
        if (reasonText.includes(comparable(marker))) return true;
      }
      const words = text.match(/[\p{L}\p{N}]+(?:[-_][\p{L}\p{N}]+)*/gu) ?? [];
      for (let index = 0; index + 4 <= words.length; index++) {
        const phrase = words.slice(index, index + 4).join(' ');
        if (phrase.length >= 28 && reasonText.includes(phrase)) return true;
      }
    }
  }
  return false;
}

export function sourceWorkerDiagnostic(reason, privateEvidence) {
  if (typeof reason !== 'string') return null;
  const text = diagnosticText(reason);
  if (!text || repeatsPrivate(text, privateEvidence)) return null;
  const substantive = text.replace(redacted, '').replace(/[\s:;,.!?()[\]{}"'`-]/g, '');
  if (!substantive || /^(?:token|secret|credential|password|path|file|localpath)$/i.test(substantive)) return null;
  return { source: 'worker', reason: [...text].slice(0, diagnosticLimit).join('').trimEnd() };
}

export function clipTail(value, maxBytes = 8192) {
  const clean = sanitizeText(value ?? '').trim();
  if (Buffer.byteLength(clean, 'utf8') <= maxBytes) return clean;
  const buf = Buffer.from(clean, 'utf8');
  return `...[truncated]\n${buf.subarray(buf.length - maxBytes).toString('utf8')}`;
}
