import { boundedReportRead } from '../reporting-budget.mjs';
import { reviewUnitLabel } from './evidence.mjs';

const integer = (value) => Number.isSafeInteger(value) && value >= 0;
const id = (value) => typeof value === 'string' && value.length > 0;
const metadata = (value) => typeof value === 'string' && /^[a-zA-Z0-9._:/-]{1,100}$/.test(value) ? value : undefined;
const settled = (agent) => ['completed', 'failed', 'cancelled'].includes(agent.status) &&
  integer(agent.completedAt) && agent.completedAt >= agent.startedAt;

export function formatUsageCredits(value) {
  const scale = 1_000_000_000n;
  const fraction = String(value % scale).padStart(9, '0').replace(/0+$/, '');
  return `${value / scale}${fraction ? `.${fraction}` : ''}`;
}

function retainedPhase(label) {
  if (/^v2:plan:(?:r\d+|consolidate):try-\d+$/.test(label)) return 'Plan';
  const planLens = /^v2:plan-review:r\d+:(@consolidated|[\w-]{1,40}):.*try-\d+$/.exec(label);
  if (planLens) return `Review (plan: ${reviewUnitLabel(planLens[1])})`;
  const lens = /^v2:review:(?:iter-\d+|panel-\d+:[a-f0-9]{40}):(@consolidated|[\w-]{1,40}):.*try-\d+$/.exec(label);
  if (lens) return `Review (${reviewUnitLabel(lens[1])})`;
  if (/^v2:build:(?:iter|batch)-\d+:[\w-]+$/.test(label)) return 'Build';
  if (/^v2:address:(?:iter|batch)-\d+:[\w-]+$/.test(label)) return 'Address';
  if (/^v2:p2:[\w:-]+:(?:reconcile|track)$/.test(label)) return 'Review (follow-up)';
  const auxiliary = /^v2:(prerequisite|feedback|tradeoff|focused-repair:controller-inputs|correction-inspection):[^:]+:try-\d+$/.exec(label);
  if (auxiliary) return `Review (${{
    prerequisite: 'prerequisite', feedback: 'feedback', tradeoff: 'tradeoff',
    'focused-repair:controller-inputs': 'focused behavior', 'correction-inspection': 'classification',
  }[auxiliary[1]]})`;
}

export function summarizeUsage(attempts) {
  const measured = attempts.filter(({ nanoAiu, ambiguous }) => nanoAiu !== undefined && !ambiguous);
  return {
    count: attempts.length,
    measured: measured.length,
    ...(measured.length > 0 && { nanoAiu: measured.reduce((sum, attempt) => sum + attempt.nanoAiu, 0n) }),
    partial: measured.length < attempts.length,
    soFar: measured.some(({ final }) => !final),
  };
}

