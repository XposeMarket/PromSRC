// Temporary voice profile while talking to a subagent.
import { formatModelWithReasoning } from '../../../model-display.js';
import { __pmVoice } from './state.js';
import { _applyVoiceSettingsLive } from './runtime-bridge.js';

export function _mobileSubagentModelParts(agent = {}) {
  const raw = agent?.raw && typeof agent.raw === 'object' ? agent.raw : {};
  const modelRef = String(agent?.effectiveModel || agent?.model || raw.effectiveModel || raw.model || '').trim();
  const slash = modelRef.indexOf('/');
  const providerFromRef = slash > 0 ? modelRef.slice(0, slash).trim() : '';
  const modelFromRef = slash > 0 ? modelRef.slice(slash + 1).trim() : modelRef;
  const provider = String(
    raw.provider
    || raw.providerId
    || raw.modelProvider
    || providerFromRef
    || '',
  ).trim().toLowerCase();
  const model = String(raw.modelId || modelFromRef || '').trim();
  const effort = String(
    raw.reasoningEffort
    || raw.reasoning_effort
    || raw.effort
    || '',
  ).trim();
  const accountId = String(
    raw.accountId
    || raw.account_id
    || raw.defaultAccountId
    || '',
  ).trim();
  return { provider, model, effort, accountId, modelRef };
}

export function _mobileSubagentHeaderLabel(agent = {}) {
  const name = String(agent?.name || agent?.id || 'Subagent').trim() || 'Subagent';
  const parts = _mobileSubagentModelParts(agent);
  const modelLabel = parts.model
    ? formatModelWithReasoning(parts.model, parts.provider, parts.effort)
    : 'Default model';
  return `${name}/${modelLabel}`;
}






export function _mobileVoiceSettingsFromAgentProfile(profile = {}) {
  const p = profile && typeof profile === 'object' ? profile : {};
  const provider = String(p.provider || '').trim();
  const voice = String(p.voice || '').trim();
  if (provider === 'openai_codex' || provider === 'openai_realtime') {
    return {
      voiceMode: 'openai_realtime',
      sttProvider: 'openai_realtime',
      ttsProvider: 'openai_realtime',
      realtimeVoice: voice || undefined,
      sttProviderLocked: true,
      autoProviderDefault: '',
      voiceAgentRealtimeAgent: true,
    };
  }
  if (provider === 'xai') {
    return {
      voiceMode: 'xai',
      sttProvider: 'xai',
      ttsProvider: 'xai',
      serverVoice: voice || undefined,
      sttProviderLocked: true,
      autoProviderDefault: '',
      voiceAgentXaiRealtime: true,
    };
  }
  if (provider === 'openai') {
    return {
      voiceMode: 'custom',
      sttProvider: 'browser',
      ttsProvider: 'openai',
      serverVoice: voice || undefined,
      sttProviderLocked: true,
      autoProviderDefault: '',
    };
  }
  if (provider === 'browser') {
    return {
      voiceMode: 'default',
      sttProvider: 'browser',
      ttsProvider: 'browser',
      sttProviderLocked: true,
      autoProviderDefault: '',
    };
  }
  return null;
}

function _applyTemporaryMobileSubagentVoiceProfile(profile = null, options = {}) {
  const overrides = _mobileVoiceSettingsFromAgentProfile(profile || {});
  if (!overrides) return null;
  const applyLive = options?.applyLive !== false;
  const shouldApplyLive = () => applyLive && __pmVoice?.suppressTemporaryVoiceLiveApply !== true;
  const previous = { ...(__pmVoice.settings || {}) };
  const cleanOverrides = Object.fromEntries(Object.entries(overrides).filter(([, value]) => value !== undefined));
  __pmVoice.settings = { ...previous, ...cleanOverrides };
  __pmVoice.dictation = __pmVoice.settings.dictation || __pmVoice.dictation || 'quiet';
  if (shouldApplyLive()) {
    try { _applyVoiceSettingsLive(previous, __pmVoice.settings || {}, cleanOverrides); } catch {}
  }
  return () => {
    const current = { ...(__pmVoice.settings || {}) };
    __pmVoice.settings = previous;
    __pmVoice.dictation = __pmVoice.settings.dictation || __pmVoice.dictation || 'quiet';
    if (shouldApplyLive()) {
      try { _applyVoiceSettingsLive(current, previous, previous); } catch {}
    }
  };
}

export function _restoreTemporaryMobileSubagentVoiceProfile(options = {}) {
  const suppressLive = options?.applyLive === false;
  const previousSuppress = __pmVoice?.suppressTemporaryVoiceLiveApply === true;
  if (suppressLive) __pmVoice.suppressTemporaryVoiceLiveApply = true;
  try { __pmVoice.subagentVoiceRestore?.(); } catch {}
  finally {
    __pmVoice.subagentVoiceRestore = null;
    if (suppressLive) __pmVoice.suppressTemporaryVoiceLiveApply = previousSuppress;
  }
}

export function _setTemporaryMobileSubagentVoiceProfile(profile = null, options = {}) {
  _restoreTemporaryMobileSubagentVoiceProfile({ applyLive: options?.applyLive });
  __pmVoice.subagentVoiceRestore = _applyTemporaryMobileSubagentVoiceProfile(profile, options);
  return __pmVoice.subagentVoiceRestore;
}
