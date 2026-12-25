// xAI realtime audio session.
import { voicePolicy } from '../../../voice/chat-work.js';
import { voiceInput } from '../../../voice/voice-input.js';
import { addSessionProcessEntry } from '../runtime.js';
import { getCurrentRealtimeVoiceSpeed } from './settings.js';
import { downsampleFloat32ToInt16 } from './dictation.js';
import { realtimeVoiceSelection } from './provider-controls.js';
import { setRealtimeVoicePlaybackActive } from './realtime-speech.js';
import { showDesktopVoiceStatus } from './orb.js';
import { desktopVoiceRoomContextForSession, desktopVoiceSettings, desktopVoiceTargetForBootstrap } from './room.js';
import { desktopVoiceDeviceTimeContext, getRealtimeWakeGate, logDesktopVoiceLatency } from './realtime-control.js';
import {
  sendRealtimeAgentCreateResponseFlag, setRealtimeAgentWakePhrase, setVoiceAgentRealtimeConnecting,
  setVoiceAgentRealtimeConnection, setVoiceAgentRealtimeListenMode, startVoiceAgentRealtimeContextRefreshLoop,
  voiceAgentRealtimeConnecting, voiceAgentRealtimeConnection, voiceAgentRealtimeQuiet,
} from './agent-session.js';
import { handleVoiceAgentRealtimeEvent } from './agent-events.js';

// xAI / Grok Realtime: WebSocket-only for browsers. Ephemeral token as WS
// subprotocol, PCM16 in/out; non-audio events reuse the OpenAI handler via a
// WebSocket-backed `dc` shim so PTT/dispatch/steering/wake-gate match.

const XAI_REALTIME_OUTPUT_SAMPLE_RATE = 24000;
const XAI_REALTIME_INPUT_SAMPLE_RATE = 24000;

function int16ToFloat32(int16) {
  const out = new Float32Array(int16.length);
  for (let i = 0; i < int16.length; i++) {
    const s = int16[i];
    out[i] = s < 0 ? s / 0x8000 : s / 0x7fff;
  }
  return out;
}

