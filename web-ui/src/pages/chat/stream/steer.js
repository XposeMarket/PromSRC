// Steering a running turn: workflow splits and presentation.
import { appendChatSteerWorkflowSplit as appendChatSteerWorkflowSplitRuntime } from '../../../features/chat/runtime/chat-steer-events.js';
import { addSessionProcessEntry } from '../runtime.js';
import { getChatSessionById, isAssistantLikeMessage, persistSession } from '../session/session-store.js';
import { syncSessionHistoryToServerById } from '../session/side-chat.js';
import { getSessionStreamState } from './stream-state.js';
import { renderChatMessages } from '../messages/timeline.js';

export function _collapseChatSteerWorkflowPresentation(sessionId, workflowGroupId, options = {}) {
  const sid = String(sessionId || '').trim();
  const groupId = String(workflowGroupId || '').trim();
  if (!sid || !/^chat_steer_/i.test(groupId)) return false;
  const sess = getChatSessionById(sid);
  if (!sess || !Array.isArray(sess.history)) return false;

  let changed = false;
  const nextHistory = [];
  for (const message of sess.history) {
    if (String(message?.workflowGroupId || '') !== groupId) {
      nextHistory.push(message);
      continue;
    }
    if (isAssistantLikeMessage(message) && String(message.workflowPart || '') === 'before_interruption') {
      // This row carries the tool stream that ran before the steer. Dropping it
      // made the pre-steer work vanish once the turn settled. Only discard it
      // when it is genuinely empty.
      const hasTrace = (Array.isArray(message.processEntries) && message.processEntries.length > 0)
        || (Array.isArray(message.liveTraceEntries) && message.liveTraceEntries.length > 0)
        || String(message.content || '').trim().length > 0;
      if (!hasTrace) {
        changed = true;
        continue;
      }
      // Keep it verbatim: renderCapturedChatSteerTrace keys off the steer
      // workflowGroupId/workflowPart to draw the captured tool stream.
      nextHistory.push(message);
      continue;
    }
    const nextMessage = { ...message };
    delete nextMessage.workflowGroupId;
    delete nextMessage.workflowPart;
    delete nextMessage.workflowLabel;
    if (String(nextMessage.channelLabel || '').toLowerCase() === 'steer') delete nextMessage.channelLabel;
    if (String(nextMessage.messageKind || '') === 'steer_continuation') delete nextMessage.messageKind;
    changed = true;
    nextHistory.push(nextMessage);
  }
  if (!changed) return false;
  // Keep the same array object: the in-flight stream holds a reference to it
  // while its final assistant turn is being appended.
  sess.history.splice(0, sess.history.length, ...nextHistory);
  if (window.activeChatSessionId === sid) window.chatHistory = sess.history;
  if (options.persist !== false) {
    persistSession(sid);
    syncSessionHistoryToServerById(sid, sess.history).catch(() => {});
  }
  return true;
}

export function _chatSteerWorkflowGroupIds(streamState) {
  const ids = Array.isArray(streamState?.steerWorkflowGroupIds) ? streamState.steerWorkflowGroupIds : [];
  const pending = String(streamState?.pendingInterruptionWorkflowGroupId || '').trim();
  return [...new Set([...ids, pending].map((id) => String(id || '').trim()).filter((id) => /^chat_steer_/i.test(id)))];
}

export function _settlePendingChatSteerPresentation(sessionId, streamState) {
  const groupIds = _chatSteerWorkflowGroupIds(streamState);
  if (!groupIds.length) return false;
  streamState.pendingInterruptionWorkflowPresentationCleared = true;
  const changed = groupIds.reduce((changed, groupId) => (
    _collapseChatSteerWorkflowPresentation(sessionId, groupId) || changed
  ), false);
  streamState.steerTimerAnchored = false;
  return changed;
}

export function appendChatSteerWorkflowSplit(sessionId, steerText, data = {}) {
  return appendChatSteerWorkflowSplitRuntime({
    sessionId, steerText, data,
    getSession: getChatSessionById,
    getStreamState: getSessionStreamState,
    addProcessEntry: addSessionProcessEntry,
    workflowGroupIds: _chatSteerWorkflowGroupIds,
    persistSession,
    syncHistory: (sid, history) => syncSessionHistoryToServerById(sid, history).catch(() => {}),
    activateSession: (sid, history) => {
      if (window.activeChatSessionId !== sid) return;
      window.chatHistory = history;
      window.streamingAIText = getSessionStreamState(sid)?.streamingAIText || '';
      renderChatMessages();
    },
  });
}

