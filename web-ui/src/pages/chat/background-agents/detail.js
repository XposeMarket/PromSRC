// Background agent detail view, steering and dock.
import { sendsChat } from '../../../features/chat/composer-keys.js';
import { api } from '../../../api.js';
import { dispatchDesktopChatLifecycle } from '../../../features/chat/lifecycle.js';
import { showToast, setInnerHTMLPreservingVisuals, visualRowAdoption } from '../../../utils.js';
import { wsEventBus } from '../../../ws.js';
import { captureKeyedScrollState, reconcileKeyedTimelineRows } from '../../../features/chat/timeline/keyed-dom.js';
import { backgroundAgentLaneExecutionId, findBackgroundAgentWork } from '../../../background-agent-work.js';
import { persistBackgroundAgentWork, setDesktopSecondaryChatRuntime } from '../runtime.js';
import {
  desktopBackgroundFileChanges, desktopBackgroundPrompts, renderBackgroundAgentSidePaneHtml, updateSideChatChrome,
} from '../session/side-chat.js';
import { renderChatMessages } from '../messages/timeline.js';
import {
  backgroundSpawnLaneForDetail, backgroundSpawnWorkRecord, completeBackgroundSpawnLane, ensureBackgroundSpawnClearedIds,
  ensureBackgroundSpawnDockMap, flushBackgroundSpawnLanePersistence, pushBackgroundSpawnEvent,
} from './lanes.js';
import { announceSourcePanelFileChanges, sourceRecordsForThread, sourceRunSnapshot } from '../sources/source-panel.js';
import { _isMobileShellActive, _showChannelActivityToast } from '../stream/main-stream.js';

function backgroundAgentSteerMessageRecord(backgroundId, text, timestamp = Date.now()) {
  const id = String(backgroundId || '').trim();
  const content = String(text || '').replace(/\s+/g, ' ').trim();
  const at = Number(timestamp || Date.now()) || Date.now();
  if (!id || !content) return null;
  return {
    id: `background_steer_${id}_${at}`,
    role: 'user',
    content,
    timestamp: at,
    channelLabel: 'steer',
    workflowGroupId: `chat_steer_background_${id}_${at}`,
    workflowPart: 'interruption',
  };
}

export function rememberBackgroundAgentSteer(backgroundId, text) {
  const id = String(backgroundId || '').trim();
  const content = String(text || '').replace(/\s+/g, ' ').trim();
  if (!id || !content) return false;
  const steer = backgroundAgentSteerMessageRecord(id, content);
  if (!steer) return false;
  const lane = ensureBackgroundSpawnDockMap().get(id);
  if (lane) {
    if (lane.steerMessages?.some((item) => item.content === steer.content && Math.abs(Number(item.timestamp || 0) - steer.timestamp) < 5000)) return true;
    lane.steerMessages = [
      ...(Array.isArray(lane.steerMessages) ? lane.steerMessages : []),
      steer,
    ].slice(-80);
    lane.updatedAt = Date.now();
    persistBackgroundAgentWork(backgroundSpawnWorkRecord(lane));
    return true;
  }
  const stored = findBackgroundAgentWork(id, window.activeChatSessionId);
  if (!stored) return false;
  persistBackgroundAgentWork({
    ...stored,
    steerMessages: [
      ...(Array.isArray(stored.steerMessages) ? stored.steerMessages : []),
      steer,
    ].slice(-80),
    updatedAt: Date.now(),
  });
  return true;
}

async function sendBackgroundAgentSteerMessage(message = null) {
  const laneId = String(window.backgroundAgentDetailId || '').trim();
  if (!laneId) return;
  // The lane is keyed by its conversation root; steer the round it is showing.
  const backgroundId = backgroundAgentLaneExecutionId(ensureBackgroundSpawnDockMap().get(laneId)) || laneId;
  const input = document.getElementById('background-agent-chat-input');
  const text = String(message == null ? input?.value || '' : message).trim();
  if (!text) return;
  if (input) input.disabled = true;
  try {
    await api('/api/background-agents/steer', {
      method: 'POST',
      body: JSON.stringify({
        backgroundId,
        message: text,
        source: 'web_background_agent_chat',
        kind: 'constraint',
      }),
    });
    if (input) {
      input.value = '';
      input.style.height = 'auto';
    }
    rememberBackgroundAgentSteer(laneId, text);
    renderBackgroundAgentDetail();
  } catch (error) {
    showToast('Could not steer background agent', String(error?.message || error || 'The live agent is no longer available.'), 'error');
  } finally {
    if (input) input.disabled = false;
  }
}

