import assert from 'node:assert/strict';
import { digest, journalRecordFits } from '../journal.mjs';
import { consolidatedPlanReviewerSchema, plannerPrompt, plannerSchema, planReviewPrompt, planReviewerSchema } from './prompts.mjs';
import { exactLensCoverage, findingLensLabel, mergeLensLabels, reviewUnitLabel, reviewUnits, validFindingLenses } from './evidence.mjs';
import { sanitizeText } from './sanitize.mjs';

const bytes = (value) => Buffer.byteLength(JSON.stringify(value));
const equal = (a, b) => digest(a) === digest(b);
const exactHash = /^[a-f0-9]{64}$/;
const exactTree = /^[a-f0-9]{40}$/;
const contextLimit = 8;
const promptLimit = 128_000;
const panelSemanticsVersion = 2;
const recoverableHolds = new Set(['external', 'incomplete', 'invalid', 'planner', 'prerequisite', 'unchanged', 'overflow']);

export const canContinuePlanHold = (kind, round, maximum) => recoverableHolds.has(kind) && round < maximum;

export class PlanHold extends Error {
  constructor(kind, next, progress, finding, round) {
    super(next);
    this.details = { kind, ...(progress ?? {}), ...(round && { round }), ...(finding && { finding: finding.id, lens: findingLensLabel(finding) }) };
  }
}

export const planProgressText = ({ round, mode, new: added, open, closed }) =>
  `Plan round ${round} (${mode}): new ${added.join(', ') || 'none'}; open ${open.join(', ') || 'none'}; closed ${closed.join(', ') || 'none'}.`;

const planText = (value, limit = 2_000) => {
  assert(typeof value === 'string' && value.trim() && bytes(value) <= limit, 'Missing or oversized Plan evidence.');
  return sanitizeText(value).trim();
};

