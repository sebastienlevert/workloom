import assert from 'node:assert/strict';
import { resolveFactoryProfile, selectFactoryPhase } from '../../skills/factory/scripts/phase-config.mjs';

export async function routeFactoryModels(modelApi, config, { action, configFingerprint, phase, escalate, worker } = {}) {
  assert(['resolve', 'configure-coordinator', 'check-coordinator', 'check-phase'].includes(action), 'Unknown model routing action');
  assert(modelApi?.list && modelApi.getSelectionPolicy && modelApi.getCurrent,
    'Session model selection and readback are unavailable');
  const catalog = await modelApi.list();
  const policy = await modelApi.getSelectionPolicy();
  assert(policy.ready === true && Array.isArray(policy.models) && Array.isArray(catalog.list),
    'Current model catalog is unavailable');
  // The policy includes entries that are not selectable; require membership in the actual picker catalog.
  const selectable = policy.models.filter((model) => model.needsEnablement === false &&
    catalog.list.some((entry) => entry.id === model.modelId));
  const capabilities = { models: selectable.map((model) => ({
    id: model.modelId, reasoningEfforts: model.reasoningEfforts,
  })) };
  const profile = resolveFactoryProfile(config, capabilities);
  if (action === 'resolve') return profile;
  assert(configFingerprint === profile.configFingerprint, 'Pinned Factory profile changed');
  if (action === 'check-phase') {
    assert(phase !== 'coordinator', 'Use the coordinator-specific readback');
    const selection = selectFactoryPhase(config, phase, { capabilities, escalate });
    assert(worker?.model === selection.model && worker.reasoningEffort === selection.reasoningEffort,
      'Effective phase worker model or reasoning effort is unknown or differs from the pinned profile');
    return { ...selection, agentId: worker.agentId, eventId: worker.eventId, source: 'subagent.configured' };
  }
  const { model, reasoningEffort } = profile.phases.coordinator;
  const { providerId } = selectable.find((entry) => entry.modelId === model);
  const matches = (current) => current?.modelId === model && current.reasoningEffort === reasoningEffort &&
    (providerId === undefined || current.providerId === providerId);
  let current = await modelApi.getCurrent();
  if (action === 'configure-coordinator' && !matches(current)) {
    assert(typeof modelApi.switchTo === 'function', 'Session model switching is unavailable');
    await modelApi.switchTo({ modelId: model, reasoningEffort, ...(providerId ? { providerId } : {}) });
    current = await modelApi.getCurrent();
  }
  assert(matches(current), 'Effective coordinator model or reasoning effort differs from the pinned profile');
  return { phase: 'coordinator', model, reasoningEffort, ...(providerId ? { providerId } : {}),
    configFingerprint, source: 'session.model.getCurrent' };
}
