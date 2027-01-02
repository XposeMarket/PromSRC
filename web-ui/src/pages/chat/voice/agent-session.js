// Realtime voice agent session: connect, context, transcript and handoff.
import { bridgeItem, clearMilestones, stopVerifiedSpeech, voicePolicy, voiceRouting } from '../../../voice/chat-work.js';
import { voiceInput } from '../../../voice/voice-input.js';
import { getStoredVoiceSetting, normalizeDesktopVoiceMode, desktopVoiceParticipantLabel } from '../../../voice/desktop-voice-state.js';
import { showToast } from '../../../utils.js';
import { wakeRemainder } from '../../../voice/quiet-wake.js';
import { realtimeVoiceErrorFromResponse } from '../../../voice/realtime-error-presentation.js';
import { addProcessEntry, addSessionProcessEntry } from '../runtime.js';
import { ensureActiveChatSessionExists, getChatSessionById, persistSession } from '../session/session-store.js';
import { getCurrentRealtimeVoiceSpeed, realtimeNarrationMode, realtimeVoiceRepliesEnabled, wantsXaiRealtimeMode } from './settings.js';
import { saveChatSessions } from '../session/session-storage.js';
import { renderChatMessages } from '../messages/timeline.js';
import { mergeVoiceAgentProcessEntryLists, rememberVoiceAgentProcessEntries, takePendingVoiceAgentProcessEntries } from '../stream/live-trace.js';
import { setUnifiedVoiceButtonState } from './dictation.js';
import { normalizeRealtimeVoice, realtimeVoiceSelection } from './provider-controls.js';
import {
  realtimeVoiceActiveResponseId, realtimeVoicePlaybackActive, setRealtimeVoiceActiveResponseId, setRealtimeVoicePlaybackActive,
} from './realtime-speech.js';
import { desktopVoiceOrbActiveToolCalls, setDesktopVoiceOrbToolActiveUntil, showDesktopVoiceStatus } from './orb.js';
import {
  desktopVoiceRoom, desktopVoiceRoomContextForSession, desktopVoiceSettings, desktopVoiceTargetForBootstrap,
  isDesktopVoiceRoomSession,
} from './room.js';
import {
  assignRealtimeSessionWakePhrase, buildRealtimeWakeGateFromPhrase, clearRealtimeWakeGate, desktopVoiceDeviceTimeContext,
  getRealtimeWakeGate, logDesktopVoiceLatency, normalizeRealtimeWakePhrase, renderRealtimeWakeGateState, setRealtimeWakeGate,
  stopRealtimeVoicePlayback,
} from './realtime-control.js';
import { cleanVoiceSpeechText, cleanVoiceTranscriptText } from '../../../shared/voice-text.js';
import { handleVoiceAgentRealtimeEvent, voiceAgentRealtimeFunctionCallBuffers } from './agent-events.js';
import { startXaiRealtimeSession } from './xai-realtime.js';

// ============================================================================
// REALTIME VOICE AGENT — full audio-in / audio-out via OpenAI Realtime API.
// Replaces the split flow (transcription session + voice-agent decision + TTS
// session) with a single Realtime session whose model handles small talk,
// voice_* / skill_* tool calls, and worker dispatch through function calling. Used when
// the user has voiceMode === 'openai_realtime' end-to-end.
// ============================================================================

export let voiceAgentRealtimeConnection = null;       // { pc, dc, audio, micStream, micTrack, sessionId, listenMode }
export let voiceAgentRealtimeConnecting = null;
export let voiceAgentRealtimeListenMode = 'idle';      // 'idle' | 'push_to_talk' | 'always_listening'
export let voiceAgentRealtimeLastHotRestartSummaryKey = '';

function stabilizeVoiceAgentRealtimeOutput(audio, stream) {
  if (!audio || !stream) return false;
  const forceFullElementVolume = () => {
    if (audio.muted) audio.muted = false;
    if (audio.defaultMuted) audio.defaultMuted = false;
    if (Number(audio.volume || 0) < 0.999) audio.volume = 1;
  };
  forceFullElementVolume();
  if (!audio.__prometheusRealtimeVolumeGuard) {
    audio.__prometheusRealtimeVolumeGuard = true;
    audio.addEventListener('volumechange', forceFullElementVolume);
  }
  // Keep WebRTC's native output route. Creating a MediaStreamDestination can
  // leave desktop audio silent when the browser refuses to resume a new audio
  // context after the stream arrives.
  audio.srcObject = stream;
  forceFullElementVolume();
  return true;
}

// Quiet mode for the realtime end-to-end agent. We keep OpenAI's own STT running
// (transcription stays on) but flip turn_detection.create_response OFF so the model
// stops auto-replying. Each completed user transcript is checked for the wake phrase;
// a match re-opens the agent and replies to that utterance. No second recognizer.
export const voiceAgentRealtimeQuiet = { active: false, wakePhrase: '', wakeNormalized: '', pendingActivate: false };
let voiceAgentRealtimeContextRefreshTimer = null;
export let voiceAgentRealtimePendingCreateResponse = null;