function sectionsOf(plan, manifest) {
  assert(Array.isArray(manifest) && bytes(manifest) <= 16_000, 'Plan section mappings exceed the evidence bound.');
  const headings = [...plan.matchAll(/^## \[([\w-]{1,60})\] [^\n]+$/gm)];
  const seen = new Set();
  if (!headings.length || [...plan.matchAll(/^##\s+\S/gm)].length !== headings.length ||
      headings.some(([, id]) => seen.has(id) || !seen.add(id)) ||
      manifest.length !== headings.length || !manifest.every(({ id, invariants, inputs }, index) =>
        id === headings[index][1] && Array.isArray(invariants) && invariants.length &&
        invariants.every((entry) => typeof entry === 'string' && entry.trim()) &&
        Array.isArray(inputs) && inputs.length && inputs.every((entry) => typeof entry === 'string' && entry.trim()))) {
    return [{ id: '*', text: plan, invariants: [], inputs: [] }];
  }
  return headings.map((heading, index) => {
    const { id, invariants, inputs } = manifest[index];
    return { id, invariants, inputs, text: plan.slice(index ? heading.index : 0, headings[index + 1]?.index ?? plan.length) };
  });
}

function prerequisitesFor(draft, discovery, sections) {
  const { paths, prerequisites } = draft;
  assert(Array.isArray(paths) && paths.length && bytes(paths) <= 8_000 && paths.every((path) => typeof path === 'string' &&
    !/[\0\\]/.test(path) && path.split('/').every((part) => part && part !== '.' && part !== '..')) &&
    new Set(paths).size === paths.length, 'Proposed edit paths must be bounded and repository-relative.');
  assert(Array.isArray(prerequisites) && bytes(prerequisites) <= 16_000, 'Prerequisite evidence exceeds the bound.');
  const inputs = new Set([...paths, ...sections.flatMap((section) => section.inputs)]);
  const applicable = discovery.blobs.filter(({ path, kind, appliesToEndpoint }) => {
    if (!appliesToEndpoint) return false;
    const parent = path.substring(0, path.lastIndexOf('/') + 1);
    return !parent || kind === 'template' || /^\.(?:github|devcontainer)\//.test(path) ||
      [...inputs].some((input) => input.startsWith(parent));
  });
  const decisions = new Map(prerequisites.map((entry) => [entry.path, entry]));
  assert(decisions.size === prerequisites.length && prerequisites.every(({ path }) =>
    discovery.blobs.some((blob) => blob.path === path && blob.appliesToEndpoint)),
  'Account for prerequisites with exact-base paths, not assumed policy.');
  for (const { path, kind } of applicable) {
    const entry = decisions.get(path);
    if (!entry || kind === 'policy' && /(?:^|\/)AGENTS\.md$/i.test(path) && entry.disposition !== 'required') {
      throw new PlanHold('prerequisite', `Account for the verified applicable prerequisite ${JSON.stringify(sanitizeText(path))} before independent critique.`);
    }
  }
  return { paths, prerequisites: prerequisites.map(({ path, disposition, evidence }) => {
    assert(['required', 'not-applicable'].includes(disposition));
    return { path, disposition, evidence: planText(evidence) };
  }) };
}

async function responsesFor(raw, open, previous, binding, sections, readContext) {
  assert(Array.isArray(raw) && raw.length === open.length && bytes(raw) <= 20_000,
    'Propose one bounded correction, verified fact, or impediment per open finding.');
  const responses = new Map(raw.map((response) => [response.id, response]));
  const result = [];
  for (const { id, section: priorSection, kind: findingKind } of open) {
    const response = responses.get(id);
    const evidence = planText(response?.evidence);
    const { kind, section, source } = response;
    if (kind === 'revision') {
      const current = sections.find((part) => part.id === section);
      assert((priorSection === '*' || section === priorSection || !sections.some(({ id: key }) => key === priorSection)) &&
        current?.text.includes(evidence) && !previous?.plan.includes(evidence),
      'A proposed revision must cite an exact changed passage addressing the finding.');
      result.push({ id, kind, section, evidence });
    } else if (kind === 'fact') {
      const { start, end } = response;
      const { baseSha: revision } = binding;
      const pinned = await readContext({ revision, path: source, start, end });
      assert(pinned?.revision === revision && pinned.path === source && pinned.start === start && pinned.end === end &&
        exactHash.test(pinned.blobHash) && typeof pinned.text === 'string' && sanitizeText(pinned.text).includes(evidence),
      'A fact response needs a verifiable excerpt of the exact-base source.');
      result.push({ id, kind, source, start, end, blobHash: pinned.blobHash, evidence });
    } else if (kind === 'external') {
      assert(findingKind === 'external', 'External evidence must address a named external prerequisite.');
      result.push({ id, kind, source: planText(source), evidence });
    } else {
      assert(kind === 'impediment', 'Open Plan finding has no valid proposed disposition.');
      result.push({ id, kind, evidence });
    }
  }
  return result;
}

function reviewScope(current, prior, open, forced) {
  const full = (reason) => ({ mode: 'full', reason, sections: current.sections.map(({ id }) => id) });
  if (forced) return full(forced);
  if (!prior) return full('first independent panel');
  if (prior.snapshot.binding !== current.binding) return full('exact base or other bound review inputs changed');
  if (!prior.assessment.complete || prior.assessment.broader) return full('prior coverage is incomplete or unbounded');
  if (!prior.assessment.boundaryVerified) return full('prior lenses did not verify the complete dependency map');
  if (!equal(current.paths, prior.snapshot.paths) || !equal(current.prerequisites, prior.snapshot.prerequisites)) {
    return full('proposed paths or prerequisite decisions changed');
  }
  const old = prior.snapshot.sections;
  const next = current.sections;
  if (old[0].id === '*' || next[0].id === '*' || !equal(old.map(({ id }) => id), next.map(({ id }) => id))) {
    return full('section mapping is incomplete or scope structure changed');
  }
  const changed = next.filter((section, index) => !equal(section, old[index]));
  if (changed.some(({ id }) => id === 'scope' || id === 'approach') ||
      !next.some(({ id }) => id === 'scope') || !next.some(({ id }) => id === 'approach')) {
    return full('scope or approach changed or cannot be bounded');
  }
  if (changed.some(({ id, inputs, invariants }) => {
    const before = old.find((section) => section.id === id);
    return !equal(inputs, before.inputs) || !equal(invariants, before.invariants);
  })) return full('requirement or source dependency mappings changed');
  if (open.some(({ section }) => section === '*' || !next.some(({ id }) => id === section))) {
    return full('an outstanding finding has unbounded impact');
  }
  if (current.responses.some(({ id, kind, source }) => kind === 'external' || kind === 'fact' &&
    !next.find(({ id: key }) => key === open.find((finding) => finding.id === id)?.section)?.inputs.includes(source))) {
    return full('a proposed disposition depends on a previously unmapped source');
  }
  const affected = new Set([...changed.map(({ id }) => id), ...open.map(({ section }) => section)]);
  const impacts = new Set();
  for (let size = -1; size !== affected.size;) {
    size = affected.size;
    for (const { id, invariants, inputs } of next) {
      if (affected.has(id)) for (const value of [...invariants, ...inputs.map((input) => `source:${input}`)]) impacts.add(value);
    }
    for (const { id, invariants, inputs } of next) {
      if ([...invariants, ...inputs.map((input) => `source:${input}`)].some((value) => impacts.has(value))) affected.add(id);
    }
  }
  if (!affected.size || affected.size === next.length) return full('no bounded, independently reviewable delta');
  const edits = new Map(next.flatMap(({ id, text }, index) => {
    const before = old[index].text;
    if (before === text) return [];
    const oldLines = before.match(/[^\n]*\n|[^\n]+$/g) ?? [];
    const newLines = text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
    let start = 0;
    let end = 0;
    while (start < oldLines.length && oldLines[start] === newLines[start]) start++;
    while (end < Math.min(oldLines.length, newLines.length) - start &&
      oldLines.at(-1 - end) === newLines.at(-1 - end)) end++;
    return [[id, { oldLines, start, end, remove: oldLines.slice(start, oldLines.length - end),
      add: newLines.slice(start, newLines.length - end) }]];
  }));
  const reconstructed = old.map(({ id, text }) => {
    const edit = edits.get(id);
    if (!edit) return text;
    const { oldLines, start, end, add } = edit;
    return [...oldLines.slice(0, start), ...add, ...oldLines.slice(oldLines.length - end)].join('');
  }).join('');
  assert(reconstructed === current.plan, 'Verified plan delta did not reconstruct the exact draft.');
  const impactSections = next.filter(({ id }) => affected.has(id));
  const patch = impactSections.map(({ id, text }) => {
    const edit = edits.get(id);
    return edit ? [`@@ ${id} line ${edit.start + 1} (-${edit.remove.length}, +${edit.add.length}) @@`,
      ...edit.remove.map((line) => `-${line.replace(/\n$/, '')}`), ...edit.add.map((line) => `+${line.replace(/\n$/, '')}`)].join('\n')
      : `@@ ${id} (unchanged but affected) @@\n${text}`;
  }).join('\n');
  return { mode: 'delta', reason: 'verified edits and affected requirements', previous: prior.snapshot.revision,
    sections: impactSections.map(({ id }) => id), invariants: [...new Set(impactSections.flatMap(({ invariants }) => invariants))], patch };
}

function lensResult(raw, lens, revision, review, open, contextHash, dimensions) {
  assert(raw?.revision === revision && bytes(raw) <= 24_000 && ['clean', 'changes_requested', 'conflict', 'blocked'].includes(raw.verdict) &&
    Array.isArray(raw.coverage) && Array.isArray(raw.findings) && Array.isArray(raw.dispositions) &&
    typeof raw.broaderImpact === 'string' && typeof raw.advisoryNotes === 'string', 'Missing, stale, or unbounded Plan lens response.');
  const normalizeFinding = (item) => {
    assert(['P0', 'P1'].includes(item?.severity) && ['revision', 'fact', 'decision', 'external'].includes(item.kind) &&
      (item.section === '*' || review.sections.includes(item.section)) &&
      (!dimensions || validFindingLenses(item.lenses, dimensions)), 'Plan finding is missing its severity, category, section or lens attribution.');
    const fields = ['requirement', 'source', 'impact', 'evidence', 'cause', 'action',
      ...(item.kind === 'decision' ? ['opposingRequirement', 'opposingSource'] : []),
      ...(item.kind === 'external' ? ['owner'] : [])];
    const evidence = Object.fromEntries(fields.map((field) => [field, planText(item[field])]));
    const identity = digest([lens, item.section, item.kind, fields.filter((field) => field !== 'cause')
      .map((field) => item[field].trim())]);
    return { id: identity.slice(0, 16), identity, group: digest(evidence.cause.toLowerCase()).slice(0, 12),
      lens, origin: revision, kind: item.kind, section: item.section, severity: item.severity, ...evidence,
      ...(dimensions && { lenses: [...item.lenses].sort() }) };
  };
  let malformedFindings = false;
  const findings = raw.findings.flatMap((item) => {
    if (!dimensions) return [normalizeFinding(item)];
    try { return [normalizeFinding(item)]; }
    catch (error) {
      if (error?.code !== 'ERR_ASSERTION') throw error;
      malformedFindings = true;
      return [];
    }
  });
  const unique = [...mergeFindings(new Map(), findings).values()];
  const expected = unique.some(({ kind }) => kind === 'decision') ? 'conflict'
    : unique.some(({ kind }) => kind === 'external') ? 'blocked' : unique.length ? 'changes_requested' : 'clean';
  const owned = new Set(open.filter((finding) => finding.lens === lens).map(({ id }) => id));
  const dispositions = [];
  const lensCoverage = dimensions && exactLensCoverage(raw.lensCoverage, dimensions) ? dimensions : null;
  const sectionsCovered = dimensions ? exactLensCoverage(raw.coverage, review.sections)
    : equal([...new Set(raw.coverage)].sort(), [...review.sections].sort());
  let valid = !malformedFindings && expected === raw.verdict && sectionsCovered && (!dimensions || Boolean(lensCoverage));
  for (const disposition of raw.dispositions) {
    if (!owned.delete(disposition?.id) || !['verified-resolved', 'open'].includes(disposition.status) ||
        typeof disposition.evidence !== 'string' || !disposition.evidence.trim() || bytes(disposition.evidence) > 2_000) {
      valid = false;
      continue;
    }
    dispositions.push({ id: disposition.id, status: disposition.status, evidence: planText(disposition.evidence) });
  }
  return { lens, revision, verdict: expected, valid, findings: unique, dispositions: dimensions && !valid ? [] : dispositions,
    coverage: review.sections, boundaryVerified: raw.boundaryVerified === true,
    broader: raw.broaderImpact.trim() !== '', ...(contextHash && { contextHash }),
    ...(dimensions && { lensCoverage: valid ? lensCoverage : null }), ...(malformedFindings && { malformedFindings }) };
}

function mergeFindings(ledger, findings) {
  for (const finding of findings) {
    const prior = ledger.get(finding.id);
    assert(!prior || prior.identity === finding.identity, 'Distinct Plan finding identities collided.');
    ledger.set(finding.id, prior ? { ...prior, severity: prior.severity === 'P0' ? 'P0' : finding.severity,
      ...(finding.lenses && { lenses: mergeLensLabels(prior.lenses, finding.lenses) }) } : finding);
  }
  return ledger;
}

function assess(snapshot, open, results, complete, mode) {
  const older = new Map(open.map((finding) => [finding.id, finding]));
  const reported = results.flatMap(({ findings }) => findings);
  const ledger = mergeFindings(new Map(older), reported);
  const added = new Set(reported.filter(({ id }) => !older.has(id)).map(({ id }) => id));
  const closed = [];
  const currentIds = new Set(reported.map(({ id }) => id));
  const boundaryVerified = complete && results.every((result) => result.boundaryVerified);
  const broader = results.some((result) => result.broader) || mode === 'delta' && !boundaryVerified;
  if (complete && !(mode === 'delta' && broader)) for (const { lens, dispositions } of results) {
    for (const disposition of dispositions) {
      const finding = older.get(disposition.id);
      const response = snapshot.responses.find(({ id }) => id === disposition.id);
      if (finding?.lens === lens && finding.origin !== snapshot.revision && !currentIds.has(finding.id) &&
          disposition.status === 'verified-resolved' && response && response.kind !== 'impediment') {
        ledger.delete(finding.id);
        closed.push(disposition.id);
      }
    }
  }
  const outstanding = [...ledger.values()];
  assert(bytes(outstanding) <= 24_000, 'Open Plan finding ledger exceeds its bound.');
  return { revision: snapshot.revision, complete, mode, outstanding, added: [...added], closed,
    broader, boundaryVerified,
    unchanged: Boolean(open.length && !added.size && !closed.length && equal(outstanding, open)),
    accepted: complete && !(mode === 'delta' && broader) && !outstanding.length && results.every(({ verdict }) => verdict === 'clean') };
}

const panelDispatch = (snapshot, review, lenses, open, versioned, dimensions) => ({
  revision: snapshot.revision, runId: snapshot.runId, binding: snapshot.binding, review, lenses, openHash: digest(open),
  ...(versioned && { semanticsVersion: panelSemanticsVersion }),
  ...(dimensions && { reviewTopology: 'consolidated' }),
});

const widenedAssessment = (delta, full) => ({
  ...full, added: [...new Set([...delta.added, ...full.added])], broader: full.complete && full.broader,
});

export function createPlanReview({ ctx, scope, issue, acceptance, journal, key, lenses, maximum, planner, reviewer, reporter,
  readAgent, readContext, reviewTopology, reviewerRole }) {
  const dimensions = reviewTopology === 'consolidated' ? lenses : undefined;
  const units = reviewUnits(lenses, reviewTopology);
  const mem = new Map();
  const read = (suffix) => journal ? journal.read(`${key}:${suffix}`) : mem.get(suffix);
  const store = (suffix, value) => {
    const name = `${key}:${suffix}`;
    if (!journalRecordFits(name, value)) throw new PlanHold('overflow', 'Private Plan evidence exceeds its bound. Reduce the draft or supporting evidence; nothing was clipped.');
    if (!journal) mem.set(suffix, value);
    else if (!journal.claim(name, value) && !equal(read(suffix), value)) {
      throw new PlanHold('evidence', 'Immutable Plan receipts disagree. Reconcile the private snapshot and panel receipts before any source dispatch.');
    }
  };
  const settings = { lenses, maximum, planner: digest(planner), reviewer: digest(reviewer),
    ...(dimensions && { reviewTopology }) };
  const targetFor = (endpoint) => digest([scope.host, scope.repository, scope.issue, scope.base, endpoint, scope.actor, scope.authorityRef]);
  const bind = ({ baseSha, discovery, policy }) => {
    if (discovery?.complete !== true || discovery.revision !== baseSha || discovery.endpoint !== (scope.endpoint ?? 'draft') ||
        !exactHash.test(discovery.inventoryHash ?? '') || !exactTree.test(discovery.tree ?? '') ||
        !Array.isArray(discovery.blobs) || !policy) {
      throw new PlanHold('discovery', 'Verify the complete exact-base prerequisite inventory and listed policy, template, validation, and delivery blobs.');
    }
    return { target: targetFor(scope.endpoint ?? 'draft'), acceptance, baseSha, discovery, policy, settings };
  };
  let progress;
  let verifiedRevision;
  const stop = (kind, next, finding, round) => {
    if (round) store(`hold:${round}`, { kind, next, ...(progress && { progress }), ...(finding && { finding }) });
    throw new PlanHold(kind, next, progress, finding, round);
  };
  const checkPrompt = (prompt) => {
    if (Buffer.byteLength(prompt) > promptLimit) stop('overflow', 'Private Plan prompt would omit required evidence. Reduce the plan or context scope.');
    return prompt;
  };
  const readStage = (round, stage, snapshot, review, open, binding) => {
    const dispatch = read(`panel:${round}:${stage}`);
    const versioned = dispatch && Object.hasOwn(dispatch, 'semanticsVersion');
    assert(!versioned || dispatch.semanticsVersion === panelSemanticsVersion, 'Unsupported Plan panel receipt semantics.');
    const wanted = panelDispatch(snapshot, review, lenses, open, versioned, dimensions);
    assert(dispatch && equal(dispatch, wanted), 'Plan dispatch binding or verified delta is missing or stale.');
    const results = units.flatMap((lens) => {
      const receipt = read(`lens:${round}:${stage}:${lens}`);
      const provisional = read(`provisional:${round}:${stage}:${lens}`);
      const validate = (value) => {
        assert(value?.dispatch === digest(dispatch) && value.result.revision === snapshot.revision && value.result.lens === lens,
          'Independent Plan lens receipt does not match the reviewed draft.');
        if (value.result.contextHash) {
          const context = read(`context:${round}:${stage}:${lens}`);
          assert(context && digest(context) === value.result.contextHash && context.dispatch === value.dispatch &&
            context.ranges.every(({ revision }) => revision === binding.baseSha) &&
            (!context.fullPlan || context.fullPlan === digest(snapshot.plan)), 'Requested Plan context receipt is missing or stale.');
        }
        return value.result;
      };
      if (receipt) {
        const final = validate(receipt);
        const earlier = provisional ? validate(provisional).findings : [];
        return [{ ...final, findings: [...mergeFindings(new Map(), [...earlier, ...final.findings]).values()] }];
      }
      return provisional ? [{ ...validate(provisional), valid: false, dispositions: [] }] : [];
    });
    const allReceiptsValid = results.length === units.length && results.every(({ valid, lensCoverage }) =>
      valid && (!dimensions || exactLensCoverage(lensCoverage, dimensions)));
    // Unversioned dispatches retain their original completeness rule so stored assessments still match.
    const complete = allReceiptsValid && (versioned || review.mode !== 'full' || results.every(({ broader }) => !broader));
    return { results, assessment: assess(snapshot, open, results, complete, review.mode) };
  };
  const progressOf = (round, assessment) => ({ round, mode: assessment.mode,
    new: assessment.added, open: assessment.outstanding.map(({ id }) => id), closed: assessment.closed });

  function recover(wantedRevision) {
    let prior;
    let open = [];
    let consumed = 0;
    let preflightCorrection;
    for (let round = 1; round <= maximum; round++) {
      const intent = read(`round:${round}`);
      if (!intent) {
        assert(!read(`snapshot:${round}`) && !read(`panel:${round}:initial`) && !read(`assessment:${round}`) &&
          !Array.from({ length: maximum - round }, (_, i) => read(`round:${round + i + 1}`)).some(Boolean),
        'Plan round reservation is missing.');
        break;
      }
      consumed = round;
      const binding = read(`inputs:${intent.binding}`);
      const snapshot = read(`snapshot:${round}`);
      assert(binding && digest(binding) === intent.binding && binding.acceptance === acceptance &&
        binding.target === targetFor(binding.discovery?.endpoint) && binding.baseSha === binding.discovery?.revision &&
        equal(binding.settings.lenses, lenses) && binding.settings.maximum === maximum &&
        binding.settings.reviewTopology === (dimensions && reviewTopology),
      'Exact Plan input binding is missing or differs from the admission.');
      if (!snapshot) {
        assert(!read(`panel:${round}:initial`) && !read(`assessment:${round}`), 'Reviewed Plan snapshot is missing.');
        const hold = read(`hold:${round}`);
        const preflight = read(`preflight:${round}`);
        if (preflight && !hold) {
          preflightCorrection = preflight.correction;
          continue;
        }
        if (hold && round < maximum && read(`round:${round + 1}`)) continue;
        return { prior, open, consumed, stopped: hold ?? { kind: 'incomplete' }, lastBinding: intent.binding, lastRunId: intent.runId };
      }
      preflightCorrection = undefined;
      const { revision, ...draft } = snapshot;
      assert(snapshot.binding === intent.binding && snapshot.runId === intent.runId && snapshot.round === round &&
        revision === digest(draft) && snapshot.sections.map(({ text }) => text).join('') === snapshot.plan,
      'Exact Plan snapshot is missing, stale, or mismatched.');
      if (!read(`panel:${round}:initial`)) {
        return { prior, open, consumed, stopped: { kind: 'evidence' }, lastBinding: intent.binding };
      }
      const review = reviewScope(snapshot, prior, open);
      const stage = readStage(round, 'initial', snapshot, review, open, binding);
      let assessment = stage.assessment;
      if (review.mode === 'delta' && assessment.complete && assessment.broader) {
        const widened = reviewScope(snapshot, prior, assessment.outstanding, 'an independent lens could not bound the delta');
        if (read(`panel:${round}:wide`)) {
          const full = readStage(round, 'wide', snapshot, widened, assessment.outstanding, binding).assessment;
          assessment = widenedAssessment(assessment, full);
        } else assessment = { ...assessment, complete: false, accepted: false };
      }
      progress = progressOf(round, assessment);
      const settled = read(`assessment:${round}`);
      if (settled) assert(equal(settled, assessment), 'Plan assessment no longer matches independent lens receipts.');
      else store(`assessment:${round}`, assessment);
      prior = { snapshot, assessment };
      open = assessment.outstanding;
      const hold = read(`hold:${round}`) ?? (!assessment.complete && {
        kind: 'incomplete', next: 'Restore the missing or invalid independent Plan receipts. Returned blockers remain open.',
      });
      if (revision === wantedRevision) return { prior, stopped: hold, baseSha: binding.baseSha, baseTree: binding.discovery.tree };
      if (hold && (round === maximum || !read(`round:${round + 1}`))) {
        return { prior, open, consumed, stopped: hold, lastBinding: intent.binding, lastRunId: intent.runId };
      }
    }
    return { prior, open, consumed, preflightCorrection, lastBinding: prior?.snapshot.binding };
  }

  const recoverVerified = (revision) => {
    try { return recover(revision); }
    catch {
      return stop('evidence', 'Reconcile the missing, stale, or mismatched private Plan snapshot, input binding, or independent receipts.');
    }
  };

  async function runStage({ round, stage, snapshot, review, open, binding }) {
    const dispatch = panelDispatch(snapshot, review, lenses, open, true, dimensions);
    const params = { issue, repository: scope.repository, endpoint: scope.endpoint ?? 'draft', baseSha: binding.baseSha,
      discovery: binding.discovery, revision: snapshot.revision, review, snapshot, open, guidance: reviewer.guidance, dimensions };
    for (const lens of units) checkPrompt(planReviewPrompt({ ...params, lens }));
    store(`panel:${round}:${stage}`, dispatch);
    ctx.phase('Review');
    reporter.logPhase('Review (plan)', 'started', `${review.mode} panel: ${review.reason}; ${dimensions ? 'one reviewer for ' : ''}lenses ${lenses.join(', ')}.`, { record: false });
    await ctx.parallel(units.map((lens) => async () => {
      const label = `v2:plan-review:r${round}:${lens}${stage === 'wide' ? ':wide' : ''}`;
      const ask = (suffix, context) => readAgent(ctx, `${label}${suffix}`, checkPrompt(planReviewPrompt({ ...params, lens, context })),
        { schema: dimensions ? consolidatedPlanReviewerSchema : planReviewerSchema, ...reviewer.modelOpts,
          ...(reviewerRole && { agent: reviewerRole }) }, 2, undefined, true);
      let raw = await ask('');
      let contextHash;
      try {
        assert(typeof raw?.fullPlan === 'boolean' && Array.isArray(raw.contextRanges) && raw.contextRanges.length <= contextLimit);
        if (raw.fullPlan || raw.contextRanges.length) {
          const provisional = lensResult(raw, lens, snapshot.revision, review, open, undefined, dimensions);
          store(`provisional:${round}:${stage}:${lens}`, { dispatch: digest(dispatch), result: provisional });
          assert(!provisional.malformedFindings, 'Plan review contains malformed finding attribution.');
          const ranges = [];
          for (const { path, start, end } of raw.contextRanges) {
            const got = await readContext({ path, start, end, revision: binding.baseSha });
            const pinned = binding.discovery.blobs.find((blob) => blob.path === path);
            assert(got?.revision === binding.baseSha && got.path === path && got.start === start && got.end === end &&
              exactHash.test(got.blobHash) && typeof got.text === 'string' && (!pinned?.hash || pinned.hash === got.blobHash));
            ranges.push(got);
          }
          const context = { dispatch: digest(dispatch), ...(raw.fullPlan && { fullPlan: digest(snapshot.plan) }), ranges };
          store(`context:${round}:${stage}:${lens}`, context);
          contextHash = digest(context);
          raw = await ask(':context', [
            ...(dimensions && provisional.findings.length ? ['Retained provisional findings (these cannot be silently closed):',
              JSON.stringify(provisional.findings)] : []),
            ...(raw.fullPlan ? ['Full current plan:', snapshot.plan] : []),
            ...ranges.map(({ path, start, end, text }) => `${path}:${start}-${end}\n${sanitizeText(text)}`),
          ]);
        }
        assert(raw?.fullPlan === false && Array.isArray(raw.contextRanges) && raw.contextRanges.length === 0);
        const result = lensResult(raw, lens, snapshot.revision, review, open, contextHash, dimensions);
        store(`lens:${round}:${stage}:${lens}`, { dispatch: digest(dispatch), result });
        reporter.logPhase(`Review (plan: ${reviewUnitLabel(lens)})`, result.valid ? result.verdict : 'blocked',
          `Round ${round}: ${result.valid ? result.verdict : 'invalid coverage or disposition'}.`);
      } catch (error) {
        if (ctx.signal?.aborted || ['AbortError', 'WorkflowLimitError'].includes(error?.name) ||
            ['workflow_limit_reached', 'workflow_cancelled'].includes(error?.data?.code)) throw error;
        reporter.logPhase(`Review (plan: ${reviewUnitLabel(lens)})`, 'blocked', `Round ${round}: no complete verified response within the private evidence bounds.`);
      }
    }));
    return readStage(round, stage, snapshot, review, open, binding).assessment;
  }

  return {
    get progress() { return progress; },
    get verifiedRevision() { return verifiedRevision; },
    restore(revision, baseSha, legacyBaseTree) {
      const { prior, stopped, baseSha: reviewedBase, baseTree: reviewedTree } = recoverVerified(revision);
      const matchesBase = baseSha !== undefined ? baseSha === reviewedBase
        : exactTree.test(legacyBaseTree ?? '') && legacyBaseTree === reviewedTree;
      if (stopped || !prior?.assessment.accepted || prior.snapshot.revision !== revision || !matchesBase) {
        stop('evidence', 'Restore the exact independently accepted Plan revision referenced by the source claim before candidate review.');
      }
      return prior.snapshot.plan;
    },
    verify(inputs) {
      const binding = bind(inputs);
      const { prior, stopped } = recoverVerified();
      if (stopped || !prior?.assessment.accepted || prior.snapshot.binding !== digest(binding)) {
        stop('stale', 'Obtain independent acceptance of the exact current plan, base, and prerequisite inputs before source dispatch.');
      }
      verifiedRevision = prior.snapshot.revision;
      return prior.snapshot.plan;
    },
    async ensure(inputs) {
      const binding = bind(inputs);
      const bindingHash = digest(binding);
      let { prior, open, consumed, stopped, lastBinding, lastRunId, preflightCorrection } = recoverVerified();
      if (!stopped && !preflightCorrection && prior?.assessment.accepted && prior.snapshot.binding === bindingHash) return prior.snapshot.plan;
      const recovery = stopped && lastRunId !== ctx.runId && canContinuePlanHold(stopped.kind, consumed, maximum);
      if (stopped && (stopped.kind === 'evidence' || lastBinding === bindingHash && !recovery)) {
        throw new PlanHold(stopped.kind, stopped.next ?? 'Reconcile the incomplete or unchanged private Plan evidence before continuing.',
          progress, stopped.finding, consumed);
      }
      if (stopped?.kind === 'incomplete' && consumed && !read(`snapshot:${consumed}`) && !read(`hold:${consumed}`)) {
        if (!recovery) throw new PlanHold('incomplete', 'Verify settlement before continuing the interrupted Plan reservation.');
        store(`hold:${consumed}`, { kind: 'incomplete', next: 'The previous run consumed this round before recording a Plan snapshot.' });
      }
      for (let round = consumed + 1; round <= maximum; round++) {
        store(`inputs:${bindingHash}`, binding);
        store(`round:${round}`, { binding: bindingHash, runId: ctx.runId });
        ctx.phase('Plan');
        reporter.logPhase('Plan', 'started', `Drafting plan (round ${round}/${maximum}).`, { ...planner.modelOpts, record: false });
        const draft = await readAgent(ctx, `v2:plan:r${round}`, checkPrompt(plannerPrompt({
          issue, repository: scope.repository, base: scope.base, baseSha: binding.baseSha, worktree: scope.worktree,
          endpoint: scope.endpoint ?? 'draft', discovery: binding.discovery, priorPlan: prior?.snapshot.plan,
          open, preflightCorrection, guidance: planner.guidance,
          ...(recovery && round === consumed + 1 && { recovery: { next: stopped.next, responses: prior?.snapshot.responses } }),
        })), { schema: plannerSchema, ...planner.modelOpts }, 2, undefined, true);
        if (!draft || draft.__failed) stop('incomplete', 'Restore the missing private planner response before continuing.', null, round);
        if (draft.blocked === true) {
          store(`planner-impediment:${round}`, { reason: typeof draft.reason === 'string' && bytes(draft.reason) <= 2_000
            ? sanitizeText(draft.reason) : '' });
          stop('planner', 'Resolve the specific impediment from the private planner before continuing.', null, round);
        }
        let value;
        try {
          assert(draft.blocked === false);
          const plan = planText(draft.plan, 32_000);
          const sections = sectionsOf(plan, draft.sections);
          const prerequisites = prerequisitesFor(draft, binding.discovery, sections);
          const responses = await responsesFor(draft.responses, open, prior?.snapshot, binding, sections, readContext);
          value = { plan, sections, responses, ...prerequisites, binding: bindingHash, round, runId: ctx.runId };
        } catch (error) {
          if (ctx.signal?.aborted || error?.name === 'AbortError' ||
              ['workflow_limit_reached', 'workflow_cancelled'].includes(error?.data?.code)) throw error;
          if (error instanceof PlanHold) {
            if (error.details.kind === 'prerequisite' && round < maximum && preflightCorrection !== error.message) {
              preflightCorrection = error.message;
              store(`preflight:${round}`, { correction: preflightCorrection });
              reporter.logPhase('Plan', 'pending', preflightCorrection);
              continue;
            }
            stop(error.details.kind, error.message, null, round);
          }
          stop('invalid', 'Provide a complete plan and one verifiable proposed correction, fact, or specific impediment for each open finding.', null, round);
        }
        const newEvidence = (entry) => ['fact', 'external'].includes(entry?.kind) &&
          !prior?.snapshot.responses.some((before) => equal(before, entry));
        if (recovery && stopped.kind === 'external' && lastBinding === bindingHash) {
          const response = value.responses.find(({ id }) => id === stopped.finding?.id);
          if (response?.kind !== 'revision' && !newEvidence(response)) {
            stop('external', stopped.next, stopped.finding, round);
          }
        }
        if (prior?.snapshot.binding === bindingHash && prior.snapshot.plan === value.plan &&
            !(recovery && stopped.kind === 'incomplete' && !prior.assessment.complete) && !value.responses.some(newEvidence)) {
          stop('unchanged', 'Identify a substantive plan correction or newly verified fact; unchanged work will not be reviewed again.', null, round);
        }
        const snapshot = { ...value, revision: digest(value) };
        store(`snapshot:${round}`, snapshot);
        const review = reviewScope(snapshot, prior, open);
        let assessment = await runStage({ round, stage: 'initial', snapshot, review, open, binding });
        if (review.mode === 'delta' && assessment.complete && assessment.broader) {
          const widened = reviewScope(snapshot, prior, assessment.outstanding, 'an independent lens could not bound the delta');
          const full = await runStage({ round, stage: 'wide', snapshot, review: widened, open: assessment.outstanding, binding });
          assessment = widenedAssessment(assessment, full);
        }
        store(`assessment:${round}`, assessment);
        progress = progressOf(round, assessment);
        reporter.logPhase('Plan', 'observed', planProgressText(progress));
        const terminal = assessment.outstanding.find(({ kind }) => kind === 'decision') ??
          assessment.outstanding.find(({ kind }) => kind === 'external');
        if (terminal) stop(terminal.kind, terminal.kind === 'decision'
          ? 'Use Clarify in the originating session to resolve the two sourced constraints before continuing.'
          : 'Supply the named external prerequisite through its owner before continuing.', terminal, round);
        if (!assessment.complete) stop('incomplete', 'Restore the missing or invalid independent Plan receipts. Returned blockers remain open.', null, round);
        if (assessment.accepted) {
          reporter.logPhase('Plan', 'passed', 'Every configured lens is accounted for on the exact accepted revision.');
          return snapshot.plan;
        }
        if (assessment.unchanged) stop('unchanged', 'The same blockers remain without a verified correction. Supply new evidence or a substantive correction.', assessment.outstanding[0], round);
        prior = { snapshot, assessment };
        open = assessment.outstanding;
        if (round < maximum) reporter.logPhase('Plan', 'pending', 'Revise the open findings or verify the missing facts.');
      }
      if (prior?.assessment.accepted && prior.snapshot.binding !== bindingHash) {
        stop('exhausted', `Plan allowance was spent on older inputs. Independently accept a new plan for base ${binding.baseSha.slice(0, 12)} and its current prerequisites before Build or Address.`);
      }
      stop('exhausted', 'Plan round allowance exhausted. Reconcile the open IDs or explicitly admit reconciled scope and current inputs before any source dispatch.',
        open[0]);
    },
  };
}
