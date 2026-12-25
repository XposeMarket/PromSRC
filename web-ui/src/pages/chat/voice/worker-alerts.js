// Spoken updates and events from voice workers.
import { queueMilestone } from '../../../voice/chat-work.js';
import { wsEventBus } from '../../../ws.js';
import { addSessionProcessEntry } from '../runtime.js';
import { realtimeNarrationMode, realtimeVoiceRepliesEnabled, wantsVoiceAgentRealtimeMode } from './settings.js';
import { applyStreamStateToWindow, getSessionStreamState } from '../stream/stream-state.js';
import { appendVoiceInterruptionWorkflowSplit } from '../stream/steer.js';
import { saveChatSessions } from '../session/session-storage.js';
import { renderChatMessages } from '../messages/timeline.js';
import { attachVoiceAgentProcessEntriesToRecentAssistantTurn, isRenderableLiveTraceImageSource } from '../stream/live-trace.js';
import { voiceRepliesEnabled } from './dictation.js';
import { formatToolCallForLog, formatToolResultForLog } from '../stream/process-log.js';
import { appendCodexBridgeRealtimeSpeech, realtimeVoiceActiveResponseId, realtimeVoicePlaybackActive } from './realtime-speech.js';
import { desktopVoiceRoom } from './room.js';
import { realtimeAssistantSpeaking, realtimeWakeGate } from './realtime-control.js';
import { speakAssistantReply } from './speech-output.js';
import { voiceAgentRealtimeConnection, voiceAgentRealtimeListenMode, voiceAgentRealtimeQuiet } from './agent-session.js';
import { appendLiveTraceToStreamState } from '../stream/live-progress.js';

wsEventBus.on('vision_injected', (msg) => {
  if (!msg) return;
  const tool = String(msg.tool || '').trim();
  const sid = String(msg.sessionId || window.activeChatSessionId || '').trim();
  const preview = msg.preview && typeof msg.preview === 'object' ? msg.preview : {};
  const dataUrl = String(preview.dataUrl || msg.dataUrl || '').trim();
  if (!isRenderableLiveTraceImageSource(dataUrl)) return;
  const sourceValue = String(msg.source || '').toLowerCase();
  const source = sourceValue === 'browser' ? 'Browser' : sourceValue === 'media_analysis' ? 'Media analysis' : sourceValue === 'generated_image' ? 'Generated image' : 'Desktop';
  if (!/^voice_(?:browser|desktop)_screenshot$/i.test(tool)) {
    const streamState = getSessionStreamState(sid);
    const toolLabel = tool ? formatToolCallForLog(tool, {}, streamState).replace(/\.\.\.$/, '') : `${source} observation`;
    const text = String(msg.label || `Vision injected: ${toolLabel}`).trim();
    if (sourceValue === 'generated_image' && Array.isArray(streamState.liveTraceEntries)) {
      const incomingPreviewId = String(preview.previewId || '').trim();
      const incomingGenerationId = String(preview.generationId || '').trim();
      const incomingWorkspacePath = String(preview.workspacePath || '').trim();
      const incomingCacheKey = String(preview.cacheKey || '').trim();
      const priorIndex = streamState.liveTraceEntries.findIndex((entry) =>
        entry?.type === 'vision'
        && String(entry?.preview?.artifactKind || '') === 'generated_image_partial'
        && (
          (!!incomingPreviewId && String(entry?.preview?.previewId || '') === incomingPreviewId)
          || (!!incomingGenerationId && String(entry?.preview?.generationId || '') === incomingGenerationId)
          || (!incomingPreviewId && !incomingGenerationId && !!incomingWorkspacePath && String(entry?.preview?.workspacePath || '') === incomingWorkspacePath)
          || (!incomingPreviewId && !incomingGenerationId && !!incomingCacheKey && String(entry?.preview?.cacheKey || '') === incomingCacheKey)
        )
      );
      if (priorIndex >= 0) streamState.liveTraceEntries.splice(priorIndex, 1);
    }
    const last = Array.isArray(streamState.liveTraceEntries)
      ? streamState.liveTraceEntries[streamState.liveTraceEntries.length - 1]
      : null;
    const samePreview = last
      && last.type === 'vision'
      && String(last.text || '') === text
      && String(last?.preview?.dataUrl || '') === dataUrl;
    if (!samePreview) {
      appendLiveTraceToStreamState(streamState, 'vision', text);
      const added = streamState.liveTraceEntries[streamState.liveTraceEntries.length - 1];
      if (added) {
        added.preview = preview;
        added.previewTitle = String(msg.previewTitle || preview.title || `${source} preview`);
      }
    }
    if (sid === window.activeChatSessionId) {
      applyStreamStateToWindow(sid);
      renderChatMessages();
    }
    return;
  }
  const dimensions = preview.width && preview.height ? ` ${preview.width}x${preview.height}` : '';
  const content = `![${source} screenshot${dimensions}](${dataUrl})`;
  let sess = (window.chatSessions || []).find((s) => s.id === sid);
  if (!sess) {
    sess = {
      id: sid || `vision_${Date.now()}`,
      title: `${source} screenshot`,
      history: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
      source: 'voice',
      automated: true,
    };
    window.chatSessions = window.chatSessions || [];
    window.chatSessions.unshift(sess);
  }
  sess.history = Array.isArray(sess.history) ? sess.history : [];
  sess.history.push({
    role: 'assistant',
    content,
    timestamp: Number(msg.timestamp || Date.now()),
    channel: 'voice',
    channelLabel: 'voice preview',
  });
  sess.updatedAt = Date.now();
  if (sess.id !== window.activeChatSessionId) sess.unread = true;
  saveChatSessions();
  if (typeof window.renderSessionsList === 'function') window.renderSessionsList();
  if (sess.id === window.activeChatSessionId) renderChatMessages();
});

