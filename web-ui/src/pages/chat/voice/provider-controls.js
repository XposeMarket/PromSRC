// Voice provider, voice and mode selectors.
import {
  OPENAI_PUBLIC_REALTIME_VOICE_IDS, CODEX_AVAS_REALTIME_VOICE_IDS, storeVoiceProvider, getStoredVoiceSetting, storeVoiceSetting,
  normalizeDesktopVoiceMode, loadDesktopVoiceSettings,
} from '../../../voice/desktop-voice-state.js';
import { api } from '../../../api.js';
import { escHtml, showToast } from '../../../utils.js';
import {
  applyDesktopVoiceProviderDefaults, desktopVoiceRegistry, disableRealtimeVoiceMode, loadDesktopVoiceRegistry,
  loadRealtimeListenMode, loadRealtimeNarrationMode, loadRealtimeVoiceSpeed, normalizeRealtimeListenMode,
  normalizeRealtimeNarrationMode, normalizeRealtimeVoiceSpeed, realtimeListenMode, realtimeNarrationMode,
  realtimeVoiceRepliesEnabled, realtimeVoiceSpeed, regularVoiceControlsVisible, sendVoiceAgentRealtimeSpeedUpdate,
  setRealtimeVoiceSpeed, storeRealtimeListenMode, storeRealtimeNarrationMode, storeRealtimeVoiceSpeed,
} from './settings.js';
import { setUnifiedVoiceButtonState, voiceRepliesEnabled } from './dictation.js';
import {
  closeRealtimeDictationConnection, resetRealtimeDictationTranscript, setRealtimeHoldSpaceActive, startRealtimeInputCapture,
  stopRealtimeDraftRecognition,
} from './realtime-dictation.js';
import {
  realtimeNarrationRecentKeys, realtimeVoiceActiveResponseId, realtimeVoicePlaybackActive, setRealtimeNarrationLastSpokenAt,
} from './realtime-speech.js';
import { desktopVoiceSettings, saveDesktopVoiceSettings, setDesktopVoiceSettings } from './room.js';
import { closeRealtimeVoiceConnection, setRealtimeVoiceButtonState } from './realtime-control.js';
import {
  startVoiceAgentRealtimeSession, stopVoiceAgentRealtimeSession, voiceAgentRealtimeConnection, voiceAgentRealtimeListenMode,
} from './agent-session.js';

let voiceProvidersStatus = { sttProviders: [], ttsProviders: [] };
export let voiceSttProvider = 'browser';
export let voiceTtsProvider = 'browser';
let voiceOutputVoice = '';
export let realtimeVoiceSelection = 'marin';
let voiceCatalogCache = {};
let realtimeVoiceConfigured = false;
let realtimeVoiceStatus = null;

export function getProviderInfo(kind, provider) {
  const list = kind === 'stt' ? voiceProvidersStatus.sttProviders : voiceProvidersStatus.ttsProviders;
  return (Array.isArray(list) ? list : []).find((item) => item.id === provider) || null;
}

function fallbackVoiceCatalog(provider) {
  if (provider === 'openai') {
    return [
      { id: 'alloy', label: 'Alloy' },
      { id: 'ash', label: 'Ash' },
      { id: 'ballad', label: 'Ballad' },
      { id: 'coral', label: 'Coral' },
      { id: 'echo', label: 'Echo' },
      { id: 'fable', label: 'Fable' },
      { id: 'marin', label: 'Marin' },
      { id: 'nova', label: 'Nova' },
      { id: 'onyx', label: 'Onyx' },
      { id: 'sage', label: 'Sage' },
      { id: 'shimmer', label: 'Shimmer' },
      { id: 'verse', label: 'Verse' },
    ];
  }
  if (provider === 'openai_realtime') {
    return [
      { id: 'alloy', label: 'Alloy' },
      { id: 'ash', label: 'Ash' },
      { id: 'ballad', label: 'Ballad' },
      { id: 'coral', label: 'Coral' },
      { id: 'echo', label: 'Echo' },
      { id: 'sage', label: 'Sage' },
      { id: 'shimmer', label: 'Shimmer' },
      { id: 'verse', label: 'Verse' },
      { id: 'marin', label: 'Marin' },
      { id: 'cedar', label: 'Cedar' },
    ];
  }
  if (provider === 'xai') {
    return [
      { id: 'eve', label: 'Eve' },
      { id: 'ara', label: 'Ara' },
      { id: 'rex', label: 'Rex' },
      { id: 'sal', label: 'Sal' },
      { id: 'leo', label: 'Leo' },
    ];
  }
  return [];
}