export function isDesktopVoiceStatusQuestion(text) {
  const value = String(text || '').toLowerCase();
  return /\b(what are you doing|what're you doing|what is happening|what's happening|status|where are we|where are you|what step|what stage|what did you do|what have you done|what do you see|what are you seeing|what's on screen|what is on screen)\b/.test(value);
}

// Inject fresh worker context into the live realtime session after read-only status
// calls so later status/progress questions stay grounded without steering Worker.
export function sendVoiceAgentRealtimeContextUpdate(contextPacket, options = {}) {
  const dc = voiceAgentRealtimeConnection?.dc;
  if (!dc || dc.readyState !== 'open') return false;
  const packet = contextPacket && typeof contextPacket === 'object' ? contextPacket : null;
  if (!packet) return false;
  const summary = String(packet.summary || '').trim();
  const lines = [
    '## Live Worker context update',
    `Reason: ${String(options.reason || 'worker context refreshed')}`,
    `Active Worker: ${packet.active === true ? 'yes' : 'no'}`,
    summary ? `Summary: ${summary.slice(0, 1600)}` : '',
    packet.trigger?.detail ? `Triggered by: ${String(packet.trigger.detail).slice(0, 700)}` : '',
    packet.currentlyDoing ? `Currently doing: ${String(packet.currentlyDoing).slice(0, 300)}` : '',
    packet.currentGoal ? `Current goal: ${String(packet.currentGoal).slice(0, 600)}` : '',
    packet.currentPhase ? `Current phase: ${String(packet.currentPhase).slice(0, 200)}` : '',
    packet.activeToolLabel || packet.activeToolName ? `Active tool: ${String(packet.activeToolLabel || packet.activeToolName).slice(0, 200)}` : '',
    Array.isArray(packet.processEntries) && packet.processEntries.length
      ? `Recent process entries: ${packet.processEntries.slice(-5).map(entry => String(entry?.message || entry?.text || entry?.stage || '').trim()).filter(Boolean).join(' | ').slice(0, 1000)}`
      : '',
    Array.isArray(packet.doneAlready) && packet.doneAlready.length
      ? `Done already: ${packet.doneAlready.slice(-6).map(entry => String(entry || '').trim()).filter(Boolean).join(' | ').slice(0, 1000)}`
      : '',
    Array.isArray(packet.recentEvents) && packet.recentEvents.length
      ? `Recent stream events: ${packet.recentEvents.slice(-5).map(entry => String(entry?.message || entry?.text || entry?.stage || '').trim()).filter(Boolean).join(' | ').slice(0, 1000)}`
      : '',
    `Packet id: ${packet.id || packet.contextPacketId || ''}`,
    'Use this update for status/progress questions. Do not steer the Worker unless the user clearly gives a correction, cancellation, or direction change.',
  ].filter(Boolean).join('\n');
  try {
    dc.send(JSON.stringify({
      type: 'conversation.item.create',
      item: {
        type: 'message',
        role: 'system',
        content: [{ type: 'input_text', text: lines }],
      },
    }));
    return true;
  } catch (err) {
    console.warn('[voice-agent-realtime] context update failed', err);
    return false;
  }
}

function clearVoiceAgentRealtimePendingCreateResponse() {
  if (voiceAgentRealtimePendingCreateResponse?.timer) {
    clearTimeout(voiceAgentRealtimePendingCreateResponse.timer);
  }
  voiceAgentRealtimePendingCreateResponse = null;
}

function sendVoiceAgentRealtimeResponseCreate(reason = 'manual') {
  const dc = voiceAgentRealtimeConnection?.dc;
  if (!dc || dc.readyState !== 'open') return false;
  try {
    dc.send(JSON.stringify({ type: 'response.create' }));
    if (window.__voiceAgentRealtimeDebug) console.debug('[voice-agent-realtime] response.create', reason);
    return true;
  } catch (err) {
    if (window.__voiceAgentRealtimeDebug) console.warn('[voice-agent-realtime] response.create failed', err);
    return false;
  }
}

export function scheduleVoiceAgentRealtimeResponseAfterSkillContext(reason = 'ptt_release') {
  clearVoiceAgentRealtimePendingCreateResponse();
  const createdAt = Date.now();
  const pending = { createdAt, reason, timer: null };
  pending.timer = setTimeout(() => {
    if (voiceAgentRealtimePendingCreateResponse !== pending) return;
    voiceAgentRealtimePendingCreateResponse = null;
    sendVoiceAgentRealtimeResponseCreate(`${reason}_skill_context_timeout`);
  }, 5000);
  voiceAgentRealtimePendingCreateResponse = pending;
}

export function finishVoiceAgentRealtimePendingResponse(reason = 'skill_context_ready') {
  if (!voiceAgentRealtimePendingCreateResponse) return false;
  clearVoiceAgentRealtimePendingCreateResponse();
  return sendVoiceAgentRealtimeResponseCreate(reason);
}

function normalizeVoiceAgentRealtimeContextKey(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function sanitizeVoiceAgentRealtimeSkillContext(rawContext) {
  const context = String(rawContext || '').trim();
  if (!context) return '';
  const body = context
    .split(/\r?\n/)
    .filter((line) => !/^Latest spoken request\s*:/i.test(String(line || '').trim()))
    .join('\n')
    .replace(/^##\s*Realtime Skill Trigger Update\s*/i, '')
    .trim();
  if (!body) return '';
  return [
    '## Realtime Skill Trigger Update',
    'Metadata for the current audio turn only. The user did not send a second message. Do not mention duplicate input because of this update.',
    body,
  ].join('\n');
}

function pruneVoiceAgentRealtimeRecentList(list, maxAgeMs) {
  const now = Date.now();
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (now - Number(list[i]?.at || 0) > maxAgeMs) list.splice(i, 1);
  }
  return list;
}

const voiceAgentRealtimeRecentSkillContextKeys = [];

function shouldInjectVoiceAgentRealtimeSkillContext(sessionId, transcript) {
  const textKey = normalizeVoiceAgentRealtimeContextKey(transcript);
  if (!textKey) return false;
  pruneVoiceAgentRealtimeRecentList(voiceAgentRealtimeRecentSkillContextKeys, 4500);
  const key = `${sessionId || ''}:${textKey}`;
  if (voiceAgentRealtimeRecentSkillContextKeys.some((entry) => entry.key === key)) {
    if (window.__voiceAgentRealtimeDebug) console.debug('[voice-agent-realtime] duplicate skill context ignored', { sessionId, textLen: String(transcript || '').length });
    return false;
  }
  voiceAgentRealtimeRecentSkillContextKeys.push({ key, at: Date.now() });
  while (voiceAgentRealtimeRecentSkillContextKeys.length > 24) voiceAgentRealtimeRecentSkillContextKeys.shift();
  return true;
}

export async function injectVoiceAgentRealtimeSkillContext(sessionId, transcript, options = {}) {
  const dc = voiceAgentRealtimeConnection?.dc;
  const text = String(transcript || '').trim();
  if (!dc || dc.readyState !== 'open' || !text) return false;
  if (!shouldInjectVoiceAgentRealtimeSkillContext(sessionId, text)) return false;
  try {
    const response = await fetch('/api/voice-agent/realtime-skill-context', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId,
        transcript: text,
        maxChars: options.maxChars || 4200,
      }),
    });
    const data = await response.json().catch(() => ({}));
    const context = [data?.memoryContext, data?.context].map((value) => sanitizeVoiceAgentRealtimeSkillContext(value)).filter(Boolean).join('\n\n');
    if (!response.ok || data?.success === false || !context) return false;
    dc.send(JSON.stringify({
      type: 'conversation.item.create',
      item: {
        type: 'message',
        role: 'system',
        content: [{ type: 'input_text', text: context }],
      },
    }));
    addSessionProcessEntry(sessionId, 'skill', `Realtime skill trigger matched: ${(data.skills || []).map(s => s.id).filter(Boolean).join(', ')}`, {
      actor: 'Voice Agent (Realtime)',
      skills: data.skills || [],
    });
    return true;
  } catch (err) {
    if (window.__voiceAgentRealtimeDebug) console.warn('[voice-agent-realtime] skill context injection failed', err);
    return false;
  }
}

function requestVoiceAgentRealtimeWorkerNarration(reason = 'worker_context_tick') {
  if (voiceAgentRealtimeConnection?.voicePolicy) return false;
  const dc = voiceAgentRealtimeConnection?.dc;
  if (!dc || dc.readyState !== 'open') return false;
  if (voiceAgentRealtimeQuiet?.active) return false;
  if (realtimeNarrationMode !== 'milestones') return false;
  if (voiceAgentRealtimeConnection?.activeResponse || realtimeVoicePlaybackActive || realtimeVoiceActiveResponseId) return false;
  const now = Date.now();
  const minGap = 20000;
  if (now - Number(voiceAgentRealtimeConnection?.lastNarrationRequestAt || 0) < minGap) return false;
  if (now - Number(voiceAgentRealtimeConnection?.lastResponseEndedAt || 0) < 8000) return false;
  voiceAgentRealtimeConnection.lastNarrationRequestAt = now;
  voiceAgentRealtimeConnection.narrationPending = true;
  try {
    dc.send(JSON.stringify({
      type: 'response.create',
      response: {
        output_modalities: ['audio'],
        instructions: [
          'You are Prometheus in realtime voice mode.',
          'Review the freshest Live Worker context update already in this conversation.',
          'If the user benefits from a short progress update, speak one natural sentence grounded in that worker context.',
          'If the update is minor, duplicate, uncertain, or not useful, produce no spoken update.',
          'Speak only normal words and numbers. Never vocalize punctuation marks, symbols, emoji, markdown, bullets, dashes, or standalone characters.',
          'Do not steer, dispatch, or interrupt the Worker from this narration tick.',
          `Narration tick reason: ${String(reason || 'worker_context_tick')}`,
        ].join('\n'),
      },
    }));
    return true;
  } catch (err) {
    try { addProcessEntry?.('warn', `Realtime narration request failed: ${String(err?.message || err)}`); } catch {}
    return false;
  }
}

function requestVoiceAgentRealtimeFinalSummary(text, options = {}) {
  const content = String(text || '').replace(/\s+/g, ' ').trim();
  const dc = voiceAgentRealtimeConnection?.dc;
  if (!content || !dc || dc.readyState !== 'open') return false;
  if (voiceAgentRealtimeQuiet?.active) return false;
  const sid = String(options.sessionId || window.activeChatSessionId || '').trim();
  const connSid = String(voiceAgentRealtimeConnection?.sessionId || '').trim();
  if (sid && connSid && sid !== connSid) return false;
  if (voiceAgentRealtimeConnection?.activeResponse || realtimeVoicePlaybackActive || realtimeVoiceActiveResponseId) return false;
  try {
    dc.send(JSON.stringify({
      type: 'conversation.item.create',
      item: {
        type: 'message',
        role: 'user',
        content: [{
          type: 'input_text',
          text: [
            '[WORKER_FINAL_RESPONSE]',
            'The Prometheus worker has finished. Give the user one natural spoken wrap-up in your own realtime voice.',
            'Do not read this verbatim. Do not repeat the full worker answer. Do not preserve the worker wording or sentence order.',
            'Summarize the result, outcome, or next useful thing conversationally. Quote only tiny names, paths, or labels when needed.',
            'Keep it concise unless the result genuinely needs detail.',
            '',
            content.slice(0, 5000),
            '[/WORKER_FINAL_RESPONSE]',
          ].join('\n'),
        }],
      },
    }));
    dc.send(JSON.stringify({
      type: 'response.create',
      response: {
        output_modalities: ['audio'],
        instructions: 'You are Prometheus in realtime voice mode. Speak a natural, concise wrap-up grounded in the worker final response. Use your own words; do not read whole worker sentences unchanged or preserve its structure. Do not start new work.',
      },
    }));
    return true;
  } catch (err) {
    try { addProcessEntry?.('warn', `Realtime final summary request failed: ${String(err?.message || err)}`); } catch {}
    return false;
  }
}

