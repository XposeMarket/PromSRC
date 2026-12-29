import { getConfig } from '../../config/config';
import { isKnownProviderId } from '../../providers/provider-registry.js';
import { normalizeReasoningEffort, normalizeSpeed } from '../../providers/reasoning-capabilities';
import { getChatModelRoute, setChatModelRoute, type ChatModelRoute } from '../session';
import { withPendingSessionModel } from '../session-last-model';
import { captureTurnRouteSnapshot, type ResolvedTurnRouteSource, type TurnRouteSnapshot } from './turn-route-snapshot';

export type ChatModelRouteState = {
  mode: 'explicit' | 'inherited';
  override?: ChatModelRoute;
  effective: { providerId: string; model: string; reasoningEffort?: string; speed: 'standard' | 'fast'; accountId?: string };
  availability: 'ready' | 'unavailable';
  error?: string;
};

export class ChatModelRouteUnavailableError extends Error {
  constructor(public readonly state: ChatModelRouteState) {
    super(state.error || 'This chat model route is unavailable.');
    this.name = 'ChatModelRouteUnavailableError';
  }
}

/** Resolve Main Chat's durable route without binding it to a particular session. */
export function resolveConfiguredMainChatRouteSource(raw = getConfig().getConfig() as any): ResolvedTurnRouteSource {
  const providerId = String(raw?.llm?.provider || 'ollama').trim() || 'ollama';
  return {
    config: raw,
    providerId,
    model: String(raw?.llm?.providers?.[providerId]?.model || raw?.models?.primary || '').trim(),
    reasoningEffort: raw?.agent_model_default_reasoning?.main_chat,
    speed: raw?.llm?.providers?.[providerId]?.speed || (raw?.llm?.providers?.[providerId]?.fast_mode === true ? 'fast' : 'standard'),
    accountId: raw?.llm?.accountId,
  };
}

export function resolveChatModelRouteSource(sessionId: string): { source: ResolvedTurnRouteSource; state: ChatModelRouteState } {
  const raw = getConfig().getConfig() as any;
  const override = getChatModelRoute(sessionId);
  const source = override
    ? { config: raw, providerId: override.providerId, model: override.model, reasoningEffort: override.reasoningEffort, speed: override.speed, accountId: override.accountId }
    : resolveConfiguredMainChatRouteSource(raw);
  const providerId = String(source.providerId || '').trim();
  const model = String(source.model || '').trim();
  const reasoningEffort = normalizeReasoningEffort(providerId, model, source.reasoningEffort);
  const providerConfig = raw?.llm?.providers?.[providerId] || {};
  const speed = normalizeSpeed(providerId, model, source.speed === undefined
    ? providerConfig.speed || (providerConfig.fast_mode === true ? 'fast' : 'standard')
    : source.speed);
  const state: ChatModelRouteState = {
    mode: override ? 'explicit' : 'inherited',
    ...(override ? { override } : {}),
    effective: { providerId, model, ...(reasoningEffort ? { reasoningEffort } : {}), speed, ...(source.accountId ? { accountId: String(source.accountId) } : {}) },
    availability: 'ready',
  };
  if (override && !isKnownProviderId(providerId)) {
    state.availability = 'unavailable';
    state.error = `The saved provider "${providerId}" is no longer available. Reconnect it, choose another model, or use Main Chat default.`;
  }
  const accounts = raw?.llm?.providers?.[providerId]?.accounts;
  if (override?.accountId && (!accounts || !accounts[override.accountId])) {
    state.availability = 'unavailable';
    state.error = `The saved account "${override.accountId}" is unavailable for this chat. Reconnect it, choose another account, or use Main Chat default.`;
  }
  return { source, state };
}

/**
 * Chat list row whose provider logo is right before the first reply arrives.
 * Reads the row's own route: resolving by id would load every pending chat from disk.
 */
export function withPendingChatModel<T>(row: T): T {
  return withPendingSessionModel(row, () => (row as any).chatModelRoute || resolveConfiguredMainChatRouteSource());
}