async function getVoiceCatalog(provider) {
  const id = String(provider || '').trim();
  if (!id) return [];
  if (voiceCatalogCache[id]) return voiceCatalogCache[id];
  try {
    const response = await fetch(`/api/voice/voices?provider=${encodeURIComponent(id)}`);
    const data = await response.json().catch(() => ({}));
    const voices = Array.isArray(data?.voices) && data.voices.length ? data.voices : fallbackVoiceCatalog(id);
    voiceCatalogCache[id] = voices;
    return voices;
  } catch {
    const voices = fallbackVoiceCatalog(id);
    voiceCatalogCache[id] = voices;
    return voices;
  }
}

function selectedRegularVoiceProvider() {
  return voiceTtsProvider === 'openai' || voiceTtsProvider === 'xai' ? voiceTtsProvider : '';
}

export function normalizeRealtimeVoice(value) {
  const voice = String(value || '').trim();
  const provider = desktopVoiceRegistry.providers.find((entry) => entry.id === desktopVoiceSettings.provider);
  if (provider?.voices?.length) return provider.voices.includes(voice) ? voice : (provider.defaultVoice || provider.voices[0]);
  const supported = currentRealtimeVoiceIds();
  return supported.includes(voice) ? voice : currentRealtimeDefaultVoice();
}

function isCodexAvasRealtimeTransport(status = realtimeVoiceStatus) {
  return status?.auth === 'chatgpt_oauth_app_server'
    && status?.transport === 'codex_app_server'
    && status?.codexBridgeAvailable === true;
}

function currentRealtimeVoiceIds(status = realtimeVoiceStatus) {
  const provider = desktopVoiceRegistry.providers.find((entry) => entry.id === desktopVoiceSettings.provider);
  if (provider?.voices?.length) return provider.voices;
  if (isCodexAvasRealtimeTransport(status)) {
    const live = Array.isArray(status?.codexBridgeActiveVoices)
      ? status.codexBridgeActiveVoices.map((voice) => String(voice || '').trim()).filter(Boolean)
      : [];
    return live.length ? [...new Set(live)] : [...CODEX_AVAS_REALTIME_VOICE_IDS];
  }
  return [...OPENAI_PUBLIC_REALTIME_VOICE_IDS];
}

function currentRealtimeDefaultVoice(status = realtimeVoiceStatus) {
  const supported = currentRealtimeVoiceIds(status);
  const advertised = isCodexAvasRealtimeTransport(status)
    ? String(status?.codexBridgeDefaultVoice || '').trim()
    : 'marin';
  return supported.includes(advertised) ? advertised : (supported[0] || 'marin');
}

function getRenderableVoiceProviders(kind) {
  const list = kind === 'stt' ? voiceProvidersStatus.sttProviders : voiceProvidersStatus.ttsProviders;
  const providers = Array.isArray(list) ? list : [];
  if (kind !== 'tts') return providers;
  return providers.filter((provider) => provider.id !== 'openai_realtime');
}

function isVoiceProviderConfigured(kind, provider) {
  const info = getProviderInfo(kind, provider);
  return !!info?.configured;
}

export function renderVoiceModeSelect() {
  const select = document.getElementById('voice-mode-provider');
  if (!select) return;
  const mode = normalizeDesktopVoiceMode(desktopVoiceSettings.voiceMode);
  select.innerHTML = (desktopVoiceRegistry?.providers || []).map((provider) => {
    const value = provider.id === 'openai' ? 'openai_realtime' : provider.id;
    return `<option value="${escHtml(value)}">${escHtml(provider.label + (provider.connected ? '' : ' (not connected)'))}</option>`;
  }).join('');
  select.value = mode;
}

function renderVoiceProviderSelect(kind) {
  const id = kind === 'stt' ? 'voice-stt-provider' : 'voice-tts-provider';
  const selected = kind === 'stt' ? voiceSttProvider : voiceTtsProvider;
  const list = getRenderableVoiceProviders(kind);
  const select = document.getElementById(id);
  if (!select || !Array.isArray(list) || !list.length) return;
  select.innerHTML = list.map((provider) => {
    const suffix = provider.configured ? '' : ' (key)';
    return `<option value="${escHtml(provider.id)}">${escHtml(provider.label + suffix)}</option>`;
  }).join('');
  select.value = list.some((provider) => provider.id === selected) ? selected : 'browser';
}