function base64ToArrayBuffer(b64) {
  const binary = atob(String(b64 || ''));
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

// Sequential PCM16 playback scheduler over a single AudioContext. Each audio
// delta is queued so chunks play gap-free; barge-in clears the queue.
function createXaiRealtimePlayback() {
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  const ctx = new AudioCtx({ sampleRate: XAI_REALTIME_OUTPUT_SAMPLE_RATE });
  let nextStartTime = 0;
  const sources = new Set();
  return {
    ctx,
    enqueue(int16) {
      if (!int16 || !int16.length) return;
      const float = int16ToFloat32(int16);
      const buffer = ctx.createBuffer(1, float.length, XAI_REALTIME_OUTPUT_SAMPLE_RATE);
      buffer.copyToChannel(float, 0);
      const src = ctx.createBufferSource();
      src.buffer = buffer;
      const rate = getCurrentRealtimeVoiceSpeed();
      try { src.playbackRate.value = rate; } catch {}
      src.connect(ctx.destination);
      const now = ctx.currentTime;
      const startAt = Math.max(now, nextStartTime);
      src.start(startAt);
      nextStartTime = startAt + (buffer.duration / Math.max(0.25, rate || 1));
      sources.add(src);
      src.onended = () => sources.delete(src);
    },
    interrupt() {
      for (const src of sources) { try { src.stop(); } catch {} }
      sources.clear();
      nextStartTime = 0;
    },
    async resume() { try { await ctx.resume?.(); } catch {} },
    close() {
      this.interrupt();
      try { ctx.close?.(); } catch {}
    },
  };
}

export async function startXaiRealtimeSession(sessionId, options = {}) {
  if (voiceAgentRealtimeConnection?.dc?.readyState === 'open') return voiceAgentRealtimeConnection;
  if (voiceAgentRealtimeConnecting) return voiceAgentRealtimeConnecting;
  const sid = String(sessionId || window.activeChatSessionId || 'default').trim() || 'default';
  const listenMode = String(options.listenMode || 'push_to_talk').trim();
  setVoiceAgentRealtimeListenMode(listenMode);

  setVoiceAgentRealtimeConnecting((async () => {
    const startedAt = Date.now();
    addSessionProcessEntry(sid, 'info', 'Voice Agent (xAI Realtime): bootstrapping session.', { actor: 'Voice Agent (xAI Realtime)' });

    // 1. Bootstrap — gateway builds instructions/tools/context and mints an
    //    ephemeral xAI client secret. Unlike OpenAI, the session config is sent
    //    by the client over the socket (session.update) after connect.
    const wakeGate = getRealtimeWakeGate?.();
    voiceAgentRealtimeQuiet.active = !!(wakeGate?.active && wakeGate?.suppressVoice === true);
    voiceAgentRealtimeQuiet.pendingActivate = false;
    setRealtimeAgentWakePhrase(wakeGate?.phrase || '');
    const bootstrapResp = await fetch('/api/voice-agent/xai-realtime-bootstrap', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: sid,
        provider: 'xai',
        model: desktopVoiceSettings.model || undefined,
        voice: normalizeXaiRealtimeVoice(desktopVoiceSettings.serverVoice || realtimeVoiceSelection),
        speed: getCurrentRealtimeVoiceSpeed(),
        voiceRuntime: wakeGate?.phrase
          ? { wakePhrase: wakeGate.phrase, wakeGateActive: wakeGate?.suppressVoice === true }
          : undefined,
        deviceTime: desktopVoiceDeviceTimeContext(),
        voiceTarget: options.voiceTarget || desktopVoiceTargetForBootstrap(),
        voiceRoom: options.voiceRoom || desktopVoiceRoomContextForSession(sid) || undefined,
      }),
    });
    const bootstrap = await bootstrapResp.json().catch(() => ({}));
    if (!bootstrapResp.ok || !bootstrap?.success) {
      throw new Error(bootstrap?.error || `xAI realtime bootstrap failed (${bootstrapResp.status})`);
    }
    logDesktopVoiceLatency?.(sid, 'xai-realtime bootstrap', startedAt);
    console.info('[xai-realtime] bootstrap ok', {
      wsUrl: bootstrap.wsUrl,
      model: bootstrap.model,
      voice: bootstrap.voice,
      auth: bootstrap.auth,
      hasClientSecret: !!bootstrap.clientSecret,
      clientSecretPrefix: String(bootstrap.clientSecret || '').slice(0, 6),
      instructionsLength: bootstrap.instructionsLength,
      toolCount: bootstrap.toolCount,
    });

    // 2. Open the WebSocket with the ephemeral token as the (single) subprotocol.
    //    xAI expects exactly one subprotocol entry: xai-client-secret.<token>.
    //    Offering extra protocols (e.g. 'realtime') makes the server negotiate the
    //    wrong protocol and the session config / auth silently misbehaves.
    const ws = new WebSocket(bootstrap.wsUrl, [`xai-client-secret.${bootstrap.clientSecret}`]);
    ws.binaryType = 'arraybuffer';
    const playback = createXaiRealtimePlayback();
    await playback.resume();

    // 3. Mic capture → PCM16 → input_audio_buffer.append.
    //    IMPORTANT: do NOT force the AudioContext sampleRate. On Safari, forcing a
    //    rate that differs from the mic's native rate makes the MediaStream source
    //    emit silence. Use the native rate and downsample to 24k in software.
    const micStream = await voiceInput.capture({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    const micTrack = micStream.getAudioTracks()[0];
    micTrack.enabled = listenMode === 'always_listening';
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    const captureCtx = new AudioCtx();
    const source = captureCtx.createMediaStreamSource(micStream);
    const processor = captureCtx.createScriptProcessor(2048, 1, 1);
    const mutedGain = captureCtx.createGain();
    mutedGain.gain.value = 0;
    let xaiAppendCount = 0;
    let xaiNonSilentCount = 0;
    processor.onaudioprocess = (event) => {
      if (ws.readyState !== WebSocket.OPEN || !micTrack.enabled) return;
      const inputData = event.inputBuffer.getChannelData(0);
      // Track whether the mic is actually producing sound (Safari silence guard).
      let peak = 0;
      for (let i = 0; i < inputData.length; i += 64) { const a = Math.abs(inputData[i]); if (a > peak) peak = a; }
      if (peak > 0.01) xaiNonSilentCount += 1;
      const pcm = downsampleFloat32ToInt16(inputData, captureCtx.sampleRate || 48000, XAI_REALTIME_INPUT_SAMPLE_RATE);
      if (pcm.byteLength > 0) {
        try { ws.send(JSON.stringify({ type: 'input_audio_buffer.append', audio: arrayBufferToBase64(pcm.buffer) })); xaiAppendCount += 1; } catch {}
      }
    };
    source.connect(processor);
    processor.connect(mutedGain);
    mutedGain.connect(captureCtx.destination);
    await captureCtx.resume?.();
    // Expose counters so PTT release / diagnostics can report capture health.
    window.__xaiRealtimeCapture = {
      get appends() { return xaiAppendCount; },
      get nonSilent() { return xaiNonSilentCount; },
      sampleRate: captureCtx.sampleRate,
    };

    // Persistent close/error logging — xAI reports auth/protocol failures as a
    // WebSocket close code+reason rather than an in-band error event.
    ws.addEventListener('close', (ev) => {
      console.warn('[xai-realtime] socket closed', { code: ev.code, reason: ev.reason, wasClean: ev.wasClean, negotiatedProtocol: ws.protocol });
      try { addSessionProcessEntry(sid, 'warn', `xAI realtime socket closed (code ${ev.code}${ev.reason ? `: ${ev.reason}` : ''}).`, { actor: 'Voice Agent (xAI Realtime)' }); } catch {}
    });
    ws.addEventListener('error', (ev) => { console.warn('[xai-realtime] socket error', ev); });

    const wsOpen = new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('xAI realtime socket did not open.')), 12000);
      ws.addEventListener('open', () => {
        console.info('[xai-realtime] socket open', { negotiatedProtocol: ws.protocol });
        clearTimeout(timeout);
        resolve(true);
      }, { once: true });
      ws.addEventListener('close', (ev) => { clearTimeout(timeout); reject(new Error(`xAI realtime socket closed before open (code ${ev.code}${ev.reason ? `: ${ev.reason}` : ''}).`)); }, { once: true });
      ws.addEventListener('error', () => { clearTimeout(timeout); reject(new Error('xAI realtime socket failed.')); }, { once: true });
    });
    await wsOpen;

    // WebSocket-backed shim so the shared OpenAI agent helpers (function output,
    // quiet-mode response.create, etc.) operate on this connection unchanged.
    const dcShim = {
      get readyState() { return ws.readyState === WebSocket.OPEN ? 'open' : 'closed'; },
      send: (payload) => { try { if (ws.readyState === WebSocket.OPEN) ws.send(payload); } catch {} },
      close: () => { try { ws.close(); } catch {} },
    };

    ws.addEventListener('message', (msgEvent) => {
      let event = null;
      try { event = JSON.parse(typeof msgEvent.data === 'string' ? msgEvent.data : ''); } catch { return; }
      if (!event || voiceAgentRealtimeConnection?.ws !== ws) return;
      handleXaiRealtimeEvent(event, sid, playback).catch(() => {});
    });

    // 4. Configure the session over the socket.
    const turnDetection = listenMode === 'always_listening'
      ? { type: 'server_vad', threshold: 0.5, prefix_padding_ms: 300, silence_duration_ms: 500, create_response: false }
      : null;
    // xAI's realtime API is OpenAI-Realtime-compatible, so use the OpenAI
    // Realtime WebSocket session format: flat input_audio_format/output_audio_format
    // = "pcm16" (24kHz mono 16-bit LE — exactly what our capture produces) and
    // input_audio_transcription to surface user-speech transcripts. Send core
    // config first (must be accepted), then tools separately so a tools-schema
    // mismatch can't break the audio/transcription config.
    const speed = getCurrentRealtimeVoiceSpeed();
    const coreSession = {
      modalities: ['audio', 'text'],
      instructions: bootstrap.instructions,
      voice: bootstrap.voice,
      speed,
      audio: {
        output: { speed },
      },
      input_audio_format: 'pcm16',
      output_audio_format: 'pcm16',
      input_audio_transcription: { model: 'grok-stt' },
      turn_detection: turnDetection,
    };
    try { ws.send(JSON.stringify({ type: 'session.update', session: coreSession })); } catch (err) {
      console.warn('[xai-realtime] core session.update send failed', err);
    }
    if (Array.isArray(bootstrap.tools) && bootstrap.tools.length) {
      try { ws.send(JSON.stringify({ type: 'session.update', session: { tools: bootstrap.tools, tool_choice: 'auto' } })); } catch {}
    }
    if (window.__voiceAgentRealtimeDebug) {
      console.debug('[xai-realtime] connected', { wsUrl: bootstrap.wsUrl, model: bootstrap.model, voice: bootstrap.voice, toolCount: bootstrap.toolCount, listenMode, protocol: ws.protocol });
    }

    setVoiceAgentRealtimeConnection({
      voicePolicy: voicePolicy(bootstrap),
      provider: 'xai',
      ws,
      dc: dcShim,
      pc: null,
      audio: null,
      micStream,
      micTrack,
      sessionId: sid,
      listenMode,
      playback,
      cleanup: () => {
        try { processor.disconnect(); } catch {}
        try { source.disconnect(); } catch {}
        try { mutedGain.disconnect(); } catch {}
        try { captureCtx.close?.(); } catch {}
        try { playback.close(); } catch {}
        try { ws.close(); } catch {}
      },
    });
    startVoiceAgentRealtimeContextRefreshLoop(voiceAgentRealtimeConnection);
    if (voiceAgentRealtimeQuiet.active) sendRealtimeAgentCreateResponseFlag(false);
    ws.addEventListener('close', () => {
      if (voiceAgentRealtimeConnection?.ws === ws) setVoiceAgentRealtimeConnection(null);
    });
    logDesktopVoiceLatency?.(sid, 'xai-realtime ready', startedAt);
    addSessionProcessEntry(sid, 'info', `Voice Agent (xAI Realtime): connected (${listenMode}).`, { actor: 'Voice Agent (xAI Realtime)' });
    return voiceAgentRealtimeConnection;
  })().finally(() => {
    setVoiceAgentRealtimeConnecting(null);
  }));
  return voiceAgentRealtimeConnecting;
}

