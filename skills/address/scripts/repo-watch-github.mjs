import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { ghApiArgs, githubRoot } from '../../setup-repo/scripts/github-target.mjs';

export const fingerprint = (value) => createHash('sha256').update(JSON.stringify(value, (_, field) =>
  field && typeof field === 'object' && !Array.isArray(field)
    ? Object.fromEntries(Object.keys(field).sort().map((key) => [key, field[key]])) : field)).digest('hex');
export const same = (left, right) => left === right ||
  (left !== undefined && right !== undefined && fingerprint(left) === fingerprint(right));
export const isSha = (value) => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const lower = (value) => typeof value === 'string' ? value.toLowerCase() : null;
const viewer = 'viewer { id login }';
const author = 'author { login ... on User { id } }';
const repository = 'id nameWithOwner url';
const identity = `id number url state isDraft ${author} headRefName headRefOid baseRefName baseRefOid
  headRepository { ${repository} viewerPermission } baseRepository { ${repository} }`;
const page = 'pageInfo { hasNextPage endCursor }';
const comments = `id url body ${author}`;
const threadComments = `${comments} replyTo { id }`;
const query = (definition, selection) => `query(${definition}) { ${viewer} ${selection} }`;
const repoVars = '$owner: String!, $name: String!';
const prVars = `${repoVars}, $number: Int!`;
const after = '$after: String';
const root = (selection) => `repository(owner: $owner, name: $name) { ${repository} ${selection} }`;
const pull = (selection) => root(`pullRequest(number: $number) { ${identity} ${selection} }`);

function assertRepository(binding, repo) {
  assert(repo?.id === binding.repoId && lower(repo.nameWithOwner) === binding.repository &&
    lower(repo.url) === githubRoot(binding), 'Repository binding changed');
}

async function graph(gh, binding, query, variables) {
  const out = await gh(ghApiArgs(binding, 'graphql', '--input', '-'), { query, variables });
  if (out?.data?.viewer && binding.actor &&
      (out.data.viewer.id !== binding.actor.id || lower(out.data.viewer.login) !== binding.actor.login)) {
    throw new AuthorityChanged();
  }
  assert(out?.data?.viewer && !out.errors?.length, 'Incomplete GitHub GraphQL response');
  return out.data;
}

export class AuthorityChanged extends Error {
  constructor() { super('Authenticated GitHub actor changed'); }
}

export async function bindGitHub(gh, target, previous) {
  const account = await gh(ghApiArgs(target, 'user'));
  if (previous && lower(account?.login) !== previous.actor.login) throw new AuthorityChanged();
  const [owner, name] = target.repository.split('/');
  const data = await graph(gh, { ...target, actor: previous?.actor },
    query(repoVars, root('')), { owner, name });
  assert(typeof data.repository?.id === 'string' && typeof data.viewer.id === 'string' &&
    typeof account?.login === 'string' && lower(account.login) === lower(data.viewer.login),
  'Cannot verify repository and actor');
  const binding = { ...target, repoId: data.repository.id, actor: { id: data.viewer.id, login: lower(data.viewer.login) } };
  assertRepository(previous ?? binding, data.repository);
  return binding;
}

async function pages(read) {
  const found = new Map(), cursors = new Set();
  let cursor = null;
  for (let n = 0; n < 20; n++) {
    const connection = await read(cursor);
    assert(Array.isArray(connection?.nodes) && typeof connection.pageInfo?.hasNextPage === 'boolean',
      'Incomplete GitHub page');
    for (const node of connection.nodes) {
      assert(typeof node?.id === 'string' && !found.has(node.id), 'Missing or repeated GitHub node');
      found.set(node.id, node);
    }
    if (!connection.pageInfo.hasNextPage) return [...found.values()];
    cursor = connection.pageInfo.endCursor;
    assert(typeof cursor === 'string' && cursor.length > 0 && !cursors.has(cursor), 'Invalid GitHub cursor');
    cursors.add(cursor);
  }
  throw new Error('GitHub page budget exhausted; coverage incomplete');
}