function appendVoiceAgentToolProcessEvent(msg = {}) {
  const sid = String(msg.sessionId || '').trim();
  if (!sid) return;
  const evt = { type: String(msg.event || ''), ...(msg.data || {}) };
  const action = String(evt.action || evt.name || '').trim();
  if (!action) return;
  if (evt.type === 'tool_call') {
    const args = evt.args && typeof evt.args === 'object' ? evt.args : {};
    const entry = {
      type: (action.startsWith('skill_') || action.startsWith('voice_skill')) ? 'skill' : 'tool',
      content: formatToolCallForLog(action, args, null),
      actor: 'Voice Agent',
      extra: { actor: 'Voice Agent', action, args, ...args },
      ts: new Date().toLocaleTimeString(),
    };
    addSessionProcessEntry(sid, entry.type, entry.content, entry.extra);
    attachVoiceAgentProcessEntriesToRecentAssistantTurn(sid, [entry]);
    return;
  }
  if (evt.type === 'tool_result') {
    const resultText = String(evt.result || evt.output || '').trim();
    const ok = evt.ok !== false && evt.success !== false && !evt.error;
    const entry = {
      type: ok ? 'result' : 'error',
      content: formatToolResultForLog(action, resultText, ok, null, evt.args || {}),
      actor: 'Voice Agent',
      extra: { actor: 'Voice Agent', action, args: evt.args || {}, error: !ok, durationMs: evt.durationMs ?? evt.elapsedMs },
      ts: new Date().toLocaleTimeString(),
    };
    addSessionProcessEntry(sid, entry.type, entry.content, entry.extra);
    attachVoiceAgentProcessEntriesToRecentAssistantTurn(sid, [entry]);
  }
}

wsEventBus.on('voice_agent_tool_event', appendVoiceAgentToolProcessEvent);

const desktopVoiceWorkerAlertQueue = [];
const desktopVoiceWorkerAlertRecent = new Map();
let desktopVoiceWorkerAlertRunning = false;

export function desktopVoiceOutputBusy() {
  return !!(
    voiceAgentRealtimeConnection?.activeResponse
    || realtimeVoicePlaybackActive
    || realtimeVoiceActiveResponseId
    || realtimeAssistantSpeaking
    || window.speechSynthesis?.speaking
  );
}

