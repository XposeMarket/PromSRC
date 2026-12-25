// Realtime transcription, draft recognition and hold-space input.
import { voiceInput } from '../../../voice/voice-input.js';
import { getSpeechRecognitionCtor } from '../../../voice/desktop-voice-state.js';
import { showToast } from '../../../utils.js';
import { enqueueVoicePendingTurn } from './pending-turns.js';
import { realtimeAllowsAutoSubmit, realtimeUsesHoldSpace, realtimeVoiceModeEpoch, realtimeVoiceRepliesEnabled } from './settings.js';
import { extractVoiceSubmitCommand } from './dictation.js';
import { resizeChatInput } from '../composer/composer-input.js';
import { updateDesktopVoiceOrbTranscript } from './orb.js';
import {
  activateRealtimeWakeGate, clearRealtimeWakeGate, extractRealtimeClientSecret, getRealtimeWakeGate, handleRealtimeControlCommand,
  hasRealtimeAssistantEchoMemory, isRealtimeAssistantEchoTranscript, isRealtimeBargeInTranscript, logDesktopVoiceLatency,
  parseRealtimeControlCommand, parseRealtimeWakeGateCommand, prefetchRealtimeVoiceWorkerContextPacket,
  setRealtimeDictationRecordingState, setRealtimeSessionWakePhrase, shouldSuppressRealtimeAssistantEchoInput,
  splitRealtimeWakePhraseRemainder, stopRealtimeVoicePlayback,
} from './realtime-control.js';
import { appendRealtimeAgentTranscriptDelta, isVoiceAgentRealtimeMode } from './agent-session.js';
import { pttRealtimeAgentPress, pttRealtimeAgentRelease } from './agent-events.js';
import { assignPendingChatFiles, pendingChatFiles, renderChatFilePills } from '../composer/attachments.js';

document.addEventListener('keydown', handleRealtimeSpaceKeydown, true);
document.addEventListener('keyup', handleRealtimeSpaceKeyup, true);
export let realtimeHoldSpaceActive = false;
export let realtimeDictationConnection = null;
let realtimeDictationConnecting = null;
let realtimeDictationRecording = false;
let realtimeDictationBaseText = '';
let realtimeDictationFinalText = '';
let realtimeDictationDeltas = new Map();
let realtimeDictationSubmitChain = Promise.resolve();
let realtimeDictationLastSubmittedText = '';
let realtimeDictationSubmitTimer = null;
let realtimeDictationCompletedItemIds = new Set();
let realtimeDictationRecentSubmitKeys = new Map();
let realtimeDictationFallbackTimer = null;
let realtimeDictationUtteranceSeq = 0;
let realtimeDictationSubmittedUtteranceSeq = -1;
let realtimeDictationSubmittedUtteranceUntil = 0;
let realtimeDictationUtteranceStartedAt = 0;
let realtimeDictationFirstDeltaLogged = false;
let realtimeDraftRecognition = null;
let realtimeDraftFinalText = '';
let realtimeDraftInterimText = '';
let realtimeDraftStartedAt = 0;

export function resetRealtimeDictationTranscript(options = {}) {
  const input = document.getElementById('chat-input');
  realtimeDictationBaseText = options.baseFromInput === true ? String(input?.value || '').trim() : '';
  realtimeDictationFinalText = '';
  realtimeDictationDeltas = new Map();
  realtimeDraftFinalText = '';
  realtimeDraftInterimText = '';
  realtimeDictationLastSubmittedText = '';
  realtimeDictationUtteranceStartedAt = 0;
  realtimeDictationFirstDeltaLogged = false;
  if (realtimeDictationSubmitTimer) clearTimeout(realtimeDictationSubmitTimer);
  realtimeDictationSubmitTimer = null;
  if (realtimeDictationFallbackTimer) clearTimeout(realtimeDictationFallbackTimer);
  realtimeDictationFallbackTimer = null;
  updateDesktopVoiceOrbTranscript('', realtimeVoiceRepliesEnabled ? 'Listening…' : '');
}

