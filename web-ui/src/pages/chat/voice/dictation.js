// Composer dictation: browser, backend and xAI streaming.
import { voiceInput } from '../../../voice/voice-input.js';
import { getSpeechRecognitionCtor } from '../../../voice/desktop-voice-state.js';
import { api } from '../../../api.js';
import { showToast } from '../../../utils.js';
import { saveDesktopComposerDraft } from '../../../features/chat/composer-drafts.js';
import { registerReloadBlocker } from '../../../features/chat/app-reload-coordinator.js';
import { addProcessEntry } from '../runtime.js';
import { realtimeVoiceRepliesEnabled, realtimeVoiceStarting, setRegularVoiceControlsVisible } from './settings.js';
import { sendChat } from '../composer/send.js';
import { resizeChatInput, updateDesktopComposerSendButton } from '../composer/composer-input.js';
import { blobToBase64 } from '../creative/export.js';
import { getProviderInfo, voiceSttProvider } from './provider-controls.js';
import { showDesktopVoiceStatus, syncDesktopVoiceOrb } from './orb.js';
import { getRealtimeWakeGate, handleVoiceWakeGateTranscript, resetRealtimeSessionWakePhrase, stopRealtimeVoicePlayback } from './realtime-control.js';
import { toggleRealtimeVoiceReplies } from './speech-output.js';

async function toggleUnifiedDesktopComposerDictation(inputId, button = null) {
  const input = document.getElementById(String(inputId || '').trim());
  if (!input) return;
  const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SpeechRecognition) {
    showToast('Speech unavailable', 'This browser does not expose speech dictation.', 'error');
    return;
  }
  const states = window.__promUnifiedDesktopDictationStates || (window.__promUnifiedDesktopDictationStates = {});
  const key = String(inputId || '').trim();
  const existing = states[key];
  if (existing?.recognition) {
    existing.active = false;
    try { existing.recognition.stop(); } catch {}
    delete states[key];
    button?.classList.remove('recording', 'active');
    return;
  }
  const recognition = new SpeechRecognition();
  const state = { recognition, active: true };
  states[key] = state;
  recognition.lang = voiceInput.language();
  recognition.interimResults = false;
  recognition.continuous = false;
  button?.classList.add('recording', 'active');
  recognition.onresult = (event) => {
    const transcript = Array.from(event.results || [])
      .map((result) => String(result?.[0]?.transcript || ''))
      .join(' ')
      .trim();
    if (!transcript || !state.active) return;
    const current = String(input.value || '').trimEnd();
    input.value = `${current}${current ? ' ' : ''}${transcript}`;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.focus();
  };
  recognition.onerror = (event) => {
    if (!state.active) return;
    const error = String(event?.error || 'unknown');
    if (!['no-speech', 'aborted'].includes(error)) showToast('Dictation error', error === 'not-allowed' ? 'Microphone permission was denied.' : 'Could not transcribe that recording.', 'error');
  };
  recognition.onend = () => {
    if (states[key] === state) delete states[key];
    button?.classList.remove('recording', 'active');
  };
  try {
    await voiceInput.startRecognition(recognition);
  } catch (err) {
    delete states[key];
    button?.classList.remove('recording', 'active');
    showToast('Dictation unavailable', err?.message || 'Could not start dictation.', 'error');
  }
}
export let voiceRecognition = null;
export let voiceDictationActive = false;
let voiceDictationEnabled = false;
let voiceDictationBaseText = '';
let voiceDictationFinalText = '';
let composerTranscriptionRecognition = null;
let composerTranscriptionEnabled = false;
let composerTranscriptionGeneration = 0;
let composerTranscriptionRestartTimer = null;
let composerTranscriptionBaseText = '';
let composerTranscriptionFinalText = '';
export let voiceRepliesEnabled = false;
export let backendVoiceRecorder = null;
let backendVoiceChunks = [];
let backendVoiceMimeType = 'audio/webm';
let xaiStreamingDictationConnection = null;
let xaiStreamingDictationFinalText = '';
let xaiStreamingDictationInterimText = '';
// Update reloads wait while dictation/recording/live voice runs.
registerReloadBlocker(() => composerTranscriptionEnabled || voiceDictationEnabled || !!backendVoiceRecorder
  || !!xaiStreamingDictationConnection || realtimeVoiceStarting || realtimeVoiceRepliesEnabled);

