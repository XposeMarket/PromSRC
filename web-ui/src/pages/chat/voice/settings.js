// Voice settings: provider defaults, speed, narration and listen modes.
import { clearMilestones } from '../../../voice/chat-work.js';
import { mountSpokenModel } from '../../../voice/work-route.js';
import { getStoredVoiceSetting, storeVoiceSetting, normalizeDesktopVoiceMode } from '../../../voice/desktop-voice-state.js';
import { api } from '../../../api.js';
import {
  closeRealtimeDictationConnection, realtimeDictationConnection, resetRealtimeDictationTranscript, setRealtimeHoldSpaceActive,
} from './realtime-dictation.js';
import {
  normalizeRealtimeVoice, realtimeVoiceSelection, renderVoiceModeSelect, renderVoiceProviderControls, setRealtimeVoiceConfigured,
  setRealtimeVoiceSelection,
} from './provider-controls.js';
import { realtimeVoiceConnection } from './realtime-speech.js';
import { desktopVoiceSettings, saveDesktopVoiceSettings } from './room.js';
import {
  clearRealtimeAssistantSpeakingState, closeRealtimeVoiceConnection, renderRealtimeWakeGateState, resetRealtimeSessionWakePhrase,
  setRealtimeVoiceButtonState,
} from './realtime-control.js';
import { stopVoiceAgentRealtimeSession, voiceAgentRealtimeConnecting, voiceAgentRealtimeConnection } from './agent-session.js';

function toggleVoiceSettingsPopover(event) {
  if (event) event.stopPropagation();
  const popover = document.getElementById('voice-settings-popover');
  const btn = document.getElementById('voice-settings-btn');
  if (!popover || !btn) return;
  const nextOpen = !!popover.hidden;
  popover.hidden = !nextOpen;
  btn.setAttribute('aria-expanded', nextOpen ? 'true' : 'false');
  // Refresh control visibility/state on open so the per-mode toggles (incl. the
  // xAI realtime checkbox) reflect the current voice mode and saved settings.
  if (nextOpen) {
    try { renderVoiceProviderControls(); } catch {}
    void mountSpokenModel(popover.querySelector('[data-spoken-model]'), api, window.activeChatSessionId);
  }
}

export function closeVoiceSettingsPopover() {
  const popover = document.getElementById('voice-settings-popover');
  const btn = document.getElementById('voice-settings-btn');
  if (popover) popover.hidden = true;
  if (btn) btn.setAttribute('aria-expanded', 'false');
}
export let realtimeVoiceSpeed = 1.1;
export let realtimeNarrationMode = 'quiet';
export let regularVoiceControlsVisible = false;
export let realtimeVoiceRepliesEnabled = false;
export let realtimeVoiceStarting = false;

export let realtimeVoiceModeEpoch = 0;
export let realtimeListenMode = 'auto_send';

export let desktopVoiceRegistry = { providers: [], defaults: {} };

export async function loadDesktopVoiceRegistry(applyDefaults = false) {
  const registry = await api('/api/voice/providers');
  desktopVoiceRegistry = registry;
  if (applyDefaults) {
    const defaults = registry.defaults || {};
    const provider = registry.providers.find((entry) => entry.id === defaults.provider);
    if (!provider) throw new Error('Select a realtime voice provider in Settings → Voice.');
    const mode = provider.id === 'openai' ? 'openai_realtime' : provider.id;
    saveDesktopVoiceSettings({
      provider: provider.id, voiceMode: mode, model: defaults.model || provider.defaultModel,
      realtimeVoice: defaults.voice || provider.defaultVoice, serverVoice: defaults.voice || provider.defaultVoice,
      sttProvider: 'auto', ttsProvider: 'realtime', voiceAgentXaiRealtime: provider.protocol === 'xai_realtime',
    });
    setRealtimeVoiceSelection(defaults.voice || provider.defaultVoice);
    storeRealtimeListenMode(defaults.listenMode === 'always_listening' ? 'auto_send' : 'hold_space');
    setRealtimeVoiceConfigured(provider.connected === true);
  }
  renderVoiceModeSelect();
  return registry;
}

function getDesktopVoiceDefaultProvider() {
  return desktopVoiceSettings.voiceMode;
}
export function applyDesktopVoiceProviderDefaults() { return false; }

export function normalizeRealtimeVoiceSpeed(value) {
  const speed = Number(value);
  if (!Number.isFinite(speed)) return 1.1;
  return Math.max(0.5, Math.min(1.5, Math.round(speed * 100) / 100));
}

export function loadRealtimeVoiceSpeed() {
  realtimeVoiceSpeed = normalizeRealtimeVoiceSpeed(getStoredVoiceSetting('realtime_voice_speed', '1.1'));
  return realtimeVoiceSpeed;
}

export function storeRealtimeVoiceSpeed(speed) {
  realtimeVoiceSpeed = normalizeRealtimeVoiceSpeed(speed);
  storeVoiceSetting('realtime_voice_speed', String(realtimeVoiceSpeed));
  return realtimeVoiceSpeed;
}

export function getCurrentRealtimeVoiceSpeed() {
  const mode = normalizeDesktopVoiceMode(desktopVoiceSettings.voiceMode);
  if (mode === 'xai') {
    const speed = Number(desktopVoiceSettings.xaiSpeed || realtimeVoiceSpeed || 1);
    if (!Number.isFinite(speed)) return 1;
    return Math.max(0.7, Math.min(1.5, Math.round(speed * 100) / 100));
  }
  return normalizeRealtimeVoiceSpeed(desktopVoiceSettings.realtimeSpeed || realtimeVoiceSpeed);
}