function resetRealtimeDictationEventDedupe() {
  realtimeDictationCompletedItemIds = new Set();
  realtimeDictationRecentSubmitKeys = new Map();
  realtimeDictationUtteranceSeq = 0;
  realtimeDictationSubmittedUtteranceSeq = -1;
  realtimeDictationSubmittedUtteranceUntil = 0;
}

function normalizeRealtimeTranscriptKey(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[\s.,!?;:'"()[\]{}-]+/g, ' ')
    .trim();
}

function hasRecentRealtimeTranscriptSubmit(key, now = Date.now()) {
  const normalized = normalizeRealtimeTranscriptKey(key);
  if (!normalized) return false;
  const maxAgeMs = 12000;
  for (const [existingKey, submittedAt] of realtimeDictationRecentSubmitKeys.entries()) {
    if (now - submittedAt > maxAgeMs) realtimeDictationRecentSubmitKeys.delete(existingKey);
  }
  const previous = realtimeDictationRecentSubmitKeys.get(normalized) || 0;
  if (previous && now - previous <= maxAgeMs) return true;
  realtimeDictationRecentSubmitKeys.set(normalized, now);
  return false;
}

function isRecentRealtimeTranscriptSubmit(key, now = Date.now()) {
  const normalized = normalizeRealtimeTranscriptKey(key);
  if (!normalized) return false;
  const submittedAt = realtimeDictationRecentSubmitKeys.get(normalized) || 0;
  return !!submittedAt && now - submittedAt <= 12000;
}

function writeRealtimeDictationTranscript() {
  if (!realtimeVoiceRepliesEnabled) return;
  if (shouldSuppressRealtimeAssistantEchoInput()) return;
  const input = document.getElementById('chat-input');
  if (!input) return;
  const interimText = Array.from(realtimeDictationDeltas.values()).join(' ').replace(/\s+/g, ' ').trim();
  const draftText = [realtimeDraftFinalText, realtimeDraftInterimText].filter(Boolean).join(' ').trim();
  const pieces = [realtimeDictationBaseText, realtimeDictationFinalText, interimText || draftText]
    .map((part) => String(part || '').trim())
    .filter(Boolean);
  input.value = pieces.join(pieces.length > 1 ? ' ' : '');
  resizeChatInput(input);
  updateDesktopVoiceOrbTranscript(input.value, 'Listening…');
}

export function getRealtimeDictationComposerText() {
  const interimText = Array.from(realtimeDictationDeltas.values()).join(' ').replace(/\s+/g, ' ').trim();
  const draftText = [realtimeDraftFinalText, realtimeDraftInterimText].filter(Boolean).join(' ').trim();
  return [realtimeDictationBaseText, realtimeDictationFinalText, interimText || draftText]
    .map((part) => String(part || '').trim())
    .filter(Boolean)
    .join(' ')
    .trim();
}

function appendRealtimeCompletedTranscript(itemId, transcript) {
  const text = String(transcript || '').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  if (itemId && realtimeDictationCompletedItemIds.has(itemId)) return '';
  if (itemId) realtimeDictationCompletedItemIds.add(itemId);
  if (itemId) realtimeDictationDeltas.delete(itemId);
  realtimeDictationFinalText = [realtimeDictationFinalText, text].filter(Boolean).join(' ').trim();
  writeRealtimeDictationTranscript();
  return text;
}

function submitRealtimeDictationTranscript(sourceKey = '', messageOverride = '') {
  if (!realtimeVoiceRepliesEnabled) return;
  if (realtimeDictationSubmitTimer) clearTimeout(realtimeDictationSubmitTimer);
  realtimeDictationSubmitTimer = null;
  if (realtimeDictationFallbackTimer) clearTimeout(realtimeDictationFallbackTimer);
  realtimeDictationFallbackTimer = null;
  const input = document.getElementById('chat-input');
  const message = String(messageOverride || input?.value || '').trim();
  if (!message) return;
  if (message === realtimeDictationLastSubmittedText) return;
  if (hasRecentRealtimeTranscriptSubmit(sourceKey || message)) return;
  hasRecentRealtimeTranscriptSubmit(message);
  realtimeDictationLastSubmittedText = message;
  realtimeDictationSubmittedUtteranceSeq = realtimeDictationUtteranceSeq;
  realtimeDictationSubmittedUtteranceUntil = Date.now() + 900;
  realtimeDictationBaseText = '';
  realtimeDictationFinalText = '';
  realtimeDictationDeltas = new Map();
  realtimeDraftFinalText = '';
  realtimeDraftInterimText = '';
  if (input) {
    input.value = '';
    resizeChatInput(input);
  }
  const filesForTurn = Array.isArray(pendingChatFiles) && pendingChatFiles.length ? pendingChatFiles.slice() : [];
  if (filesForTurn.length) {
    assignPendingChatFiles([]);
    renderChatFilePills();
  }
  try {
    enqueueVoicePendingTurn(message, filesForTurn, 'realtime_voice');
    resetRealtimeDictationTranscript();
  } catch (err) {
    showToast('Realtime send failed', String(err?.message || err), 'error');
  }
}

function submitRealtimeDictationIfReady(sourceKey = '', messageOverride = '', options = {}) {
  if (!realtimeVoiceRepliesEnabled) return false;
  if (shouldSuppressRealtimeAssistantEchoInput() && options.force !== true) return false;
  const message = String(messageOverride || getRealtimeDictationComposerText()).trim();
  if (!message) return false;
  const parsed = extractVoiceSubmitCommand(message);
  if (parsed.shouldSubmit && parsed.text) {
    submitRealtimeDictationTranscript(sourceKey || parsed.text, parsed.text);
    return true;
  }
  if (options.force === true || realtimeAllowsAutoSubmit()) {
    submitRealtimeDictationTranscript(sourceKey || message, message);
    return true;
  }
  return false;
}

function scheduleRealtimeDictationFallbackSubmit(delayMs = 1300) {
  if (realtimeDictationFallbackTimer) clearTimeout(realtimeDictationFallbackTimer);
  if (!realtimeVoiceRepliesEnabled) {
    realtimeDictationFallbackTimer = null;
    return;
  }
  if (shouldSuppressRealtimeAssistantEchoInput()) {
    realtimeDictationFallbackTimer = null;
    return;
  }
  if (!realtimeAllowsAutoSubmit()) {
    realtimeDictationFallbackTimer = null;
    return;
  }
  realtimeDictationFallbackTimer = setTimeout(() => {
    realtimeDictationFallbackTimer = null;
    if (!realtimeVoiceRepliesEnabled) return;
    if (shouldSuppressRealtimeAssistantEchoInput()) return;
    if (getRealtimeWakeGate()) return;
    const text = getRealtimeDictationComposerText();
    if (!text) return;
    submitRealtimeDictationIfReady(text, text);
  }, Math.max(0, Number(delayMs) || 0));
}

function realtimeCurrentUtteranceRecentlySubmitted() {
  return realtimeDictationSubmittedUtteranceSeq === realtimeDictationUtteranceSeq
    && Date.now() < realtimeDictationSubmittedUtteranceUntil;
}

function beginImplicitRealtimeUtteranceIfSubmitted() {
  if (realtimeDictationSubmittedUtteranceSeq !== realtimeDictationUtteranceSeq) return;
  if (Date.now() < realtimeDictationSubmittedUtteranceUntil) return;
  realtimeDictationUtteranceSeq += 1;
  realtimeDictationSubmittedUtteranceSeq = -1;
  realtimeDictationSubmittedUtteranceUntil = 0;
  realtimeDictationBaseText = String(document.getElementById('chat-input')?.value || '').trim();
  realtimeDictationFinalText = '';
  realtimeDictationDeltas = new Map();
  realtimeDraftFinalText = '';
  realtimeDraftInterimText = '';
}

async function startRealtimeDraftRecognition() {
  if (realtimeDraftRecognition || !realtimeVoiceRepliesEnabled || voiceInput.device()) return;
  if (realtimeUsesHoldSpace() && !realtimeHoldSpaceActive) return;
  const Recognition = getSpeechRecognitionCtor();
  if (!Recognition) return;
  const input = document.getElementById('chat-input');
  const epoch = realtimeVoiceModeEpoch;
  realtimeDraftFinalText = '';
  realtimeDraftInterimText = '';
  realtimeDraftStartedAt = Date.now();
  const recognition = new Recognition();
  realtimeDraftRecognition = recognition;
  recognition.continuous = true;
  recognition.interimResults = true;
  recognition.lang = voiceInput.language();
  recognition.onresult = (event) => {
    if (!realtimeVoiceRepliesEnabled || realtimeVoiceModeEpoch !== epoch || realtimeDraftRecognition !== recognition || getRealtimeWakeGate()) return;
    if (shouldSuppressRealtimeAssistantEchoInput()) return;
    let interim = '';
    let sawFinal = false;
    for (let i = event.resultIndex; i < event.results.length; i += 1) {
      const transcript = String(event.results[i]?.[0]?.transcript || '').trim();
      if (!transcript) continue;
      stopRealtimeVoicePlayback({ recordInterrupt: true, reason: 'realtime_draft_transcribing' });
      if (event.results[i].isFinal) {
        realtimeDraftFinalText = `${realtimeDraftFinalText} ${transcript}`.trim();
        realtimeDraftInterimText = '';
        sawFinal = true;
      } else {
        interim = `${interim} ${transcript}`.trim();
      }
    }
    realtimeDraftInterimText = interim;
    if (hasRealtimeAssistantEchoMemory() && isRealtimeAssistantEchoTranscript([realtimeDraftFinalText, realtimeDraftInterimText].filter(Boolean).join(' '))) {
      realtimeDraftFinalText = '';
      realtimeDraftInterimText = '';
      writeRealtimeDictationTranscript();
      return;
    }
    if (!realtimeDictationFinalText && !realtimeDictationDeltas.size) writeRealtimeDictationTranscript();
    const parsed = extractVoiceSubmitCommand(getRealtimeDictationComposerText());
    if (parsed.shouldSubmit && parsed.text) {
      submitRealtimeDictationIfReady(parsed.text, parsed.text);
      return;
    }
    if (sawFinal) scheduleRealtimeDictationFallbackSubmit(650);
    else scheduleRealtimeDictationFallbackSubmit(1600);
  };
  recognition.onerror = (event) => {
    const err = String(event?.error || '').toLowerCase();
    if (err && !['no-speech', 'aborted'].includes(err)) console.warn('[Realtime draft dictation] recognition error', event);
  };
  recognition.onend = () => {
    if (realtimeDraftRecognition !== recognition) return;
    realtimeDraftRecognition = null;
    if (realtimeVoiceRepliesEnabled && realtimeVoiceModeEpoch === epoch && (!realtimeUsesHoldSpace() || realtimeHoldSpaceActive)) {
      setTimeout(startRealtimeDraftRecognition, 180);
    }
  };
  try { await voiceInput.startRecognition(recognition); } catch { realtimeDraftRecognition = null; }
}

export function stopRealtimeDraftRecognition() {
  const recognition = realtimeDraftRecognition;
  realtimeDraftRecognition = null;
  realtimeDraftFinalText = '';
  realtimeDraftInterimText = '';
  realtimeDraftStartedAt = 0;
  if (!recognition) return;
  try { recognition.onresult = null; recognition.onerror = null; recognition.onend = null; recognition.stop(); } catch {}
  try { recognition.abort?.(); } catch {}
}

function handleRealtimeTranscriptionEvent(event, epoch = realtimeVoiceModeEpoch) {
  if (!realtimeVoiceRepliesEnabled || realtimeVoiceModeEpoch !== epoch) return;
  const type = String(event?.type || '');
  if (type === 'input_audio_buffer.speech_started') {
    realtimeDictationUtteranceSeq += 1;
    realtimeDictationUtteranceStartedAt = Date.now();
    realtimeDictationFirstDeltaLogged = false;
    logDesktopVoiceLatency(window.activeChatSessionId || 'default', 'mic speech started', realtimeDictationUtteranceStartedAt);
    prefetchRealtimeVoiceWorkerContextPacket(window.activeChatSessionId || 'default', { source: 'desktop_realtime_speech_started' }).catch(() => {});
    realtimeDraftFinalText = '';
    realtimeDraftInterimText = '';
    if (!realtimeDictationFinalText && !realtimeDictationDeltas.size) {
      realtimeDictationBaseText = String(document.getElementById('chat-input')?.value || '').trim();
    }
    setRealtimeDictationRecordingState(true);
    if (shouldSuppressRealtimeAssistantEchoInput()) return;
    stopRealtimeVoicePlayback({ recordInterrupt: true, reason: 'barge_in' });
    return;
  }
  if (type === 'input_audio_buffer.speech_stopped' || type === 'input_audio_buffer.committed') {
    setRealtimeDictationRecordingState(false);
    if (shouldSuppressRealtimeAssistantEchoInput()) return;
    if (realtimeCurrentUtteranceRecentlySubmitted()) return;
    beginImplicitRealtimeUtteranceIfSubmitted();
    scheduleRealtimeDictationFallbackSubmit(type === 'input_audio_buffer.committed' ? 900 : 1400);
    return;
  }
  if (type === 'conversation.item.input_audio_transcription.delta') {
    stopRealtimeVoicePlayback({ recordInterrupt: true, reason: 'realtime_transcribing' });
    if (shouldSuppressRealtimeAssistantEchoInput()) return;
    if (getRealtimeWakeGate()) return;
    if (realtimeCurrentUtteranceRecentlySubmitted()) return;
    beginImplicitRealtimeUtteranceIfSubmitted();
    const itemId = String(event?.item_id || 'current');
    const previous = realtimeDictationDeltas.get(itemId) || '';
    const candidate = appendRealtimeAgentTranscriptDelta(previous, String(event?.delta || ''));
    if (!realtimeDictationFirstDeltaLogged) {
      realtimeDictationFirstDeltaLogged = true;
      logDesktopVoiceLatency(window.activeChatSessionId || 'default', 'first STT delta', realtimeDictationUtteranceStartedAt || Date.now(), {
        itemId,
        textLen: candidate.length,
      });
    }
    if (hasRealtimeAssistantEchoMemory() && isRealtimeAssistantEchoTranscript(candidate)) {
      realtimeDictationDeltas.delete(itemId);
      writeRealtimeDictationTranscript();
      return;
    }
    realtimeDictationDeltas.set(itemId, candidate);
    writeRealtimeDictationTranscript();
    const parsed = extractVoiceSubmitCommand(getRealtimeDictationComposerText());
    if (parsed.shouldSubmit && parsed.text) {
      submitRealtimeDictationIfReady(parsed.text, parsed.text);
    } else {
      scheduleRealtimeDictationFallbackSubmit(1800);
    }
    return;
  }
  if (type === 'conversation.item.input_audio_transcription.completed') {
    const itemId = String(event?.item_id || '');
    const rawTranscript = String(event?.transcript || '').replace(/\s+/g, ' ').trim();
    if (!rawTranscript) return;
    logDesktopVoiceLatency(window.activeChatSessionId || 'default', 'STT final', realtimeDictationUtteranceStartedAt || Date.now(), {
      itemId,
      textLen: rawTranscript.length,
    });
    stopRealtimeVoicePlayback({ recordInterrupt: true, reason: 'realtime_transcribed' });
    if (hasRealtimeAssistantEchoMemory() && isRealtimeAssistantEchoTranscript(rawTranscript)) {
      if (itemId) realtimeDictationDeltas.delete(itemId);
      realtimeDraftFinalText = '';
      realtimeDraftInterimText = '';
      writeRealtimeDictationTranscript();
      return;
    }
    if (shouldSuppressRealtimeAssistantEchoInput()) {
      if (itemId) realtimeDictationDeltas.delete(itemId);
      if (isRealtimeAssistantEchoTranscript(rawTranscript) || !isRealtimeBargeInTranscript(rawTranscript)) return;
      stopRealtimeVoicePlayback({ recordInterrupt: true, reason: 'barge_in' });
      const control = parseRealtimeControlCommand(rawTranscript);
      if (control && handleRealtimeControlCommand(control)) return;
      const wakeCommand = parseRealtimeWakeGateCommand(rawTranscript);
      if (wakeCommand) {
        if (wakeCommand.phrase) setRealtimeSessionWakePhrase(wakeCommand.phrase, { toast: false });
        activateRealtimeWakeGate(wakeCommand);
        return;
      }
      return;
    }
    if (realtimeCurrentUtteranceRecentlySubmitted() || isRecentRealtimeTranscriptSubmit(rawTranscript)) {
      if (itemId) realtimeDictationDeltas.delete(itemId);
      return;
    }
    beginImplicitRealtimeUtteranceIfSubmitted();

    const gate = getRealtimeWakeGate();
    if (gate) {
      if (itemId) realtimeDictationDeltas.delete(itemId);
      const wake = splitRealtimeWakePhraseRemainder(rawTranscript, gate);
      if (!wake.woke) return;
      clearRealtimeWakeGate();
      if (wake.remainder) {
        const control = parseRealtimeControlCommand(wake.remainder);
        if (control && handleRealtimeControlCommand(control)) return;
        const nextWakeCommand = parseRealtimeWakeGateCommand(wake.remainder);
        if (nextWakeCommand) {
          if (nextWakeCommand.phrase) setRealtimeSessionWakePhrase(nextWakeCommand.phrase, { toast: false });
          activateRealtimeWakeGate(nextWakeCommand);
          return;
        }
        const transcript = appendRealtimeCompletedTranscript(itemId, wake.remainder);
        if (transcript) {
          realtimeDraftFinalText = '';
          realtimeDraftInterimText = '';
          const message = String(document.getElementById('chat-input')?.value || '').trim();
          const parsed = extractVoiceSubmitCommand(message);
          submitRealtimeDictationIfReady(itemId || transcript, parsed.shouldSubmit && parsed.text ? parsed.text : message);
        }
      }
      return;
    }

    const controlCommand = parseRealtimeControlCommand(rawTranscript);
    if (controlCommand && handleRealtimeControlCommand(controlCommand)) {
      if (itemId) realtimeDictationDeltas.delete(itemId);
      return;
    }

    const wakeCommand = parseRealtimeWakeGateCommand(rawTranscript);
    if (wakeCommand) {
      if (itemId) realtimeDictationDeltas.delete(itemId);
      if (wakeCommand.phrase) setRealtimeSessionWakePhrase(wakeCommand.phrase, { toast: false });
      activateRealtimeWakeGate(wakeCommand);
      return;
    }

    const transcript = appendRealtimeCompletedTranscript(itemId, rawTranscript);
    if (transcript) {
      realtimeDraftFinalText = '';
      realtimeDraftInterimText = '';
      const message = String(document.getElementById('chat-input')?.value || '').trim();
      const parsed = extractVoiceSubmitCommand(message);
      submitRealtimeDictationIfReady(itemId || transcript, parsed.shouldSubmit && parsed.text ? parsed.text : message);
    }
    return;
  }
  if (type === 'conversation.item.input_audio_transcription.failed' || type === 'error') {
    const message = event?.error?.message || event?.error || 'Realtime transcription failed.';
    showToast('Realtime transcription failed', String(message), 'error');
  }
}

export function closeRealtimeDictationConnection() {
  const connection = realtimeDictationConnection;
  realtimeDictationConnection = null;
  realtimeDictationConnecting = null;
  setRealtimeDictationRecordingState(false);
  stopRealtimeDraftRecognition();
  resetRealtimeDictationTranscript();
  resetRealtimeDictationEventDedupe();
  try { connection?.dc?.close?.(); } catch {}
  try { connection?.pc?.close?.(); } catch {}
  try { connection?.stream?.getTracks?.().forEach((track) => track.stop()); } catch {}
}

async function ensureRealtimeDictationConnection() {
  if (realtimeUsesHoldSpace() && !realtimeHoldSpaceActive) throw new Error('Realtime hold-to-talk is inactive.');
  if (realtimeDictationConnection?.dc?.readyState === 'open') return realtimeDictationConnection;
  if (realtimeDictationConnecting) return realtimeDictationConnecting;
  if (!navigator.mediaDevices?.getUserMedia) throw new Error('This browser cannot capture microphone audio.');
  const epoch = realtimeVoiceModeEpoch;
  realtimeDictationConnecting = (async () => {
    resetRealtimeDictationTranscript({ baseFromInput: true });
    resetRealtimeDictationEventDedupe();
    const tokenResponse = await fetch('/api/realtime/client-secret', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'transcription',
        language: navigator.language?.split('-')?.[0] || undefined,
        vadThreshold: 0.22,
        prefixPaddingMs: 700,
        silenceDurationMs: 450,
      }),
    });
    const tokenData = await tokenResponse.json().catch(() => ({}));
    if (!realtimeVoiceRepliesEnabled || realtimeVoiceModeEpoch !== epoch) throw new Error('Realtime voice stopped.');
    if (!tokenResponse.ok || tokenData?.success === false) {
      throw new Error(tokenData?.error || `Realtime transcription token request failed (${tokenResponse.status})`);
    }
    const clientSecret = extractRealtimeClientSecret(tokenData);
    if (!clientSecret) throw new Error('Realtime transcription client secret was missing from the gateway response.');

    const stream = await voiceInput.capture({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });
    if (!realtimeVoiceRepliesEnabled || realtimeVoiceModeEpoch !== epoch) {
      try { stream.getTracks().forEach((track) => track.stop()); } catch {}
      throw new Error('Realtime voice stopped.');
    }
    const pc = new RTCPeerConnection();
    stream.getAudioTracks().forEach((track) => pc.addTrack(track, stream));
    const dc = pc.createDataChannel('oai-events');
    dc.addEventListener('message', (messageEvent) => {
      try {
        handleRealtimeTranscriptionEvent(JSON.parse(messageEvent.data), epoch);
      } catch {}
    });
    const dcOpen = new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Realtime transcription data channel did not open.')), 12000);
      dc.addEventListener('open', () => { clearTimeout(timeout); resolve(true); }, { once: true });
      dc.addEventListener('error', () => { clearTimeout(timeout); reject(new Error('Realtime transcription data channel failed.')); }, { once: true });
    });
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    const sdpResponse = await fetch('https://api.openai.com/v1/realtime/calls', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${clientSecret}`,
        'Content-Type': 'application/sdp',
      },
      body: offer.sdp,
    });
    const answerSdp = await sdpResponse.text();
    if (!realtimeVoiceRepliesEnabled || realtimeVoiceModeEpoch !== epoch) {
      try { dc.close(); } catch {}
      try { pc.close(); } catch {}
      try { stream.getTracks().forEach((track) => track.stop()); } catch {}
      throw new Error('Realtime voice stopped.');
    }
    if (!sdpResponse.ok) throw new Error(answerSdp || `Realtime transcription call failed (${sdpResponse.status})`);
    await pc.setRemoteDescription({ type: 'answer', sdp: answerSdp });
    await dcOpen;
    prefetchRealtimeVoiceWorkerContextPacket(window.activeChatSessionId || 'default', { source: 'desktop_realtime_ready' }).catch(() => {});
    if (!realtimeVoiceRepliesEnabled || realtimeVoiceModeEpoch !== epoch) {
      try { dc.close(); } catch {}
      try { pc.close(); } catch {}
      try { stream.getTracks().forEach((track) => track.stop()); } catch {}
      throw new Error('Realtime voice stopped.');
    }
    realtimeDictationConnection = { pc, dc, stream };
    pc.addEventListener('connectionstatechange', () => {
      if (realtimeVoiceModeEpoch === epoch && ['closed', 'failed', 'disconnected'].includes(pc.connectionState)) {
        closeRealtimeDictationConnection();
      }
    });
    return realtimeDictationConnection;
  })().finally(() => {
    realtimeDictationConnecting = null;
  });
  return realtimeDictationConnecting;
}

export async function startRealtimeInputCapture() {
  if (!realtimeVoiceRepliesEnabled) return null;
  if (realtimeUsesHoldSpace() && !realtimeHoldSpaceActive) return null;
  startRealtimeDraftRecognition();
  return ensureRealtimeDictationConnection();
}

function stopRealtimeInputCapture(options = {}) {
  const shouldSubmit = options.submit === true;
  const delayMs = Math.max(0, Number(options.delayMs ?? 220) || 0);
  const finalize = () => {
    if (shouldSubmit && realtimeVoiceRepliesEnabled) {
      const text = getRealtimeDictationComposerText();
      if (text) submitRealtimeDictationIfReady(text, text, { force: true });
    }
    closeRealtimeDictationConnection();
    stopRealtimeDraftRecognition();
  };
  if (delayMs) setTimeout(finalize, delayMs);
  else finalize();
}

function isEditableVoiceTarget(target) {
  const el = target && target.nodeType === 1 ? target : null;
  if (!el) return false;
  const tag = String(el.tagName || '').toLowerCase();
  return tag === 'input' || tag === 'textarea' || tag === 'select' || !!el.isContentEditable || !!el.closest?.('[contenteditable="true"], input, textarea, select');
}

function handleRealtimeSpaceKeydown(event) {
  if (!realtimeVoiceRepliesEnabled || !realtimeUsesHoldSpace() || realtimeHoldSpaceActive) return;
  if (event.code !== 'Space' || event.repeat || isEditableVoiceTarget(event.target)) return;
  event.preventDefault();
  realtimeHoldSpaceActive = true;
  // Realtime end-to-end agent: open mic directly on the realtime session
  if (isVoiceAgentRealtimeMode()) {
    pttRealtimeAgentPress();
    return;
  }
  resetRealtimeDictationTranscript({ baseFromInput: true });
  startRealtimeInputCapture().catch((err) => {
    realtimeHoldSpaceActive = false;
    showToast('Realtime microphone failed', String(err?.message || err), 'error');
  });
}

function handleRealtimeSpaceKeyup(event) {
  if (!realtimeVoiceRepliesEnabled || !realtimeUsesHoldSpace() || !realtimeHoldSpaceActive) return;
  if (event.code !== 'Space') return;
  event.preventDefault();
  realtimeHoldSpaceActive = false;
  if (isVoiceAgentRealtimeMode()) {
    pttRealtimeAgentRelease();
    return;
  }
  stopRealtimeInputCapture({ submit: true, delayMs: 420 });
}

// Imports are read-only bindings, so other modules change this state through its owner.
export function setRealtimeDictationRecording(value) { return (realtimeDictationRecording = value); }
export function setRealtimeHoldSpaceActive(value) { return (realtimeHoldSpaceActive = value); }
