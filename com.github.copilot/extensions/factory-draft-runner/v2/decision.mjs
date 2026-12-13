import assert from 'node:assert/strict';
import { githubHost, githubRoot, storedGitHubHost } from '../../../../skills/setup-repo/scripts/github-target.mjs';
import { elicitFactoryDecision } from '../human-input.mjs';
import { digest } from '../journal.mjs';
import { boundedText, issueAcceptance } from './evidence.mjs';
import { sanitizeText } from './sanitize.mjs';

const requestKey = (runId) => `v2:run:${runId}:decision`;
const isSha = (value) => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const promptsInFlight = new Set();

export function v2IssueKey({ host, repository, issue }) {
  const stored = storedGitHubHost(host);
  return `v2:kickoff:${stored ? `host-${digest([stored, repository])}` : repository}#${issue}`;
}

export function checkoutFingerprint(wt) {
  const state = [wt.headSha, wt.dirtyFiles, wt.conflictFiles, wt.mergeHead ?? null];
  if (wt.dirtyFiles.length) {
    assert(wt.dirtyFingerprint, 'Dirty checkout contents could not be verified.');
    state.push(wt.dirtyFingerprint);
  }
  return digest(state);
}

export function ownsPr(scope, live) {
  return live?.baseRef === scope.base && live.headRef === scope.branch &&
    live.headRepoFullName?.toLowerCase() === scope.repository.toLowerCase() &&
    live.baseRepoFullName?.toLowerCase() === scope.repository.toLowerCase();
}

export async function observeDecisionCandidate({ reality, scope, signal, review }) {
  const checkout = { worktree: scope.worktree, branch: scope.branch, signal };
  await reality.verifyWorktree(checkout);
  const [issue, policy, baseSha, found, publishedBranchHead, wt] = await Promise.all([
    reality.readIssue(scope.issue, signal),
    reality.readReviewPolicy({ base: scope.base, endpoint: scope.endpoint }),
    reality.readRemoteRef(scope.base, signal),
    reality.findPrByBranch(scope.branch, signal),
    reality.readPublishedBranch(checkout),
    reality.worktreeState({ ...checkout, includeDirtyContent: true }),
  ]);
  assert(issue.state === 'open' && typeof policy === 'string' && policy &&
    isSha(baseSha) && isSha(wt.headSha) && wt.branch === scope.branch,
  'Issue, actor, policy, target base or owned checkout could not be verified.');
  const live = found ? await reality.readPr(found.number, signal) : null;
  assert(!found || live?.number === found.number && ownsPr(scope, live) && live.state === 'open' &&
    live.headSha === found.headSha && live.headSha === publishedBranchHead && isSha(live.headSha) && live.baseSha === baseSha &&
    typeof live.isDraft === 'boolean' && (scope.endpoint !== 'draft' || live.isDraft),
  'Published candidate identity, head, base or endpoint could not be verified.');
  const pr = live ? { number: live.number, url: `${githubRoot(scope)}/pull/${live.number}`, headSha: live.headSha,
    isDraft: live.isDraft } : null;
  if (review) {
    assert(pr?.headSha === wt.headSha && await reality.verifyPublication({
      kind: 'review', number: pr.number, headSha: pr.headSha, ref: review, signal,
    }) === true, 'Current independent review publication no longer matches.');
  }
  assert(publishedBranchHead === null || isSha(publishedBranchHead), 'Published branch state could not be verified.');
  return { headSha: wt.headSha, baseSha, checkout: checkoutFingerprint(wt),
    acceptance: issueAcceptance(issue, scope.issue), policy: digest(policy), publishedBranchHead, pr };
}

export async function verifyDecisionCandidate(request, context) {
  const live = await observeDecisionCandidate(context);
  const changes = ['headSha', 'baseSha', 'checkout', 'acceptance', 'policy', 'publishedBranchHead', 'pr']
    .filter((key) => digest(live[key]) !== digest(request.candidate[key]));
  assert(!changes.length, `Decision is stale: ${changes.join(', ')} changed. No answer or write authorized for the changed candidate.`);
  if (request.evidence.review) {
    assert(live.pr?.headSha === live.headSha && await context.reality.verifyPublication({
      kind: 'review', number: live.pr.number, headSha: live.headSha, ref: request.evidence.review, signal: context.signal,
    }) === true, 'Current independent review publication no longer matches.');
  }
  return live;
}

export function reserveDecision(journal, { runId, scope, sessionId, ...details }) {
  if (!journal || !runId) return null;
  const bound = { runId, scope, sessionId: sessionId ?? null, ...details };
  const request = { ...bound, id: digest(bound) };
  const key = requestKey(runId);
  if (!journal.claim(key, request)) {
    const previous = journal.read(key);
    assert(previous?.id === request.id, 'A different decision request is already journaled for this run.');
    return previous;
  }
  return request;
}