function writeComposerTranscription(interimText = '') {
  const input = document.getElementById('chat-input');
  if (!input) return;
  const pieces = [composerTranscriptionBaseText, composerTranscriptionFinalText, interimText]
    .map((part) => String(part || '').trim())
    .filter(Boolean);
  input.value = pieces.join(pieces.length > 1 ? ' ' : '');
  saveDesktopComposerDraft(input);
  resizeChatInput(input);
}

export function stopComposerTranscription(options = {}) {
  composerTranscriptionEnabled = false;
  composerTranscriptionGeneration += 1;
  if (composerTranscriptionRestartTimer) clearTimeout(composerTranscriptionRestartTimer);
  composerTranscriptionRestartTimer = null;
  const recognition = composerTranscriptionRecognition;
  composerTranscriptionRecognition = null;
  try { recognition?.stop?.(); } catch {
    try { recognition?.abort?.(); } catch {}
  }
  const btn = document.getElementById('chat-voice-btn');
  btn?.classList.remove('recording', 'active');
  btn?.setAttribute('aria-label', 'Dictate message');
  if (options.refocus !== false) document.getElementById('chat-input')?.focus();
}

async function startComposerTranscriptionCycle(Recognition) {
  if (!composerTranscriptionEnabled || composerTranscriptionRecognition) return;
  try {
    const recognition = new Recognition();
    const generation = composerTranscriptionGeneration;
    composerTranscriptionRecognition = recognition;
    recognition.lang = voiceInput.language();
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.onstart = () => {
      if (generation !== composerTranscriptionGeneration) return;
      const btn = document.getElementById('chat-voice-btn');
      btn?.classList.add('recording', 'active');
      btn?.setAttribute('aria-label', 'Stop dictation');
    };
    recognition.onresult = (event) => {
      if (generation !== composerTranscriptionGeneration) return;
      let interimText = '';
      for (let i = event.resultIndex; i < event.results.length; i += 1) {
        const transcript = String(event.results[i]?.[0]?.transcript || '').trim();
        if (!transcript) continue;
        if (event.results[i].isFinal) composerTranscriptionFinalText = `${composerTranscriptionFinalText} ${transcript}`.trim();
        else interimText = `${interimText} ${transcript}`.trim();
      }
      writeComposerTranscription(interimText);
    };
    recognition.onerror = (event) => {
      if (generation !== composerTranscriptionGeneration) return;
      const error = String(event?.error || 'unknown');
      if (['not-allowed', 'service-not-allowed', 'audio-capture'].includes(error)) {
        stopComposerTranscription({ refocus: false });
        showToast(error === 'audio-capture' ? 'The microphone is not available.' : 'Microphone permission was denied.', '', 'error');
      } else if (!['no-speech', 'aborted'].includes(error)) {
        console.warn('[composer dictation] speech recognition error:', error);
      }
    };
    recognition.onend = () => {
      if (generation !== composerTranscriptionGeneration) return;
      if (composerTranscriptionRecognition === recognition) composerTranscriptionRecognition = null;
      if (!composerTranscriptionEnabled) return;
      composerTranscriptionRestartTimer = setTimeout(() => {
        composerTranscriptionRestartTimer = null;
        startComposerTranscriptionCycle(Recognition);
      }, 140);
    };
    await voiceInput.startRecognition(recognition);
  } catch (err) {
    composerTranscriptionRecognition = null;
    composerTranscriptionEnabled = false;
    document.getElementById('chat-voice-btn')?.classList.remove('recording', 'active');
    showToast('Dictation could not start', String(err?.message || err), 'error');
  }
}

function toggleComposerTranscription() {
  const Recognition = getSpeechRecognitionCtor();
  if (!Recognition) {
    showToast('Voice dictation unavailable', 'This browser does not expose SpeechRecognition.', 'error');
    return;
  }
  if (composerTranscriptionEnabled) {
    stopComposerTranscription();
    return;
  }
  composerTranscriptionBaseText = String(document.getElementById('chat-input')?.value || '').trim();
  composerTranscriptionFinalText = '';
  composerTranscriptionEnabled = true;
  composerTranscriptionGeneration += 1;
  showToast('Listening', 'Dictation is writing into the chat box. Use Send when ready.', 'info', 2000);
  startComposerTranscriptionCycle(Recognition);
}