export function requestVoiceAgentRealtimeFinalSummaryWithRetry(text, options = {}) {
  const content = String(text || '').trim();
  const key = String(options.key || `${String(options.sessionId || '')}:${content.length}:${content.slice(0, 120)}`);
  if (!content || key === voiceAgentRealtimeLastHotRestartSummaryKey) return false;
  const markIfSpoken = () => {
    if (key === voiceAgentRealtimeLastHotRestartSummaryKey) return true;
    const spoke = requestVoiceAgentRealtimeFinalSummary(content, options);
    if (spoke) voiceAgentRealtimeLastHotRestartSummaryKey = key;
    return spoke;
  };
  if (markIfSpoken()) return true;
  if (voiceAgentRealtimeConnection?.dc?.readyState !== 'open' || voiceAgentRealtimeQuiet?.active) return false;
  [900, 2400].forEach((delay) => {
    setTimeout(() => {
      try { markIfSpoken(); } catch {}
    }, delay);
  });
  return false;
}

export async function refreshVoiceAgentRealtimeWorkerContext(reason = 'manual_refresh', options = {}) {
  const sid = String(voiceAgentRealtimeConnection?.sessionId || window.activeChatSessionId || '').trim();
  if (!sid || !voiceAgentRealtimeConnection?.dc || voiceAgentRealtimeConnection.dc.readyState !== 'open') return null;
  try {
    const response = await fetch('/api/voice-agent/realtime-context', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: sid, source: `desktop_realtime_${reason}` }),
    });
    const data = await response.json().catch(() => ({}));
    const packet = overlayPendingVoiceAgentRealtimeWorkerPacket(data?.contextPacket || null, sid, reason);
    if (packet) {
      sendVoiceAgentRealtimeContextUpdate(packet, { reason });
      if (options.requestNarration === true && packet.active === true) requestVoiceAgentRealtimeWorkerNarration(reason);
    }
    return packet;
  } catch (err) {
    if (window.__voiceAgentRealtimeDebug) console.warn('[voice-agent-realtime] context refresh failed', err);
    return null;
  }
}

export function startVoiceAgentRealtimeContextRefreshLoop(conn) {
  if (voiceAgentRealtimeContextRefreshTimer) clearInterval(voiceAgentRealtimeContextRefreshTimer);
  const run = () => {
    if (!voiceAgentRealtimeConnection || voiceAgentRealtimeConnection !== conn) return;
    refreshVoiceAgentRealtimeWorkerContext('periodic_worker_context', { requestNarration: true }).catch(() => {});
  };
  voiceAgentRealtimeContextRefreshTimer = setInterval(run, 5600);
  setTimeout(run, 1500);
}

