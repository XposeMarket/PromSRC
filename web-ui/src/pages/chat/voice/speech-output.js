// Text to speech playback for assistant replies.
import { showToast } from '../../../utils.js';
import { withoutFollowups } from '../../../cards/card-utils.js';
import {
  desktopVoiceRegistry, disableRealtimeVoiceMode, loadDesktopVoiceRegistry, realtimeVoiceModeEpoch, realtimeVoiceRepliesEnabled,
  realtimeVoiceStarting, setRealtimeVoiceControlsVisible, setRealtimeVoiceModeEpoch, setRealtimeVoiceRepliesEnabled,
  setRealtimeVoiceStarting, setRegularVoiceControlsVisible,
} from './settings.js';
import { backendVoiceRecorder, setVoiceRepliesEnabled, voiceDictationActive, voiceRecognition } from './dictation.js';
import { renderVoiceProviderControls } from './provider-controls.js';
import { desktopVoiceRoomContextForSession, desktopVoiceSettings, desktopVoiceTargetForBootstrap } from './room.js';
import { getRealtimeWakeGate, setRealtimeVoiceButtonState } from './realtime-control.js';
import { setVoiceAgentRealtimeMicEnabled, startVoiceAgentRealtimeSession, stopVoiceAgentRealtimeSession } from './agent-session.js';

let realtimeContextPackCache = null;
let realtimeContextPackFetchedAt = 0;