async function renderOutputVoiceSelect() {
  const label = document.getElementById('voice-output-voice-label');
  const select = document.getElementById('voice-output-voice');
  const provider = selectedRegularVoiceProvider();
  if (!label || !select) return;
  if (!provider) {
    label.hidden = true;
    select.innerHTML = '<option value="">Default</option>';
    return;
  }
  const voices = await getVoiceCatalog(provider);
  const stored = provider === 'xai'
    ? (desktopVoiceSettings.serverVoice || getStoredVoiceSetting(`voice_${provider}_voice`, 'eve'))
    : getStoredVoiceSetting(`voice_${provider}_voice`, 'alloy');
  voiceOutputVoice = voices.some((voice) => voice.id === stored) ? stored : (voices[0]?.id || '');
  select.innerHTML = voices.map((voice) => `<option value="${escHtml(voice.id)}">${escHtml(voice.label || voice.id)}</option>`).join('');
  select.value = voiceOutputVoice;
  label.hidden = false;
}

async function renderRealtimeVoiceSelect() {
  const select = document.getElementById('realtime-voice-select');
  if (!select) return;
  const ids = currentRealtimeVoiceIds();
  const list = ids.map((id) => ({ id, label: id[0].toUpperCase() + id.slice(1) }));
  const defaultVoice = currentRealtimeDefaultVoice();
  const stored = normalizeRealtimeVoice(desktopVoiceSettings.realtimeVoice || realtimeVoiceSelection || defaultVoice);
  realtimeVoiceSelection = list.some((voice) => voice.id === stored) ? stored : defaultVoice;
  if (realtimeVoiceSelection !== stored) storeVoiceSetting('realtime_voice', realtimeVoiceSelection);
  if (desktopVoiceSettings.realtimeVoice !== realtimeVoiceSelection) {
    saveDesktopVoiceSettings({ realtimeVoice: realtimeVoiceSelection });
  }
  select.innerHTML = list.map((voice) => `<option value="${escHtml(voice.id)}">${escHtml(voice.label || voice.id)}</option>`).join('');
  select.value = realtimeVoiceSelection;
}

function renderRealtimeVoiceSpeedSelect() {
  const select = document.getElementById('realtime-voice-speed-select');
  if (!select) return;
  const mode = normalizeDesktopVoiceMode(desktopVoiceSettings.voiceMode);
  const options = mode === 'xai'
    ? [
      { value: 0.7, label: '0.7x' },
      { value: 0.75, label: '0.75x' },
      { value: 1, label: '1.0x' },
      { value: 1.1, label: '1.1x' },
      { value: 1.25, label: '1.25x' },
      { value: 1.5, label: '1.5x' },
    ]
    : [
      { value: 0.9, label: '0.9x' },
      { value: 1, label: '1.0x' },
      { value: 1.1, label: '1.1x' },
      { value: 1.2, label: '1.2x' },
      { value: 1.35, label: '1.35x' },
      { value: 1.5, label: '1.5x' },
    ];
  select.innerHTML = options.map((option) => `<option value="${option.value}">${option.label}</option>`).join('');
  const speed = mode === 'xai'
    ? Math.max(0.7, Math.min(1.5, Number(desktopVoiceSettings.xaiSpeed || 1.0) || 1.0))
    : normalizeRealtimeVoiceSpeed(realtimeVoiceSpeed);
  select.value = options.some((option) => option.value === speed) ? String(speed) : (mode === 'xai' ? '1' : '1.1');
}

function renderRealtimeNarrationModeSelect() {
  const select = document.getElementById('realtime-narration-mode-select');
  if (!select) return;
  select.value = normalizeRealtimeNarrationMode(realtimeNarrationMode);
}

function renderRealtimeListenModeSelect() {
  const select = document.getElementById('realtime-listen-mode-select');
  if (!select) return;
  select.value = normalizeRealtimeListenMode(realtimeListenMode);
}

