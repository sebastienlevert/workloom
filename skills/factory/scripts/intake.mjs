import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { githubHost, isCanonicalGitHubRepository } from '../../setup-repo/scripts/github-target.mjs';

const positive = (value) => /^[1-9]\d*$/.test(value ?? '') && Number.isSafeInteger(Number(value)) ? Number(value) : null;
const repositoryRef = (host, repository) => {
  const name = repository?.toLowerCase();
  if (!isCanonicalGitHubRepository(name)) return null;
  try { return { host: githubHost(host), repository: name }; } catch { return null; }
};
const same = (a, b) => a?.host === b?.host && a?.repository === b?.repository;

export function issueSelector(token, target) {
  const short = /^#?([1-9]\d*)$/.exec(token);
  const qualified = /^([a-z\d_-]+\/[a-z\d_.-]+)#([1-9]\d*)$/i.exec(token);
  const url = /^https:\/\/([^/]+)\/([a-z\d_-]+\/[a-z\d_.-]+)\/issues\/([1-9]\d*)\/?$/i.exec(token);
  const issue = positive(url?.[3] ?? qualified?.[2] ?? short?.[1]);
  const repository = repositoryRef(url?.[1] ?? target?.host, url?.[2] ?? qualified?.[1] ?? target?.repository);
  return issue && repository ? { ...repository, issue } : null;
}

export function factoryStartOptions(text) {
  assert(typeof text === 'string' && text.length <= 4096 && !/[\x00-\x08\x0a-\x1f]/.test(text),
    'Factory requires one bounded original command line.');
  const tokens = text.trim().split(/\s+/);
  assert(tokens.length <= 64, 'Factory has too many selectors or options.');
  const flags = new Map(), selectors = [];
  let endpoint;
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (token[0] !== '-') {
      assert(token, 'Supply an issue or repository.');
      selectors.push(token);
      continue;
    }
    assert(!flags.has(token), `Repeated Factory option: ${token}.`);
    const mode = token === '--mode' ? tokens[++index] : ['--draft', '--ready', '--merge'].includes(token) ? token.slice(2) : undefined;
    if (mode !== undefined || token === '--mode') {
      assert(['draft', 'ready', 'merge'].includes(mode), `Invalid Factory endpoint: ${token}.`);
      assert(!endpoint, `Conflicting Factory endpoints: --${endpoint} and ${token}.`);
      endpoint = mode;
      flags.set(token, mode);
    } else if (['--max-agents', '--limit', '--review-lens-concurrency'].includes(token)) {
      const value = positive(tokens[++index]);
      assert(value && (token !== '--review-lens-concurrency' || value <= 6), `Invalid Factory bound: ${token}.`);
      flags.set(token, value);
    } else if (['--project', '--coordination'].includes(token)) {
      const value = tokens[++index];
      assert(value && (token === '--coordination' ? ['agentic', 'deterministic'].includes(value) : /^https:\/\/\S+$/.test(value)),
        `Invalid Factory option value: ${token}.`);
      flags.set(token, value);
    } else {
      assert(['--configure', '--ship', '--runner', '--v2', '--skill-led', '--sequential', '--parallel', '--auto', '--dry-run', '--plan-only',
        '--restart', '--force'].includes(token),
        `Unsupported Factory option: ${token}.`);
      flags.set(token, true);
    }
  }
  const auto = flags.has('--auto'), parallel = flags.has('--parallel');
  const configure = flags.has('--configure');
  const route = flags.has('--skill-led') ? 'skill-led' : flags.has('--runner') ? flags.has('--v2') ? 'native-v2' : 'native-v1' : 'auto';
  const restart = flags.has('--force') ? 'force' : flags.has('--restart') ? 'confirm' : undefined;
  assert(!configure || tokens.length === 1, '--configure is standalone and does not start a Factory run.');
  assert(!restart || !auto && !parallel && selectors.length === 1 && ['auto', 'native-v2'].includes(route) &&
    !flags.has('--review-lens-concurrency') && !(flags.has('--force') && flags.has('--restart')),
  'Start over requires one exact native v2 issue; choose either --restart or --force.');
  assert(configure || selectors.length, 'Supply an issue or repository.');
  assert(!flags.has('--v2') || flags.has('--runner'), '--v2 is an advanced --runner option.');
  assert(route !== 'skill-led' || !flags.has('--runner'), 'Choose either --runner or --skill-led.');
  assert((parallel ? !flags.has('--sequential') : true) && parallel === flags.has('--max-agents'),
    '--parallel requires --max-agents and cannot be combined with --sequential.');
  assert(auto || (!flags.has('--project') && !flags.has('--limit')), '--project and --limit require --auto.');
  assert(!auto || !endpoint || endpoint === 'merge', '--auto requires the merge endpoint.');
  assert(!flags.has('--coordination') || route === 'native-v1', '--coordination requires the legacy runner.');
  const selected = endpoint ?? (auto || flags.has('--ship') ? 'merge' : 'draft');
  return {
    ...(restart && { restart }),
    selectors, route, endpoint: selected, endpointExplicit: Boolean(endpoint || auto || flags.has('--ship')),
    ...(configure && { configure }),
    ship: flags.has('--ship') || selected === 'merge', auto, dryRun: flags.has('--dry-run') || flags.has('--plan-only'),
    mode: parallel ? 'parallel' : 'sequential', maxAgents: flags.get('--max-agents') ?? 1,
    ...(auto && { limit: flags.get('--limit') ?? 5, ...(flags.has('--project') && { project: flags.get('--project') }) }),
    ...(flags.has('--review-lens-concurrency') && { reviewLensConcurrency: flags.get('--review-lens-concurrency') }),
    ...(flags.has('--coordination') && { coordination: flags.get('--coordination') }),
  };
}