// Per-response tracking for explicit realtime worker handoffs. The old
// transcript-claim recovery is intentionally disabled: realtime must call
// dispatch_prometheus_worker explicitly, not auto-start Worker from spoken text.
export const voiceAgentRealtimeTurn = {
  hadFunctionCall: false,
  dispatchedWorkerThisResponse: false,
  lastUserTranscript: '',
  lastAssistantTranscript: '',
  liveUserTranscript: '',
  liveAssistantTranscript: '',
  desktopUserTurn: null,
  desktopAssistantTurn: null,
  suppressAssistantTranscript: false,
  nudged: false,
  pendingWorkerDispatch: null,
  recentTranscriptEvents: [],
};
let voiceAgentRealtimeCodexBridgeEventPoll = null;
const REALTIME_HANDOFF_RECOVERY_ENABLED = false;
const REALTIME_HANDOFF_CLAIM_RE = /\b(hand(?:ing|ed)?\s*(?:it|that|this)?\s*off|to the worker|kick(?:ing)?\s*(?:it|that)?\s*off|i('?ve|\s*have)?\s*started|getting started|i'?ll\s*(?:start|get|run|handle|take care)|on it|working on (?:it|that)|in progress|started (?:it|that|the|on)|spun? up|firing up)\b/i;

function normalizeRealtimeAgentMatchText(value) {
  return String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function getPendingVoiceAgentRealtimeWorkerDispatch(sessionId) {
  const pending = voiceAgentRealtimeTurn.pendingWorkerDispatch;
  const sid = String(sessionId || window.activeChatSessionId || '').trim();
  if (!pending || pending.sessionId !== sid) return null;
  if (Date.now() - Number(pending.startedAt || 0) > 30000) {
    voiceAgentRealtimeTurn.pendingWorkerDispatch = null;
    return null;
  }
  return pending;
}

function makePendingVoiceAgentRealtimeWorkerPacket(sessionId, reason = 'worker_dispatch_pending') {
  const pending = getPendingVoiceAgentRealtimeWorkerDispatch(sessionId);
  if (!pending) return null;
  const id = pending.contextPacketId || `realtime_pending_worker_${pending.startedAt}`;
  return {
    id,
    contextPacketId: id,
    active: true,
    summary: `The Prometheus worker has just been dispatched and is starting up: ${pending.task}`,
    currentGoal: pending.task,
    currentPhase: 'starting',
    activeToolName: 'dispatch_prometheus_worker',
    activeToolLabel: 'Worker dispatch is starting',
    pendingSteerCount: 0,
    activeRun: null,
    trigger: {
      source: 'realtime_agent_dispatch',
      detail: pending.task,
      startedAt: pending.startedAt,
    },
    currentlyDoing: 'Starting the Prometheus worker for the realtime voice handoff.',
    doneAlready: ['Realtime voice agent sent the task to the Prometheus worker.'],
    observations: [`Pending worker context synthesized locally because the live worker registry has not caught up yet. Reason: ${reason}.`],
    processEntries: [],
    recentEvents: [],
  };
}

export function overlayPendingVoiceAgentRealtimeWorkerPacket(packet, sessionId, reason = 'worker_context') {
  if (packet?.active === true) {
    voiceAgentRealtimeTurn.pendingWorkerDispatch = null;
    return packet;
  }
  return makePendingVoiceAgentRealtimeWorkerPacket(sessionId, reason) || packet;
}

export function shouldIgnoreVoiceAgentRealtimeTranscriptEvent(sessionId, event, transcript) {
  const textKey = normalizeVoiceAgentRealtimeContextKey(transcript);
  if (!textKey) return true;
  const itemId = String(event?.item_id || event?.item?.id || '').trim();
  const list = pruneVoiceAgentRealtimeRecentList(voiceAgentRealtimeTurn.recentTranscriptEvents, 4500);
  const itemKey = itemId ? `${sessionId || ''}:${itemId}` : '';
  const duplicate = list.some((entry) => (
    (itemKey && entry.itemKey === itemKey)
    || (entry.textKey === textKey && Date.now() - Number(entry.at || 0) < 4500)
  ));
  if (duplicate) {
    if (window.__voiceAgentRealtimeDebug) console.debug('[voice-agent-realtime] duplicate transcript event ignored', { sessionId, itemId, textLen: String(transcript || '').length });
    return true;
  }
  list.push({ itemKey, textKey, at: Date.now() });
  while (list.length > 24) list.shift();
  return false;
}

export function markVoiceAgentRealtimeWorkerDispatch(sessionId, task) {
  const sid = String(sessionId || window.activeChatSessionId || '').trim();
  const cleanTask = String(task || '').trim();
  if (!sid || !cleanTask) return null;
  voiceAgentRealtimeTurn.pendingWorkerDispatch = {
    sessionId: sid,
    task: cleanTask,
    startedAt: Date.now(),
    contextPacketId: `realtime_pending_worker_${Date.now()}`,
  };
  const packet = makePendingVoiceAgentRealtimeWorkerPacket(sid, 'worker_dispatch');
  if (packet) sendVoiceAgentRealtimeContextUpdate(packet, { reason: 'worker_dispatch_pending' });
  return packet;
}

export function removeRecentRealtimeAgentChatMessage(sessionId, role, text) {
  const sid = String(sessionId || window.activeChatSessionId || '').trim();
  const target = normalizeRealtimeAgentMatchText(text);
  if (!sid || !target) return false;
  const sess = getChatSessionById(sid);
  const history = sess?.history;
  if (!Array.isArray(history)) return false;
  const wantedRole = role === 'user' ? 'user' : 'ai';
  const now = Date.now();
  for (let i = history.length - 1; i >= Math.max(0, history.length - 12); i -= 1) {
    const msg = history[i];
    if (!msg || msg.role !== wantedRole || msg.source !== 'voice_agent_realtime') continue;
    if (now - Number(msg.timestamp || now) > 120000) continue;
    const candidate = normalizeRealtimeAgentMatchText(msg.content || msg.text || '');
    if (candidate && (candidate === target || candidate.includes(target) || target.includes(candidate))) {
      history.splice(i, 1);
      try { persistSession(sid); } catch {}
      if (window.activeChatSessionId === sid) {
        window.chatHistory = history;
        try { renderChatMessages(); } catch {}
      }
      return true;
    }
  }
  return false;
}

export function cancelVoiceAgentRealtimeResponseForDispatch() {
  const dc = voiceAgentRealtimeConnection?.dc;
  if (dc && dc.readyState === 'open') {
    try { dc.send(JSON.stringify({ type: 'response.cancel' })); } catch {}
    try { dc.send(JSON.stringify({ type: 'output_audio_buffer.clear' })); } catch {}
  }
  if (voiceAgentRealtimeConnection) {
    voiceAgentRealtimeConnection.activeResponse = false;
    voiceAgentRealtimeConnection.narrationPending = false;
    voiceAgentRealtimeConnection.lastResponseEndedAt = Date.now();
  }
  setRealtimeVoicePlaybackActive(false);
  setRealtimeVoiceActiveResponseId('');
}

export function sendRealtimeAgentCreateResponseFlag(enabled) {
  const dc = voiceAgentRealtimeConnection?.dc;
  if (!dc || dc.readyState !== 'open') return;
  const listenMode = voiceAgentRealtimeConnection?.listenMode || voiceAgentRealtimeListenMode;
  // Quiet mode (create_response gating) only applies to always-listening server VAD.
  // In push-to-talk there is no turn_detection, so don't reinstate server VAD here.
  if (listenMode !== 'always_listening') return;
  const turnDetection = {
    type: 'server_vad',
    threshold: 0.5,
    prefix_padding_ms: 300,
    silence_duration_ms: 500,
    create_response: false,
  };
  try {
    if (voiceAgentRealtimeConnection?.provider === 'xai') {
      dc.send(JSON.stringify({
        type: 'session.update',
        session: { turn_detection: turnDetection },
      }));
    } else {
      dc.send(JSON.stringify({
        type: 'session.update',
        session: {
          type: 'realtime',
          audio: {
            input: {
              turn_detection: turnDetection,
              transcription: { model: 'gpt-realtime-whisper' },
            },
          },
        },
      }));
    }
  } catch {}
}

export function setRealtimeAgentWakePhrase(phrase) {
  const clean = String(phrase || '').replace(/\s+/g, ' ').trim();
  voiceAgentRealtimeQuiet.wakePhrase = clean;
  voiceAgentRealtimeQuiet.wakeNormalized = normalizeRealtimeWakePhrase(clean);
  assignRealtimeSessionWakePhrase(clean);
}

export function activateRealtimeAgentQuietMode() {
  if (voiceAgentRealtimeConnection?.voicePolicy) {
    stopVerifiedSpeech(voiceAgentRealtimeConnection);
    clearMilestones(voiceAgentRealtimeConnection);
    voiceAgentRealtimeConnection.spokenTurn = null;
    if (voiceAgentRealtimeConnection.voiceWork) voiceAgentRealtimeConnection.voiceWork.muted = true;
  }
  if (!voiceAgentRealtimeConnection) return;
  voiceAgentRealtimeQuiet.active = true;
  voiceAgentRealtimeQuiet.pendingActivate = false;
  if (voiceAgentRealtimeQuiet.wakePhrase) {
    setRealtimeWakeGate(buildRealtimeWakeGateFromPhrase(voiceAgentRealtimeQuiet.wakePhrase, 'realtime_agent_quiet_mode'));
  }
  stopRealtimeVoicePlayback({ recordInterrupt: true, reason: 'realtime_agent_quiet_mode' });
  sendRealtimeAgentCreateResponseFlag(false);
  const phrase = voiceAgentRealtimeQuiet.wakePhrase;
  showToast('Quiet mode', phrase ? `Silent until you say "${phrase}".` : 'Silent until you wake Prometheus.', 'info', 2600);
  setUnifiedVoiceButtonState();
  renderRealtimeWakeGateState();
}

function deactivateRealtimeAgentQuietMode() {
  if (!voiceAgentRealtimeQuiet.active) return;
  voiceAgentRealtimeQuiet.active = false;
  voiceAgentRealtimeQuiet.pendingActivate = false;
  clearRealtimeWakeGate({ silent: true, clearInput: true });
  sendRealtimeAgentCreateResponseFlag(true);
  setUnifiedVoiceButtonState();
  renderRealtimeWakeGateState();
}

export function handleRealtimeAgentQuietTranscript(transcript) {
  if (!voiceAgentRealtimeQuiet.active) return false;
  const wake = voiceAgentRealtimeQuiet.wakeNormalized;
  if (!wake) return true;
  const remainder = wakeRemainder(transcript, voiceAgentRealtimeQuiet.wakePhrase || wake);
  if (remainder === null) {
    sendRealtimeAgentCreateResponseFlag(false);
    cancelVoiceAgentRealtimeResponseForDispatch();
    return true; // not woken — stay silent and suppress transcript display
  }
  deactivateRealtimeAgentQuietMode();
  showToast('Awake', 'Prometheus is listening again.', 'success', 1800);
  if (!remainder) return true;
  const dc = voiceAgentRealtimeConnection?.dc;
  if (dc?.readyState === 'open' && voiceAgentRealtimeConnection?.transport !== 'codex_app_server') {
    try { dc.send(JSON.stringify({ type: 'response.create' })); } catch {}
  }
  return false;
}

export function isVoiceAgentRealtimeMode() {
  if (!realtimeVoiceRepliesEnabled) return false;
  // openai_realtime (WebRTC) or xai (WebSocket) qualify as full realtime agent,
  // each gated by its own per-provider realtime opt-in checkbox.
  const mode = normalizeDesktopVoiceMode(desktopVoiceSettings.voiceMode);
  if (mode === 'openai_realtime') return true;
  if (mode === 'xai') return desktopVoiceSettings.voiceAgentXaiRealtime === true;
  return false;
}

function installCodexV3RealtimeCommandGuard(dc) {
  if (!dc || dc.__prometheusCodexV3Guard) return;
  const nativeSend = dc.send.bind(dc);
  // ChatGPT OAuth AVAS v3 carries microphone/audio over WebRTC, but its data
  // channel is *not* the public OpenAI Realtime event API. Public commands
  // such as conversation.item.create and response.create are rejected by v3
  // (and were producing a toast per attempted context/history update). The
  // session's voice, prompt, and client-managed Prometheus handoff policy are
  // supplied by thread/realtime/start.
  const publicRealtimeCommands = /^(?:conversation\.item\.create|response\..+|input_audio_buffer\..+|output_audio_buffer\..+|session\.update)$/;
  dc.send = (payload) => {
    let event = null;
    try { event = typeof payload === 'string' ? JSON.parse(payload) : null; } catch {}
    if (event && publicRealtimeCommands.test(String(event.type || ''))) {
      if (window.__voiceAgentRealtimeDebug) console.debug('[voice-agent-realtime] skipped public command on Codex AVAS v3', event.type);
      return;
    }
    return nativeSend(payload);
  };
  dc.__prometheusCodexV3Guard = true;
}

export async function startVoiceAgentRealtimeSession(sessionId, options = {}) {
  // Provider dispatch: xAI uses a native WebSocket transport, OpenAI uses WebRTC.
  if (wantsXaiRealtimeMode()) return startXaiRealtimeSession(sessionId, options);
  if (voiceAgentRealtimeConnection?.dc?.readyState === 'open') return voiceAgentRealtimeConnection;
  if (voiceAgentRealtimeConnecting) return voiceAgentRealtimeConnecting;
  const sid = String(sessionId || window.activeChatSessionId || 'default').trim() || 'default';
  // The welcome screen is backed by a draft ID until its first real turn. A
  // voice session is that first turn, so materialize it before transcript
  // events arrive instead of silently dropping them against a missing session.
  if (sid === String(window.activeChatSessionId || '').trim()) {
    const session = ensureActiveChatSessionExists();
    window.chatHistory = Array.isArray(session.history) ? session.history : (session.history = []);
    window.processLogEntries = Array.isArray(session.processLog) ? session.processLog : (session.processLog = []);
    try { saveChatSessions(); } catch {}
  }
  const listenMode = String(options.listenMode || 'push_to_talk').trim();
  voiceAgentRealtimeListenMode = listenMode;

  voiceAgentRealtimeConnecting = (async () => {
    const startedAt = Date.now();
    addSessionProcessEntry(sid, 'info', 'Voice Agent (Realtime): bootstrapping session.', { actor: 'Voice Agent (Realtime)' });

    // 1. Bootstrap Prometheus context/tools. When the local Codex app-server
    // bridge is available this is context-only and never mints or reads an API key.
    const realtimeStatusResp = await fetch('/api/realtime/status', { cache: 'no-store' });
    const realtimeStatus = await realtimeStatusResp.json().catch(() => ({}));
    const useCodexOauthBridge = !String(desktopVoiceSettings.provider || '').startsWith('custom:') && realtimeStatusResp.ok
      && realtimeStatus?.codexBridgeAvailable === true
      && realtimeStatus?.transport === 'codex_app_server'
      && realtimeStatus?.auth === 'chatgpt_oauth_app_server';
    if (!String(desktopVoiceSettings.provider || '').startsWith('custom:') && realtimeStatus?.authMode === 'codex_oauth' && !useCodexOauthBridge) {
      throw new Error(realtimeStatus?.codexBridgeError || 'Codex is not signed in with ChatGPT OAuth for Realtime voice.');
    }
    const wakeGate = getRealtimeWakeGate?.();
    voiceAgentRealtimeQuiet.active = !!(wakeGate?.active && wakeGate?.suppressVoice === true);
    voiceAgentRealtimeQuiet.pendingActivate = false;
    setRealtimeAgentWakePhrase(wakeGate?.phrase || '');
    const bootstrapResp = await fetch('/api/voice-agent/realtime-bootstrap', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: sid,
        provider: desktopVoiceSettings.provider || 'openai',
        model: desktopVoiceSettings.model || undefined,
        voice: realtimeVoiceSelection || 'marin',
        speed: getCurrentRealtimeVoiceSpeed(),
        voiceRuntime: wakeGate?.phrase
          ? { wakePhrase: wakeGate.phrase, wakeGateActive: wakeGate?.suppressVoice === true }
          : undefined,
        deviceTime: desktopVoiceDeviceTimeContext(),
        contextOnly: useCodexOauthBridge,
        voiceRouting: voiceRouting(),
        voiceTarget: options.voiceTarget || desktopVoiceTargetForBootstrap(),
        voiceRoom: options.voiceRoom || desktopVoiceRoomContextForSession(sid) || undefined,
      }),
    });
    const bootstrap = await bootstrapResp.json().catch(() => ({}));
    if (!bootstrapResp.ok || !bootstrap?.success) {
      throw new Error(bootstrap?.error || `Voice agent realtime bootstrap failed (${bootstrapResp.status})`);
    }
    logDesktopVoiceLatency?.(sid, 'realtime-agent bootstrap', startedAt);

    // 2. Establish WebRTC: mic in (sendrecv) + audio out
    const pc = new RTCPeerConnection();
    let audio = document.getElementById('voice-agent-realtime-audio');
    if (!audio) {
      audio = document.createElement('audio');
      audio.id = 'voice-agent-realtime-audio';
      audio.autoplay = true;
      audio.playsInline = true;
      audio.style.display = 'none';
      document.body.appendChild(audio);
    }
    audio.muted = false;
    audio.volume = 1;
    pc.ontrack = (event) => {
      stabilizeVoiceAgentRealtimeOutput(audio, event.streams[0]);
      audio.play?.().catch((err) => {
        console.warn('[voice-agent-realtime] audio playback blocked', err);
      });
    };

    const micStream = await voiceInput.capture({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    const micTrack = micStream.getAudioTracks()[0];
    micTrack.enabled = listenMode === 'always_listening';
    pc.addTrack(micTrack, micStream);
    // Explicit recvonly audio transceiver so OpenAI knows we want audio back.
    try { pc.addTransceiver('audio', { direction: 'recvonly' }); } catch {}

    const dc = pc.createDataChannel('oai-events');
    dc.addEventListener('message', (msgEvent) => {
      let event = null;
      try { event = JSON.parse(msgEvent.data); } catch { return; }
      if (voiceAgentRealtimeConnection?.dc !== dc) return;
      handleVoiceAgentRealtimeEvent(event, sid).catch(() => {});
    });

    const dcOpen = new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Voice agent realtime data channel did not open.')), 12000);
      dc.addEventListener('open', () => { clearTimeout(timeout); resolve(true); }, { once: true });
      dc.addEventListener('error', () => { clearTimeout(timeout); reject(new Error('Voice agent realtime data channel failed.')); }, { once: true });
    });

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    let answerSdp = '';
    let codexBridgeSessionId = '';
    if (useCodexOauthBridge) {
      const sdpResp = await fetch('/api/realtime/codex-bridge/call', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sdp: offer.sdp,
          ownerSessionId: sid,
          voice: bootstrap.voice,
          instructions: bootstrap.instructions,
          tools: Array.isArray(bootstrap.tools) ? bootstrap.tools : [],
        }),
      });
      const bridgeResult = await sdpResp.json().catch(() => ({}));
      if (!sdpResp.ok || !bridgeResult?.success) {
        throw realtimeVoiceErrorFromResponse(
          bridgeResult,
          sdpResp.status,
          `Codex OAuth realtime bridge failed (${sdpResp.status})`,
        );
      }
      answerSdp = String(bridgeResult.sdp || '');
      codexBridgeSessionId = String(bridgeResult.sessionId || '');
    } else {
      const sdpResp = await fetch('/api/voice-agent/realtime-call', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sdp: offer.sdp, callToken: bootstrap.callToken, provider: desktopVoiceSettings.provider || 'openai', model: desktopVoiceSettings.model || bootstrap.model }),
      });
      answerSdp = await sdpResp.text();
      if (!sdpResp.ok) throw new Error(answerSdp || `Realtime call failed (${sdpResp.status})`);
    }
    answerSdp = `${String(answerSdp || '').replace(/\r\n|\r|\n/g, '\n').replace(/\s+$/g, '').replace(/\n/g, '\r\n')}\r\n`;
    await pc.setRemoteDescription({ type: 'answer', sdp: answerSdp });
    await dcOpen;
    if (useCodexOauthBridge) installCodexV3RealtimeCommandGuard(dc);
    if (window.__voiceAgentRealtimeDebug) {
      console.debug('[voice-agent-realtime] data channel open; bootstrap', {
        model: bootstrap.model,
        voice: bootstrap.voice,
        toolCount: bootstrap.toolCount,
        listenMode,
        auth: useCodexOauthBridge ? 'chatgpt_oauth_app_server' : (bootstrap.auth || 'api_key'),
      });
    }

    // 3. Configure turn detection per listen mode (gpt-realtime format — under audio.input)
    //    always_listening -> server VAD auto-commits + auto-replies.
    //    push_to_talk     -> turn_detection disabled; audio only flows while the
    //                        mic track is enabled (button held), and we manually
    //                        commit + create_response on release. This stops the
    //                        session from "staying on" / auto-replying when PTT is on.
    try {
      const sessionUpdate = {
        type: 'session.update',
        session: {
          type: 'realtime',
          audio: {
            output: {
              voice: normalizeRealtimeVoice(realtimeVoiceSelection || getStoredVoiceSetting('realtime_voice', 'marin')),
              speed: getCurrentRealtimeVoiceSpeed(),
            },
            input: {
              turn_detection: listenMode === 'always_listening'
                ? {
                    type: 'server_vad',
                    threshold: 0.5,
                    prefix_padding_ms: 300,
                    silence_duration_ms: 500,
                    create_response: false,
                  }
                : null,
              transcription: { model: 'gpt-realtime-whisper' },
            },
          },
          ...(useCodexOauthBridge && bootstrap.instructions
            ? { instructions: bootstrap.instructions }
            : {}),
          ...(useCodexOauthBridge && Array.isArray(bootstrap.tools) && bootstrap.tools.length
            ? { tools: bootstrap.tools, tool_choice: 'auto' }
            : {}),
        },
      };
      dc.send(JSON.stringify(sessionUpdate));
      if (window.__voiceAgentRealtimeDebug) console.debug('[voice-agent-realtime] sent session.update', sessionUpdate.session.audio);
    } catch (err) {
      if (window.__voiceAgentRealtimeDebug) console.warn('[voice-agent-realtime] session.update failed', err);
    }

    // Seed the live session with the chat thread the user just had on screen so
    // the voice agent continues the conversation instead of starting fresh.
    seedVoiceAgentRealtimeConversationHistory(dc, sid);

    voiceAgentRealtimeConnection = {
      voicePolicy: voicePolicy(bootstrap),
      managedVoice: !!bootstrap.routing,
      readbackUnavailable: message => showDesktopVoiceStatus('Voice', message),
      pc,
      dc,
      audio,
      micStream,
      micTrack,
      sessionId: sid,
      listenMode,
      provider: 'openai_realtime',
      transport: useCodexOauthBridge ? 'codex_app_server' : 'openai_public_realtime',
      auth: useCodexOauthBridge ? 'chatgpt_oauth_app_server' : (bootstrap.auth || 'api_key'),
      codexBridgeSessionId,
    };
    startCodexBridgeRealtimeEventPoll(voiceAgentRealtimeConnection);
    if (voiceAgentRealtimeQuiet.active) sendRealtimeAgentCreateResponseFlag(false);
    startVoiceAgentRealtimeContextRefreshLoop(voiceAgentRealtimeConnection);
    pc.addEventListener('connectionstatechange', () => {
      if (['closed', 'failed', 'disconnected'].includes(pc.connectionState)) {
        if (voiceAgentRealtimeConnection?.pc === pc) {
          stopVoiceAgentRealtimeSession();
        }
      }
    });
    logDesktopVoiceLatency?.(sid, 'realtime-agent ready', startedAt);
    const voiceAuthLabel = useCodexOauthBridge ? 'ChatGPT OAuth via Codex' : (bootstrap.auth || 'API key');
    addSessionProcessEntry(sid, 'info', `Voice Agent (Realtime): connected (${listenMode}, ${voiceAuthLabel}).`, { actor: 'Voice Agent (Realtime)' });
    return voiceAgentRealtimeConnection;
  })().finally(() => {
    voiceAgentRealtimeConnecting = null;
  });
  return voiceAgentRealtimeConnecting;
}