export function sendVoiceAgentRealtimeSpeedUpdate() {
  const dc = voiceAgentRealtimeConnection?.dc;
  if (!dc || dc.readyState !== 'open') return false;
  const speed = getCurrentRealtimeVoiceSpeed();
  try {
    if (voiceAgentRealtimeConnection?.provider === 'xai') {
      dc.send(JSON.stringify({
        type: 'session.update',
        session: {
          speed,
          audio: {
            output: { speed },
          },
        },
      }));
    } else {
      dc.send(JSON.stringify({
        type: 'session.update',
        session: {
          type: 'realtime',
          audio: {
            output: {
              voice: normalizeRealtimeVoice(realtimeVoiceSelection || getStoredVoiceSetting('realtime_voice', 'marin')),
              speed,
            },
          },
        },
      }));
    }
    return true;
  } catch {
    return false;
  }
}

export function normalizeRealtimeNarrationMode(value) {
  const mode = String(value || '').trim();
  return ['quiet', 'milestones'].includes(mode) ? mode : 'quiet';
}

export function loadRealtimeNarrationMode() {
  realtimeNarrationMode = normalizeRealtimeNarrationMode(getStoredVoiceSetting('realtime_narration_mode', 'quiet'));
  return realtimeNarrationMode;
}

export function storeRealtimeNarrationMode(mode) {
  realtimeNarrationMode = normalizeRealtimeNarrationMode(mode);
  if (realtimeNarrationMode !== 'milestones') clearMilestones(voiceAgentRealtimeConnection);
  storeVoiceSetting('realtime_narration_mode', realtimeNarrationMode);
  return realtimeNarrationMode;
}

export function normalizeRealtimeListenMode(value) {
  const mode = String(value || '').trim();
  return ['auto_send', 'confirm_send', 'hold_space'].includes(mode) ? mode : 'auto_send';
}

export function loadRealtimeListenMode() {
  realtimeListenMode = normalizeRealtimeListenMode(getStoredVoiceSetting('realtime_listen_mode', 'auto_send'));
  return realtimeListenMode;
}

export function storeRealtimeListenMode(mode) {
  realtimeListenMode = normalizeRealtimeListenMode(mode);
  storeVoiceSetting('realtime_listen_mode', realtimeListenMode);
  return realtimeListenMode;
}

export function realtimeAllowsAutoSubmit() {
  return realtimeListenMode === 'auto_send';
}

export function realtimeUsesHoldSpace() {
  return realtimeListenMode === 'hold_space';
}

function realtimeAllowsContinuousCapture() {
  return realtimeVoiceRepliesEnabled && !realtimeUsesHoldSpace();
}

export function wantsVoiceAgentRealtimeMode() {
  const mode = normalizeDesktopVoiceMode(desktopVoiceSettings.voiceMode);
  return mode === 'openai_realtime' || mode === 'xai' || mode.startsWith('custom:');
}

// True when the active voice mode is the xAI/Grok speech-to-speech realtime agent
// (the "Use xAI Realtime" checkbox is on). The non-realtime xAI STT/TTS route is
// the default; this only flips on when the user opts in.
export function wantsXaiRealtimeMode() {
  const mode = normalizeDesktopVoiceMode(desktopVoiceSettings.voiceMode);
  return mode === 'xai';
}

export function setRegularVoiceControlsVisible(visible) {
  regularVoiceControlsVisible = !!visible;
  const controls = document.getElementById('voice-provider-controls');
  if (!controls) return;
  controls.hidden = !regularVoiceControlsVisible;
  controls.classList.toggle('visible', regularVoiceControlsVisible);
}

export function setRealtimeVoiceControlsVisible(visible) {
  const controls = document.getElementById('voice-provider-controls');
  if (controls && visible) {
    controls.hidden = false;
    controls.classList.add('visible');
  }
  const speedSelect = document.getElementById('realtime-voice-speed-select');
  if (speedSelect) speedSelect.value = String(realtimeVoiceSpeed);
  const narrationSelect = document.getElementById('realtime-narration-mode-select');
  if (narrationSelect) narrationSelect.value = realtimeNarrationMode;
  const select = document.getElementById('realtime-listen-mode-select');
  if (select) select.value = realtimeListenMode;
  renderRealtimeWakeGateState();
}

export function disableRealtimeVoiceMode() {
  if (!realtimeVoiceRepliesEnabled && !realtimeVoiceStarting && !realtimeDictationConnection && !realtimeVoiceConnection && !voiceAgentRealtimeConnection && !voiceAgentRealtimeConnecting) return;
  realtimeVoiceModeEpoch += 1;
  realtimeVoiceStarting = false;
  setRealtimeHoldSpaceActive(false);
  clearRealtimeAssistantSpeakingState();
  realtimeVoiceRepliesEnabled = false;
  resetRealtimeSessionWakePhrase({ clearInput: true });
  stopVoiceAgentRealtimeSession();
  closeRealtimeDictationConnection();
  closeRealtimeVoiceConnection();
  resetRealtimeDictationTranscript();
  renderVoiceProviderControls();
  setRealtimeVoiceButtonState();
}
window.toggleVoiceSettingsPopover = toggleVoiceSettingsPopover;
window.closeVoiceSettingsPopover = closeVoiceSettingsPopover;

// Imports are read-only bindings, so other modules change this state through its owner.
export function setRealtimeVoiceModeEpoch(value) { return (realtimeVoiceModeEpoch = value); }
export function setRealtimeVoiceRepliesEnabled(value) { return (realtimeVoiceRepliesEnabled = value); }
export function setRealtimeVoiceSpeed(value) { return (realtimeVoiceSpeed = value); }
export function setRealtimeVoiceStarting(value) { return (realtimeVoiceStarting = value); }
