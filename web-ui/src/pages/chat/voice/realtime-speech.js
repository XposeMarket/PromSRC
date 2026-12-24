// Realtime spoken replies and narration.
import { getStoredVoiceSetting } from '../../../voice/desktop-voice-state.js';
import { showToast } from '../../../utils.js';
import { addProcessEntry } from '../runtime.js';
import {
  normalizeRealtimeVoiceSpeed, realtimeNarrationMode, realtimeVoiceModeEpoch, realtimeVoiceRepliesEnabled, realtimeVoiceSpeed,
  wantsVoiceAgentRealtimeMode,
} from './settings.js';
import { voiceRepliesEnabled } from './dictation.js';
import { normalizeRealtimeVoice, realtimeVoiceSelection } from './provider-controls.js';
import {
  beginRealtimeAssistantSpeakingEchoGuard, extractRealtimeClientSecret, finishRealtimeAssistantSpeakingEchoGuard,
  getRealtimeWakeGate, realtimeAssistantEchoText, setRealtimeAssistantSpeaking,
} from './realtime-control.js';
import { cleanVoiceSpeechText, getRealtimeContextPackInstructions, speakAssistantReply } from './speech-output.js';
import { voiceAgentRealtimeConnection } from './agent-session.js';
import { desktopVoiceOutputBusy } from './worker-alerts.js';

export let realtimeVoiceConnection = null;
let realtimeVoiceConnecting = null;
export let realtimeVoicePlaybackActive = false;
export let realtimeVoiceActiveResponseId = '';
export let realtimeVoiceResponseWaiters = [];
let realtimeVoiceSpeakChain = Promise.resolve();
let realtimeNarrationChain = Promise.resolve();
let realtimeNarrationLastSpokenAt = 0;
export let realtimeNarrationRecentKeys = new Map();
let realtimeVoicePlaybackWarningShown = false;