export function stopVoiceAgentRealtimeSession() {
  stopVerifiedSpeech(voiceAgentRealtimeConnection);
  const conn = voiceAgentRealtimeConnection;
  stopCodexBridgeRealtimeEventPoll();
  voiceAgentRealtimeConnection = null;
  voiceAgentRealtimeConnecting = null;
  voiceAgentRealtimeListenMode = 'idle';
  voiceAgentRealtimeFunctionCallBuffers.clear();
  setDesktopVoiceOrbToolActiveUntil(0);
  desktopVoiceOrbActiveToolCalls.clear();
  clearVoiceAgentRealtimePendingCreateResponse();
  if (voiceAgentRealtimeContextRefreshTimer) {
    clearInterval(voiceAgentRealtimeContextRefreshTimer);
    voiceAgentRealtimeContextRefreshTimer = null;
  }
  try { conn?.cleanup?.(); } catch {}
  if (conn?.codexBridgeSessionId) {
    fetch('/api/realtime/codex-bridge/stop', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: conn.codexBridgeSessionId }),
      keepalive: true,
    }).catch(() => {});
  }
  try { conn?.dc?.close(); } catch {}
  try { conn?.pc?.close(); } catch {}
  try { if (conn?.audio) conn.audio.srcObject = null; } catch {}
  try { conn?.micStream?.getTracks().forEach((t) => t.stop()); } catch {}
}