export function normalizeFactoryStart(text, checkout) {
  const { selectors, ...options } = factoryStartOptions(text);
  const checked = checkout?.host && repositoryRef(checkout.host, checkout.repository);
  if (options.configure) return { ...options, target: checked, selection: 'configure', batch: false, issues: [] };
  const repoOnly = selectors.length === 1 && /^(?:https:\/\/([^/]+)\/)?([a-z\d_-]+\/[a-z\d_.-]+)\/?$/i.exec(selectors[0]);
  if (repoOnly) {
    assert(!options.restart, 'Start over requires one exact issue, not a repository.');
    const target = repositoryRef(repoOnly[1], repoOnly[2]);
    assert(target, 'Invalid Factory repository selector.');
    return { ...options, target, selection: options.auto ? 'auto' : 'next', batch: false, issues: [] };
  }
  assert(!options.auto, '--auto requires a repository, not issue selectors.');
  const issues = new Map();
  let expanded = 0, target;
  for (const token of selectors) {
    const range = /^#?(\d+)-#?(\d+)$/.exec(token);
    let refs;
    if (range) {
      const start = positive(range[1]), end = positive(range[2]);
      assert(start && end && start <= end && end - start < 16, `Invalid or over-limit issue range: ${token}.`);
      assert(checked, 'A bare issue range requires one unambiguous checkout repository.');
      refs = Array.from({ length: end - start + 1 }, (_, index) => issueSelector(String(start + index), checked));
    } else refs = [issueSelector(token, checked)];
    expanded += refs.length;
    assert(expanded <= 128, 'Factory issue expansion exceeds 128 selectors.');
    for (const ref of refs) {
      assert(ref, /^#?\d+$/.test(token)
        ? 'A bare issue number requires one unambiguous checkout repository.' : `Invalid Factory issue selector: ${token}.`);
      target ??= { host: ref.host, repository: ref.repository };
      assert(same(ref, target), `Mixed repository for Factory selector: ${token}.`);
      issues.set(ref.issue, ref);
    }
  }
  const legacyBatch = options.route === 'native-v2' && (selectors.length > 1 || /^#?\d+-/.test(selectors[0]));
  assert(!options.restart || issues.size === 1 && !legacyBatch && !/^#?\d+-/.test(selectors[0]),
    'Start over requires one exact issue, not a range.');
  return { ...options, target, selection: 'explicit', batch: issues.size > 1 || legacyBatch, issues: [...issues.values()] };
}

export const nativeRecoveryOnly = 'Native Factory is recovery-only. Use /workloom:factory for a fresh subagent run.';

export function routeFactoryStart(request, { ownership, hostReady } = {}) {
  if (request.configure) return { status: 'ready', route: 'skill-led', reason: 'Factory configuration is guided and starts no run.' };
  if (!ownership || !Array.isArray(ownership.owners) || ownership.incomplete || ownership.owners.length > 1) {
    return { status: 'blocked', reason: 'Factory ownership is incomplete or ambiguous; inspect the original session records.' };
  }
  if (ownership.owners.length === 1) {
    return { status: 'existing', ...ownership.owners[0], reason: 'Use status or resume with the recorded owner.' };
  }
  if (request.restart || ['native-v1', 'native-v2'].includes(request.route)) {
    return { status: 'blocked', reason: nativeRecoveryOnly };
  }
  if (hostReady !== true) {
    return { status: 'blocked', reason: 'Verify the selected subagent host supports nested phase workers, messaging, capacity and the pinned model/effort.' };
  }
  return { status: 'ready', route: 'subagent', reason: 'Fresh Factory work uses regular subagents.' };
}

// Original request matching for already admitted native work is not fresh routing.
export function routeHistoricalFactoryStart(request, { availability, owner, checkout } = {}) {
  if (owner) return { status: 'existing', route: owner, reason: 'Issue already has a Factory owner; use status or resume.' };
  if (!['available', 'absent'].includes(availability)) {
    return { status: 'blocked', reason: 'Native runner capability is unknown or denied; do not start another backend.' };
  }
  if (request.route === 'skill-led') return { status: 'ready', route: 'skill-led', reason: 'Explicit skill-led compatibility route.' };
  const unsupported = availability === 'absent' ? 'Native runner is not available on this host.'
    : request.selection !== 'explicit' ? 'Native intake requires explicit issue selection.'
    : !same(request.target, checkout) ? 'Native intake requires the selected repository checkout.'
    : request.route === 'native-v1' ? request.batch && request.endpoint !== 'draft' ? 'Legacy native batches are draft-only.' : undefined
    : request.mode === 'parallel' || request.reviewLensConcurrency ? 'Native v2 does not support these concurrency options.'
    : request.batch && (request.endpoint !== 'merge' || request.issues.length > 16) ? 'Native v2 supports sequential merge batches of at most 16 issues.'
    : undefined;
  if (unsupported) return request.route === 'auto' && !request.restart ? { status: 'unsupported', route: 'skill-led', reason: unsupported }
    : { status: 'blocked', reason: unsupported };
  return { status: 'ready', route: request.route === 'native-v1' ? 'native-v1' : 'native-v2', reason: 'Native runner supports the unchanged request.' };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const [text, host, repository, ...extra] = process.argv.slice(2);
    assert(!extra.length && Boolean(host) === Boolean(repository), 'Usage: intake.mjs <original arguments> [host owner/repo]');
    console.log(JSON.stringify(normalizeFactoryStart(text, host && { host, repository })));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