export function renderVoiceProviderControls() {
  const mode = normalizeDesktopVoiceMode(desktopVoiceSettings.voiceMode);
  renderVoiceModeSelect();
  const controls = document.getElementById('voice-provider-controls');
  const showControls = regularVoiceControlsVisible || realtimeVoiceRepliesEnabled;
  if (controls) {
    controls.hidden = !showControls;
    controls.classList.toggle('visible', showControls);
  }
  const micLabel = document.getElementById('voice-mic-provider-label');
  const speakLabel = document.getElementById('voice-speak-provider-label');
  const realtimeVoiceLabel = document.getElementById('realtime-voice-label');
  const speedLabel = document.getElementById('voice-speed-label');
  const narrationLabel = document.getElementById('voice-narration-label');
  const listenLabel = document.getElementById('realtime-listen-label');
  if (micLabel) micLabel.hidden = true;
  if (speakLabel) speakLabel.hidden = true;
  if (realtimeVoiceLabel) realtimeVoiceLabel.hidden = false;
  if (speedLabel) speedLabel.hidden = !['openai_realtime', 'xai'].includes(mode);
  if (narrationLabel) narrationLabel.hidden = !['openai_realtime', 'xai'].includes(mode);
  if (listenLabel) listenLabel.hidden = false;
  const xaiRealtimeLabel = document.getElementById('xai-realtime-toggle-label');
  const xaiRealtimeToggle = document.getElementById('xai-realtime-toggle');
  if (xaiRealtimeLabel) xaiRealtimeLabel.hidden = true;
  if (xaiRealtimeToggle) xaiRealtimeToggle.checked = desktopVoiceSettings.voiceAgentXaiRealtime === true;
  const voiceLabel = document.getElementById('voice-output-voice-label');
  if (voiceLabel) voiceLabel.hidden = true;
  renderRealtimeVoiceSelect().catch(() => {});
  renderRealtimeVoiceSpeedSelect();
  renderRealtimeNarrationModeSelect();
  renderRealtimeListenModeSelect();
  setRealtimeVoiceButtonState();
}

export async function refreshVoiceProviderStatus() {
  // The Models tab owns the durable Voice Agent default. Apply compatible
  // realtime choices before refreshing the live provider status so the picker,
  // transport, and saved provider account all describe the same route.
  try {
    const defaults = await api('/api/settings/agent-model-defaults', { timeoutMs: 5000 });
    const voiceAgent = defaults?.voiceAgent || {};
    const provider = String(voiceAgent.provider || '').trim();
    const voice = String(voiceAgent.voice || '').trim();
    if ((provider === 'openai_codex' || provider === 'openai_realtime')) {
      saveDesktopVoiceSettings({ voiceMode: 'openai_realtime', realtimeVoice: voice || desktopVoiceSettings.realtimeVoice || 'marin' });
    } else if (provider === 'xai') {
      saveDesktopVoiceSettings({ voiceMode: 'xai', serverVoice: voice || desktopVoiceSettings.serverVoice || 'eve' });
    }
  } catch {}
  setDesktopVoiceSettings(loadDesktopVoiceSettings());
  voiceSttProvider = desktopVoiceSettings.sttProvider;
  voiceTtsProvider = desktopVoiceSettings.ttsProvider;
  realtimeVoiceSelection = desktopVoiceSettings.realtimeVoice || getStoredVoiceSetting('realtime_voice', 'marin');
  loadRealtimeVoiceSpeed();
  setRealtimeVoiceSpeed(normalizeRealtimeVoiceSpeed(desktopVoiceSettings.realtimeSpeed || realtimeVoiceSpeed));
  loadRealtimeNarrationMode();
  loadRealtimeListenMode();
  try {
    const response = await fetch('/api/realtime/status');
    const data = await response.json().catch(() => ({}));
    if (data) {
      realtimeVoiceStatus = data;
      await loadDesktopVoiceRegistry();
      voiceProvidersStatus = {
        sttProviders: [{ id: 'auto', label: 'Transcription', configured: true }],
        ttsProviders: [
          { id: 'openai_realtime', label: 'OpenAI Realtime', configured: !!data?.configured },
          { id: 'xai', label: 'xAI Realtime', configured: true },
        ],
      };
      realtimeVoiceConfigured = !!data?.configured;
      applyDesktopVoiceProviderDefaults();
    }
  } catch {
    realtimeVoiceStatus = null;
    voiceProvidersStatus = {
      sttProviders: [{ id: 'auto', label: 'Transcription', configured: true }],
      ttsProviders: [{ id: 'openai_realtime', label: 'OpenAI Realtime', configured: false }, { id: 'xai', label: 'xAI Realtime', configured: true }],
    };
    realtimeVoiceConfigured = false;
  }
  const mode = normalizeDesktopVoiceMode(desktopVoiceSettings.voiceMode);
  if (mode === 'openai_realtime') {
    voiceSttProvider = 'auto';
    voiceTtsProvider = 'realtime';
  } else if (mode === 'xai') {
    voiceTtsProvider = 'realtime';
    voiceSttProvider = 'auto';
  } else {
    voiceSttProvider = desktopVoiceSettings.sttProvider || 'browser';
    voiceTtsProvider = desktopVoiceSettings.ttsProvider === 'realtime' ? 'browser' : desktopVoiceSettings.ttsProvider || 'browser';
  }
  storeVoiceProvider('stt', voiceSttProvider);
  storeVoiceProvider('tts', voiceTtsProvider);
  renderVoiceProviderControls();
}