export function cleanVoiceSpeechText(text) {
  const value = withoutFollowups(text)
    .replace(/[^\x20-\x7E]/g, '')
    .replace(/(^|\s)[!?.,;:()[\]{}"'`~@#$%^&*_+=|\\/<>-]+(?=\s|$)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return /[A-Za-z0-9]/.test(value) ? value : '';
}

function splitVoiceText(text, maxLength = 180) {
  const source = cleanVoiceSpeechText(text);
  if (!source) return [];
  const sentences = source.match(/[^.!?]+[.!?]+|[^.!?]+$/g) || [source];
  const chunks = [];
  let current = '';
  for (const sentence of sentences) {
    const next = sentence.trim();
    if (!next) continue;
    if ((current + ' ' + next).trim().length <= maxLength) {
      current = (current + ' ' + next).trim();
      continue;
    }
    if (current) chunks.push(current);
    if (next.length <= maxLength) {
      current = next;
    } else {
      for (let i = 0; i < next.length; i += maxLength) chunks.push(next.slice(i, i + maxLength));
      current = '';
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

function getRecentRealtimeChatDigest(maxChars = 3500) {
  const history = Array.isArray(window.chatHistory) ? window.chatHistory : [];
  const messages = history
    .filter((msg) => msg && (msg.role === 'user' || msg.role === 'ai' || msg.role === 'assistant'))
    .slice(-10)
    .map((msg) => {
      const role = msg.role === 'user' ? 'User' : 'Prometheus';
      const content = String(msg.content || '').replace(/\s+/g, ' ').trim();
      return content ? `${role}: ${content.slice(0, 700)}` : '';
    })
    .filter(Boolean);
  const processEntries = Array.isArray(window.processLogEntries) ? window.processLogEntries : [];
  const process = processEntries
    .slice(-8)
    .map((entry) => {
      const type = String(entry?.type || 'info').toUpperCase();
      const content = String(entry?.content || '').replace(/\s+/g, ' ').trim();
      return content ? `${type}: ${content.slice(0, 300)}` : '';
    })
    .filter(Boolean);
  const gate = getRealtimeWakeGate();
  const sections = [
    messages.length ? `Recent chat:\n${messages.join('\n')}` : '',
    process.length ? `Recent process notes:\n${process.join('\n')}` : '',
    gate ? `Current wake gate: silent until "${gate.phrase}".` : '',
  ].filter(Boolean).join('\n\n');
  return sections.length > maxChars ? `${sections.slice(0, maxChars - 18).trimEnd()}\n...[truncated]` : sections;
}

export async function getRealtimeContextPackInstructions() {
  const now = Date.now();
  if (!realtimeContextPackCache || now - realtimeContextPackFetchedAt > 5 * 60 * 1000) {
    try {
      const response = await fetch('/api/realtime/context-pack', { cache: 'no-store' });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || data?.success === false) {
        throw new Error(data?.error || `Realtime context pack failed (${response.status})`);
      }
      realtimeContextPackCache = String(data?.instructions || '').trim();
      realtimeContextPackFetchedAt = now;
    } catch (err) {
      console.warn('[Realtime voice] context pack unavailable, using fallback instructions', err);
      realtimeContextPackCache = [
        '# Prometheus Realtime Context Pack',
        'You are Prometheus in live Realtime voice form. Mirror Prometheus identity and route real work to the Prometheus worker.',
        'You may handle voice controls, wake/silent mode, status, and interrupts. Do not claim you used tools or completed work unless the worker reports it.',
      ].join('\n\n');
      realtimeContextPackFetchedAt = now;
    }
  }
  const recent = getRecentRealtimeChatDigest();
  const localContract = [
    '## Live Browser-Side Voice State',
    recent || 'No recent local chat/process context is available in the browser yet.',
    '',
    '## Voice Output Instruction',
    'When asked to speak supplied Prometheus text aloud, speak the supplied text faithfully. Keep Prometheus identity and warmth in delivery, but do not add new claims or extra work results.',
  ].join('\n');
  return [realtimeContextPackCache, localContract].filter(Boolean).join('\n\n---\n\n').slice(0, 22000);
}

function playAudioBase64(audioBase64, mimeType) {
  return new Promise((resolve, reject) => {
    const audio = document.getElementById('realtime-voice-audio') || document.createElement('audio');
    const binary = atob(String(audioBase64 || ''));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    const blob = new Blob([bytes], { type: mimeType || 'audio/mpeg' });
    const url = URL.createObjectURL(blob);
    audio.autoplay = true;
    audio.style.display = 'none';
    if (!audio.id) {
      audio.id = 'realtime-voice-audio';
      document.body.appendChild(audio);
    }
    let settled = false;
    const finish = (ok = true) => {
      if (settled) return;
      settled = true;
      URL.revokeObjectURL(url);
      if (ok) resolve(true);
      else reject(new Error('Could not play generated audio.'));
    };
    audio.onended = () => finish(true);
    audio.onpause = () => finish(true);
    audio.onerror = () => finish(false);
    audio.src = url;
    audio.play?.().catch((err) => {
      if (settled) return;
      settled = true;
      URL.revokeObjectURL(url);
      reject(err);
    });
  });
}

export function speakWithBrowserVoice(text) {
  // Spoken output belongs exclusively to an active realtime session.
}

// Streaming voice-agent call: POSTs to /api/voice-agent/input with stream:true,
// consumes SSE chunks, and pipes each sentence to TTS as it arrives so the user
// hears the first word ~200-400ms after the model starts generating.
// Returns a promise resolving with the full result payload (same shape as JSON).
export async function streamVoiceAgentInput(body, onChunk) {
  throw new Error('The legacy streamed voice-agent route was removed. Use OpenAI or xAI Realtime.');
  /*
  const response = await fetch('/api/voice-agent/input', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
    },
    body: JSON.stringify({ ...body, stream: true }),
  });
  if (!response.ok || !response.body) {
    throw new Error(`Voice agent stream failed (${response.status})`);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buf = '';
  let finalResult = null;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let sep;
    while ((sep = buf.indexOf('\n\n')) !== -1) {
      const rawEvent = buf.slice(0, sep);
      buf = buf.slice(sep + 2);
      const dataLine = rawEvent.split('\n').find((l) => l.startsWith('data:'));
      if (!dataLine) continue;
      const json = dataLine.slice(5).trim();
      if (!json) continue;
      let payload = null;
      try { payload = JSON.parse(json); } catch { continue; }
      if (!payload || typeof payload !== 'object') continue;
      if (payload.type === 'chunk' && payload.text) {
        try { onChunk?.(String(payload.text)); } catch {}
      } else if (payload.type === 'done') {
        finalResult = payload.result || null;
      } else if (payload.type === 'error') {
        throw new Error(String(payload.error || 'voice-agent stream error'));
      }
    }
  }
  return finalResult || {}; */
}

// Spoken conversation belongs exclusively to the live realtime agent.
export function createStreamingTtsDispatcher() {
  return { enqueue() {}, wait() { return Promise.resolve(); } };
}
export async function speakAssistantReply() {}


export async function toggleRealtimeVoiceReplies() {
  if (realtimeVoiceStarting || realtimeVoiceRepliesEnabled) {
    disableRealtimeVoiceMode();
    showToast('Realtime voice off', '', 'info', 1600);
    return;
  }
  const epoch = setRealtimeVoiceModeEpoch(realtimeVoiceModeEpoch + 1);
  setRealtimeVoiceStarting(true);
  setRealtimeVoiceButtonState();
  try {
    await loadDesktopVoiceRegistry(true);
    if (realtimeVoiceModeEpoch !== epoch) return;
    const provider = desktopVoiceRegistry.providers.find((entry) => entry.id === desktopVoiceSettings.provider);
    if (!provider?.connected) throw new Error('Connect your voice provider in Settings → Voice.');
    setRealtimeVoiceStarting(true);
    setVoiceRepliesEnabled(false);
    setRealtimeVoiceButtonState();
    if (voiceDictationActive && voiceRecognition) { try { voiceRecognition.stop(); } catch {} }
    if (backendVoiceRecorder) { try { backendVoiceRecorder.stop(); } catch {} }
    const sid = window.activeChatSessionId || 'default';
    const listenMode = desktopVoiceRegistry.defaults.listenMode === 'always_listening' ? 'always_listening' : 'push_to_talk';
    await startVoiceAgentRealtimeSession(sid, {
      listenMode,
      voiceTarget: desktopVoiceTargetForBootstrap(),
      voiceRoom: desktopVoiceRoomContextForSession(sid),
    });
    if (realtimeVoiceModeEpoch !== epoch) return;
    setRealtimeVoiceStarting(false);
    setRealtimeVoiceRepliesEnabled(true);
    setRegularVoiceControlsVisible(false);
    setRealtimeVoiceControlsVisible(true);
    if (listenMode === 'always_listening') setVoiceAgentRealtimeMicEnabled(true);
    renderVoiceProviderControls();
    setRealtimeVoiceButtonState();
    showToast('Realtime voice on', listenMode === 'always_listening' ? 'Listening. Speak naturally.' : 'Hold Space to talk.', 'success', 2200);
  } catch (error) {
    if (realtimeVoiceModeEpoch !== epoch) return;
    setRealtimeVoiceStarting(false);
    setRealtimeVoiceRepliesEnabled(false);
    stopVoiceAgentRealtimeSession();
    setRealtimeVoiceButtonState();
    showToast('Realtime voice unavailable', String(error?.message || error), 'error');
  }
}
window.toggleRealtimeVoiceReplies = toggleRealtimeVoiceReplies;