function variables(binding, number) {
  const [owner, name] = binding.repository.split('/');
  return number === undefined ? { owner, name } : { owner, name, number };
}

export function eligible(binding, pr, drafts) {
  assert(typeof pr?.id === 'string' && Number.isSafeInteger(pr.number) && pr.number > 0 &&
    lower(pr.url) === `${githubRoot(binding)}/pull/${pr.number}` &&
    ['OPEN', 'CLOSED', 'MERGED'].includes(pr.state) && typeof pr.isDraft === 'boolean',
  'Unauditable PR identity/state');
  if (pr.state !== 'OPEN' || (!drafts && pr.isDraft)) return false;
  // A deleted author is not the bound viewer. A malformed author is unknown.
  assert(pr.author === null || typeof pr.author?.login === 'string', 'Unauditable PR author');
  if (lower(pr.author?.login) === binding.actor.login) {
    assert(pr.author.id === binding.actor.id, 'Unauditable PR author identity');
  }
  return pr.author?.id === binding.actor.id && lower(pr.author?.login) === binding.actor.login;
}

export async function discoverPulls(gh, binding, drafts) {
  const prs = await pages(async (cursor) => {
    const data = await graph(gh, binding, query(`${repoVars}, ${after}`, root(
      `pullRequests(states: OPEN, first: 100, after: $after) { ${page}
        nodes { id number url state isDraft ${author} } }`)),
    { ...variables(binding), after: cursor });
    assertRepository(binding, data.repository);
    return data.repository.pullRequests;
  });
  const matched = prs.filter((pr) => eligible(binding, pr, drafts)).map(({ number }) => number).sort((a, b) => a - b);
  assert(matched.length <= 100 && new Set(matched).size === matched.length, 'Eligible PR budget or identity mismatch');
  return matched;
}

function revision(binding, pr) {
  assertRepository(binding, pr.baseRepository);
  const destination = (repo, ref, sha) => {
    assert(typeof repo?.id === 'string' && typeof repo.nameWithOwner === 'string' &&
      lower(repo.url) === `https://${binding.host}/${lower(repo.nameWithOwner)}` &&
      typeof ref === 'string' && ref.length > 0 && isSha(sha), 'Unauditable head/base destination');
    return { repository: lower(repo.nameWithOwner), id: repo.id, ref, sha };
  };
  return { id: pr.id, number: pr.number, draft: pr.isDraft, head: destination(pr.headRepository, pr.headRefName, pr.headRefOid),
    base: destination(pr.baseRepository, pr.baseRefName, pr.baseRefOid) };
}

function feedbackRecord(node, kind, thread, binding) {
  const url = new URL(node.url);
  assert(url.origin === `https://${binding.host}` &&
    url.pathname.toLowerCase() === `/${binding.repository}/pull/${binding.number}` &&
    typeof node.id === 'string' && typeof node.body === 'string' &&
    (node.author === null || typeof node.author?.login === 'string'), 'Unauditable feedback source');
  return {
    id: node.id, kind, thread, url: node.url, body: node.body, author: lower(node.author?.login),
    fingerprint: fingerprint([node.body, node.author?.id ?? lower(node.author?.login), node.replyTo?.id ?? null]),
  };
}