function setVoiceDictationState(active) {
  voiceDictationActive = !!active && voiceDictationEnabled;
  setUnifiedVoiceButtonState();
}

export function setUnifiedVoiceButtonState() {
  const btn = document.getElementById('chat-voice-btn');
  if (!btn) return;
  // When Realtime is active this becomes its explicit, visible exit control.
  const realtimeActive = realtimeVoiceStarting || realtimeVoiceRepliesEnabled;
  btn.classList.toggle('voice-mode-active', realtimeActive);
  if (realtimeActive) {
    btn.classList.remove('recording', 'active', 'silent', 'unconfigured');
    btn.dataset.voiceMode = 'openai_realtime';
    btn.title = realtimeVoiceStarting ? 'Cancel realtime voice' : 'Exit realtime voice';
    btn.setAttribute('aria-label', btn.title);
    updateDesktopComposerSendButton();
    syncDesktopVoiceOrb();
    return;
  }
  // The composer mic remains the lightweight browser transcription control
  // while Realtime is off.
  btn.classList.toggle('recording', composerTranscriptionEnabled && !!composerTranscriptionRecognition);
  btn.classList.toggle('active', composerTranscriptionEnabled);
  btn.classList.remove('silent', 'unconfigured');
  btn.dataset.voiceMode = 'browser';
  btn.title = composerTranscriptionEnabled ? 'Stop dictation' : 'Dictate message';
  btn.setAttribute('aria-label', btn.title);
  updateDesktopComposerSendButton();
  syncDesktopVoiceOrb();
}

function writeDictationTranscript(interimText = '') {
  const input = document.getElementById('chat-input');
  if (!input) return;
  const pieces = [voiceDictationBaseText, voiceDictationFinalText, interimText]
    .map((part) => String(part || '').trim())
    .filter(Boolean);
  input.value = pieces.join(pieces.length > 1 ? ' ' : '');
  saveDesktopComposerDraft(input);
  resizeChatInput(input);
}

function appendDictationText(text) {
  if (!voiceDictationEnabled) return;
  const input = document.getElementById('chat-input');
  const gateResult = handleVoiceWakeGateTranscript(text, { source: 'regular_voice' });
  if (gateResult.handled) return;
  const transcript = String(gateResult.text || '').trim();
  if (!input || !transcript) return;
  const current = String(input.value || '').trim();
  input.value = current ? `${current} ${transcript}` : transcript;
  saveDesktopComposerDraft(input);
  resizeChatInput(input);
  input.focus();
  submitVoiceCommandIfPresent();
}

export function extractVoiceSubmitCommand(value) {
  const source = String(value || '').replace(/\s+/g, ' ').trim();
  if (!source) return { text: '', shouldSubmit: false };
  const commandPattern = /(?:[,.!?;:]\s*|\s+)(?:please\s+)?(?:send(?:\s+(?:it|this|that|message))?|submit(?:\s+(?:it|this|that|message))?|go ahead and send(?:\s+(?:it|this|that|message))?)$/i;
  const match = source.match(commandPattern);
  if (!match) return { text: source, shouldSubmit: false };
  return {
    text: source.slice(0, match.index).replace(/[,\s]+$/g, '').trim(),
    shouldSubmit: true,
  };
}

function submitVoiceCommandIfPresent() {
  if (!voiceDictationEnabled) return false;
  const input = document.getElementById('chat-input');
  if (!input) return false;
  const parsed = extractVoiceSubmitCommand(input.value);
  if (!parsed.shouldSubmit || !parsed.text) return false;
  input.value = parsed.text;
  resizeChatInput(input);
  if (voiceRecognition) {
    try { voiceRecognition.stop(); } catch {}
  }
  setTimeout(() => {
    const result = sendChat(null, { voiceAgentHandoff: true, voiceSource: 'desktop_regular_voice' });
    if (result?.catch) result.catch((err) => showToast('Voice send failed', String(err?.message || err), 'error'));
  }, 0);
  voiceDictationEnabled = false;
  resetRealtimeSessionWakePhrase({ clearInput: false });
  setRegularVoiceControlsVisible(false);
  return true;
}

function getRecorderMimeType() {
  const candidates = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'];
  return candidates.find((type) => window.MediaRecorder?.isTypeSupported?.(type)) || '';
}

