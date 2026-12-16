import assert from 'node:assert/strict';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync,
  readSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { githubRoot } from '../../setup-repo/scripts/github-target.mjs';

export const safeId = (value) => typeof value === 'string' && /^[a-z\d][a-z\d_.-]{0,127}$/i.test(value);
export const whole = (value) => Number.isSafeInteger(value) && value >= 0;
const reason = {
  admitted: ['Issue admitted', 'Verify the owner and prepare the isolated checkout'],
  reserved: ['Attempt reserved', 'Launch only the reserved native agent'],
  launched: ['Native agent identified', 'Verify readiness and the pinned model selection'],
  ready: ['Readiness verified', 'Send the one bound start after current gates pass'],
  starting: ['Start reserved', 'Reconcile the exact native delivery, not a second start'],
  running: ['Bound attempt running', 'Observe the current owner'],
  waiting: ['Waiting for current evidence', 'Observe the same bound attempt'],
  revising: ['Revising the candidate', 'Validate changed inputs before continuing'],
  resumed: ['Original attempt reconciled', 'Continue only under the verified same-run binding'],
  queued: ['PR queued, not merged', 'Observe the exact queue entry'],
  'capability-unavailable': ['Required host capability unavailable', 'Verify the pinned capability on the same host'],
  'effect-unknown': ['Prior write or delivery is not verified', 'Read native and Git/GitHub state; do not replay'],
  'evidence-missing': ['Required evidence is missing', 'Verify acceptance, authority or candidate evidence with the phase owner'],
  'validation-pending': ['Required checks are pending', 'Observe checks for the exact candidate'],
  'validation-failed': ['Required validation did not pass', 'Reconcile the failed check with the owning skill'],
  'review-pending': ['Required review or proof is pending', 'Verify current review and proof on the same candidate'],
  settled: ['Attempt settled', 'Continue only under the current item binding'],
  draft: ['Verified draft PR', 'Preserve the draft or hand off to the selected owner'],
  ready_pr: ['Verified ready PR', 'Stop at the selected ready endpoint'],
  merged: ['Verified merge and closure', 'Release the settled feature slot'],
  blocked: ['Feature held', 'Resolve the recorded hold without replaying effects'],
};
export const progressCodes = Object.freeze(Object.keys(reason));
const blockingCodes = new Set(['capability-unavailable', 'effect-unknown', 'evidence-missing', 'validation-failed']);
export const isProgressBlocker = (code) => blockingCodes.has(code);

export function safeLinks(target, links = {}, prNumber) {
  if (!links || typeof links !== 'object') return {};
  const root = githubRoot(target);
  const pr = Number.isSafeInteger(prNumber) && prNumber > 0 ? `${root}/pull/${prNumber}` : null;
  const result = {};
  for (const [kind, link] of Object.entries(links)) {
    if (typeof link !== 'string' || link.length > 512) continue;
    if (kind === 'plan' && link.startsWith(`${root}/issues/${target.issue}#issuecomment-`) &&
        /^[1-9]\d*$/.test(link.split('#issuecomment-')[1])) result.plan = link;
    if (kind === 'pr' && pr && link === pr) result.pr = link;
    if (kind === 'commit' && link.startsWith(`${root}/commit/`) && /^[a-f0-9]{40}$/.test(link.slice(root.length + 8))) result.commit = link;
    if (kind === 'validation' && link.startsWith(`${root}/actions/runs/`) &&
        /^[1-9]\d*(?:\/job\/[1-9]\d*)?$/.test(link.slice(root.length + 14))) result.validation = link;
    if (pr && ['review', 'proof'].includes(kind) && link.startsWith(`${pr}#`) &&
        /^(?:pullrequestreview-|issuecomment-)[1-9]\d*$/.test(link.slice(pr.length + 1))) result[kind] = link;
  }
  return result;
}

export function safeUsage(value, time) {
  const unavailable = { coverage: 'unavailable', asOf: time };
  if (!value || !['pending', 'unavailable', 'no-model-call', 'measured'].includes(value.state)) return unavailable;
  if (value.state !== 'measured') return { ...unavailable, state: value.state };
  if (value.source !== 'copilot-native' || !whole(value.nanoAiu) || !whole(value.asOf) || value.asOf > time ||
      !['phase', 'feature'].includes(value.scope) || !['complete', 'partial', 'stale'].includes(value.coverage)) return unavailable;
  return { state: 'measured', scope: value.scope, coverage: value.coverage, source: value.source,
    asOf: value.asOf, nanoAiu: value.nanoAiu, aic: value.nanoAiu / 1e9 };
}

const priorLogProjection = new WeakMap();

export function projectProgress(binding, item, { id, kind, at, code, phase, attempt, model, phaseStart, links, usage, prerequisite, blocker }) {
  const carried = isProgressBlocker(blocker?.code) ? blocker : undefined;
  const [detail, next] = reason[carried?.code ?? code] ?? reason['evidence-missing'];
  const needed = carried?.prerequisite ?? prerequisite;
  const event = { version: 1, eventId: `${binding.id}:${id}`, runId: binding.id, host: binding.host, repository: binding.repository,
    issue: item.issue, issueUrl: `${githubRoot(binding)}/issues/${item.issue}`, timestamp: new Date(at).toISOString(),
    type: kind, state: code, detail, next, endpoint: binding.endpoint, corrections: item.corrections,
    featureElapsedMs: Math.max(0, at - item.startedAt),
    ...(phase && { phase, attempt, phaseElapsedMs: Math.max(0, at - phaseStart) }),
    ...(model && { model }), ...(links && { links: { ...links } }), ...(needed && { prerequisite: needed }),
    ...(carried && { blocker: { code: carried.code, phase: carried.phase, attempt: carried.attempt,
      ...(carried.projection === 3 && { resolution: carried.resolution }) } }), usage: safeUsage(usage, at) };
  if (carried?.projection === 2) priorLogProjection.set(event,
    { ...event, blocker: { ...event.blocker, resolution: carried.resolution } });
  return event;
}

