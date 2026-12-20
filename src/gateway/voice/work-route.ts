import { getConfig } from '../../config/config';
import { getProviderStaticModels, isKnownProviderId } from '../../providers/provider-registry';
import { getReasoningCapability, supportsFastSpeed } from '../../providers/reasoning-capabilities';
import { listCredentialedModelProviderIds } from '../../providers/usage-awareness';
import { captureChatTurnRouteSnapshot, validateChatModelRoute } from '../chat/chat-model-route';
import { captureTurnRouteSnapshot } from '../chat/turn-route-snapshot';

export function spokenModels() {
  const configured = (getConfig().getConfig() as any).llm?.providers || {};
  return listCredentialedModelProviderIds().filter(isKnownProviderId).flatMap(providerId => {
    const models = new Set([...getProviderStaticModels(providerId), configured[providerId]?.model]);
    return [...models].filter(model => typeof model === 'string' && model.trim()).map(model => ({
      providerId, model, efforts: getReasoningCapability(providerId, model).efforts, fast: supportsFastSpeed(providerId, model),
    }));
  });
}

export function checkedSpokenRoute(input: any, choices = spokenModels()) {
  const choice = choices.find(row => row.providerId === input?.providerId && row.model === input?.model);
  if (!choice || !['standard', 'fast'].includes(input.speed) || (input.speed === 'fast' && !choice.fast)
    || (input.reasoningEffort != null && !choice.efforts.includes(input.reasoningEffort))) {
    throw new Error('Reconnect the provider or choose an available spoken model and speed.');
  }
  const route = { providerId: choice.providerId, model: choice.model, speed: input.speed,
    reasoningEffort: input.reasoningEffort ?? undefined, accountId: input.accountId || undefined };
  const state = validateChatModelRoute(route);
  if (state.availability !== 'ready' || (route.accountId && state.effective.accountId !== route.accountId)) {
    throw new Error('The selected account is unavailable. Reconnect it in Settings.');
  }
  return { ...route, accountId: state.effective.accountId };
}

export function captureSpokenRoute(sessionId: string) {
  const pref = (getConfig().getConfig() as any).voice?.spokenWork;
  if (!pref?.route) return captureChatTurnRouteSnapshot(sessionId).snapshot;
  return captureTurnRouteSnapshot(checkedSpokenRoute(pref.route));
}
