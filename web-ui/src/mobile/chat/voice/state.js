// Mobile voice state and saved settings.
import { _setMobileRealtimeAgentMicEnabled, _startMobileRealtimeLiveCameraVision, _voiceDebug } from './runtime-bridge.js';

export const PM_CHAT_VOICE_ICON_SRC = '/assets/icons8-sound-wave-50.apng.png';


export function _notifyMobileChatVoiceUpdate(sessionId, detail = {}) {
  const sid = String(sessionId || '').trim();
  try {
    window.__pmMobileChatVoiceUpdate?.(sid, detail);
  } catch (err) {
    console.warn('[mobile voice] chat update bridge failed:', err);
  }
  try {
    window.dispatchEvent(new CustomEvent('pm-mobile-chat-voice-update', {
      detail: { ...(detail || {}), sessionId: sid },
    }));
  } catch {}
}

export function _notifyMobileVoiceAgentConnection(stage, detail = {}) {
  try {
    window.dispatchEvent(new CustomEvent('pm-mobile-voice-agent-connection', {
      detail: { stage: String(stage || '').trim(), ...(detail || {}) },
    }));
  } catch {}
}

export function _markMobileRealtimeAgentBackendReady(conn, detail = {}) {
  if (!conn) return false;
  conn.backendReady = true;
  conn.backendReadyAt = Number(conn.backendReadyAt || 0) || Date.now();
  if (__pmRealtimeAgent?.conn !== conn) return false;
  // The camera can be opened before WebRTC/AVAS finishes booting. Once the
  // data channel is ready, attach the live vision loop immediately instead of
  // waiting for the first spoken turn to notice the camera reader.
  if (
    conn.dc?.readyState === 'open'
    && __pmRealtimeAgent.cameraRuntime?.open === true
    && typeof __pmRealtimeAgent.liveCameraFrameReader === 'function'
  ) {
    _startMobileRealtimeLiveCameraVision('realtime_backend_ready');
  }
  const ptt = __pmRealtimeAgent.ptt || {};
  const shouldEnableMic = __pmVoice?.listening === true
    && (String(conn.listenMode || '') === 'always_listening'
      || (ptt.held === true && String(ptt.sessionId || '') === String(conn.sessionId || '')));
  if (shouldEnableMic) _setMobileRealtimeAgentMicEnabled(true);
  if (conn.backendReadyNotified === true) return false;
  conn.backendReadyNotified = true;
  _voiceDebug?.('realtime-agent-backend-ready', {
    sessionId: String(conn.sessionId || ''),
    provider: String(conn.provider || ''),
    transport: String(conn.transport || ''),
    ...detail,
  });
  _notifyMobileVoiceAgentConnection('connected', {
    sessionId: String(conn.sessionId || ''),
    ...detail,
  });
  return true;
}

/* ---------------- VOICE ---------------- */

// The shared Voice state is created while the Chat owner module is evaluating,
// before the optional Voice runtime can be downloaded. Keep this tiny,
// side-effect-free bootstrap here so persisted Voice preferences are available
// synchronously; the Voice runtime remains the authority for later reads and
// writes once it is hydrated.
function _mobileVoiceBootstrapSettings() {
  try {
    const saved = JSON.parse(localStorage.getItem('pm_voice_settings_v1') || '{}');
    // Realtime-only (#704): 'openai' (Codex bridge / OpenAI), 'xai', or 'custom:<id>'.
    const rawProvider = String(saved.provider || saved.voiceMode || '').trim();
    const voiceMode = rawProvider === 'xai' || rawProvider === 'xai_realtime' ? 'xai' : rawProvider.startsWith('custom:') ? rawProvider : 'openai';
    const listenMode = ['push_to_speak', 'always_listening'].includes(saved.listenMode) ? saved.listenMode : 'push_to_speak';
    const wakePhrase = String(saved.wakePhrase || '').replace(/\s+/g, ' ').trim();
    return {
      voiceMode,
      provider: voiceMode,
      protocol: voiceMode === 'xai' ? 'xai_realtime' : voiceMode.startsWith('custom:') ? (String(saved.protocol || '').trim() || 'openai_realtime_compatible') : 'openai_realtime',
      realtimeModel: String(saved.realtimeModel || '').trim(),
      sttProvider: ['browser', 'openai', 'xai'].includes(saved.sttProvider) ? saved.sttProvider : 'auto',
      ttsProvider: voiceMode,
      realtimeVoice: saved.realtimeVoice || 'marin',
      realtimeSpeed: Number(saved.realtimeSpeed || 1.05),
      serverVoice: saved.serverVoice || '',
      xaiSpeed: Number(saved.xaiSpeed || saved.realtimeSpeed || 1.0),
      dictation: saved.dictation || 'quiet',
      listenMode,
      wakePhrase: listenMode === 'always_listening' ? wakePhrase : '',
      wakeGateActive: listenMode === 'always_listening' && saved.wakeGateActive === true,
      sttProviderLocked: saved.sttProviderLocked === true,
      autoProviderDefault: saved.autoProviderDefault || '',
      voiceAgentRealtimeAgent: true,
      voiceAgentXaiRealtime: voiceMode === 'xai',
    };
  } catch {
    return {
      voiceMode: 'openai',
      provider: 'openai',
      protocol: 'openai_realtime',
      sttProvider: 'auto',
      ttsProvider: 'openai',
      realtimeVoice: 'marin',
      realtimeSpeed: 1.05,
      serverVoice: '',
      xaiSpeed: 1.0,
      dictation: 'quiet',
      listenMode: 'push_to_speak',
      wakePhrase: '',
      wakeGateActive: false,
      sttProviderLocked: true,
      autoProviderDefault: '',
      voiceAgentRealtimeAgent: true,
      voiceAgentXaiRealtime: false,
    };
  }
}