async function waitForDesktopVoiceOutputIdle(timeoutMs = 90000) {
  const started = Date.now();
  while (desktopVoiceOutputBusy() && Date.now() - started < timeoutMs) {
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  await new Promise((resolve) => setTimeout(resolve, 500));
}

async function speakDesktopVoiceWorkerAlert(update) {
  await waitForDesktopVoiceOutputIdle();
  if (voiceAgentRealtimeConnection?.voicePolicy) return;
  const text = String(update?.text || '').trim();
  if (!text) return;
  if (wantsVoiceAgentRealtimeMode()) {
    const connection = voiceAgentRealtimeConnection;
    const dc = connection?.dc;
    if (!dc || dc.readyState !== 'open') return;
    if (await appendCodexBridgeRealtimeSpeech(connection, text)) return;
    dc.send(JSON.stringify({
      type: 'conversation.item.create',
      item: {
        type: 'message', role: 'user', content: [{ type: 'input_text', text: [
          '[BACKGROUND_WORKER_UPDATE]',
          JSON.stringify(update).slice(0, 7000),
          'Give the user a natural operational update. Explain what was established, what is happening now, and any failure or recovery in plain language. Do not recite tool names or raw status fields. For completion, include the actual outcome. For a pause, clearly say what needs attention.',
          'This alert is allowed while wake-phrase quiet mode is active. Speak it without changing or disabling that quiet mode.',
          '[/BACKGROUND_WORKER_UPDATE]',
        ].join('\n') }],
      },
    }));
    dc.send(JSON.stringify({
      type: 'response.create',
      response: {
        output_modalities: ['audio'],
        instructions: 'Speak a grounded, natural worker update. Do not mention internal event fields, tool protocol, or JSON. Never interrupt existing speech.',
      },
    }));
    await new Promise((resolve) => setTimeout(resolve, 400));
    await waitForDesktopVoiceOutputIdle();
    return;
  }
  await speakAssistantReply(text);
}

async function drainDesktopVoiceWorkerAlerts() {
  if (desktopVoiceWorkerAlertRunning) return;
  desktopVoiceWorkerAlertRunning = true;
  try {
    while (desktopVoiceWorkerAlertQueue.length) {
      const update = desktopVoiceWorkerAlertQueue.shift();
      await speakDesktopVoiceWorkerAlert(update);
      if (desktopVoiceWorkerAlertQueue.length) await new Promise((resolve) => setTimeout(resolve, 1200));
    }
  } finally {
    desktopVoiceWorkerAlertRunning = false;
  }
}

export function desktopMilestone(msg) {
  const conn = voiceAgentRealtimeConnection;
  queueMilestone(conn, msg, () => conn === voiceAgentRealtimeConnection && conn.sessionId === window.activeChatSessionId
    && realtimeNarrationMode === 'milestones' && !desktopVoiceRoom.enabled && !voiceAgentRealtimeQuiet.active
    && !voiceAgentRealtimeQuiet.pendingActivate && !realtimeWakeGate?.active,
    () => desktopVoiceOutputBusy() || (voiceAgentRealtimeListenMode === 'push_to_talk' && conn.micTrack?.enabled), appendCodexBridgeRealtimeSpeech);
}

wsEventBus.on('voice_worker_update', (msg = {}) => {
  if (voiceAgentRealtimeConnection?.voicePolicy) return desktopMilestone(msg);
  if (msg.silent === true) return;
  const sessionId = String(msg.sessionId || '').trim();
  if (!sessionId || sessionId !== String(window.activeChatSessionId || '').trim()) return;
  const voiceActive = !!(wantsVoiceAgentRealtimeMode() || realtimeVoiceRepliesEnabled || voiceRepliesEnabled);
  if (!voiceActive) return;
  const critical = msg.critical === true || msg.kind === 'paused' || msg.kind === 'complete';
  if (!critical && realtimeNarrationMode !== 'milestones') return;
  const recentKey = `${msg.taskId || ''}:${msg.kind || ''}`;
  const now = Date.now();
  const recentAt = Number(desktopVoiceWorkerAlertRecent.get(recentKey) || 0);
  if (msg.kind !== 'complete' && recentAt && now - recentAt < 6000) return;
  desktopVoiceWorkerAlertRecent.set(recentKey, now);
  const duplicate = desktopVoiceWorkerAlertQueue.findIndex((entry) => entry.id === msg.id);
  if (duplicate >= 0) return;
  if (!critical) {
    const staleIndex = desktopVoiceWorkerAlertQueue.findIndex((entry) => entry.taskId === msg.taskId && entry.kind === 'milestone');
    if (staleIndex >= 0) desktopVoiceWorkerAlertQueue.splice(staleIndex, 1);
  }
  desktopVoiceWorkerAlertQueue.push(msg);
  drainDesktopVoiceWorkerAlerts().catch((err) => console.warn('[voice worker update] narration failed:', err));
});

// ─── Coordinator progress: show team coordinator activity in process log ───
// When ask_team_coordinator runs (or the team coordinator is working), the backend
// broadcasts coordinator_progress WS events so the process log shows activity
// instead of appearing to hang silently.
wsEventBus.on('voice_interruption', (msg) => {
  if (msg?.isInterruption === false) return;
  const sessionId = String(msg?.sessionId || '').trim();
  const activeSessionId = String(window.activeChatSessionId || '').trim();
  if (!sessionId || sessionId !== activeSessionId) return;
  const intent = String(msg?.intent || 'unknown').trim();
  const transcript = String(msg?.transcript || msg?.currentUserPrompt || msg?.userInterruptionTranscript || '').trim();
  addSessionProcessEntry(sessionId, 'warn', `Voice interruption: ${intent}${msg?.shouldAbortOriginalRun ? ' (worker abort requested)' : ''}`, {
    actor: 'Voice Interruption',
    eventId: msg?.eventId,
    runtimeId: msg?.runtimeId,
    transcript,
    action: msg?.action,
    steerApplied: msg?.steerApplied === true,
  });
  appendVoiceInterruptionWorkflowSplit(sessionId, transcript, {
    ...msg,
    classification: {
      ...(msg?.classification || {}),
      intent,
      shouldAbortOriginalRun: msg?.shouldAbortOriginalRun === true,
    },
  });
});