async function toggleBrowserDictation() {
  const Recognition = getSpeechRecognitionCtor();
  if (!Recognition) {
    showDesktopVoiceStatus('Voice dictation unavailable', 'This browser does not expose SpeechRecognition.', 'error');
    return;
  }

  if (voiceRecognition) { try { voiceRecognition.stop(); } catch {} return; }
  const epoch = dictationEpoch;
  const sessionId = window.activeChatSessionId;
  let submitted = false;
  const input = document.getElementById('chat-input');
  voiceDictationBaseText = String(input?.value || '').trim();
  voiceDictationFinalText = '';
  voiceRecognition = new Recognition();
  voiceRecognition.continuous = true;
  voiceRecognition.interimResults = true;
  voiceRecognition.lang = voiceInput.language();
  voiceRecognition.onstart = () => {
    if (!voiceDictationEnabled) {
      try { voiceRecognition?.stop?.(); } catch {}
      return;
    }
    stopRealtimeVoicePlayback({ recordInterrupt: true, reason: 'dictation_started' });
    setVoiceDictationState(true);
    showDesktopVoiceStatus('Listening', 'Dictation is writing into the chat box.', 'info', 1800);
  };
  voiceRecognition.onerror = (event) => {
    const message = event?.error ? `Speech recognition error: ${event.error}` : 'Speech recognition stopped.';
    showDesktopVoiceStatus('Dictation stopped', message, 'error');
  };
  voiceRecognition.onend = () => {
    setVoiceDictationState(false);
    voiceRecognition = null;
    if (voiceDictationEnabled) writeDictationTranscript('');
  };
  voiceRecognition.onresult = (event) => {
    if (!voiceDictationEnabled || submitted || epoch !== dictationEpoch || sessionId !== window.activeChatSessionId) return;
    let interim = '';
    let sawFinal = false;
    for (let i = event.resultIndex; i < event.results.length; i += 1) {
      const transcript = String(event.results[i]?.[0]?.transcript || '').trim();
      if (!transcript) continue;
      stopRealtimeVoicePlayback({ recordInterrupt: true, reason: 'dictation_transcribing' });
      if (event.results[i].isFinal) {
        const gateResult = handleVoiceWakeGateTranscript(transcript, { source: 'browser_voice' });
        if (!gateResult.handled && gateResult.text) {
          voiceDictationFinalText = `${voiceDictationFinalText} ${gateResult.text}`.trim();
          sawFinal = true;
        }
      } else {
        if (!getRealtimeWakeGate()) interim = `${interim} ${transcript}`.trim();
      }
    }
    writeDictationTranscript(interim);
    // Composer dictation only writes text; it never starts a spoken chat turn.
  };
  try {
    await voiceInput.startRecognition(voiceRecognition);
  } catch (err) {
    setVoiceDictationState(false);
    showDesktopVoiceStatus('Dictation could not start', String(err?.message || err), 'error');
  }
}

export async function stopBackendDictation() {
  if (xaiStreamingDictationConnection) {
    stopXaiStreamingDictation(false);
    return;
  }
  if (!backendVoiceRecorder) return;
  try { backendVoiceRecorder.stop(); } catch {}
  try { backendVoiceRecorder.stream?.getTracks?.().forEach((track) => track.stop()); } catch {}
}

function buildGatewayWsUrl(path, params = {}) {
  const url = new URL(path, location.origin);
  url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  try {
    const token = localStorage.getItem('pm_device_token');
    if (token) url.searchParams.set('pt', token);
  } catch {}
  for (const [key, value] of Object.entries(params || {})) {
    if (value == null || value === '') continue;
    url.searchParams.set(key, String(value));
  }
  return url.toString();
}

export function downsampleFloat32ToInt16(input, inputRate, outputRate) {
  if (!input?.length) return new Int16Array(0);
  const ratio = inputRate && outputRate && inputRate !== outputRate ? inputRate / outputRate : 1;
  const length = ratio === 1 ? input.length : Math.max(1, Math.round(input.length / ratio));
  const output = new Int16Array(length);
  for (let i = 0; i < length; i += 1) {
    let sample = 0;
    if (ratio === 1) {
      sample = input[i] || 0;
    } else {
      const start = Math.floor(i * ratio);
      const end = Math.min(input.length, Math.floor((i + 1) * ratio));
      let sum = 0;
      let count = 0;
      for (let j = start; j < end; j += 1) {
        sum += input[j] || 0;
        count += 1;
      }
      sample = count ? sum / count : input[start] || 0;
    }
    sample = Math.max(-1, Math.min(1, sample));
    output[i] = sample < 0 ? sample * 0x8000 : sample * 0x7fff;
  }
  return output;
}

