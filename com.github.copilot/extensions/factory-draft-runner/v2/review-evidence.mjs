import { sanitizeText } from './sanitize.mjs';

const limit = 300;
const localRoot = String.raw`(?<![A-Za-z0-9_:/])(?:[A-Za-z]:[\\/] | \\\\[^\\/\s]+[\\/] | ~[\\/] | /(?:Users|home|tmp|var|private|mnt|workspace|workspaces|app|repo)/)`.replaceAll(' ', '');
const quotedPath = new RegExp(`(["'\x60])${localRoot}[^"'\x60\\r\\n]+\\1`, 'gi');
const wholePath = new RegExp(`^${localRoot}(?:[^\\r\\n]*[\\\\/][^\\s]+|[^\\r\\n]*\\.[A-Za-z0-9]{1,10})$`, 'i');
const localPath = new RegExp(`${localRoot}[^\\s"'\x60<>|,;)}\\]]+?(?=[.!?;]?(?:\\s|$)|[)"'\x60<>|,;)}\\]])`, 'gi');
const privateMarker = /\b(?:[A-Z][A-Z0-9]*[_-][A-Z0-9_-]{3,}|(?:PRIVATE|SECRET|INTERNAL|CONFIDENTIAL|SENSITIVE)[A-Z0-9_-]{3,})\b/g;
const comparable = (value) => value.toLowerCase().replace(/[`*_]/g, '').replace(/\s+/gu, ' ').trim();

function strings(value, output = []) {
  if (typeof value === 'string') output.push(value);
  else if (Array.isArray(value)) value.forEach((entry) => strings(entry, output));
  else if (value && typeof value === 'object') Object.values(value).forEach((entry) => strings(entry, output));
  return output;
}

function repeatsPrivate(text, evidence) {
  const reason = comparable(text);
  for (const source of strings(evidence)) {
    for (const line of source.split(/\r?\n/)) {
      const normalized = comparable(line.replace(/^\s*(?:#{1,6}|[-*+>]|(?:\d+[.)]))\s+/, ''));
      if (normalized.length >= 18 && reason.includes(normalized)) return true;
      if ((line.match(privateMarker) ?? []).some((marker) => reason.includes(comparable(marker)))) return true;
      const words = normalized.match(/[\p{L}\p{N}]+(?:[-_][\p{L}\p{N}]+)*/gu) ?? [];
      for (let index = 0; index + 4 <= words.length; index++) {
        const phrase = words.slice(index, index + 4).join(' ');
        if (phrase.length >= 28 && reason.includes(phrase)) return true;
      }
    }
  }
  return false;
}

export function safeReviewDetail(value, evidence) {
  if (typeof value !== 'string') return null;
  const text = sanitizeText(value).replace(quotedPath, '[REDACTED: local path]')
    .replace(wholePath, '[REDACTED: local path]').replace(localPath, '[REDACTED: local path]')
    .replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/gu, ' ').trim();
  if (!text || repeatsPrivate(text, evidence)) return null;
  const substantive = text.replace(/\[REDACTED(?:[^\]]*)\]/gi, '').replace(/[\s:;,.!?()[\]{}"'`-]/g, '');
  if (!substantive || /^(?:token|secret|credential|password|path|file|localpath)$/i.test(substantive)) return null;
  return [...text].slice(0, limit).join('').trimEnd();
}

export function validationForReview(validation, headSha, baseSha) {
  if (validation?.ok !== true || !Array.isArray(validation.passed)) return null;
  const labels = validation.passed.filter((label) => typeof label === 'string' && label.trim())
    .map((label) => sanitizeText(label).replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/gu, ' ').trim().slice(0, 160));
  return {
    headSha, baseSha, receipt: validation.receipt ?? null, passed: labels.slice(0, 16),
    omitted: Math.max(0, labels.length - 16),
    exhaustive: labels.some((label) => /^(?:npm run test:(?:full|ci)|node --test)$/i.test(label)),
    packaged: labels.some((label) => /(?:packaged|package[- ]entry|entry[- ]point|install.*(?:plugin|package)|(?:plugin|package).*install)/i.test(label)),
  };
}
