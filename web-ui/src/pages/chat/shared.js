// Small helpers used by several chat areas.

const API = window.API || '';
export const CHAT_SESSIONS_KEY = window.CHAT_SESSIONS_KEY || 'prometheus_chat_sessions_v1';
export const AGENT_SESSION_KEY = window.AGENT_SESSION_KEY || 'prometheus_agent_session_id';
export const ACTIVE_CHAT_SESSION_KEY = window.ACTIVE_CHAT_SESSION_KEY || 'prometheus_active_chat_session_id';
export const DESKTOP_ACTIVE_CHAT_RUNS_KEY = 'prometheus_desktop_active_chat_runs_v1';
export const DESKTOP_ACTIVE_CHAT_RUN_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const THEME_KEY = window.THEME_KEY || 'prometheus_theme';
export const SIDE_CHAT_STATE_KEY = 'prometheus_side_chats_v1';
export const MAX_QUEUED_PROMPTS = window.MAX_QUEUED_PROMPTS || 8;
export const AGENT_STATUS = window.AGENT_STATUS || { ACTIVE: 'active', COMPLETED: 'completed', PAUSED: 'paused' };

export function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

export function encodeInlineJsString(value) {
  return JSON.stringify(String(value ?? ''))
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

// Build the `reasoning` payload for /api/chat. Cloud providers now read their
// reasoning/thinking settings from shared provider config so the chat popover and
// Settings > Models stay in sync; only local backends still use ad hoc overrides.
export function buildReasoningPayload() {
  const prov = window._activeProvider || 'ollama';
  const effortProviders = new Set(['openai', 'openai_codex', 'perplexity']);
  if (effortProviders.has(prov)) {
    return undefined;
  }
  if (prov === 'anthropic') {
    return undefined;
  }
  // Local providers ignore reasoning.
  return window.reasoningEnabled ? { enabled: true, level: window.reasoningLevel || 'low' } : undefined;
}