function writeXaiStreamingDictationTranscript() {
  writeDictationTranscript(xaiStreamingDictationInterimText);
}

function appendXaiStreamingDictationEvent(event) {
  const text = String(event?.text || event?.transcript || event?.channel?.text || '').replace(/\s+/g, ' ').trim();
  if (!text) return;
  if (event?.is_final === true || event?.speech_final === true || event?.type === 'transcript.done') {
    const gateResult = handleVoiceWakeGateTranscript(text, { source: 'xai_streaming_voice' });
    if (gateResult.handled) {
      xaiStreamingDictationFinalText = '';
      xaiStreamingDictationInterimText = '';
      voiceDictationFinalText = '';
      writeXaiStreamingDictationTranscript();
      return;
    }
    xaiStreamingDictationFinalText = gateResult.text || text;
    xaiStreamingDictationInterimText = '';
  } else {
    xaiStreamingDictationInterimText = getRealtimeWakeGate() ? '' : text;
  }
  voiceDictationFinalText = xaiStreamingDictationFinalText;
  writeXaiStreamingDictationTranscript();
}

async function startXaiStreamingDictation() {
  if (!navigator.mediaDevices?.getUserMedia || typeof WebSocket === 'undefined' || !(window.AudioContext || window.webkitAudioContext)) {
    return toggleBackendDictationFallback();
  }
  const selected = getProviderInfo('stt', 'xai');
  if (!selected?.configured) {
    showDesktopVoiceStatus('Voice provider not configured', `${selected?.label || 'xAI / Grok'} needs its API key on the gateway.`, 'error');
    return;
  }
  const startedAt = Date.now();
  const input = document.getElementById('chat-input');
  voiceDictationBaseText = String(input?.value || '').trim();
  voiceDictationFinalText = '';
  xaiStreamingDictationFinalText = '';
  xaiStreamingDictationInterimText = '';
  const stream = await voiceInput.capture({ audio: true });
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  const audioContext = new AudioCtx({ sampleRate: 16000 });
  const source = audioContext.createMediaStreamSource(stream);
  const processor = audioContext.createScriptProcessor(2048, 1, 1);
  const mutedGain = audioContext.createGain();
  mutedGain.gain.value = 0;
  const sampleRate = Math.round(audioContext.sampleRate || 16000);
  const ws = new WebSocket(buildGatewayWsUrl('/api/voice/xai/stt-stream', {
    sample_rate: sampleRate,
    language: navigator.language?.split('-')?.[0] || 'en',
    endpointing: 120,
  }));
  ws.binaryType = 'arraybuffer';
  xaiStreamingDictationConnection = { ws, stream, audioContext, source, processor, mutedGain, stopping: false };
  setVoiceDictationState(true);
  voiceDictationEnabled = true;
  let ready = false;
  let fellBack = false;
  const fallbackToBatch = async (reason) => {
    if (fellBack || !xaiStreamingDictationConnection) return;
    fellBack = true;
    console.warn('[voice] xAI streaming dictation fallback:', reason);
    stopXaiStreamingDictation(true);
    voiceDictationEnabled = true;
    voiceRepliesEnabled = true;
    showDesktopVoiceStatus('xAI streaming unavailable', 'Using standard xAI transcription instead. Your microphone is still ready.', 'warning', 7000);
    await toggleBackendDictationFallback();
  };
  const readyTimeout = setTimeout(() => {
    if (!ready) fallbackToBatch('xAI streaming STT did not become ready');
  }, 2800);
  ws.addEventListener('message', (event) => {
    let data = null;
    try { data = JSON.parse(event.data); } catch { return; }
    const type = String(data?.type || '');
    if (type === 'transcript.created') {
      ready = true;
      clearTimeout(readyTimeout);
      addProcessEntry?.('info', `xAI streaming STT ready in ${Date.now() - startedAt}ms.`);
      return;
    }
    if (type === 'transcript.partial' || type === 'transcript.done') {
      appendXaiStreamingDictationEvent(data);
      if (type === 'transcript.done') submitVoiceCommandIfPresent();
      return;
    }
    if (type === 'error') {
      fallbackToBatch(data?.error?.message || data?.error || 'xAI streaming error');
    }
  });
  ws.addEventListener('error', () => fallbackToBatch('websocket_error'));
  ws.addEventListener('close', () => {
    clearTimeout(readyTimeout);
    if (!ready && !fellBack) fallbackToBatch('websocket_closed_before_ready');
  });
  processor.onaudioprocess = (event) => {
    if (!xaiStreamingDictationConnection || xaiStreamingDictationConnection.stopping || ws.readyState !== WebSocket.OPEN) return;
    const inputData = event.inputBuffer.getChannelData(0);
    const pcm = downsampleFloat32ToInt16(inputData, audioContext.sampleRate || sampleRate, sampleRate);
    if (pcm.byteLength > 0) {
      try { ws.send(pcm.buffer); } catch {}
    }
  };
  source.connect(processor);
  processor.connect(mutedGain);
  mutedGain.connect(audioContext.destination);
  await audioContext.resume?.();
}