async function ensureRealtimeVoiceConnection() {
  if (realtimeVoiceConnection?.dc?.readyState === 'open') return realtimeVoiceConnection;
  if (realtimeVoiceConnecting) return realtimeVoiceConnecting;
  const epoch = realtimeVoiceModeEpoch;
  realtimeVoiceConnecting = (async () => {
    const instructions = await getRealtimeContextPackInstructions();
    if (!realtimeVoiceRepliesEnabled || realtimeVoiceModeEpoch !== epoch) throw new Error('Realtime voice stopped.');
    const tokenResponse = await fetch('/api/realtime/client-secret', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        voice: normalizeRealtimeVoice(realtimeVoiceSelection || getStoredVoiceSetting('realtime_voice', 'marin')),
        speed: normalizeRealtimeVoiceSpeed(realtimeVoiceSpeed),
        instructions,
      }),
    });
    const tokenData = await tokenResponse.json().catch(() => ({}));
    if (!realtimeVoiceRepliesEnabled || realtimeVoiceModeEpoch !== epoch) throw new Error('Realtime voice stopped.');
    if (!tokenResponse.ok || tokenData?.success === false) {
      throw new Error(tokenData?.error || `Realtime token request failed (${tokenResponse.status})`);
    }
    const clientSecret = extractRealtimeClientSecret(tokenData);
    if (!clientSecret) throw new Error('Realtime client secret was missing from the gateway response.');

    const pc = new RTCPeerConnection();
    const audio = document.getElementById('realtime-voice-audio') || document.createElement('audio');
    audio.autoplay = true;
    audio.muted = false;
    audio.volume = 1;
    audio.playsInline = true;
    audio.style.display = 'none';
    if (!audio.id) {
      audio.id = 'realtime-voice-audio';
      document.body.appendChild(audio);
    }
    pc.ontrack = (event) => {
      audio.srcObject = event.streams[0];
      audio.play?.().catch((err) => {
        console.warn('[Realtime voice] audio playback blocked', err);
        if (!realtimeVoicePlaybackWarningShown) {
          realtimeVoicePlaybackWarningShown = true;
          showToast('Realtime audio blocked', 'Click the page once, then try the Realtime mic again.', 'error', 4200);
        }
      });
    };
    try { pc.addTransceiver('audio', { direction: 'recvonly' }); } catch {}
    const dc = pc.createDataChannel('oai-events');
    dc.addEventListener('message', (messageEvent) => {
      try {
        const event = JSON.parse(messageEvent.data);
        const type = String(event?.type || '');
        if (type === 'response.created' || type === 'response.audio.delta' || type === 'response.output_audio.delta') {
          realtimeVoicePlaybackActive = true;
          if (realtimeAssistantEchoText) setRealtimeAssistantSpeaking(true);
          const responseId = String(event?.response?.id || event?.response_id || '').trim();
          if (responseId) realtimeVoiceActiveResponseId = responseId;
        }
        if (type === 'response.done' || type === 'response.audio.done' || type === 'response.output_audio.done' || type === 'response.cancelled') {
          realtimeVoicePlaybackActive = false;
          realtimeVoiceActiveResponseId = '';
          finishRealtimeAssistantSpeakingEchoGuard(2500);
          realtimeVoiceResponseWaiters.splice(0).forEach((resolve) => {
            try { resolve(); } catch {}
          });
        }
        if (event?.type === 'error') {
          const message = String(event?.error?.message || event?.error || '');
          if (/active response in progress/i.test(message)) {
            realtimeVoicePlaybackActive = true;
            return;
          }
          console.warn('[Realtime voice] server error', event);
          showToast('Realtime voice error', String(message || 'Unknown realtime error'), 'error');
        }
      } catch {}
    });
    const dcOpen = new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Realtime data channel did not open.')), 12000);
      dc.addEventListener('open', () => { clearTimeout(timeout); resolve(true); }, { once: true });
      dc.addEventListener('error', () => { clearTimeout(timeout); reject(new Error('Realtime data channel failed.')); }, { once: true });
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
      try { audio.srcObject = null; } catch {}
      throw new Error('Realtime voice stopped.');
    }
    if (!sdpResponse.ok) throw new Error(answerSdp || `Realtime call failed (${sdpResponse.status})`);
    await pc.setRemoteDescription({ type: 'answer', sdp: answerSdp });
    await dcOpen;
    if (!realtimeVoiceRepliesEnabled || realtimeVoiceModeEpoch !== epoch) {
      try { dc.close(); } catch {}
      try { pc.close(); } catch {}
      try { audio.srcObject = null; } catch {}
      throw new Error('Realtime voice stopped.');
    }
    realtimeVoiceConnection = { pc, dc, audio };
    pc.addEventListener('connectionstatechange', () => {
      if (realtimeVoiceModeEpoch === epoch && ['closed', 'failed', 'disconnected'].includes(pc.connectionState)) realtimeVoiceConnection = null;
    });
    return realtimeVoiceConnection;
  })().finally(() => {
    realtimeVoiceConnecting = null;
  });
  return realtimeVoiceConnecting;
}

export async function speakWithRealtimeVoice(text) {
  const content = String(text || '').trim();
  if (!content) return;
  if (getRealtimeWakeGate()?.suppressVoice) return;
  realtimeVoiceSpeakChain = realtimeVoiceSpeakChain
    .catch(() => {})
    .then(() => speakWithRealtimeVoiceManaged(content));
  return realtimeVoiceSpeakChain;
}

function normalizeRealtimeNarrationKey(value) {
  return String(value || '').toLowerCase().replace(/\s+/g, ' ').trim();
}

function cleanupRealtimeNarrationRecentKeys(now = Date.now()) {
  for (const [key, at] of realtimeNarrationRecentKeys.entries()) {
    if (!at || now - at > 45000) realtimeNarrationRecentKeys.delete(key);
  }
}