export const __pmVoice = (window.__pmVoice = window.__pmVoice || {
  recent: [],          // [{id, request, currentTool, finalText, toolStream: [], status, ts, expanded}]
  lastAi: '',          // last final response text
  dictation: 'quiet', // 'quiet' | 'milestone'
  settings: _mobileVoiceBootstrapSettings(),
  provider: null,      // detected provider snapshot
  voiceStatus: null,
  audioEl: null,
  audioUnlockEl: null,
  audioUnlocked: false,
  realtimeSpeechConnection: null,
  realtimeSpeechConnecting: null,
  realtimeSpeechWaiters: [],
  warmMicStream: null,
  warmMicPromise: null,
  speaking: false,
  listening: false,
  realtimeTranscript: '',
  realtimeDeltas: null,
  targetSessionId: '',
  targetSessionLabel: '',
  targetSessionChannel: '',
  targetSessionForced: false,
  statusEl: null,
  hintEl: null,
  voiceCatalog: {},
  activeVoiceRuntime: null,
  activeVoiceRenderToken: null,
  activeVoiceRenderCleanup: null,
  lastSubagentBridgeSubmit: null,
  pendingInterruptContext: null,
  lastInterruptionEvent: null,
  spokenTextSoFar: '',
  currentSpokenSegment: '',
  lastVoiceMilestone: '',
  previewQueue: [],
  activePreview: null,
  previewTimer: null,
  previewTransitionTimer: null,
  previewTransitionToken: 0,
  activeVoiceToolCalls: new Set(),
  thinkingOrbAudioPulse: 0,
});
__pmVoice.settings = { ..._mobileVoiceBootstrapSettings(), ...(__pmVoice.settings || {}) };
if (!(__pmVoice.activeVoiceToolCalls instanceof Set)) __pmVoice.activeVoiceToolCalls = new Set();
if (!Number.isFinite(Number(__pmVoice.thinkingOrbAudioPulse))) __pmVoice.thinkingOrbAudioPulse = 0;
{
  const rawVoiceProvider = String(__pmVoice.settings.provider || __pmVoice.settings.voiceMode || '').trim();
  const voiceProvider = rawVoiceProvider === 'xai' || rawVoiceProvider === 'xai_realtime' ? 'xai' : rawVoiceProvider.startsWith('custom:') ? rawVoiceProvider : 'openai';
  __pmVoice.settings.voiceMode = voiceProvider;
  __pmVoice.settings.provider = voiceProvider;
  if (voiceProvider === 'xai') __pmVoice.settings.protocol = 'xai_realtime';
  else if (voiceProvider === 'openai') __pmVoice.settings.protocol = 'openai_realtime';
}
if (!['auto', 'browser', 'openai', 'xai'].includes(__pmVoice.settings.sttProvider)) __pmVoice.settings.sttProvider = 'auto';
__pmVoice.settings.ttsProvider = __pmVoice.settings.voiceMode;
__pmVoice.settings.voiceAgentRealtimeAgent = true;
__pmVoice.settings.voiceAgentXaiRealtime = __pmVoice.settings.voiceMode === 'xai';
__pmVoice.dictation = __pmVoice.settings.dictation || __pmVoice.dictation || 'quiet';