function stopXaiStreamingDictation(abort = false) {
  const conn = xaiStreamingDictationConnection;
  xaiStreamingDictationConnection = null;
  if (!conn) return;
  conn.stopping = true;
  try { conn.processor?.disconnect?.(); } catch {}
  try { conn.source?.disconnect?.(); } catch {}
  try { conn.mutedGain?.disconnect?.(); } catch {}
  try { conn.stream?.getTracks?.().forEach((track) => track.stop()); } catch {}
  try { conn.audioContext?.close?.(); } catch {}
  if (abort) {
    try { conn.ws?.close?.(); } catch {}
    setVoiceDictationState(false);
    return;
  }
  try { conn.ws?.send?.(JSON.stringify({ type: 'audio.done' })); } catch {}
  setTimeout(() => {
    try { conn.ws?.close?.(); } catch {}
    voiceDictationFinalText = xaiStreamingDictationFinalText || xaiStreamingDictationInterimText || voiceDictationFinalText;
    writeDictationTranscript('');
    submitVoiceCommandIfPresent();
    setVoiceDictationState(false);
  }, 450);
}

async function toggleBackendDictationFallback() {
  return toggleBackendDictation({ forceBatch: true });
}

export let dictationEpoch = 0;
async function transcribeBackendRecording(blob, recordingContext) {
  if (!recordingContext || !voiceDictationEnabled) return;
  const { epoch, sessionId } = recordingContext;
  if (epoch !== dictationEpoch || sessionId !== window.activeChatSessionId) return;
  const provider = recordingContext.provider;
  if (!['openai','xai','auto'].includes(provider)) throw Error('Choose a transcription provider first.');
  const audioBase64 = await blobToBase64(blob);
  if (epoch !== dictationEpoch || sessionId !== window.activeChatSessionId || !voiceDictationEnabled) return;
  const response = await fetch('/api/voice/transcribe', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      provider,
      transcriptionRevision: recordingContext.transcriptionRevision,
      audioBase64,
      mimeType: blob.type || backendVoiceMimeType || 'audio/webm',
      filename: `prometheus-voice-${Date.now()}.webm`,
      language: navigator.language?.split('-')?.[0] || undefined,
    }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data?.success === false) throw new Error(data?.error || `Transcription failed (${response.status})`);
  if (epoch !== dictationEpoch || sessionId !== window.activeChatSessionId || !voiceDictationEnabled) return;
  appendDictationText(data.text || '');
  if (data.text) showDesktopVoiceStatus('Transcribed', `${data.provider === 'xai' ? 'xAI' : 'OpenAI'} wrote into the chat box.`, 'success', 1800);
  else showDesktopVoiceStatus('No speech detected', '', 'info', 1800);
}