function shouldSpeakRealtimeNarration(text, options = {}) {
  if (!realtimeVoiceRepliesEnabled || realtimeNarrationMode !== 'milestones') return false;
  if (getRealtimeWakeGate()?.suppressVoice) return false;
  const spoken = String(text || '').replace(/\s+/g, ' ').trim();
  if (!spoken || spoken.length < 6) return false;
  const now = Date.now();
  cleanupRealtimeNarrationRecentKeys(now);
  const key = normalizeRealtimeNarrationKey(spoken);
  if (!key || realtimeNarrationRecentKeys.has(key)) return false;
  const minGap = Math.max(0, Number(options.minGapMs ?? 3500) || 0);
  if (options.force !== true && now - realtimeNarrationLastSpokenAt < minGap) return false;
  realtimeNarrationRecentKeys.set(key, now);
  realtimeNarrationLastSpokenAt = now;
  return true;
}

export function speakRealtimeNarration(text, options = {}) {
  const spoken = String(text || '').replace(/\s+/g, ' ').trim();
  if (!shouldSpeakRealtimeNarration(spoken, options)) return;
  realtimeNarrationChain = realtimeNarrationChain
    .catch(() => {})
    .then(async () => {
      if (!realtimeVoiceRepliesEnabled || realtimeNarrationMode !== 'milestones') return;
      if (realtimeVoicePlaybackActive || realtimeVoiceActiveResponseId) return;
      await speakWithRealtimeVoice(spoken);
    })
    .catch((err) => {
      try { addProcessEntry?.('warn', `Realtime narration failed: ${String(err?.message || err)}`); } catch {}
    });
}

export function speakVoiceMilestone(text, options = {}) {
  const spoken = String(text || '').replace(/\s+/g, ' ').trim();
  if (!spoken) return;
  if (realtimeNarrationMode !== 'milestones') return;
  if (wantsVoiceAgentRealtimeMode()) {
    speakVoiceAgentRealtimeMilestone(spoken, options);
    return;
  }
  if (realtimeVoiceRepliesEnabled) {
    speakRealtimeNarration(spoken, options);
    return;
  }
  if (!voiceRepliesEnabled) return;
  cleanupRealtimeNarrationRecentKeys();
  const key = normalizeRealtimeNarrationKey(spoken);
  if (!key || realtimeNarrationRecentKeys.has(key)) return;
  const now = Date.now();
  const minGap = Math.max(0, Number(options.minGapMs ?? 3500) || 0);
  if (options.force !== true && now - realtimeNarrationLastSpokenAt < minGap) return;
  realtimeNarrationRecentKeys.set(key, now);
  realtimeNarrationLastSpokenAt = now;
  speakAssistantReply(spoken).catch((err) => {
    try { addProcessEntry?.('warn', `Voice milestone failed: ${String(err?.message || err)}`); } catch {}
  });
}

export function isDesktopVoiceNarrationActive() {
  return realtimeNarrationMode === 'milestones' && !!(realtimeVoiceRepliesEnabled || voiceRepliesEnabled);
}

export async function appendCodexBridgeRealtimeSpeech(connection, text) {
  const sessionId = String(connection?.codexBridgeSessionId || '').trim();
  const speakable = cleanVoiceSpeechText(text);
  if (connection?.transport !== 'codex_app_server' || !sessionId || !speakable) return false;
  const response = await fetch('/api/realtime/codex-bridge/speak', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId, text: speakable }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data?.success === false) {
    throw new Error(data?.error || `Codex realtime speech append failed (${response.status})`);
  }
  return true;
}