function onVoiceProviderChanged() {
  const stt = document.getElementById('voice-stt-provider');
  const tts = document.getElementById('voice-tts-provider');
  const voice = document.getElementById('voice-output-voice');
  voiceSttProvider = String(stt?.value || 'browser');
  voiceTtsProvider = String(tts?.value || 'browser');
  voiceOutputVoice = String(voice?.value || '');
  storeVoiceProvider('stt', voiceSttProvider);
  storeVoiceProvider('tts', voiceTtsProvider);
  const voiceProvider = selectedRegularVoiceProvider();
  if (voiceProvider && voiceOutputVoice) storeVoiceSetting(`voice_${voiceProvider}_voice`, voiceOutputVoice);
  saveDesktopVoiceSettings({
    voiceMode: normalizeDesktopVoiceMode(desktopVoiceSettings.voiceMode),
    sttProvider: voiceSttProvider,
    ttsProvider: voiceTtsProvider,
    serverVoice: voiceProvider === 'xai' && voiceOutputVoice ? voiceOutputVoice : desktopVoiceSettings.serverVoice,
    autoProviderDefault: '',
  });
  renderOutputVoiceSelect().catch(() => {});
  setRealtimeVoiceButtonState();
}

function onVoiceModeChanged() {
  const select = document.getElementById('voice-mode-provider');
  const mode = normalizeDesktopVoiceMode(select?.value || 'default');
  if (mode !== 'openai_realtime') disableRealtimeVoiceMode();
  if (mode === 'default') {
    voiceSttProvider = 'browser';
    voiceTtsProvider = 'browser';
  } else if (mode === 'xai') {
    voiceSttProvider = isVoiceProviderConfigured('stt', 'xai') ? 'xai' : 'browser';
    voiceTtsProvider = isVoiceProviderConfigured('tts', 'xai') ? 'xai' : 'browser';
  } else {
    voiceSttProvider = 'browser';
    voiceTtsProvider = 'browser';
  }
  storeVoiceProvider('stt', voiceSttProvider);
  storeVoiceProvider('tts', voiceTtsProvider);
  saveDesktopVoiceSettings({
    voiceMode: mode,
    provider: mode === 'openai_realtime' ? 'openai' : mode,
    voiceAgentXaiRealtime: mode === 'xai',
    legacyRealtime: true,
    sttProvider: voiceSttProvider,
    ttsProvider: voiceTtsProvider,
    realtimeVoice: realtimeVoiceSelection || desktopVoiceSettings.realtimeVoice || 'marin',
    realtimeSpeed: realtimeVoiceSpeed,
    serverVoice: desktopVoiceSettings.serverVoice || 'eve',
    sttProviderLocked: true,
    autoProviderDefault: '',
  });
  renderVoiceProviderControls();
  setUnifiedVoiceButtonState();
}

function onRealtimeVoiceChanged() {
  const select = document.getElementById('realtime-voice-select');
  realtimeVoiceSelection = normalizeRealtimeVoice(select?.value || 'marin');
  storeVoiceSetting('realtime_voice', realtimeVoiceSelection);
  saveDesktopVoiceSettings({ realtimeVoice: realtimeVoiceSelection });
  if (select) select.value = realtimeVoiceSelection;
  closeRealtimeVoiceConnection();
  const activeSession = voiceAgentRealtimeConnection;
  if (activeSession?.provider === 'openai_realtime' || activeSession?.transport === 'codex_app_server') {
    const sessionId = String(activeSession.sessionId || window.activeChatSessionId || 'default').trim() || 'default';
    const listenMode = activeSession.listenMode || voiceAgentRealtimeListenMode || 'push_to_talk';
    stopVoiceAgentRealtimeSession();
    startVoiceAgentRealtimeSession(sessionId, { listenMode }).catch((err) => {
      showToast('Voice change failed', err?.message || String(err), 'error', 5000);
    });
    showToast('Switching voice', 'Reconnecting the live voice session…', 'info', 1800);
  }
}