export function captureChatTurnRouteSnapshot(sessionId: string): { snapshot: TurnRouteSnapshot; state: ChatModelRouteState } {
  const { source, state } = resolveChatModelRouteSource(sessionId);
  if (state.availability !== 'ready') throw new ChatModelRouteUnavailableError(state);
  try {
    const snapshot = captureTurnRouteSnapshot(source);
    state.effective = {
      providerId: snapshot.providerId,
      model: snapshot.model,
      ...(snapshot.reasoningEffort ? { reasoningEffort: snapshot.reasoningEffort } : {}),
      speed: snapshot.speed,
      ...(snapshot.accountId ? { accountId: snapshot.accountId } : {}),
    };
    return { snapshot, state };
  } catch (error: any) {
    if (state.mode === 'explicit') {
      state.availability = 'unavailable';
      state.error = `This chat's saved model route cannot be used: ${String(error?.message || error)}. Reconnect it, choose another model, or use Main Chat default.`;
      throw new ChatModelRouteUnavailableError(state);
    }
    throw error;
  }
}

/** Validate an explicit route before persisting it without changing global Main Chat. */
export function validateChatModelRoute(route: Omit<ChatModelRoute, 'version' | 'updatedAt'>): ChatModelRouteState {
  const raw = getConfig().getConfig() as any;
  const source: ResolvedTurnRouteSource = {
    config: raw,
    providerId: route.providerId,
    model: route.model,
    reasoningEffort: route.reasoningEffort,
    speed: route.speed,
    accountId: route.accountId,
  };
  const state: ChatModelRouteState = {
    mode: 'explicit',
    override: { version: 1, ...route, updatedAt: Date.now() },
    effective: { providerId: route.providerId, model: route.model, ...(route.reasoningEffort ? { reasoningEffort: route.reasoningEffort } : {}), speed: normalizeSpeed(route.providerId, route.model, route.speed), ...(route.accountId ? { accountId: route.accountId } : {}) },
    availability: 'ready',
  };
  if (!isKnownProviderId(String(route.providerId || ''))) {
    state.availability = 'unavailable';
    state.error = `Unknown provider "${route.providerId}".`;
    return state;
  }
  const accounts = raw?.llm?.providers?.[route.providerId]?.accounts;
  if (route.accountId && (!accounts || !accounts[route.accountId])) {
    state.availability = 'unavailable';
    state.error = `Account "${route.accountId}" is not configured for ${route.providerId}.`;
    return state;
  }
  const requestedReasoning = String(route.reasoningEffort || '').trim();
  if (requestedReasoning && !normalizeReasoningEffort(route.providerId, route.model, requestedReasoning)) {
    state.availability = 'unavailable';
    state.error = `Reasoning effort "${requestedReasoning}" is not supported by ${route.model}.`;
    return state;
  }
  try {
    const snapshot = captureTurnRouteSnapshot(source);
    state.effective = { providerId: snapshot.providerId, model: snapshot.model, ...(snapshot.reasoningEffort ? { reasoningEffort: snapshot.reasoningEffort } : {}), speed: snapshot.speed, ...(snapshot.accountId ? { accountId: snapshot.accountId } : {}) };
  } catch (error: any) {
    state.availability = 'unavailable';
    state.error = String(error?.message || error);
  }
  return state;
}

/** A live switch is a selector change, not a write to global Settings. */
export function switchCurrentChatModel(sessionId: string | undefined, target: {providerId: string; model: string; reasoningEffort?: string}) {
  if (!sessionId?.trim()) {
    throw new Error('A requesting chat session is required. For the global default, use Settings or set_agent_model(main_chat).');
  }
  const previous = resolveChatModelRouteSource(sessionId).state.effective;
  const { providerId, model } = target;
  const route: Omit<ChatModelRoute, 'version' | 'updatedAt'> = { providerId, model, ...(previous.providerId === providerId ? {
    accountId: previous.accountId,
    reasoningEffort: normalizeReasoningEffort(providerId, model, previous.reasoningEffort),
    speed: normalizeSpeed(providerId, model, previous.speed),
  } : {}) };
  // An asked-for effort is never dropped: the check below refuses one this model does not have.
  const effort = target.reasoningEffort?.trim();
  if (effort) route.reasoningEffort = normalizeReasoningEffort(providerId, model, effort) || effort;
  const checked = validateChatModelRoute(route);
  if (checked.availability !== 'ready') throw new ChatModelRouteUnavailableError(checked);
  return setChatModelRoute(sessionId, route);
}
