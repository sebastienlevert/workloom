import assert from 'node:assert/strict';
import { githubRoot } from '../../setup-repo/scripts/github-target.mjs';
import { correctionDetail } from '../../factory/scripts/correction-evidence.mjs';

const positive = (value) => Number.isSafeInteger(value) && value > 0;

export function bindDeferredIssueOwner(ghApi) {
  const marker = (id) => `<!-- workloom:review-follow-up:${id} -->`;
  const normalize = ({ scope, id }, row) => {
    if (!positive(row?.number) || row.pull_request || row.html_url !== `${githubRoot(scope)}/issues/${row.number}` ||
        !row.body?.split(/\r?\n/).includes(marker(id))) return null;
    return { url: row.html_url };
  };
  const repoPath = (scope) => `repos/${scope.repository}`;
  const verifySource = async ({ scope, reviewUrl, headSha, signal }) => {
    const root = `${githubRoot(scope)}/pull/`;
    const match = reviewUrl?.startsWith(root) && /^(\d+)#pullrequestreview-(\d+)$/.exec(reviewUrl.slice(root.length));
    assert(match, 'The source review is not a canonical same-repository review.');
    const review = await ghApi(`${repoPath(scope)}/pulls/${match[1]}/reviews/${match[2]}`, { signal });
    assert(review.html_url === reviewUrl && review.commit_id === headSha &&
      review.user?.login?.toLowerCase() === scope.actor?.toLowerCase(), 'The exact source review could not be verified.');
  };
  return {
    async find(request, receipt) {
      const { scope, signal } = request;
      if (receipt) {
        const root = `${githubRoot(scope)}/issues/`;
        const number = receipt.url?.startsWith(root) && Number(receipt.url.slice(root.length));
        assert(positive(number), 'The retained follow-up is not in the same repository.');
        return normalize(request, await ghApi(`${repoPath(scope)}/issues/${number}`, { signal }));
      }
      const rows = await ghApi(`${repoPath(scope)}/issues?state=all&per_page=100`, { paginate: true, signal });
      const matches = rows.map((row) => normalize(request, row)).filter(Boolean);
      assert(matches.length <= 1, 'Multiple same-repository issues have the same finding identity.');
      return matches[0] ?? null;
    },
    async create(request) {
      const { scope, id, finding, reviewUrl, headSha, signal } = request;
      const actor = await ghApi('user', { signal });
      assert(actor.login && scope.actor && actor.login.toLowerCase() === scope.actor.toLowerCase(),
        'The original Issue actor could not be verified.');
      const repo = await ghApi(repoPath(scope), { signal });
      assert(repo.full_name?.toLowerCase() === scope.repository.toLowerCase() && repo.has_issues === true &&
        !repo.archived && !repo.disabled && repo.permissions?.push === true,
      'The same repository does not permit this Issue owner to file follow-ups.');
      await verifySource(request);
      const existing = await this.find(request);
      if (existing) return existing;
      const title = `Review follow-up: ${finding.text.replace(/[\r\n]/g, ' ').trim()}`.slice(0, 180);
      const detail = correctionDetail(finding, headSha).replace(/[\u0000-\u0008\u000b-\u001f]/g, '').replaceAll('@', '&#64;');
      const body = `${marker(id)}\n\n## Verified review finding\n\n${detail}\n\nSource review: ${reviewUrl}`;
      const row = await ghApi(`${repoPath(scope)}/issues`, { method: 'POST', body: { title, body }, signal });
      return normalize(request, row);
    },
  };
}