async function speakVoiceAgentRealtimeMilestone(text, options = {}) {
  if (voiceAgentRealtimeConnection?.voicePolicy) return;
  const spoken = cleanVoiceSpeechText(text);
  if (!spoken) return;
  if (desktopVoiceOutputBusy()) {
    setTimeout(() => speakVoiceAgentRealtimeMilestone(spoken, { ...options, force: true }), 750);
    return;
  }
  const connection = voiceAgentRealtimeConnection;
  const dc = connection?.dc;
  if (!dc || dc.readyState !== 'open') return;
  if (!shouldSpeakRealtimeNarration(spoken, { ...options, minGapMs: Number(options.minGapMs ?? 20000) || 20000 })) return;
  try {
    if (await appendCodexBridgeRealtimeSpeech(connection, spoken)) return;
    dc.send(JSON.stringify({
      type: 'conversation.item.create',
      item: {
        type: 'message',
        role: 'user',
        content: [{
          type: 'input_text',
          text: [
            '[WORKER_MILESTONE]',
            `Current worker update: ${spoken}`,
            'If this is a final completion update, give a natural spoken summary with the important outcome, files/areas touched, and any verification or caveat the user should know.',
            'For in-progress milestones, keep it brief. For final summaries, use enough detail to be genuinely useful instead of forcing a tiny recap.',
            'Do not start new work. Do not repeat the original acknowledgement.',
            '[/WORKER_MILESTONE]',
          ].join('\n'),
        }],
      },
    }));
    dc.send(JSON.stringify({
      type: 'response.create',
      response: {
        output_modalities: ['audio'],
        instructions: 'You are Prometheus in realtime voice mode. Speak a natural update grounded in the worker milestone. For final completion, include the useful details and context, usually a few clear sentences, not a tiny under-20-word recap. For routine progress, keep it brief or say nothing if it is not useful. Speak only normal words and numbers; never vocalize punctuation marks, symbols, emoji, markdown, bullets, or standalone characters.',
      },
    }));
  } catch (err) {
    try { addProcessEntry?.('warn', `Realtime milestone forward failed: ${String(err?.message || err)}`); } catch {}
  }
}

function realtimeNarrationFromToolCall(action, displayAction = '') {
  const tool = String(action || '').trim();
  const display = String(displayAction || '').replace(/\s+/g, ' ').trim();
  if (!tool) return '';
  if (tool.startsWith('browser_')) {
    if (tool === 'browser_open') return 'Opening the browser.';
    if (tool === 'browser_snapshot' || tool === 'browser_snapshot_delta') return 'Checking the page.';
    if (tool.includes('click')) return 'Clicking in the browser.';
    if (tool.includes('type')) return 'Typing in the browser.';
    return 'Working in the browser.';
  }
  if (tool.startsWith('desktop_')) {
    if (tool.includes('open')) return 'Opening it on your computer.';
    if (tool.includes('click')) return 'Clicking on your computer.';
    if (tool.includes('type')) return 'Typing on your computer.';
    return 'Controlling your computer.';
  }
  if (/^(?:workspace_run|run_command|terminal|shell|shell_command|terminal_run|start_process)$/.test(tool)) return 'Running a command.';
  if (tool === 'web_search') return 'Searching the web.';
  if (tool.startsWith('creative_') || tool.startsWith('canvas')) return 'Updating the workspace.';
  if (tool.startsWith('background_')) return 'Starting a background agent.';
  if (display) return display.length > 90 ? `${display.slice(0, 87).trim()}...` : display;
  return '';
}

function realtimeNarrationFromToolResult(action, ok) {
  const tool = String(action || '').trim();
  if (!tool) return '';
  if (tool.startsWith('browser_')) return ok ? 'Browser step complete.' : 'The browser step had an issue.';
  if (tool.startsWith('desktop_')) return ok ? 'Computer control step complete.' : 'The computer control step had an issue.';
  if (/^(?:workspace_run|run_command|terminal|shell|shell_command|terminal_run|start_process)$/.test(tool)) return ok ? 'Command completed.' : 'The command failed.';
  if (tool === 'web_search') return ok ? 'Search complete.' : 'Search had an issue.';
  if (tool.startsWith('background_')) return ok ? 'Background agent is moving.' : 'Background agent had an issue.';
  return ok ? '' : 'That step had an issue.';
}