export function formatSubagentProgress(event) {
  const elapsed = `${(event.featureElapsedMs / 1000).toFixed(0)}s run` +
    (event.phase ? `/${(event.phaseElapsedMs / 1000).toFixed(0)}s phase` : '');
  const usage = event.usage.state === 'measured'
    ? `${event.usage.aic} AIC (${event.usage.source}; ${event.usage.scope}; ${event.usage.coverage}; ${new Date(event.usage.asOf).toISOString()})`
    : `AIC ${event.usage.state ?? event.usage.coverage}`;
  const model = event.model ? ` | ${event.model.id}/${event.model.effort} (${event.model.selection})` : '';
  return `${event.issueUrl}${event.links?.pr ? ` | ${event.links.pr}` : ''} | ${event.phase ?? 'Factory'}: ${event.state} | ` +
    `${elapsed}${model} | ${usage} | ${event.detail}.` +
    (event.blocker && event.blocker.attempt !== event.attempt ? ` Reported by ${event.blocker.phase}/${event.blocker.attempt}.` : '') +
    (event.prerequisite ? ` Needs: ${event.prerequisite}.` : '') + ` Next: ${event.next}. Endpoint: ${event.endpoint}.` +
    Object.entries(event.links ?? {}).filter(([kind]) => kind !== 'pr').map(([kind, url]) => ` ${kind}: ${url}`).join('');
}

export const defaultLogDirectory = () => join(homedir(), '.workloom', 'logs');
const maxBytes = 8 * 1024 * 1024;
const missing = 'Local Factory log unavailable; status and native ownership are unchanged.';

export function flushSubagentLog(directory, fileName, events) {
  let lock, fd, lockPath;
  try {
    assert(isAbsolute(directory) && /^[\dTZ.-]+-[1-9]\d*(?:-[a-f0-9-]+)?\.jsonl$/.test(fileName));
    const parent = join(directory, '..');
    for (const path of [parent, directory]) {
      try { mkdirSync(path); } catch (error) { if (error.code !== 'EEXIST') throw error; }
      assert(lstatSync(path).isDirectory());
    }
    const path = join(directory, fileName);
    lockPath = `${path}.lock`;
    lock = openSync(lockPath, 'wx', 0o600);
    writeFileSync(lock, events[0]?.runId ?? '');
    const encode = (event) => Buffer.from(`${JSON.stringify(event)}\n`);
    const rows = events.map((event) => [encode(event), priorLogProjection.has(event) ? encode(priorLogProjection.get(event)) : null]);
    const expected = Buffer.concat(rows.map(([row]) => row));
    assert(expected.length <= maxBytes);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) {
      fd = openSync(path, 'wx', 0o600);
      writeFileSync(fd, expected);
    } else {
      assert(stat.isFile() && stat.size <= maxBytes);
      fd = openSync(path, constants.O_RDWR | (constants.O_NOFOLLOW ?? 0));
      const current = fstatSync(fd);
      assert(current.isFile() && current.ino === stat.ino && current.dev === stat.dev && current.size === stat.size);
      const actual = Buffer.alloc(stat.size);
      let n = 0;
      while (n < actual.length) {
        const got = readSync(fd, actual, n, actual.length - n, n);
        assert(got > 0);
        n += got;
      }
      // Both draft v2 encodings used the same ledger marker. Match only byte-exact
      // projections derived from that ledger; the log never supplies control facts.
      let offset = 0;
      const suffix = [];
      for (const [canonical, alternate] of rows) {
        if (offset >= n) {
          suffix.push(canonical);
          continue;
        }
        const remaining = n - offset;
        const matches = (row) => row && actual.subarray(offset, offset + row.length)
          .equals(row.subarray(0, Math.min(remaining, row.length)));
        const row = matches(canonical) ? canonical : matches(alternate) ? alternate : null;
        assert(row);
        if (remaining < row.length) suffix.push(row.subarray(remaining));
        offset += row.length;
      }
      assert(offset >= n && n + suffix.reduce((size, row) => size + row.length, 0) <= maxBytes);
      const append = Buffer.concat(suffix);
      let written = 0;
      while (written < append.length) {
        const wrote = writeSync(fd, append, written, append.length - written, n + written);
        assert(wrote > 0);
        written += wrote;
      }
    }
    fsyncSync(fd);
    return { status: 'written', fileName };
  } catch {
    return { status: 'unavailable', reason: missing };
  } finally {
    if (fd !== undefined) closeSync(fd);
    if (lock !== undefined) {
      closeSync(lock);
      try { unlinkSync(lockPath); } catch { /* Leave a conservative logging-only hold. */ }
    }
  }
}