function onRealtimeVoiceSpeedChanged() {
  const select = document.getElementById('realtime-voice-speed-select');
  const mode = normalizeDesktopVoiceMode(desktopVoiceSettings.voiceMode);
  const rawSpeed = Number(select?.value || (mode === 'xai' ? 1 : 1.1));
  const speed = mode === 'xai'
    ? Math.max(0.7, Math.min(1.5, Math.round((Number.isFinite(rawSpeed) ? rawSpeed : 1) * 100) / 100))
    : storeRealtimeVoiceSpeed(rawSpeed);
  saveDesktopVoiceSettings(mode === 'xai' ? { xaiSpeed: speed } : { realtimeSpeed: speed });
  if (select) select.value = String(speed);
  sendVoiceAgentRealtimeSpeedUpdate();
  if (realtimeVoicePlaybackActive || realtimeVoiceActiveResponseId) {
    showToast('Realtime speed saved', 'Applies to the next spoken response.', 'info', 1800);
  }
}

function onRealtimeNarrationModeChanged() {
  const select = document.getElementById('realtime-narration-mode-select');
  const mode = storeRealtimeNarrationMode(select?.value || 'quiet');
  saveDesktopVoiceSettings({ dictation: mode === 'milestones' ? 'milestone' : 'quiet' });
  if (select) select.value = mode;
  realtimeNarrationRecentKeys.clear();
  setRealtimeNarrationLastSpokenAt(0);
  if (realtimeVoiceRepliesEnabled || voiceRepliesEnabled) {
    showToast('Voice narration', mode === 'milestones' ? 'Milestone narration enabled.' : 'Narration quiet.', 'info', 1800);
  }
}

function onRealtimeListenModeChanged() {
  const select = document.getElementById('realtime-listen-mode-select');
  const previousMode = realtimeListenMode;
  const mode = storeRealtimeListenMode(select?.value || 'auto_send');
  if (select) select.value = mode;
  if (!realtimeVoiceRepliesEnabled || previousMode === mode) return;
  if (mode === 'hold_space') {
    closeRealtimeDictationConnection();
    stopRealtimeDraftRecognition();
    resetRealtimeDictationTranscript();
    setRealtimeHoldSpaceActive(false);
    showToast('Hold Space enabled', 'Hold Space to talk. Release to send.', 'info', 2200);
  } else if (previousMode === 'hold_space') {
    startRealtimeInputCapture().catch((err) => showToast('Realtime microphone failed', String(err?.message || err), 'error'));
  }
}

async function refreshRealtimeVoiceStatus() {
  const btn = document.getElementById('chat-voice-btn');
  if (!btn) return;
  try {
    const response = await fetch('/api/realtime/status');
    const data = await response.json().catch(() => ({}));
    realtimeVoiceStatus = data;
    realtimeVoiceConfigured = !!data?.configured;
    btn.classList.toggle('unconfigured', !realtimeVoiceConfigured);
    await renderRealtimeVoiceSelect();
  } catch {
    realtimeVoiceStatus = null;
    realtimeVoiceConfigured = false;
  }
  setRealtimeVoiceButtonState();
}
window.onVoiceModeChanged = onVoiceModeChanged;
window.onVoiceProviderChanged = onVoiceProviderChanged;
window.onRealtimeVoiceChanged = onRealtimeVoiceChanged;
window.onRealtimeVoiceSpeedChanged = onRealtimeVoiceSpeedChanged;
window.onRealtimeNarrationModeChanged = onRealtimeNarrationModeChanged;
window.onRealtimeListenModeChanged = onRealtimeListenModeChanged;

// Imports are read-only bindings, so other modules change this state through its owner.
export function setRealtimeVoiceConfigured(value) { return (realtimeVoiceConfigured = value); }
export function setRealtimeVoiceSelection(value) { return (realtimeVoiceSelection = value); }