export async function inspectPull(gh, binding, drafts, number) {
  assert(Number.isSafeInteger(number) && number > 0, 'Exact PR number required');
  const vars = variables(binding, number);
  let budget = 80;
  const read = (...args) => {
    assert(--budget >= 0, 'PR read budget exhausted; coverage incomplete');
    return graph(gh, binding, ...args);
  };
  const candidate = async (definition, selection, extra = {}) => {
    const data = await read(query(definition, pull(selection)), { ...vars, ...extra });
    assertRepository(binding, data.repository);
    assert(data.repository.pullRequest?.number === number, 'PR target changed or unavailable');
    return data.repository.pullRequest;
  };
  const guards = `mergeable mergeQueueEntry { id } autoMergeRequest { enabledAt }
    stackAutoMergeRequest: autoMergeRequest(includeStack: true) { enabledAt }`;
  const pr = await candidate(prVars, guards);
  if (!eligible(binding, pr, drafts)) return { eligible: false };
  const pinned = revision(binding, pr);
  const verifyPinned = (current) => assert(eligible(binding, current, drafts) &&
    same(pinned, revision(binding, current)), 'PR changed during feedback read');
  const guard = (current) => {
    const requests = [current.autoMergeRequest, current.stackAutoMergeRequest];
    assert(['MERGEABLE', 'CONFLICTING'].includes(current.mergeable) &&
      (current.mergeQueueEntry === null || typeof current.mergeQueueEntry?.id === 'string') &&
      requests.every((request) => request === null || typeof request?.enabledAt === 'string') &&
      ['ADMIN', 'MAINTAIN', 'WRITE', 'TRIAGE', 'READ'].includes(current.headRepository.viewerPermission),
    'Mergeability, queue or head access is unknown');
    return {
      conflict: current.mergeable === 'CONFLICTING',
      queued: current.mergeQueueEntry !== null || requests.some((request) => request !== null),
      writable: ['ADMIN', 'MAINTAIN', 'WRITE'].includes(current.headRepository.viewerPermission),
    };
  };
  const observed = guard(pr);
  const connection = (field, selection) => pages(async (cursor) => {
    const current = await candidate(`${prVars}, ${after}`,
      `${field}(first: 100, after: $after) { ${page} nodes { ${selection} } }`, { after: cursor });
    verifyPinned(current);
    return current[field];
  });
  const reviews = await connection('reviews', `${comments} state`);
  assert(reviews.every(({ state }) => ['APPROVED', 'CHANGES_REQUESTED', 'COMMENTED', 'DISMISSED', 'PENDING'].includes(state)),
    'Unknown review state');
  const conversation = await connection('comments', comments);
  const threads = await connection('reviewThreads', 'id isResolved');
  const sources = [...reviews.filter((r) => r.state !== 'PENDING' && r.body.trim())
    .map((r) => feedbackRecord(r, 'review', null, { ...binding, number })),
  ...conversation.map((r) => feedbackRecord(r, 'conversation', null, { ...binding, number }))];
  for (const thread of threads) {
    assert(typeof thread.isResolved === 'boolean', 'Unknown thread state');
    if (thread.isResolved) continue;
    const replies = await pages(async (cursor) => {
      const data = await read(query('$id: ID!, $after: String', `node(id: $id) {
        ... on PullRequestReviewThread { id isResolved pullRequest { ${identity} }
          comments(first: 100, after: $after) { ${page} nodes { ${threadComments} } } }
      }`), { id: thread.id, after: cursor });
      assert(data.node?.id === thread.id && data.node.isResolved === false, 'Thread changed during feedback read');
      verifyPinned(data.node.pullRequest);
      return data.node.comments;
    });
    assert(replies.length, 'Unresolved thread has no auditable comments');
    sources.push(...replies.map((r) => feedbackRecord(r, 'thread', thread.id, { ...binding, number })));
    assert(sources.length <= 1000, 'Feedback budget exhausted; coverage incomplete');
  }
  assert(sources.length <= 1000 && new Set(sources.map((source) => source.id)).size === sources.length,
    'Feedback budget or source identity mismatch');
  const latest = await candidate(prVars, guards);
  verifyPinned(latest);
  assert(same(guard(latest), observed), 'Mutation guards changed during feedback read');
  const sourceKey = fingerprint(sources.map(({ id, fingerprint, thread }) => [id, fingerprint, thread]).sort());
  return { eligible: true, revision: pinned, ...observed, sourceKey, sources };
}