export function readDecision(journal, runId) {
  return journal?.read(requestKey(runId));
}

export function uncertainDecisionPublication(journal, attemptKey) {
  return journal.keysWithPrefix(`${attemptKey}:decision-publication:`)
    .some((key) => !key.endsWith(':verified') && !journal.read(`${key}:verified`));
}

export function readDecisionAnswer(journal, request) {
  const answer = journal.read(`${requestKey(request.runId)}:answer`);
  assert(!answer || answer.id === request.id && answer.sessionId === request.sessionId &&
    answer.source === 'native-elicitation' && request.options.some(({ id }) => id === answer.selection),
  'Retained answer does not match the decision request.');
  return answer;
}

export function decisionStatus(journal, request) {
  if (!request) return undefined;
  const prefix = `${requestKey(request.runId)}:delivery:`;
  const last = journal.keysWithPrefix(prefix).reduce((max, key) => Math.max(max,
    Number(/^\d+/.exec(key.slice(prefix.length))?.[0] ?? 0)), 0);
  const answer = readDecisionAnswer(journal, request);
  const delivery = last ? journal.read(`${prefix}${last}:result`) : null;
  const state = answer ? answer.selection === 'hold' ? 'held' : 'answered'
    : last ? delivery?.state ?? 'unconfirmed' : 'pending';
  return { ...request, state, ...(delivery?.reason && { deliveryReason: delivery.reason }),
    ...(answer && { selection: answer.selection }) };
}

export function decisionInvocation(request, action) {
  const { host, repository, issue } = request.scope;
  return { action, engine: 'v2', host: githubHost(host), repository, issue,
    ...(action === 'continue' && { requestId: request.id }) };
}

export function describeDecision(request) {
  const { candidate, evidence, budget } = request;
  return [
    `Factory needs a ${request.kind === 'tradeoff' ? 'product decision' : 'repair allowance'} for ${request.scope.repository}#${request.scope.issue} (${githubRoot(request.scope)}/issues/${request.scope.issue}).`,
    `Request ${request.id} · Endpoint: ${request.scope.endpoint} · Branch: ${request.scope.branch}`,
    `Local head ${candidate.headSha}; target ${request.scope.base} at ${candidate.baseSha}.`,
    candidate.pr ? `PR #${candidate.pr.number} (${candidate.pr.url}), published head ${candidate.pr.headSha}.`
      : `No published PR.${candidate.publishedBranchHead ? ` Published branch head: ${candidate.publishedBranchHead}.` : ''}`,
    evidence.review ? `Current independent review and findings: ${evidence.review.url}` : '',
    evidence.failedCommand ? `Failed local command: ${evidence.failedCommand}\nCheckout: ${request.scope.worktree}\n${evidence.outputTail}` : '',
    evidence.detail,
    `Budget: ${budget.consumed} consumed, ${budget.remaining} remaining of ${budget.maximum} (${budget.units}).`,
    ...request.options.map(({ title, consequence }) => `- ${title}: ${consequence}`),
    `Recommendation: ${request.options.find(({ id }) => id === request.recommendation)?.title}.`,
    'No choice changes the endpoint or waives validation, independent review, proof, readiness, or merge policy.',
  ].filter(Boolean).map(sanitizeText).join('\n\n');
}

export async function askDecision({ session, journal, request, signal, verify }) {
  if (readDecisionAnswer(journal, request)) return;
  const key = requestKey(request.runId);
  if (promptsInFlight.has(key)) return;
  promptsInFlight.add(key);
  try {
    signal?.throwIfAborted();
    const prefix = `${key}:delivery:`;
    const generation = 1 + journal.keysWithPrefix(prefix).filter((entry) => !entry.endsWith(':result')).length;
    const claim = `${prefix}${generation}`;
    if (!journal.claim(claim, { id: request.id })) return;
    let response = { state: 'unavailable' };
    try {
      if (request.sessionId && request.sessionId === session?.sessionId &&
          session.capabilities?.ui?.elicitation === true) {
        await verify();
        response = await elicitFactoryDecision(session, describeDecision(request), request.options);
        signal?.throwIfAborted();
        if (response.state === 'answered') {
          await verify();
          signal?.throwIfAborted();
          journal.claim(`${key}:answer`, { id: request.id, sessionId: request.sessionId,
            source: 'native-elicitation', selection: response.selection });
        }
      }
    } catch (error) {
      signal?.throwIfAborted();
      response = { state: 'stale', reason: boundedText(error.message, 500) };
    }
    journal.claim(`${claim}:result`, response.state === 'answered' ? { state: response.state } : response);
  } finally { promptsInFlight.delete(key); }
}