export function setVoiceAgentRealtimeMicEnabled(enabled) {
  const track = voiceAgentRealtimeConnection?.micTrack;
  if (!track) return;
  track.enabled = !!enabled;
}

// Seed the live realtime session with the recent chat thread so the voice agent
// picks up the conversation the user just had on screen instead of starting cold.
// Injected as a single system context item (mirrors the skill-context injection)
// right after the data channel opens — robust against instruction clamping and
// not dependent on a server restart.
function seedVoiceAgentRealtimeConversationHistory(dc, sessionId) {
  try {
    if (!dc || dc.readyState !== 'open') return false;
    const sid = String(sessionId || window.activeChatSessionId || '').trim();
    if (!sid) return false;
    const sess = getChatSessionById(sid);
    const history = Array.isArray(sess?.history) ? sess.history : [];
    const turns = history
      .filter((msg) => {
        const role = String(msg?.role || '');
        if (role !== 'user' && role !== 'ai' && role !== 'assistant') return false;
        const text = cleanVoiceTranscriptText(typeof msg?.content === 'string' ? msg.content : (msg?.content?.text || ''));
        return !!text;
      })
      .slice(-12)
      .map((msg) => {
        const speaker = String(msg?.role || '') === 'user' ? 'User' : 'Prometheus';
        const text = cleanVoiceTranscriptText(typeof msg?.content === 'string' ? msg.content : (msg?.content?.text || '')).slice(0, 600);
        return text ? `${speaker}: ${text}` : '';
      })
      .filter(Boolean);
    if (!turns.length) return false;
    const block = [
      'You are joining an in-progress chat the user just had on screen. Continue from here — do not reintroduce yourself, do not ask what they need from scratch, and reference what was already said. Recent conversation:',
      '',
      turns.join('\n'),
    ].join('\n');
    dc.send(JSON.stringify({
      type: 'conversation.item.create',
      item: {
        type: 'message',
        role: 'system',
        content: [{ type: 'input_text', text: block }],
      },
    }));
    if (window.__voiceAgentRealtimeDebug) console.debug('[voice-agent-realtime] seeded conversation history', { sessionId: sid, turns: turns.length });
    return true;
  } catch (err) {
    if (window.__voiceAgentRealtimeDebug) console.warn('[voice-agent-realtime] seed conversation history failed', err);
    return false;
  }
}

export function extractRealtimeAgentEventText(event = {}, options = {}) {
  const parts = [];
  const seen = new Set();
  const push = (value) => {
    if (value == null || (typeof value === 'object' && !Array.isArray(value))) return;
    if (Array.isArray(value)) return;
    const text = String(value || '').replace(/\s+/g, ' ').trim();
    if (!text) return;
    const key = text.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    parts.push(text);
  };
  ['transcript', 'text', 'delta', 'content', 'output_text', 'audio_transcript'].forEach((key) => push(event?.[key]));
  const nested = event?.item || event?.response || event?.message || null;
  ['transcript', 'text', 'delta', 'content', 'output_text', 'audio_transcript'].forEach((key) => push(nested?.[key]));
  const content = Array.isArray(nested?.content)
    ? nested.content
    : (Array.isArray(event?.content) ? event.content : []);
  content.forEach((part) => {
    ['transcript', 'text', 'delta', 'content', 'output_text', 'audio_transcript'].forEach((key) => push(part?.[key]));
  });
  if (!parts.length) return '';
  if (options.preferLongest) {
    return [...parts].sort((a, b) => b.length - a.length)[0] || '';
  }
  return parts[0] || '';
}

// Completed-event text is deliberately normalized by the extractor above.
// Realtime deltas can carry the leading space that marks the next word, so
// retain that boundary while a chat bubble is still streaming.
export function rawRealtimeAgentTranscriptDelta(event = {}) {
  const candidates = [event?.delta, event?.transcript, event?.text, event?.content, event?.output_text];
  const raw = candidates.find((value) => typeof value === 'string');
  return typeof raw === 'string' ? raw.replace(/\r?\n/g, ' ') : '';
}

export function appendRealtimeAgentTranscriptDelta(previous = '', rawDelta = '') {
  const before = String(previous || '');
  const next = String(rawDelta || '');
  if (!next) return before;
  if (!before) return next.trimStart();
  if (/^\s/.test(next) || /\s$/.test(before) || /^[,.;:!?%)\]}]/.test(next)) return `${before}${next}`;
  return `${before} ${next}`;
}

export function chooseRealtimeAgentFinalUserTranscript(eventTranscript = '', liveTranscript = '') {
  const eventText = String(eventTranscript || '').replace(/\s+/g, ' ').trim();
  const liveText = String(liveTranscript || '').replace(/\s+/g, ' ').trim();
  if (eventText && liveText) {
    if (liveText.length >= Math.max(12, Math.floor(eventText.length * 0.7)) && liveText.length >= eventText.length) return liveText;
    if (eventText.includes(liveText) || liveText.includes(eventText)) {
      return eventText.length >= liveText.length ? eventText : liveText;
    }
  }
  return eventText || liveText || '';
}

function refreshRealtimeAgentChatSurface(sessionId) {
  const sid = String(sessionId || window.activeChatSessionId || '').trim();
  if (!sid) return;
  const sess = getChatSessionById(sid);
  if (!sess) return;
  try { persistSession(sid); } catch {}
  if (window.activeChatSessionId === sid) {
    window.chatHistory = Array.isArray(sess.history) ? sess.history : [];
    try { renderChatMessages(); } catch {}
  }
}