function handleBackgroundAgentInputKeydown(event) {
  if (sendsChat(event)) {
    event.preventDefault();
    void sendBackgroundAgentSteerMessage();
  }
}

function handleBackgroundAgentInputResize(input) {
  if (!input) return;
  input.style.height = 'auto';
  input.style.height = `${Math.min(180, Math.max(42, input.scrollHeight))}px`;
}

function toggleBackgroundSpawnLane(id) {
  const lane = ensureBackgroundSpawnDockMap().get(String(id || ''));
  if (!lane) return;
  lane.expanded = !lane.expanded;
  renderBackgroundSpawnDock();
}

function backgroundSpawnDetailRecord(id, sessionId = window.activeChatSessionId) {
  const source = backgroundSpawnLaneForDetail(id, sessionId);
  if (!source) return sourceRunSnapshot.sid === sessionId ? sourceRecordsForThread(sessionId).get(id) || null : null;
  if (source.events || source.task !== undefined) return backgroundSpawnWorkRecord(source);
  return source;
}

let backgroundDetailFrame = null;
export function renderBackgroundAgentDetail() {
  if (document.hidden || backgroundDetailFrame !== null) return;
  backgroundDetailFrame = requestAnimationFrame(() => {
    backgroundDetailFrame = null;
    if (document.hidden) return;
    const id = String(window.backgroundAgentDetailId || '').trim();
    if (!id) return;
    const record = currentDetailRecord(id);
    const pane = document.querySelector('.background-agent-side-pane');
    if (!record || !pane || pane.dataset.chatPaneKey !== `side:background:${id}`) {
      if (!record) window.backgroundAgentDetailId = '';
      updateSideChatChrome();
      renderChatMessages(); // Opening/closing a split pane is structural.
      return;
    }
    const list = pane.querySelector('#background-agent-side-messages');
    if (!list) return;
    const signature = `${record.status}:${record.updatedAt}:${record.lastSeq}:${record.events?.length}:${record.result}:${record.steerMessages?.length}:${record.followUpRound || 0}:${record.rounds?.length || 0}:${desktopBackgroundFileChanges.version}:${desktopBackgroundPrompts.version}`;
    if (list.dataset.streamVersion === signature) return;
    const template = document.createElement('div');
    template.innerHTML = renderBackgroundAgentSidePaneHtml(record);
    const nextList = template.querySelector('#background-agent-side-messages');
    if (!nextList) return;
    reconcileKeyedTimelineRows(list, nextList.innerHTML, {
      scroller: list,
      scrollState: captureKeyedScrollState(list, list),
      followBottom: list.scrollHeight - list.scrollTop - list.clientHeight <= 60,
      setContents: setInnerHTMLPreservingVisuals,
      ...visualRowAdoption,
    });
    const header = pane.querySelector('.side-chat-kicker');
    const nextHeader = template.querySelector('.side-chat-kicker');
    if (header && nextHeader && header.innerHTML !== nextHeader.innerHTML) header.innerHTML = nextHeader.innerHTML;
    list.dataset.streamVersion = signature;
  });
}

let detailOwner;
export function currentDetailRecord(id) {
  if (!detailOwner || detailOwner.id !== id) return backgroundSpawnDetailRecord(id);
  return detailOwner.main === window.activeChatSessionId ? backgroundSpawnDetailRecord(id, detailOwner.sessionId) : null;
}

export function openBackgroundAgentDetail(id, sessionId = window.activeChatSessionId) {
  const cleanId = String(id || '').trim();
  if (!cleanId || !backgroundSpawnDetailRecord(cleanId, sessionId)) return;
  detailOwner = { id: cleanId, main: window.activeChatSessionId, sessionId };
  window.sideChatSplitOpen = false;
  setDesktopSecondaryChatRuntime('');
  window.backgroundAgentDetailId = cleanId;
  dispatchDesktopChatLifecycle('side-chat-state', { open: false, sessionId: String(window.activeSideChatId || '') });
  refreshBackgroundAgentStream(cleanId);
  if (backgroundAgentStreamPollTimer) clearInterval(backgroundAgentStreamPollTimer);
  backgroundAgentStreamPollTimer = setInterval(() => {
    if (String(window.backgroundAgentDetailId || '') === cleanId) refreshBackgroundAgentStream(cleanId);
  }, 2200);
  updateSideChatChrome();
  renderChatMessages();
}

let backgroundAgentStreamPollTimer = null;