function normalizeXaiRealtimeVoice(value) {
  const xaiVoices = new Set(['eve', 'ara', 'rex', 'sal', 'leo']);
  const voice = String(value || '').trim().toLowerCase();
  return xaiVoices.has(voice) ? voice : 'eve';
}

let xaiRealtimeStatusCache = null;
let xaiRealtimeStatusFetchedAt = 0;
async function isXaiRealtimeConfigured() {
  const now = Date.now();
  if (!xaiRealtimeStatusCache || now - xaiRealtimeStatusFetchedAt > 30 * 1000) {
    try {
      const response = await fetch('/api/realtime/xai/status', { cache: 'no-store' });
      xaiRealtimeStatusCache = await response.json().catch(() => ({}));
      xaiRealtimeStatusFetchedAt = now;
    } catch {
      xaiRealtimeStatusCache = { configured: false };
    }
  }
  return !!xaiRealtimeStatusCache?.configured;
}

// xAI WS event router: handle audio playback + barge-in here, delegate every
// other event to the shared OpenAI agent handler (transcripts, tool calls, etc.).
async function handleXaiRealtimeEvent(event, sessionId, playback) {
  const type = String(event?.type || '');
  if (window.__voiceAgentRealtimeDebug && !/delta$/.test(type)) {
    try { console.debug('[xai-realtime] event', type, event?.transcript ?? ''); } catch {}
  }
  // Surface session lifecycle + errors so config rejections are visible without
  // the debug flag (a rejected session.update is the usual cause of "no transcription").
  if (type === 'session.created' || type === 'session.updated') {
    try { console.info('[xai-realtime]', type, event?.session ? { voice: event.session.voice, turn_detection: event.session.turn_detection, audio: event.session.audio } : event); } catch {}
    // Session details remain available in the console/process log. They are
    // useful diagnostics, not a user-facing notification.
  }
  if (type === 'error' || type === 'response.error' || /\.error$/.test(type)) {
    const msg = String(event?.error?.message || event?.error || event?.message || JSON.stringify(event)).slice(0, 400);
    console.warn('[xai-realtime] server error event', type, event);
    addSessionProcessEntry(sessionId, 'warn', `xAI realtime error: ${msg}`, { actor: 'Voice Agent (xAI Realtime)' });
    try { showDesktopVoiceStatus('xAI realtime error', msg, 'error', 8000); } catch {}
  }
  // Streamed assistant audio
  if (type === 'response.output_audio.delta' || type === 'response.audio.delta') {
    if (voiceAgentRealtimeQuiet.active) return;
    if (voiceAgentRealtimeConnection) voiceAgentRealtimeConnection.activeResponse = true;
    setRealtimeVoicePlaybackActive(true);
    const b64 = event.delta || event.audio;
    if (b64) {
      try { playback.enqueue(new Int16Array(base64ToArrayBuffer(b64))); } catch {}
    }
    return;
  }
  // Barge-in: user started talking while Prom was speaking — stop playback.
  if (type === 'input_audio_buffer.speech_started' || type === 'response.output_audio.cancelled') {
    try { playback.interrupt(); } catch {}
    if (type !== 'input_audio_buffer.speech_started') return;
  }
  // Everything else (transcripts, function calls, response.done, errors) reuses
  // the provider-agnostic OpenAI agent handler.
  await handleVoiceAgentRealtimeEvent(event, sessionId);
}