function persistDesktopVoiceRoomTranscript(sessionId, role, content, turn) {
  const sid = String(sessionId || '').trim();
  const text = cleanVoiceTranscriptText(content);
  if (!sid || !text || !isDesktopVoiceRoomSession(sid)) return;
  const messageId = `desktop-voice-${sid}-${role}-${Number(turn?.timestamp || Date.now()) || Date.now()}`;
  if (turn?.voiceRoomPersistedMessageId === messageId && turn?.voiceRoomPersistedText === text) return;
  if (turn) {
    turn.messageId = messageId;
    turn.voiceRoomPersistedMessageId = messageId;
    turn.voiceRoomPersistedText = text;
  }
  const target = desktopVoiceTargetForBootstrap();
  fetch(`/api/voice-rooms/${encodeURIComponent(sid)}/transcript`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      messageId,
      role: role === 'user' ? 'user' : 'assistant',
      text,
      timestamp: Number(turn?.timestamp || Date.now()) || Date.now(),
      speaker: role === 'user' ? 'You' : desktopVoiceParticipantLabel(target),
      targetKey: desktopVoiceRoom.enabled ? desktopVoiceRoom.activeKey : target.key,
    }),
    keepalive: true,
  }).catch(() => {});
}

// Keep a live streaming bubble in the desktop chat thread while speech is still
// arriving, then finalize it into a normal message — same behavior as mobile.
function ensureRealtimeAgentChatTurn(sessionId, role) {
  const sid = String(sessionId || window.activeChatSessionId || '').trim();
  if (!sid) return null;
  const sess = getChatSessionById(sid);
  if (!sess) return null;
  if (!Array.isArray(sess.history)) sess.history = [];
  const key = role === 'user' ? 'desktopUserTurn' : 'desktopAssistantTurn';
  const existing = voiceAgentRealtimeTurn[key];
  if (existing && sess.history.includes(existing)) return existing;
  const message = {
    role: role === 'user' ? 'user' : 'ai',
    content: '',
    timestamp: Date.now(),
    source: isDesktopVoiceRoomSession(sid) ? 'voice_room_transcript' : 'voice_agent_realtime',
    channel: isDesktopVoiceRoomSession(sid) ? 'voice_room' : 'voice',
    channelLabel: isDesktopVoiceRoomSession(sid) ? 'Voice Room' : 'Realtime voice',
    streaming: true,
    voiceRealtimeActive: role !== 'user',
  };
  if (isDesktopVoiceRoomSession(sid)) {
    const target = desktopVoiceTargetForBootstrap();
    message.voiceSpeaker = role === 'user' ? 'You' : desktopVoiceParticipantLabel(target);
    message.voiceTargetKey = desktopVoiceRoom.enabled ? desktopVoiceRoom.activeKey : target.key;
  }
  if (role !== 'user') {
    const pendingEntries = takePendingVoiceAgentProcessEntries(sid);
    if (pendingEntries.length) {
      message.processEntries = pendingEntries;
      message.workStartedAt = message.timestamp;
      message.workEndedAt = message.timestamp;
      message.workDurationMs = 0;
    }
  }
  sess.history.push(message);
  voiceAgentRealtimeTurn[key] = message;
  return message;
}

export function updateRealtimeAgentChatTurn(sessionId, role, text, options = {}) {
  const sid = String(sessionId || window.activeChatSessionId || '').trim();
  const turn = ensureRealtimeAgentChatTurn(sid, role);
  if (!turn) return null;
  const next = String(text || '');
  if (options.append) {
    turn.content = `${String(turn.content || '')}${next}`;
  } else {
    turn.content = next;
  }
  turn.streaming = options.finalize !== true;
  turn.timestamp = Number(turn.timestamp || Date.now()) || Date.now();
  if (role !== 'user') {
    turn.voiceRealtimeActive = true;
    turn.voiceRealtimeUpdatedAt = Date.now();
    const pendingEntries = takePendingVoiceAgentProcessEntries(sid);
    if (pendingEntries.length) {
      turn.processEntries = mergeVoiceAgentProcessEntryLists(turn.processEntries, pendingEntries);
      if (!turn.workStartedAt) turn.workStartedAt = Date.now();
      turn.workEndedAt = Date.now();
      turn.workDurationMs = Math.max(0, Number(turn.workEndedAt || 0) - Number(turn.workStartedAt || turn.workEndedAt || 0));
    }
  }
  if (options.render !== false) refreshRealtimeAgentChatSurface(sid);
  return turn;
}

export function finalizeRealtimeAgentChatTurn(sessionId, role, text, { verifiedDisplay = false } = {}) {
  const sid = String(sessionId || window.activeChatSessionId || '').trim();
  const content = verifiedDisplay ? text : cleanVoiceTranscriptText(text);
  const key = role === 'user' ? 'desktopUserTurn' : 'desktopAssistantTurn';
  if (!content) {
    const sess = getChatSessionById(sid);
    const existing = voiceAgentRealtimeTurn[key];
    if (sess && Array.isArray(sess.history) && existing) {
      const idx = sess.history.indexOf(existing);
      if (idx >= 0) sess.history.splice(idx, 1);
      refreshRealtimeAgentChatSurface(sid);
    }
    voiceAgentRealtimeTurn[key] = null;
    return null;
  }
  const turn = updateRealtimeAgentChatTurn(sid, role, content, { finalize: true, render: false });
  if (!turn) return null;
  turn.streaming = false;
  turn.content = content;
  if (role !== 'user') {
    turn.voiceRealtimeActive = true;
    turn.voiceRealtimeFinalizedAt = Date.now();
  }
  persistDesktopVoiceRoomTranscript(sid, role, content, turn);
  voiceAgentRealtimeTurn[key] = null;
  refreshRealtimeAgentChatSurface(sid);
  return turn;
}

// Push a realtime-agent turn into the visible desktop chat thread so the user
// sees their own spoken messages and Prom's replies in the main chat — not just
// the process log. Display-only: the realtime session itself owns the audio.
export function appendRealtimeAgentChatMessage(sessionId, role, text) {
  return finalizeRealtimeAgentChatTurn(sessionId, role, text);
}

function realtimeBridgeTranscriptRole(params = {}) {
  const entry = params?.entry || params?.transcript || params?.item || params?.message || params || {};
  const role = String(
    params?.role || entry?.role || entry?.speaker || entry?.participant || entry?.item?.role || '',
  ).toLowerCase();
  return /^(user|human|input)$/.test(role) ? 'user' : 'ai';
}

function normalizeCodexBridgeRealtimeTranscript(notification = {}) {
  const method = String(notification?.method || '');
  const params = notification?.params || {};
  if (method === 'thread/realtime/tool/call') {
    return {
      type: 'response.function_call_arguments.done',
      call_id: String(params?.requestId || params?.callId || ''),
      name: String(params?.tool || ''),
      arguments: JSON.stringify(params?.arguments && typeof params.arguments === 'object' ? params.arguments : {}),
      __prometheusCodexBridge: true,
      __prometheusCodexToolCall: true,
    };
  }
  if (/(?:handoff[\/_-]?requested|handoff_request)$/i.test(method)) {
    return {
      ...params,
      type: 'handoff_request',
      __prometheusCodexBridge: true,
    };
  }
  if (!/^thread\/realtime\/transcript\/(?:delta|done)$/.test(method)) return null;
  const entry = params?.entry || params?.transcript || params?.item || params?.message || params;
  const role = realtimeBridgeTranscriptRole(params);
  const done = /\/done$/.test(method);
  const text = extractRealtimeAgentEventText(entry, { preferLongest: done })
    || extractRealtimeAgentEventText(params, { preferLongest: done });
  if (!text) return null;
  const type = role === 'user'
    ? `conversation.item.input_audio_transcription.${done ? 'completed' : 'delta'}`
    : `response.audio_transcript.${done ? 'done' : 'delta'}`;
  return {
    ...entry,
    item_id: entry.item_id || entry.itemId || bridgeItem(notification),
    type,
    role,
    item: { ...(entry?.item || {}), role },
    ...(done ? { transcript: text } : { delta: text }),
    __prometheusCodexBridge: true,
  };
}

function shouldApplyCodexBridgeTranscriptFallback(event = {}) {
  if (!event?.__prometheusCodexBridge) return true;
  if (event?.__prometheusCodexToolCall || event?.managedInput) return true;
  const type = String(event?.type || '');
  if (type === 'handoff_request') return true;
  const user = type.startsWith('conversation.item.input_audio_transcription');
  const done = /(?:completed|\.done)$/.test(type);
  const incoming = cleanVoiceTranscriptText(extractRealtimeAgentEventText(event, { preferLongest: true }));
  const live = cleanVoiceTranscriptText(user
    ? voiceAgentRealtimeTurn.liveUserTranscript
    : voiceAgentRealtimeTurn.liveAssistantTranscript);
  const final = cleanVoiceTranscriptText(user
    ? voiceAgentRealtimeTurn.lastUserTranscript
    : voiceAgentRealtimeTurn.lastAssistantTranscript);
  // The WebRTC data channel is the low-latency source. App-server events are
  // retained as a reliable fallback/finalizer, but must not replay the same
  // words halfway through an already visible live transcript.
  if (!done) return !live;
  if (!incoming) return !final;
  const incomingKey = normalizeRealtimeAgentMatchText(incoming);
  const currentKey = normalizeRealtimeAgentMatchText(live || final);
  if (incomingKey && currentKey && (incomingKey === currentKey || currentKey.includes(incomingKey))) return false;
  return true;
}