async function refreshBackgroundAgentStream(backgroundId) {
  const id = String(backgroundId || '').trim();
  const lane = id ? ensureBackgroundSpawnDockMap().get(id) : null;
  if (!id || !lane) return;
  // Replay the round this lane is showing; its frames keep their conversation link.
  const executionId = backgroundAgentLaneExecutionId(lane) || id;
  const roundLink = executionId !== id ? { conversationId: id, followUpRound: lane.followUpRound } : {};
  try {
    const replay = await api(`/api/background/${encodeURIComponent(executionId)}/stream?after=${encodeURIComponent(String(lane.lastSeq || 0))}`);
    const stream = replay?.stream || null;
    if (stream?.streamId && lane.streamId && stream.streamId !== lane.streamId) lane.lastSeq = 0;
    if (stream?.streamId) lane.streamId = String(stream.streamId);
    (Array.isArray(replay?.events) ? replay.events : []).forEach((frame) => {
      pushBackgroundSpawnEvent({
        ...(frame.data || {}),
        ...roundLink,
        bgId: executionId,
        backgroundId: executionId,
        sessionId: lane.sessionId,
        eventType: frame.type,
        streamId: frame.streamId || stream?.streamId,
        seq: frame.seq,
        at: frame.at,
      });
    });
    if (stream?.active === false && backgroundAgentStreamPollTimer) {
      clearInterval(backgroundAgentStreamPollTimer);
      backgroundAgentStreamPollTimer = null;
    }
  } catch {
    // WebSocket delivery remains the fast path; replay is best effort.
  }
}

function closeBackgroundAgentDetail() {
  if (!String(window.backgroundAgentDetailId || '').trim()) return;
  if (backgroundAgentStreamPollTimer) clearInterval(backgroundAgentStreamPollTimer);
  backgroundAgentStreamPollTimer = null;
  window.backgroundAgentDetailId = '';
  updateSideChatChrome();
  renderChatMessages();
}

export function renderBackgroundSpawnDock() {
  window.__PROM_MULTI_CHAT_WORKSPACE?.refreshSources?.();
}

export function clearBackgroundSpawnDockForSession(sessionId = window.activeChatSessionId) {
  // Persist pending coalesced writes before any lane is removed, so events
  // buffered in the 750ms window are not lost when the main turn ends.
  flushBackgroundSpawnLanePersistence();
  const sid = String(sessionId || '').trim();
  const lanes = ensureBackgroundSpawnDockMap();
  const cleared = ensureBackgroundSpawnClearedIds();
  for (const [id, lane] of lanes.entries()) {
    if (!sid || !lane.sessionId || lane.sessionId === sid) {
      cleared.add(id);
      lanes.delete(id);
    }
  }
  renderBackgroundSpawnDock();
}
window.sendBackgroundAgentSteerMessage = sendBackgroundAgentSteerMessage;
window.handleBackgroundAgentInputKeydown = handleBackgroundAgentInputKeydown;
window.handleBackgroundAgentInputResize = handleBackgroundAgentInputResize;
window.toggleBackgroundSpawnLane = toggleBackgroundSpawnLane;
window.renderBackgroundSpawnDock = renderBackgroundSpawnDock;
window.openBackgroundAgentDetail = openBackgroundAgentDetail;
window.closeBackgroundAgentDetail = closeBackgroundAgentDetail;

wsEventBus.on('bg_agent_event', (msg) => {
  pushBackgroundSpawnEvent(msg || {});
  // Background progress already has a persistent dock/detail surface. Do not
  // turn every tool, reasoning, or latency frame into a desktop toast; the
  // single bg_agent_done notification below is the lifecycle notification.
});

// Background completions update their own dock/detail, never a parent reply.
wsEventBus.on('bg_agent_done', (msg) => {
  completeBackgroundSpawnLane(msg || {});
  const sessionId = String(msg?.spawnerSessionId || msg?.sessionId || '').trim();
  if (sessionId && sessionId !== window.activeChatSessionId && !_isMobileShellActive()) {
    const failed = msg?.state === 'failed';
    _showChannelActivityToast(
      sessionId,
      'Background agent',
      msg?.result || msg?.error || msg?.taskPrompt || (failed ? 'The background task needs attention.' : 'The background task is ready.'),
      { state: failed ? 'failed' : 'complete', title: failed ? 'Background agent needs attention' : 'Background agent complete' },
    );
  }
  // The server owns synthesis and durable internal evidence. A late completion
  // must not rewrite whichever answer happens to be last, active or inactive.
  if (sessionId === String(window.activeChatSessionId || '').trim()) {
    announceSourcePanelFileChanges(sessionId);
  }
});