function waitForRealtimeVoiceResponseSettled(timeoutMs = 700) {
  if (!realtimeVoicePlaybackActive && !realtimeVoiceActiveResponseId) return Promise.resolve();
  return new Promise((resolve) => {
    const timeout = setTimeout(() => {
      const idx = realtimeVoiceResponseWaiters.indexOf(done);
      if (idx >= 0) realtimeVoiceResponseWaiters.splice(idx, 1);
      resolve();
    }, Math.max(0, Number(timeoutMs) || 0));
    const done = () => {
      clearTimeout(timeout);
      resolve();
    };
    realtimeVoiceResponseWaiters.push(done);
  });
}

async function cancelRealtimeVoiceResponse(dc, settleMs = 220) {
  if (!dc || dc.readyState !== 'open') return;
  if (realtimeVoicePlaybackActive || realtimeVoiceActiveResponseId) {
    try { dc.send(JSON.stringify({ type: 'response.cancel' })); } catch {}
  }
  try { dc.send(JSON.stringify({ type: 'output_audio_buffer.clear' })); } catch {}
  const audio = document.getElementById('realtime-voice-audio');
  try { audio?.pause?.(); } catch {}
  await waitForRealtimeVoiceResponseSettled(settleMs);
  await new Promise((resolve) => setTimeout(resolve, 80));
  realtimeVoicePlaybackActive = false;
  realtimeVoiceActiveResponseId = '';
  finishRealtimeAssistantSpeakingEchoGuard(300);
}

async function speakWithRealtimeVoiceManaged(content) {
  const { dc } = await ensureRealtimeVoiceConnection();
  if (!realtimeVoiceRepliesEnabled) return;
  await cancelRealtimeVoiceResponse(dc);
  if (!realtimeVoiceRepliesEnabled) return;
  try {
    dc.send(JSON.stringify({
      type: 'session.update',
      session: {
        type: 'realtime',
        audio: {
          output: {
            voice: normalizeRealtimeVoice(realtimeVoiceSelection || getStoredVoiceSetting('realtime_voice', 'marin')),
            speed: normalizeRealtimeVoiceSpeed(realtimeVoiceSpeed),
          },
        },
      },
    }));
  } catch {}
  beginRealtimeAssistantSpeakingEchoGuard(content);
  const prompt = `Read this Prometheus response aloud exactly, without adding commentary:\n\n${content.slice(0, 5000)}`;
  dc.send(JSON.stringify({
    type: 'conversation.item.create',
    item: {
      type: 'message',
      role: 'user',
      content: [{ type: 'input_text', text: prompt }],
    },
  }));
  dc.send(JSON.stringify({
    type: 'response.create',
    response: {
      output_modalities: ['audio'],
      instructions: 'Speak only the supplied Prometheus response text.',
    },
  }));
  realtimeVoicePlaybackActive = true;
  const audio = realtimeVoiceConnection?.audio || document.getElementById('realtime-voice-audio');
  if (audio) {
    audio.muted = false;
    audio.volume = 1;
    audio.play?.().catch((err) => {
      console.warn('[Realtime voice] audio playback failed after response.create', err);
      if (!realtimeVoicePlaybackWarningShown) {
        realtimeVoicePlaybackWarningShown = true;
        showToast('Realtime audio blocked', 'Click the page once, then try the Realtime mic again.', 'error', 4200);
      }
    });
  }
}

// Imports are read-only bindings, so other modules change this state through its owner.
export function setRealtimeNarrationLastSpokenAt(value) { return (realtimeNarrationLastSpokenAt = value); }
export function setRealtimeVoiceActiveResponseId(value) { return (realtimeVoiceActiveResponseId = value); }
export function setRealtimeVoiceConnection(value) { return (realtimeVoiceConnection = value); }
export function setRealtimeVoicePlaybackActive(value) { return (realtimeVoicePlaybackActive = value); }