function sendCodexV3HandoffOutput(handoffId, outputText) {
  const dc = voiceAgentRealtimeConnection?.dc;
  const id = String(handoffId || '').trim();
  if (!id || !dc || dc.readyState !== 'open') return false;
  try {
    // This is AVAS v3's client-managed-handoff completion event. It is not a
    // public Realtime function-call output, so it intentionally bypasses the
    // v3 public-command guard above.
    dc.send(JSON.stringify({
      type: 'conversation.handoff.append',
      handoff_id: id,
      output_text: String(outputText || '').slice(0, 12000),
    }));
    return true;
  } catch (err) {
    console.warn('[voice-agent-realtime] Codex v3 handoff output failed', err);
    return false;
  }
}

function codexV3HandoffResultText(result) {
  const candidate = typeof result === 'string'
    ? result
    : (result?.text || result?.content || result?.message || result?.result || '');
  const text = cleanVoiceSpeechText(typeof candidate === 'string' ? candidate : '');
  return text || 'Prometheus completed the requested action. Summarize the result naturally for the user.';
}

export async function handleCodexV3HandoffRequest(event, sessionId) {
  const conn = voiceAgentRealtimeConnection;
  const handoffId = String(event?.handoff_id || event?.handoffId || event?.id || '').trim();
  if (!conn || !handoffId) return;
  const seen = conn.codexV3Handoffs || (conn.codexV3Handoffs = new Set());
  if (seen.has(handoffId)) return;
  seen.add(handoffId);
  if (seen.size > 64) seen.delete(seen.values().next().value);

  if (voiceAgentRealtimeQuiet.active) {
    sendCodexV3HandoffOutput(handoffId, 'Suppressed in quiet mode. Stay silent.');
    return;
  }
  const transcript = cleanVoiceTranscriptText(
    String(event?.active_transcript || event?.input_transcript || extractRealtimeAgentEventText(event, { preferLongest: true }) || ''),
  );
  if (!transcript) {
    sendCodexV3HandoffOutput(handoffId, 'Prometheus could not recover the spoken request. Ask the user to repeat it briefly.');
    return;
  }

  const entry = {
    type: 'tool',
    content: `Prometheus voice handoff: ${transcript.slice(0, 220)}`,
    actor: 'Voice Agent (Prometheus)',
    extra: { actor: 'Voice Agent (Prometheus)', action: 'prometheus_voice_handoff', transcript },
    ts: new Date().toLocaleTimeString(),
  };
  addSessionProcessEntry(sessionId, entry.type, entry.content, entry.extra);
  rememberVoiceAgentProcessEntries(sessionId, [entry]);

  try {
    if (typeof window.sendChat !== 'function') throw new Error('Prometheus chat runtime is unavailable.');
    // The low-latency Realtime transcript already rendered a temporary user
    // bubble. sendChat creates the durable Prometheus turn, so replace rather
    // than duplicate that same spoken request in the chat history.
    removeRecentRealtimeAgentChatMessage(sessionId, 'user', transcript);
    const result = await window.sendChat(transcript, {
      skipVoiceAgent: true,
      voiceSource: 'codex_v3_client_managed_handoff',
      sessionIdOverride: sessionId,
    });
    sendCodexV3HandoffOutput(handoffId, codexV3HandoffResultText(result));
  } catch (err) {
    const message = String(err?.message || err || 'The Prometheus handoff failed.');
    addSessionProcessEntry(sessionId, 'error', `Prometheus voice handoff failed: ${message}`, { actor: 'Voice Agent (Prometheus)' });
    sendCodexV3HandoffOutput(handoffId, `Prometheus could not complete that action: ${message}`);
  }
}

function stopCodexBridgeRealtimeEventPoll() {
  if (voiceAgentRealtimeCodexBridgeEventPoll) {
    voiceAgentRealtimeCodexBridgeEventPoll.stopped = true;
    try { voiceAgentRealtimeCodexBridgeEventPoll.controller?.abort?.(); } catch {}
  }
  voiceAgentRealtimeCodexBridgeEventPoll = null;
}

function startCodexBridgeRealtimeEventPoll(conn) {
  stopCodexBridgeRealtimeEventPoll();
  const bridgeSessionId = String(conn?.codexBridgeSessionId || '').trim();
  if (!bridgeSessionId) return;
  const poll = { conn, bridgeSessionId, afterId: 0, fetching: false, stopped: false, controller: null };
  const run = async () => {
    if (poll.fetching) return;
    poll.fetching = true;
    while (!poll.stopped && voiceAgentRealtimeConnection === conn) {
      try {
        poll.controller = new AbortController();
        const response = await fetch(`/api/realtime/codex-bridge/events?sessionId=${encodeURIComponent(bridgeSessionId)}&afterId=${encodeURIComponent(poll.afterId)}`, {
          cache: 'no-store', signal: poll.controller.signal,
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok || data?.success === false || data?.ended === true) break;
        for (const notification of (Array.isArray(data?.events) ? data.events : [])) {
          poll.afterId = Math.max(poll.afterId, Number(notification?.id || 0) || 0);
          if (poll.stopped || voiceAgentRealtimeConnection !== conn) return;
          const event = normalizeCodexBridgeRealtimeTranscript(notification);
          if (event && shouldApplyCodexBridgeTranscriptFallback(event)) await handleVoiceAgentRealtimeEvent(event, conn.sessionId);
        }
        poll.afterId = Math.max(poll.afterId, Number(data?.latestId || 0) || 0);
      } catch (err) {
        if (!poll.stopped && window.__voiceAgentRealtimeDebug) console.warn('[voice-agent-realtime] Codex transcript relay failed', err);
        if (!poll.stopped) await new Promise((resolve) => setTimeout(resolve, 250));
      } finally {
        poll.controller = null;
      }
    }
    poll.fetching = false;
  };
  voiceAgentRealtimeCodexBridgeEventPoll = poll;
  run();
}

// Disabled deterministic recovery: realtime must emit dispatch_prometheus_worker.
// Do not infer a Worker handoff from assistant transcript text.
export function maybeRecoverHallucinatedRealtimeHandoff(sessionId) {
  if (!REALTIME_HANDOFF_RECOVERY_ENABLED) return;
  if (voiceAgentRealtimeTurn.hadFunctionCall || voiceAgentRealtimeTurn.nudged) return;
  const claim = voiceAgentRealtimeTurn.lastAssistantTranscript || '';
  const task = String(voiceAgentRealtimeTurn.lastUserTranscript || '').trim();
  if (!task || !REALTIME_HANDOFF_CLAIM_RE.test(claim)) return;
  voiceAgentRealtimeTurn.nudged = true;
  addSessionProcessEntry(sessionId, 'warn', `Realtime model claimed a hand-off without calling dispatch_prometheus_worker — auto-dispatching: ${task.slice(0, 160)}`, { actor: 'Voice Agent (Realtime)' });
  try {
  if (typeof window.sendChat === 'function') {
      removeRecentRealtimeAgentChatMessage(sessionId, 'user', task);
      markVoiceAgentRealtimeWorkerDispatch(sessionId, task);
      window.sendChat(task, { skipVoiceAgent: true, voiceSource: 'realtime_agent_dispatch_recovery' });
    }
  } catch (err) {
    console.warn('[voice-agent-realtime] handoff recovery failed', err);
  }
}

// Expose for cross-module use (mic button handlers, settings UI)
window.startVoiceAgentRealtimeSession = startVoiceAgentRealtimeSession;
window.stopVoiceAgentRealtimeSession = stopVoiceAgentRealtimeSession;
window.isVoiceAgentRealtimeMode = isVoiceAgentRealtimeMode;

// Imports are read-only bindings, so other modules change this state through its owner.
export function setVoiceAgentRealtimeConnecting(value) { return (voiceAgentRealtimeConnecting = value); }
export function setVoiceAgentRealtimeConnection(value) { return (voiceAgentRealtimeConnection = value); }
export function setVoiceAgentRealtimeListenMode(value) { return (voiceAgentRealtimeListenMode = value); }
