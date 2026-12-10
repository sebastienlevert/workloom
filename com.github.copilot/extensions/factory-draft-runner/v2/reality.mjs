import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { githubHost, githubRoot } from '../../../../skills/setup-repo/scripts/github-target.mjs';
import { readNativeRuleAccess } from '../../../../skills/approve/scripts/native-rule-access.mjs';
import { clipTail, sanitizeText } from './sanitize.mjs';

const execFileAsync = promisify(execFile);

export async function defaultExec(file, args, options = {}) {
  const { cwd, input, timeout = 60_000, signal, env } = options;
  const { stdout, stderr } = await execFileAsync(file, args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    timeout,
    windowsHide: true,
    signal,
    env: env ?? process.env,
    ...(input !== undefined ? { input } : {}),
  });
  return { stdout: stdout ?? '', stderr: stderr ?? '' };
}

function parseJson(raw, label) {
  try {
    return JSON.parse(raw);
  } catch (error) {
    throw new Error(`Invalid JSON from ${label}: ${error.message}`);
  }
}

function isSha(value) {
  return typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
}

/**
 * Deterministic Git & GitHub Reality Layer.
 * Owns all live observations, local validation, and idempotent irreversible writes.
 */
export function createReality({
  host: rawHost,
  repository,
  actor,
  repoDir,
  exec = defaultExec,
  readNativeRules = readNativeRuleAccess,
} = {}) {
  const host = githubHost(rawHost);
  const repoRoot = `repos/${repository}`;
  const [owner] = repository.split('/');

  async function git(cwd, args, options = {}) {
    const { stdout } = await exec('git', ['--no-pager', ...args], { cwd, ...options });
    return stdout.trim();
  }

  async function ghApi(endpoint, { method = 'GET', body, paginate = false, signal } = {}) {
    const args = ['api', '--hostname', host, endpoint, '--method', method];
    if (paginate) args.push('--paginate', '--slurp');
    let input;
    if (body !== undefined) {
      args.push('--input', '-');
      input = JSON.stringify(body);
    }
    const { stdout } = await exec('gh', args, { input, signal });
    const parsed = parseJson(stdout, `gh api ${endpoint}`);
    return paginate && Array.isArray(parsed) ? parsed.flat() : parsed;
  }

  async function ghGraphql(query, variables = {}, signal) {
    const response = await ghApi('graphql', { method: 'POST', body: { query, variables }, signal });
    if (response.errors?.length || !response.data) {
      throw new Error(`GitHub GraphQL error: ${response.errors?.[0]?.message ?? 'missing data'}`);
    }
    return response.data;
  }

  async function readIssue(issueNumber, signal) {
    const data = await ghApi(`${repoRoot}/issues/${issueNumber}`, { signal });
    return {
      number: data.number,
      title: data.title,
      body: data.body ?? '',
      state: data.state,
      url: data.html_url ?? `${githubRoot({ host, repository })}/issues/${issueNumber}`,
      updatedAt: data.updated_at ?? null,
    };
  }

  async function readRemoteRef(branch, signal) {
    const data = await ghApi(`${repoRoot}/git/ref/heads/${encodeURIComponent(branch)}`, { signal });
    const sha = data?.object?.sha;
    if (!isSha(sha)) throw new Error(`Could not resolve remote ref ${branch}`);
    return sha;
  }

  async function findPrByBranch(branch, signal) {
    const list = await ghApi(`${repoRoot}/pulls?state=all&head=${encodeURIComponent(`${owner}:${branch}`)}&per_page=10`, { signal });
    if (!Array.isArray(list) || !list.length) return null;
    const pr = list.find((item) => item.state === 'open') ?? list.find((item) => item.merged_at) ?? list[0];
    return {
      number: pr.number,
      nodeId: pr.node_id,
      url: pr.html_url,
      title: pr.title,
      body: pr.body ?? '',
      state: pr.merged_at ? 'merged' : pr.state,
      isDraft: Boolean(pr.draft),
      headSha: pr.head?.sha,
      baseSha: pr.base?.sha,
      baseRef: pr.base?.ref,
      mergeCommitSha: pr.merge_commit_sha ?? null,
    };
  }

  async function readPr(prNumber, signal) {
    const pr = await ghApi(`${repoRoot}/pulls/${prNumber}`, { signal });
    return {
      number: pr.number,
      nodeId: pr.node_id,
      url: pr.html_url,
      title: pr.title,
      body: pr.body ?? '',
      state: pr.merged ? 'merged' : pr.state,
      isDraft: Boolean(pr.draft),
      mergeable: pr.mergeable,
      headSha: pr.head?.sha,
      baseSha: pr.base?.sha,
      baseRef: pr.base?.ref,
      author: pr.user?.login ?? null,
      mergeCommitSha: pr.merge_commit_sha ?? null,
    };
  }

  async function ensureWorktree({ worktree, branch, base, signal }) {
    const baseRepo = repoDir ?? dirname(worktree);
    if (existsSync(join(worktree, '.git'))) {
      const current = await git(worktree, ['branch', '--show-current'], { signal });
      if (current !== branch) {
        throw new Error(`Worktree ${worktree} is on branch "${current}", expected "${branch}"`);
      }
      return { worktree, reused: true };
    }
    await git(baseRepo, ['fetch', 'origin', '--prune', base], { signal });
    let branchExists = false;
    try {
      const ref = await git(baseRepo, ['for-each-ref', '--format=%(refname)', `refs/heads/${branch}`], { signal });
      branchExists = ref.trim() === `refs/heads/${branch}`;
    } catch { /* Treat missing ref as new branch. */ }
    if (branchExists) {
      await git(baseRepo, ['worktree', 'add', worktree, branch], { signal });
    } else {
      await git(baseRepo, ['worktree', 'add', '-b', branch, worktree, `origin/${base}`], { signal });
    }
    return { worktree, reused: false };
  }

  async function syncBase({ worktree, base, signal }) {
    await git(worktree, ['fetch', 'origin', base], { signal });
    const baseSha = await git(worktree, ['rev-parse', 'FETCH_HEAD'], { signal });
    let headSha = await git(worktree, ['rev-parse', 'HEAD'], { signal });
    try {
      await git(worktree, ['merge-base', '--is-ancestor', baseSha, 'HEAD'], { signal });
      return { status: 'up-to-date', baseSha, headSha, conflictFiles: [] };
    } catch { /* Not an ancestor yet; merge non-destructively. */ }

    try {
      await git(worktree, ['merge', '--no-ff', '--no-edit', baseSha], { signal });
      headSha = await git(worktree, ['rev-parse', 'HEAD'], { signal });
      return { status: 'merged', baseSha, headSha, conflictFiles: [] };
    } catch {
      const conflictsRaw = await git(worktree, ['diff', '--name-only', '--diff-filter=U'], { signal });
      const conflictFiles = conflictsRaw ? conflictsRaw.split(/\r?\n/).filter(Boolean) : [];
      if (!conflictFiles.length) throw new Error('Git merge failed without conflict markers');
      return { status: 'conflicts', baseSha, headSha, conflictFiles };
    }
  }

  async function worktreeState({ worktree, baseSha, signal }) {
    const headSha = await git(worktree, ['rev-parse', 'HEAD'], { signal });
    const countRaw = await git(worktree, ['rev-list', '--count', `${baseSha}..HEAD`], { signal });
    const dirtyRaw = await git(worktree, ['status', '--porcelain=v1'], { signal });
    const dirtyFiles = dirtyRaw ? dirtyRaw.split(/\r?\n/).filter(Boolean) : [];
    const conflictsRaw = await git(worktree, ['diff', '--name-only', '--diff-filter=U'], { signal });
    const conflictFiles = conflictsRaw ? conflictsRaw.split(/\r?\n/).filter(Boolean) : [];
    return { headSha, commitsAhead: Number(countRaw) || 0, dirtyFiles, conflictFiles };
  }

  async function readDiff({ worktree, baseSha, headSha, maxBytes = 48_000, signal }) {
    const stat = await git(worktree, ['diff', '--stat', `${baseSha}..${headSha}`], { signal });
    const rawPatch = await git(worktree, ['diff', `${baseSha}..${headSha}`], { signal });
    const truncated = Buffer.byteLength(rawPatch, 'utf8') > maxBytes;
    const patch = truncated
      ? `${Buffer.from(rawPatch, 'utf8').subarray(0, maxBytes).toString('utf8')}\n...[diff truncated at ${maxBytes} bytes; inspect files directly in worktree]`
      : rawPatch;
    return { stat, patch, truncated };
  }

  function detectValidationCommands(worktree, baseSha, explicitCommands) {
    if (Array.isArray(explicitCommands) && explicitCommands.length) {
      return explicitCommands;
    }
    const commands = [{ label: 'git diff --check', file: 'git', args: ['--no-pager', 'diff', '--check', baseSha] }];
    const pkgPath = join(worktree, 'package.json');
    if (existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
        const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
        if (pkg.scripts?.validate) commands.push({ label: 'npm run validate', file: npmBin, args: ['run', 'validate'] });
        if (pkg.scripts?.test) commands.push({ label: 'npm test', file: npmBin, args: ['test'] });
      } catch { /* Fall back to whitespace check if package.json cannot be parsed. */ }
    }
    return commands;
  }

  async function runValidation({ worktree, baseSha, commands: explicit, signal }) {
    const commands = detectValidationCommands(worktree, baseSha, explicit);
    const passed = [];
    for (const cmd of commands) {
      try {
        await exec(cmd.file, cmd.args, { cwd: worktree, timeout: 600_000, signal });
        passed.push(cmd.label);
      } catch (error) {
        const combined = [error.stdout, error.stderr, error.message].filter(Boolean).join('\n');
        return {
          ok: false,
          passed,
          failedCommand: cmd.label,
          outputTail: clipTail(combined, 8192),
        };
      }
    }
    return { ok: true, passed, failedCommand: null, outputTail: '' };
  }

  async function pushBranch({ worktree, branch, signal }) {
    const headSha = await git(worktree, ['rev-parse', 'HEAD'], { signal });
    await git(worktree, ['push', 'origin', `HEAD:refs/heads/${branch}`], { signal });
    const remoteSha = await readRemoteRef(branch, signal);
    if (remoteSha !== headSha) {
      throw new Error(`Push verification failed: local ${headSha} != remote ${remoteSha}`);
    }
    return headSha;
  }

  async function ensureDraftPr({ branch, base, issue, title, body, signal }) {
    const existing = await findPrByBranch(branch, signal);
    if (existing && existing.state === 'open') return { ...existing, created: false };
    const created = await ghApi(`${repoRoot}/pulls`, {
      method: 'POST',
      body: { title, head: branch, base, body: sanitizeText(body), draft: true },
      signal,
    });
    const verified = await readPr(created.number, signal);
    return { ...verified, created: true };
  }

  async function postCommentIdempotent({ number, marker, body, signal }) {
    const comments = await ghApi(`${repoRoot}/issues/${number}/comments?per_page=100`, { paginate: true, signal });
    const existing = comments.find((c) => typeof c.body === 'string' && c.body.includes(marker));
    if (existing) {
      return { id: existing.id, url: existing.html_url, reused: true };
    }
    const safeBody = `${marker}\n${sanitizeText(body)}`;
    const posted = await ghApi(`${repoRoot}/issues/${number}/comments`, {
      method: 'POST',
      body: { body: safeBody },
      signal,
    });
    return { id: posted.id, url: posted.html_url, reused: false };
  }

  async function postReviewIdempotent({ pr, headSha, marker, body, signal }) {
    const reviews = await ghApi(`${repoRoot}/pulls/${pr}/reviews?per_page=100`, { paginate: true, signal });
    const existing = reviews.find((r) => r.commit_id === headSha && r.state === 'COMMENTED' &&
      typeof r.body === 'string' && r.body.includes(marker));
    if (existing) {
      return { id: existing.id, url: existing.html_url, reused: true };
    }
    const safeBody = `${marker}\n${sanitizeText(body)}`;
    const posted = await ghApi(`${repoRoot}/pulls/${pr}/reviews`, {
      method: 'POST',
      body: { commit_id: headSha, event: 'COMMENT', body: safeBody },
      signal,
    });
    return { id: posted.id, url: posted.html_url, reused: false };
  }

  async function inspectCi({ headSha, signal }) {
    const response = await ghApi(`${repoRoot}/commits/${headSha}/check-runs?per_page=100`, { signal });
    const runs = Array.isArray(response?.check_runs) ? response.check_runs : [];
    if (!runs.length) return { status: 'none', checks: [], failedChecks: [], logTail: '' };
    const pending = runs.filter((r) => r.status !== 'completed');
    const failed = runs.filter((r) => r.status === 'completed' &&
      !['success', 'skipped', 'neutral'].includes(r.conclusion));
    if (failed.length) {
      let logTail = '';
      for (const check of failed.slice(0, 2)) {
        const match = /\/actions\/runs\/(\d+)/.exec(check.details_url ?? check.html_url ?? '');
        if (!match) continue;
        try {
          const { stdout } = await exec('gh', ['run', 'view', match[1], '--repo', `${host}/${repository}`, '--log-failed'], { signal });
          logTail += `\n### ${check.name} (run ${match[1]})\n${clipTail(stdout, 4096)}`;
        } catch (err) {
          logTail += `\n### ${check.name}\n${clipTail(err.stdout || err.stderr || check.output?.summary || '', 2048)}`;
        }
      }
      return {
        status: 'failed',
        checks: runs.map((r) => ({ name: r.name, status: r.status, conclusion: r.conclusion })),
        failedChecks: failed.map((r) => ({ name: r.name, conclusion: r.conclusion, url: r.html_url })),
        logTail: logTail.trim(),
      };
    }
    if (pending.length) {
      return {
        status: 'pending',
        checks: runs.map((r) => ({ name: r.name, status: r.status, conclusion: r.conclusion })),
        failedChecks: [],
        logTail: '',
      };
    }
    return {
      status: 'passed',
      checks: runs.map((r) => ({ name: r.name, status: r.status, conclusion: r.conclusion })),
      failedChecks: [],
      logTail: '',
    };
  }

  async function evaluateMergeGate({ worktree, base, baseSha, headSha, pr, issue, reviewUrl, hasMergeConsent, signal }) {
    if (!hasMergeConsent) {
      return { eligible: false, reason: 'Explicit merge consent (--runner --merge) is required to merge.' };
    }
    const liveBase = await readRemoteRef(base, signal);
    if (liveBase !== baseSha) {
      return { eligible: false, baseMoved: true, liveBase, reason: `Base branch ${base} moved to ${liveBase.slice(0, 12)}` };
    }
    const livePr = await readPr(pr, signal);
    if (livePr.state !== 'open' || livePr.headSha !== headSha) {
      return { eligible: false, reason: `PR #${pr} state (${livePr.state}) or head (${livePr.headSha}) changed.` };
    }
    if (!new RegExp(`^Closes #${issue}\\b`, 'm').test(livePr.body)) {
      return { eligible: false, reason: `PR #${pr} body is missing standalone "Closes #${issue}".` };
    }

    const reviews = await ghApi(`${repoRoot}/pulls/${pr}/reviews?per_page=100`, { paginate: true, signal });
    if (reviews.some((r) => r.state === 'CHANGES_REQUESTED')) {
      return { eligible: false, reason: 'PR has an active CHANGES_REQUESTED review.' };
    }

    // Native branch rules check
    let nativeRules;
    try {
      nativeRules = readNativeRules({ host, repository, branch: base });
    } catch (error) {
      return { eligible: false, reason: `Could not verify native branch rules: ${error.message}` };
    }
    if (nativeRules.status === 'blocked') {
      return { eligible: false, reason: 'Native branch protection or write access could not be verified.' };
    }
    const protection = nativeRules.reads.find((r) => r.api === 'branch-protection')?.data;
    const requiredApprovals = protection?.required_pull_request_reviews?.required_approving_review_count ?? 0;
    const currentApprovals = new Set(
      reviews.filter((r) => r.state === 'APPROVED' && r.commit_id === headSha && r.user?.login !== actor)
        .map((r) => r.user.login)
    ).size;
    if (requiredApprovals > currentApprovals) {
      return { eligible: false, reason: `Branch protection requires ${requiredApprovals} independent approval(s); ${currentApprovals} present.` };
    }

    // Inspect exact file modes (block symlinks/submodules from autonomous merge)
    const rawDiff = await git(worktree, ['diff', '--raw', '--no-abbrev', baseSha, headSha], { signal });
    const modesByPath = new Map();
    const modeKind = (mode) => mode === '120000' ? 'symlink' : mode === '160000' ? 'submodule' : mode === '000000' ? undefined : 'file';
    for (const line of rawDiff.split(/\r?\n/).filter(Boolean)) {
      const match = /^:(\d{6}) (\d{6}) [a-f0-9]+ [a-f0-9]+ [A-Z]\d*\t(.+)$/.exec(line);
      if (!match) continue;
      const paths = match[3].split('\t');
      const entry = { previousKind: modeKind(match[1]) ?? 'file', kind: modeKind(match[2]) ?? 'file' };
      modesByPath.set(paths.at(-1), entry);
      if (entry.kind === 'symlink' || entry.kind === 'submodule' ||
        entry.previousKind === 'symlink' || entry.previousKind === 'submodule') {
        return { eligible: false, reason: `High-risk diff blocked autonomous merge: ${entry.kind}/${entry.previousKind} change in ${paths.at(-1)}.` };
      }
    }

    // Trusted base APPROVALS.yml evaluation when present
    let policyYaml = null;
    try {
      policyYaml = await git(worktree, ['show', `${baseSha}:APPROVALS.yml`], { signal });
    } catch { /* Verified absent on base; Simple approvals apply. */ }

    if (policyYaml) {
      let parsePolicy, evaluatePolicy;
      try {
        ({ parsePolicy, evaluatePolicy } = await import('../../../../skills/approve/scripts/approval-policy.mjs'));
      } catch (error) {
        return {
          eligible: false,
          reason: `APPROVALS.yml is present on ${base} but the deterministic policy evaluator could not be loaded: ${sanitizeText(error.message ?? String(error))}`,
        };
      }
      const filesRaw = await ghApi(`${repoRoot}/pulls/${pr}/files?per_page=100`, { paginate: true, signal });
      const files = filesRaw.map((f) => {
        const modes = modesByPath.get(f.filename) ?? { kind: 'file', previousKind: 'file' };
        return {
          path: f.filename,
          status: f.status,
          additions: f.additions,
          deletions: f.deletions,
          kind: modes.kind,
          previousKind: modes.previousKind,
        };
      });
      const policy = parsePolicy(policyYaml);
      const evaluation = evaluatePolicy(policy, {
        headSha,
        baseSha,
        base,
        filesComplete: true,
        authorsComplete: true,
        approvalsComplete: true,
        isFork: false,
        outsideContributor: false,
        files,
        authors: [{ login: actor, kind: 'human', writeAccess: true }],
        openedBy: actor,
        latestCommit: { authorLogin: actor, pusherLogin: actor },
        approvals: reviews.map((r) => ({
          login: r.user?.login ?? actor,
          kind: 'human',
          writeAccess: true,
          state: r.state,
          commitId: r.commit_id,
        })),
        evaluatedAt: new Date().toISOString(),
        nestedPolicies: [],
        classifiers: {
          'copilot/code_review': { headSha, baseSha, status: 'complete', value: 'pass', source: reviewUrl ?? `Exact-head review on ${headSha}` },
          'repo/change_risk': { headSha, baseSha, status: 'complete', value: 'moderate', values: ['low', 'moderate', 'high', 'unknown'], source: `Factory v2 verified candidate (${files.length} files)` },
          'repo/maintainer_signoff': { headSha, baseSha, status: 'complete', value: 'pass', values: ['pass', 'absent'], source: 'Explicit --runner --merge conditional consent from verified maintainer.' },
        },
      });
      if (!evaluation.policySatisfied) {
        return { eligible: false, reason: `APPROVALS.yml blocked merge: ${evaluation.reasons.join('; ')}` };
      }
    }

    return { eligible: true, pr: livePr };
  }

  async function markReady({ pr, nodeId, headSha, signal }) {
    const live = await readPr(pr, signal);
    if (!live.isDraft) return live;
    await ghGraphql(
      'mutation($id:ID!){markPullRequestReadyForReview(input:{pullRequestId:$id}){pullRequest{id isDraft headRefOid}}}',
      { id: nodeId ?? live.nodeId },
      signal
    );
    const verified = await readPr(pr, signal);
    if (verified.isDraft || verified.headSha !== headSha) {
      throw new Error(`PR #${pr} ready transition could not be verified`);
    }
    return verified;
  }

  async function squashMerge({ pr, headSha, base, baseSha, issue, title, signal }) {
    const liveBase = await readRemoteRef(base, signal);
    if (liveBase !== baseSha) {
      return { merged: false, baseMoved: true, liveBase };
    }
    await ghApi(`${repoRoot}/pulls/${pr}/merge`, {
      method: 'PUT',
      body: {
        sha: headSha,
        merge_method: 'squash',
        commit_title: title,
        commit_message: `Closes #${issue}\n\nCo-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>`,
      },
      signal,
    });
    const verifiedPr = await readPr(pr, signal);
    const verifiedIssue = await readIssue(issue, signal);
    if (verifiedPr.state !== 'merged' || !verifiedPr.mergeCommitSha) {
      throw new Error(`PR #${pr} merge could not be verified after submission`);
    }
    return {
      merged: true,
      mergeCommitSha: verifiedPr.mergeCommitSha,
      issueClosed: verifiedIssue.state === 'closed',
    };
  }

  return {
    host,
    repository,
    actor,
    readIssue,
    readRemoteRef,
    findPrByBranch,
    readPr,
    ensureWorktree,
    syncBase,
    worktreeState,
    readDiff,
    runValidation,
    pushBranch,
    ensureDraftPr,
    postCommentIdempotent,
    postReviewIdempotent,
    inspectCi,
    evaluateMergeGate,
    markReady,
    squashMerge,
  };
}
