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

export function clipTail(value, maxBytes = 8192) {
  const clean = sanitizeText(value ?? '').trim();
  if (Buffer.byteLength(clean, 'utf8') <= maxBytes) return clean;
  const buf = Buffer.from(clean, 'utf8');
  return `...[truncated]\n${buf.subarray(buf.length - maxBytes).toString('utf8')}`;
}