export const __pmRealtimeAgent = {
  conn: null,                        // { pc, dc, audio, micStream, micTrack, sessionId, listenMode }
  connecting: null,
  listenMode: 'idle',                // 'idle' | 'push_to_talk' | 'always_listening'
  submitToWorker: null,
  submitToWorkerOwner: null,
  submitToChatWorker: null,
  submitToChatWorkerOwner: null,
  functionCallBuffers: new Map(),    // call_id -> { name, argsStr }
  functionCallConnections: new Map(), // call_id -> exact AVAS participant connection that issued it
  // Quiet mode: keep STT running while suppressing output/tools; public
  // Realtime disables create_response, while Codex Voice/Live v3 uses a local
  // hard mute because AVAS owns VAD and turn creation.
  quiet: { active: false, wakePhrase: '', wakeNormalized: '', pendingActivate: false, suppressResponse: false },
  contextRefreshTimer: null,
  pendingCreateResponse: null,
  outputGuard: { suspended: false, restoreSending: null, restoreTrackEnabled: null, until: 0, restoreTimer: null },
  // The camera surface can outlive a single spoken turn. Keep this separate
  // from liveCameraVision so the next turn still receives explicit camera
  // context after a one-shot capture closes the preview.
  cameraRuntime: {
    open: false,
    source: '',
    openedAt: 0,
    updatedAt: 0,
    turnContextKey: '',
    lastInstructions: '',
  },
  // PTT can be pressed while the WebRTC/AVAS session is still opening. Keep
  // the gesture explicitly so a release cannot later turn the mic on.
  ptt: { held: false, sessionId: '', pressId: 0, pressedAt: 0 },
  // Camera/photo staging: a captured image is held here (NOT sent to the model)
  // and shown in the chat bubble. It is flushed to the model as an attachment to
  // the user's NEXT spoken turn (flush on speech_started / PTT release), so the
  // user can "take a pic, then say 'look at this'". Voice-camera shutter paths
  // use the direct snapshot helper when the photo is the current voice input.
  pendingImages: [],                 // [{ dataUrl, name, mimeType, base64 }]
  // Live camera vision is latest-frame-only. While the camera surface is open
  // and the realtime data channel is ready, the loop delivers frames across
  // response boundaries instead of waiting for another spoken turn.
  liveCameraFrameReader: null,
  // Refresh immediately before delivery when the camera surface can encode
  // asynchronously. The sync reader remains the audio-safe cached fallback.
  liveCameraFrameAsyncReader: null,
  liveCameraVision: {
    active: false,
    timer: null,
    inFlight: null,
    prepareInFlight: null,
    queuedFrame: null,
    lastSentAt: 0,
    lastAssociatedFrameAt: 0,
    lastAssociatedCapturedAt: 0,
    lastAssociatedFrameId: '',
    lastAssociatedTurnId: 0,
    frameSequence: 0,
    generation: 0,
    turnId: 0,
    turnStartedAt: 0,
    turnCaptureStartedAt: 0,
    turnFrameId: '',
    attachmentVisibleTurnId: 0,
    phase: 'idle',
    responseGateActive: false,
    preparationReady: false,
    pendingAttachmentPreparation: null,
    audioCommitted: false,
    responseRequestedAt: 0,
    responseStartedAt: 0,
  },
  // WebRTC can expose a little more jitter/packet-loss telemetry than the
  // audio element itself.  Keep the monitor on the realtime session so it can
  // widen the receiver cushion only when the camera/tool traffic actually
  // makes the connection unstable.
  audioQualityMonitor: null,
  // Non-image files use the same staged turn: their preview remains visible
  // on the Voice page and is finalized with the next transcription.
  pendingFiles: [],                  // uploaded descriptors for the next spoken turn
  stagedImageTurn: null,             // legacy alias for stagedAttachmentTurn
  stagedAttachmentTurn: null,        // the chat bubble holding staged media
  // Per-response tracking for realtime worker hand-offs and subagent-only
  // recovery when the voice model verbally claims a handoff without a tool call.
  turn: {
    hadFunctionCall: false,
    dispatchedWorkerThisResponse: false,
    lastUserTranscript: '',
    lastAssistantTranscript: '',
    currentUserTranscriptItemId: '',
    currentUserSpeechStartedAt: 0,
    currentUserSpeechStoppedAt: 0,
    currentUserTranscriptPrefix: '',
    currentUserTranscriptSegment: '',
    voiceLyricTimer: null,
    nudged: false,
    pendingWorkerDispatch: null,
    suppressAssistantTranscript: false,
    finalSummaryPending: false,
    finalSummaryContentKey: '',
    queuedFinalSummary: '',
    queuedFinalSummaryKey: '',
    queuedFinalSummaryTranscriptKey: '',
    recentTranscriptEvents: [],
    recentSkillContextKeys: [],
  },
};