export function findRecentVoiceWorkflowUserIndex(history, transcript, maxAgeMs = 180000) {
  const text = String(transcript || '').replace(/\s+/g, ' ').trim();
  if (!text || !Array.isArray(history)) return -1;
  const now = Date.now();
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const msg = history[i];
    if (!msg || msg.role !== 'user') continue;
    const content = String(msg.content || '').replace(/\s+/g, ' ').trim();
    if (content !== text) continue;
    const ts = Number(msg.timestamp || 0);
    if (Number.isFinite(ts) && ts > 0 && now - ts > maxAgeMs) continue;
    if (msg.workflowGroupId || msg.voiceInterruptionEventId || /^voice_/i.test(String(msg.channel || ''))) {
      return i;
    }
  }
  return -1;
}

export function appendVoiceInterruptionWorkflowSplit(sessionId, transcript, data) {
  const sid = String(sessionId || '').trim();
  const sess = getChatSessionById(sid);
  if (!sess) return false;
  const eventId = String(data?.eventId || data?.steerEventId || '').trim();
  if (eventId && Array.isArray(sess.history) && sess.history.some((msg) => String(msg?.voiceInterruptionEventId || '') === eventId)) {
    return data?.classification?.shouldAbortOriginalRun === true;
  }
  const shouldAbort = data?.classification?.shouldAbortOriginalRun === true;
  if (!shouldAbort && data?.steerApplied === true) {
    return appendChatSteerWorkflowSplit(sid, transcript || '(voice interruption)', {
      ...data,
      eventId: data?.steerEventId || data?.eventId,
      runtimeId: data?.runtimeId || data?.activeRun?.id,
    });
  }
  if (!Array.isArray(sess.history)) sess.history = [];
  if (!Array.isArray(sess.processLog)) sess.processLog = [];
  const st = getSessionStreamState(sid);
  const startIndex = Number.isFinite(Number(st?.currentTurnStartIndex)) ? Math.max(0, Number(st.currentTurnStartIndex)) : 0;
  const entries = sess.processLog.slice(startIndex);
  const groupId = `voice_workflow_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const intent = String(data?.classification?.intent || 'unknown');
  const interruptionText = String(transcript || '').trim() || '(voice interruption)';
  if (entries.length) {
    sess.history.push({
      role: 'assistant',
      content: 'Tool stream continued below.',
      timestamp: Date.now(),
      processEntries: entries,
      workflowGroupId: groupId,
      workflowPart: 'before_interruption',
      workflowLabel: 'Tool stream before interruption',
      voiceInterruptionEventId: eventId || undefined,
    });
  }
  sess.history.push({
    role: 'user',
    content: interruptionText,
    timestamp: Date.now(),
    channel: 'voice',
    channelLabel: 'voice interruption',
    workflowGroupId: groupId,
    workflowPart: 'interruption',
    workflowLabel: `Interruption: ${intent}`,
    voiceInterruptionEventId: eventId || undefined,
  });
  const reply = String(data?.voiceReply || '').trim();
  const responseEntries = Array.isArray(data?.processEntries) && data.processEntries.length
    ? data.processEntries
    : sess.processLog.slice(startIndex);
  if (reply || shouldAbort) {
    sess.history.push({
      role: 'assistant',
      content: [
        reply,
        shouldAbort ? '[Stopped by user]\n\nVoice interruption stopped the active Prometheus worker. Process log preserved.' : '',
      ].filter(Boolean).join('\n\n'),
      timestamp: Date.now(),
      processEntries: responseEntries,
      workflowGroupId: groupId,
      workflowPart: shouldAbort ? 'abort_response' : 'interruption_response',
      workflowLabel: shouldAbort ? 'Abort response' : 'Interruption response',
      voiceInterruptionEventId: eventId || undefined,
    });
  }
  if (!shouldAbort && st) {
    st.forceAppendAssistantAfterInterruption = true;
    st.pendingInterruptionWorkflowGroupId = groupId;
    st.pendingInterruptionWorkflowLabel = data?.steerApplied === true ? 'Response after steer' : 'Interruption response';
    st.pendingInterruptionWorkflowPresentationCleared = false;
  }
  persistSession(sid);
  if (window.activeChatSessionId === sid) {
    window.chatHistory = sess.history;
    renderChatMessages();
  }
  return shouldAbort;
}