async function toggleBackendDictation(options = {}) {
  if ((backendVoiceRecorder || xaiStreamingDictationConnection) && voiceDictationActive) {
    await stopBackendDictation();
    return;
  }
  if (voiceSttProvider === 'xai' && options.forceBatch !== true) {
    try {
      await startXaiStreamingDictation();
      return;
    } catch (err) {
      console.warn('[voice] xAI streaming dictation failed, falling back to batch STT', err);
      showDesktopVoiceStatus('xAI streaming unavailable', 'Using standard xAI transcription instead. Your microphone is still ready.', 'warning', 7000);
    }
  }
  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
    showDesktopVoiceStatus('Voice recording unavailable', 'This browser cannot record microphone audio for backend STT.', 'error');
    return;
  }
  const selected = getProviderInfo('stt', voiceSttProvider);
  if (voiceSttProvider !== 'auto' && voiceSttProvider !== 'browser' && !selected?.configured) {
    showDesktopVoiceStatus('Voice provider not configured', `${selected?.label || voiceSttProvider} needs its API key on the gateway.`, 'error');
    return;
  }
  const epoch = dictationEpoch, sessionId = window.activeChatSessionId;
  const pinned = ['xai','openai'].includes(voiceSttProvider) ? voiceSttProvider : '';
  const route = pinned ? {mode:pinned} : (await api('/api/voice/transcription-choice',{cache:'no-store'}))?.choice;
  if (!route || (!pinned && !route.revision)) {
    showDesktopVoiceStatus('Choose a transcription provider', 'Open Settings → Voice before recording. No audio was sent.', 'info');
    return;
  }
  if (!voiceDictationEnabled || epoch !== dictationEpoch || sessionId !== window.activeChatSessionId) return;
  const routeLabel = route.mode === 'auto' ? 'OpenAI, then xAI if needed' : route.mode === 'xai' ? 'xAI' : 'OpenAI';
  const transcription = Object.freeze({ provider:route.mode, transcriptionRevision:route.revision });
  const recordingContext = Object.freeze({ sessionId: window.activeChatSessionId, epoch: dictationEpoch });
  const stream = await voiceInput.capture({ audio: true });
  if (!voiceDictationEnabled || recordingContext.epoch !== dictationEpoch || recordingContext.sessionId !== window.activeChatSessionId) {
    try { stream.getTracks().forEach((track) => track.stop()); } catch {}
    return;
  }
  stopRealtimeVoicePlayback({ recordInterrupt: true, reason: 'backend_dictation_started' });
  const chunks = [];
  const mimeType = getRecorderMimeType();
  backendVoiceChunks = chunks;
  backendVoiceMimeType = mimeType;
  const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
  backendVoiceRecorder = recorder;
  recorder.ondataavailable = (event) => {
    if (voiceDictationEnabled && event.data && event.data.size > 0) chunks.push(event.data);
  };
  recorder.onerror = (event) => {
    showDesktopVoiceStatus('Recording failed', String(event?.error?.message || event?.error || 'Unknown recording error'), 'error');
  };
  recorder.onstop = async () => {
    if (backendVoiceRecorder === recorder) {
      backendVoiceChunks = [];
      backendVoiceRecorder = null;
      setVoiceDictationState(false);
    }
    try { recorder.stream?.getTracks?.().forEach((track) => track.stop()); } catch {}
    if (!voiceDictationEnabled || recordingContext.epoch !== dictationEpoch || recordingContext.sessionId !== window.activeChatSessionId) return;
    if (!chunks.length) return;
    const blob = new Blob(chunks, { type: mimeType || 'audio/webm' });
    try {
      showDesktopVoiceStatus('Transcribing', `Sending audio to ${routeLabel}.`, 'info', 1600);
      await transcribeBackendRecording(blob, Object.freeze({ ...recordingContext, ...transcription }));
    } catch (err) {
      showDesktopVoiceStatus('Transcription failed', String(err?.message || err), 'error');
    }
  };
  recorder.start();
  setVoiceDictationState(true);
  showDesktopVoiceStatus('Recording', `Tap the mic again to transcribe with ${routeLabel}.`, 'info', 2200);
}

function toggleVoiceDictation() {
  // Voice mode is always the live realtime agent. Composer dictation has its own control.
  toggleRealtimeVoiceReplies().catch((error) => showDesktopVoiceStatus('Voice unavailable', String(error?.message || error), 'error'));
}
window.toggleUnifiedDesktopComposerDictation = toggleUnifiedDesktopComposerDictation;
window.toggleVoiceDictation = toggleVoiceDictation;
window.toggleComposerTranscription = toggleComposerTranscription;
window.stopComposerTranscription = stopComposerTranscription;

// Imports are read-only bindings, so other modules change this state through its owner.
export function setDictationEpoch(value) { return (dictationEpoch = value); }
export function setVoiceRepliesEnabled(value) { return (voiceRepliesEnabled = value); }