// Keep native identity and cumulative observations separate from the rows that display them.
export function createV2Usage({ ctx, now }) {
  const startedAt = now();
  const attempts = [];
  const owners = new Map();
  const dispatches = new Map(), byAgent = new Map(), byCall = new Map(), conflicts = new Set();
  let generation, total, totalAt, pending, reading;

  function start(phase, label, modelOpts, group) {
    const attempt = { phase, label, startedAt: now(), modelOpts };
    attempts.push(attempt);
    if (!dispatches.has(label)) dispatches.set(label, []);
    dispatches.get(label).push(attempt);
    group?.push(attempt);
    return attempt;
  }

  function ingest(detail, totalOnly = false) {
    if (!id(ctx.runId) || detail?.runId !== ctx.runId ||
        detail.workflowName !== undefined && detail.workflowName !== 'workloom-factory-v2' ||
        generation !== undefined && integer(detail.attempt) && detail.attempt !== generation) return;
    if (integer(detail.attempt)) generation ??= detail.attempt;
    if (integer(detail.consumed?.nanoAiu)) {
      const current = BigInt(detail.consumed.nanoAiu);
      if (total === undefined || current >= total) {
        total = current;
        totalAt = now();
      }
    }
    if (totalOnly || !Array.isArray(detail.agents)) return;
    const agents = new Map();
    for (const agent of detail.agents) {
      if (agent?.runId !== ctx.runId || !id(agent.agentId) || !id(agent.toolCallId) ||
          !id(agent.label) || !integer(agent.startedAt)) continue;
      const key = JSON.stringify([agent.agentId, agent.toolCallId]);
      const existing = agents.get(key);
      if (existing && (existing.label !== agent.label || existing.startedAt !== agent.startedAt ||
          existing.attempt !== agent.attempt || existing.consumedNanoAiu !== agent.consumedNanoAiu ||
          existing.completedAt !== agent.completedAt || existing.status !== agent.status)) conflicts.add(key);
      for (const [index, identity] of [[byAgent, agent.agentId], [byCall, agent.toolCallId]]) {
        const previous = index.get(identity);
        if (previous && previous !== key) {
          conflicts.add(previous);
          conflicts.add(key);
          const owner = owners.get(previous);
          if (owner) owner.ambiguous = true;
        }
        index.set(identity, key);
      }
      agents.set(key, agent);
    }
    for (const [key, agent] of agents) {
      const prior = owners.get(key);
      const matching = prior?.retained ? [] : (dispatches.get(agent.label) ?? []).filter((attempt) =>
        agent.startedAt >= attempt.startedAt && (attempt.endedAt === undefined || agent.startedAt <= attempt.endedAt) &&
        (!integer(agent.attempt) || generation === undefined || agent.attempt === generation));
      if (prior && (prior.nativeStart !== agent.startedAt || prior.label !== agent.label ||
          integer(prior.nativeGeneration) && integer(agent.attempt) && prior.nativeGeneration !== agent.attempt)) conflicts.add(key);
      if (matching.length > 1 || prior && !prior.retained && matching.some((attempt) => attempt !== prior)) {
        matching.forEach((attempt) => { attempt.ambiguous = true; });
        conflicts.add(key);
      }
      let owner = prior ?? matching[0];
      if (!owner && settled(agent) && (agent.startedAt <= startedAt ||
          integer(agent.attempt) && generation !== undefined && agent.attempt < generation)) {
        const phase = retainedPhase(agent.label);
        if (phase) {
          owner = { phase, label: agent.label, startedAt: agent.startedAt, endedAt: agent.completedAt, retained: true,
            result: agent.status, modelOpts: { model: metadata(agent.model?.resolved),
              reasoningEffort: metadata(agent.reasoningEffort?.resolved) } };
          attempts.push(owner);
        }
      }
      if (!owner) continue;
      if (conflicts.has(key)) owner.ambiguous = true;
      if (owner.key && owner.key !== key) owner.ambiguous = true;
      owners.set(key, owner);
      owner.key ??= key;
      owner.nativeStart = agent.startedAt;
      if (integer(agent.attempt)) owner.nativeGeneration ??= agent.attempt;
      if (!integer(agent.consumedNanoAiu) || owner.ambiguous) continue;
      const value = BigInt(agent.consumedNanoAiu);
      if (owner.nanoAiu !== undefined && value < owner.nanoAiu || owner.final && !settled(agent)) continue;
      owner.nanoAiu = value;
      owner.final = settled(agent);
    }
  }

  function observe(detail) {
    try { ingest(detail); } catch { /* Reporting cannot affect source or delivery decisions. */ }
  }

  async function refresh() {
    try {
      if (reading) return await reading;
      if (pending || ctx.signal?.aborted || typeof ctx.session?.workflow?.getRunDetail !== 'function') return;
      reading = boundedReportRead(async (signal) => {
        pending = true;
        try {
          const detail = await ctx.session.workflow.getRunDetail(ctx.runId);
          if (!signal.aborted) observe(detail);
        } finally { pending = false; }
      });
      try { await reading; } finally { reading = undefined; }
    } catch { /* Missing usage is observational, not a workflow failure. */ }
  }

  async function refreshTotal() {
    try {
      if (ctx.signal?.aborted || typeof ctx.session?.workflow?.getRun !== 'function') return;
      await boundedReportRead(async (signal) => {
        const run = await ctx.session.workflow.getRun(ctx.runId);
        if (!signal.aborted) ingest(run, true);
      });
    } catch { /* Older hosts or disconnected sessions may lack an inclusive total. */ }
  }

  function settle(attempt, result) {
    attempt.endedAt = now();
    attempt.result = result;
  }

  return { attempts, start, settle, refresh, refreshTotal, observe,
    get total() { return total; }, get totalAt() { return totalAt; } };
}
