// Render the chat transcript, keep scroll state and drive the message navigator.
import { dispatchDesktopChatLifecycle } from '../../../features/chat/lifecycle.js';
import { observeShellState, syncChatWelcomeState } from '../../../features/shell/shell-state.js';
import { escHtml, setInnerHTMLPreservingVisuals, visualRowAdoption } from '../../../utils.js';
import { syncDesktopQuestionCardControls } from '../../../features/chat/questions/desktop-question-view.js';
import { allocateTimelinePaneBudgets } from '../../../features/chat/timeline/weighted-timeline.js';
import {
  captureKeyedScrollState, mountedTimelineRows, reconcileKeyedTimelinePanes, reconcileKeyedTimelineRows, swapKeyedTimelineSession,
} from '../../../features/chat/timeline/keyed-dom.js';
import { bindMessageNavigatorWave } from '../../../chat/message-navigator-wave.js';
import { renderNewChatGlanceHtml } from '../../../chat/new-chat-glance.js';
import {
  boundDesktopNavigatorEntries, desktopTimelineController, desktopTimelineEntries, renderDesktopTimelinePager,
  renderDesktopTimelineTailControl, wireDesktopTimelineScroller,
} from '../runtime.js';
import { cssEscapeValue, desktopQuestionDrafts, syncDesktopQuestionComposerPopover } from '../approvals/questions.js';
import {
  getEmptyProjectChatWelcome, refreshNewChatGlance, renderDesktopNewChatContextDock, renderDesktopSessionLoadNotice,
} from '../session/new-chat-context.js';
import { getDesktopSessionLoadState } from '../session/session-switch.js';
import { renderVoicePendingTurns } from '../voice/pending-turns.js';
import { getChatSessionById, isInternalChatMessage } from '../session/session-store.js';
import {
  desktopSplitPaneKicker, getActiveSideChatLink, getSideChatSession, isMultiChatSideLink, renderBackgroundAgentSidePaneHtml,
  renderSideChatPaneHtml, renderSplitPaneWelcomeHtml, updateSideChatChrome,
} from '../session/side-chat.js';
import { currentDetailRecord, renderBackgroundSpawnDock } from '../background-agents/detail.js';
import { isSessionThinking } from '../stream/stream-state.js';
import { saveChatSessions } from '../session/session-storage.js';
import { syncAssistantWorkTimer } from './work-timer.js';
import { syncActiveSessionHistoryToServer } from './message-actions.js';
import { renderSessionThinkingHtml, renderVisibleChatHistoryHtml } from './history-view.js';
import { collapseDuplicateAssistantMessageEntries } from '../session/history-merge.js';
import { syncDesktopPlanSlot } from '../progress-panel.js';

// The paint budget tops out near 96 rows; only "Show earlier messages" goes past this.
const DEEP_HISTORY_ROWS = 120;

let visualArtifactStateSyncTimer = null;

function persistDesktopVisualArtifactState(visualId, state) {
  const id = String(visualId || '').trim();
  if (!id || !state || typeof state !== 'object') return;
  const history = Array.isArray(window.chatHistory) ? window.chatHistory : [];
  let artifact = null;
  for (const message of history) {
    artifact = Array.isArray(message?.richArtifacts)
      ? message.richArtifacts.find((item) => item?.type === 'visual' && String(item.id || '') === id)
      : null;
    if (artifact) break;
  }
  if (!artifact) return;
  const nextState = JSON.parse(JSON.stringify(state));
  if (JSON.stringify(artifact.state || {}) === JSON.stringify(nextState)) return;
  artifact.state = nextState;
  artifact.stateUpdatedAt = Date.now();
  saveChatSessions();
  if (visualArtifactStateSyncTimer) clearTimeout(visualArtifactStateSyncTimer);
  visualArtifactStateSyncTimer = setTimeout(() => {
    visualArtifactStateSyncTimer = null;
    syncActiveSessionHistoryToServer(window.chatHistory || []).catch(() => {});
  }, 450);
}

if (typeof window !== 'undefined' && !window.__PROM_DESKTOP_VISUAL_STATE_LISTENER__) {
  window.__PROM_DESKTOP_VISUAL_STATE_LISTENER__ = true;
  window.addEventListener('prometheus:visual-state-change', (event) => {
    persistDesktopVisualArtifactState(event?.detail?.visualId, event?.detail?.state);
  });
}

// Capture/restore scroll state of any open process panels across a full
// innerHTML rebuild, so streaming re-renders don't yank the user's scroll or
// snap an open process log back to the top. Panels that were scrolled to the
// bottom keep following; panels the user scrolled up in keep their position.
function captureProcessPanelScroll() {
  const map = {};
  try {
    document.querySelectorAll('#current-turn-process, [id^="proc_msg_"], [id^="proc_"]').forEach((el) => {
      if (!el || !el.id) return;
      if (el.style && el.style.display === 'none') return;
      const atBottom = (el.scrollHeight - (el.scrollTop + el.clientHeight)) <= 24;
      map[el.id] = { scrollTop: el.scrollTop, atBottom };
    });
  } catch {}
  return map;
}
function restoreProcessPanelScroll(map) {
  if (!map) return;
  try {
    Object.keys(map).forEach((id) => {
      const el = document.getElementById(id);
      if (!el) return;
      el.scrollTop = map[id].atBottom ? el.scrollHeight : map[id].scrollTop;
    });
  } catch {}
}

// Preserve in-progress answers in pending Prometheus question cards across the
// full innerHTML rebuild — otherwise a streaming re-render wipes the user's
// selections/typed text a few seconds after they tap an option.
export function captureQuestionDraftState(root) {
  const out = {};
  try {
    (root ? [root] : document.querySelectorAll('[data-question-id]')).forEach((card) => {
      const qid = card.getAttribute('data-question-id');
      if (!qid || !card.classList || !card.classList.contains('chat-question-card')) return;
      const previous = desktopQuestionDrafts.get(qid) || {};
      const visibleQuestionIds = Array.from(card.querySelectorAll('[data-question-compose-id]'))
        .map((el) => String(el.getAttribute('data-question-compose-id') || '').trim())
        .filter(Boolean);
      const visibleQuestionPrefixes = visibleQuestionIds.map((id) => `${id}::`);
      const state = {
        checked: (Array.isArray(previous.checked) ? previous.checked : [])
          .filter((value) => !visibleQuestionPrefixes.some((prefix) => String(value || '').startsWith(prefix))),
        texts: { ...(previous.texts || {}) },
        others: { ...(previous.others || {}) },
        general: String(previous.general || ''),
        index: Number(card.getAttribute('data-question-current-index')) || 0,
        maxIndex: Math.max(
          Number(previous.maxIndex) || 0,
          Number(card.getAttribute('data-question-max-index')) || 0,
          Number(card.getAttribute('data-question-current-index')) || 0,
        ),
        composeTarget: card.getAttribute('data-question-compose-target') || '',
        focus: null,
      };
      card.querySelectorAll('input[type="radio"]:checked, input[type="checkbox"]:checked').forEach((el) => {
        state.checked.push(`${el.getAttribute('data-question-id') || ''}::${el.value}`);
      });
      card.querySelectorAll('[data-question-text]').forEach((el) => { state.texts[el.getAttribute('data-question-text')] = el.value || ''; });
      card.querySelectorAll('[data-question-other]').forEach((el) => { state.others[el.getAttribute('data-question-other')] = { value: el.value || '', hidden: el.hasAttribute('hidden') }; });
      const gen = card.querySelector('[data-question-general-other="1"]');
      if (gen) state.general = gen.value || '';
      try {
        const active = document.activeElement;
        if (active && card.contains(active) && (active.tagName === 'TEXTAREA' || active.tagName === 'INPUT')) {
          let kind = '', key = '';
          if (active.hasAttribute('data-question-general-other')) { kind = 'general'; }
          else if (active.hasAttribute('data-question-text')) { kind = 'text'; key = active.getAttribute('data-question-text') || ''; }
          else if (active.hasAttribute('data-question-other')) { kind = 'other'; key = active.getAttribute('data-question-other') || ''; }
          if (kind) {
            state.focus = {
              kind,
              key,
              selStart: typeof active.selectionStart === 'number' ? active.selectionStart : null,
              selEnd: typeof active.selectionEnd === 'number' ? active.selectionEnd : null,
            };
          }
        }
      } catch {}
      out[qid] = state;
      desktopQuestionDrafts.set(qid, state);
    });
  } catch {}
  return out;
}
export function restoreQuestionDraftState(map, target = null) {
  if (!map) return;
  try {
    Object.keys(map).forEach((qid) => {
      const sel = (window.CSS && CSS.escape) ? CSS.escape(qid) : qid;
      const card = (target?.isConnected && target.getAttribute?.('data-question-id') === qid ? target : null)
        || document.querySelector(`.chat-question-popover .chat-question-card[data-question-id="${sel}"]`)
        || document.querySelector(`.chat-question-card[data-question-id="${sel}"]`);
      if (!card) return;
      const state = map[qid];
      if (Number.isFinite(Number(state.index))) card.setAttribute('data-question-current-index', String(state.index));
      if (state.composeTarget) card.setAttribute('data-question-compose-target', state.composeTarget);
      const want = new Set(state.checked || []);
      card.querySelectorAll('input[type="radio"], input[type="checkbox"]').forEach((el) => {
        if (want.has(`${el.getAttribute('data-question-id') || ''}::${el.value}`)) el.checked = true;
      });
      Object.entries(state.texts || {}).forEach(([id, val]) => {
        const el = card.querySelector(`[data-question-text="${(window.CSS && CSS.escape) ? CSS.escape(id) : id}"]`);
        if (el) el.value = val;
      });
      Object.entries(state.others || {}).forEach(([id, info]) => {
        const el = card.querySelector(`[data-question-other="${(window.CSS && CSS.escape) ? CSS.escape(id) : id}"]`);
        if (el) {
          el.value = info.value || '';
          if (!info.hidden) el.removeAttribute('hidden');
          else el.setAttribute('hidden', '');
        }
      });
      const gen = card.querySelector('[data-question-general-other="1"]');
      if (gen) gen.value = state.general || '';
      syncDesktopQuestionCardControls(card);
      // Re-focus the textbox the user was typing in and restore the caret,
      // so a streaming re-render mid-keystroke doesn't drop focus.
      try {
        if (state.focus && state.focus.kind) {
          let el = null;
          if (state.focus.kind === 'general') el = gen;
          else if (state.focus.kind === 'text') el = card.querySelector(`[data-question-text="${(window.CSS && CSS.escape) ? CSS.escape(state.focus.key) : state.focus.key}"]`);
          else if (state.focus.kind === 'other') el = card.querySelector(`[data-question-other="${(window.CSS && CSS.escape) ? CSS.escape(state.focus.key) : state.focus.key}"]`);
          if (el && !el.hasAttribute('hidden') && document.activeElement !== el) {
            el.focus({ preventScroll: true });
            const len = el.value ? el.value.length : 0;
            const s = state.focus.selStart == null ? len : Math.min(state.focus.selStart, len);
            const e = state.focus.selEnd == null ? len : Math.min(state.focus.selEnd, len);
            if (typeof el.setSelectionRange === 'function') el.setSelectionRange(s, e);
          }
        }
      } catch {}
    });
  } catch {}
}

function captureApprovalProcessState() {
  const out = {};
  try {
    document.querySelectorAll('.chat-approval-process-body[data-terminal-open="1"]').forEach((body) => {
      const id = String(body.id || '').replace(/^approval-process-/, '').trim();
      if (!id || !body.parentElement) return;
      const toggle = body.parentElement.querySelector('.chat-approval-process-toggle');
      out[id] = {
        body,
        toggleText: toggle?.textContent || 'Close terminal',
      };
    });
  } catch {}
  return out;
}

function restoreApprovalProcessState(map) {
  if (!map) return;
  try {
    Object.entries(map).forEach(([id, state]) => {
      const sel = cssEscapeValue(id);
      const nextBody = document.getElementById(`approval-process-${id}`)
        || document.querySelector(`#approval-process-${sel}`);
      if (!nextBody || !state?.body) return;
      nextBody.replaceWith(state.body);
      state.body.dataset.terminalOpen = '1';
      const toggle = state.body.parentElement?.querySelector?.('.chat-approval-process-toggle');
      if (toggle) toggle.textContent = state.toggleText || 'Close terminal';
    });
  } catch {}
}

function captureApprovalDetailsState() {
  const out = {};
  try {
    document.querySelectorAll('.chat-approval-card[data-approval-id]').forEach((card) => {
      const approvalId = String(card.getAttribute('data-approval-id') || '').trim();
      if (!approvalId) return;
      card.querySelectorAll('details.chat-approval-technical').forEach((details) => {
        const label = String(details.querySelector('summary')?.textContent || '').trim();
        if (!label) return;
        out[`${approvalId}::${label}`] = details.open === true;
      });
    });
  } catch {}
  return out;
}

function restoreApprovalDetailsState(map) {
  if (!map) return;
  try {
    document.querySelectorAll('.chat-approval-card[data-approval-id]').forEach((card) => {
      const approvalId = String(card.getAttribute('data-approval-id') || '').trim();
      if (!approvalId) return;
      card.querySelectorAll('details.chat-approval-technical').forEach((details) => {
        const label = String(details.querySelector('summary')?.textContent || '').trim();
        const key = `${approvalId}::${label}`;
        if (!Object.prototype.hasOwnProperty.call(map, key)) return;
        if (map[key]) details.setAttribute('open', '');
        else details.removeAttribute('open');
      });
    });
  } catch {}
}

export function renderChatMessages() {
  syncDesktopPlanSlot();
  if (typeof window.updateTokenCount === 'function') window.updateTokenCount();
  const container = document.getElementById('chat-messages');
  const chatView = document.getElementById('chat-view');
  if (container) {
    container.dataset.streamSession = String(window.activeChatSessionId || '');
    container.dataset.streamHistoryCount = String((window.chatHistory || []).length);
  }
  // All desktop threads share #chat-messages, and no row key survives a thread
  // switch, so reconcile deleted every row (live tool stream included) and
  // rebuilt the incoming thread from HTML. Park the outgoing thread's row nodes
  // and restore the incoming thread's last-rendered rows before reconciling.
  // Split layouts own pane children, so they keep the plain render path.
  if (container && !window.sideChatSplitOpen && !window.backgroundAgentDetailId && window.activeChatSessionId) {
    try {
      swapKeyedTimelineSession(container, window.activeChatSessionId, {
        namespace: 'desktop-main',
        scroller: container,
        maxSessions: 8,
      });
    } catch {}
  } else if (container) {
    // Split panes are not a session's rows; never park them under a session.
    container.__promTimelineSessionKey = '';
  }
  // Preserve rich-control state while keyed rows independently reconcile.
  const _panelScroll = captureProcessPanelScroll();
  const _questionDraft = captureQuestionDraftState();
  const _approvalProcessState = captureApprovalProcessState();
  const _approvalDetailsState = captureApprovalDetailsState();
  const _timelineScroll = captureKeyedScrollState(container, container);
  const keepChatPlace = window.isThinking && container.childElementCount > 0 && document.documentElement.dataset.chatFollow === 'manual';
  if (keepChatPlace) container.__promHoldBottomCancel?.();
  syncAssistantWorkTimer();
  updateSideChatChrome();
  renderBackgroundSpawnDock();

  const allTimelineEntries = desktopTimelineEntries(window.chatHistory || [], window.activeChatSessionId);
  const visibleHistory = collapseDuplicateAssistantMessageEntries(allTimelineEntries.map((entry) => ({ ...entry })));
  const voicePendingHtml = renderVoicePendingTurns();
  const sideActive = window.sideChatSplitOpen && !!getActiveSideChatLink();
  const backgroundAgentRecord = window.backgroundAgentDetailId
    ? currentDetailRecord(window.backgroundAgentDetailId)
    : null;
  if (window.backgroundAgentDetailId && !backgroundAgentRecord) {
    window.backgroundAgentDetailId = '';
    updateSideChatChrome();
  }
  const splitActive = sideActive || !!backgroundAgentRecord;
  const paneBudgets = allocateTimelinePaneBudgets(
    splitActive ? [{ key: 'main' }, { key: 'side' }] : [{ key: 'main' }],
    { surface: 'desktop', focusedKey: 'main', hidden: document.hidden === true },
  );
  const mainTimelineKey = `desktop:main:${window.activeChatSessionId}`;
  const mainTimeline = desktopTimelineController.select(mainTimelineKey, allTimelineEntries, {
    ...paneBudgets.main,
    followTail: !keepChatPlace && !window.chatMessagesUserScrolledUp,
    pinnedKeys: _timelineScroll.pinnedKeys,
    hidden: document.hidden === true,
  });
  const activeSession = getChatSessionById(window.activeChatSessionId);
  const sessionLoadNotice = renderDesktopSessionLoadNotice(activeSession);
  const projectWelcome = getEmptyProjectChatWelcome();

  if (!splitActive && visibleHistory.length === 0 && !voicePendingHtml) {
    if (chatView) chatView.classList.add('chat-empty');
    // Closing a split on an empty chat lands here; the split grid class used to
    // survive and park the landing in the left half (Raul, Dec 8 2026).
    container.classList.remove('side-chat-split-shell');
    if (sessionLoadNotice) {
      setInnerHTMLPreservingVisuals(container, sessionLoadNotice);
      syncChatWelcomeState();
    } else {
      setInnerHTMLPreservingVisuals(container, projectWelcome ? `
        <div class="chat-welcome chat-welcome-project" id="chat-welcome">
          <div class="chat-welcome-icon"><img src="/assets/Prometheus.png" style="width:90px;height:90px;object-fit:contain;opacity:0.90;"></div>
          <h2>Prometheus One</h2>
          <p>${escHtml(projectWelcome.prompt)}</p>
        </div>` : `<div class="chat-welcome chat-welcome-glance" id="chat-welcome" onclick="openNewChatGlanceTarget(event)">${renderNewChatGlanceHtml()}</div>`);
      syncChatWelcomeState();
      if (!projectWelcome) refreshNewChatGlance();
    }
    syncDesktopQuestionComposerPopover(window.activeChatSessionId);
    renderDesktopNewChatContextDock();
    renderChatMessageNavigator();
    dispatchDesktopChatLifecycle('chat-rendered', {
      sessionId: window.activeChatSessionId,
      split: false,
      empty: !sessionLoadNotice,
      sessionLoadState: getDesktopSessionLoadState(window.activeChatSessionId)?.status || '',
    });
    return;
  }

  if (chatView) chatView.classList.remove('chat-empty');
  // Every non-empty render replaces the welcome; switch the layout before the
  // write so scroll-follow measures the conversation layout, not the landing one.
  syncChatWelcomeState(false);
  // A new chat on the left of a split still gets its landing page instead of a blank pane.
  const splitMainEmpty = splitActive && visibleHistory.length === 0 && !voicePendingHtml && !sessionLoadNotice
    && !isSessionThinking(window.activeChatSessionId);
  const renderMainHtml = (mountedRows = null) => sessionLoadNotice
    + renderDesktopTimelinePager(mainTimeline, window.activeChatSessionId)
    + renderVisibleChatHistoryHtml(window.chatHistory || [], { entries: mainTimeline.paintEntries, sessionId: window.activeChatSessionId, mountedRows })
    + voicePendingHtml + renderSessionThinkingHtml(window.activeChatSessionId)
    + renderDesktopTimelineTailControl(mainTimeline, window.activeChatSessionId);
  if (splitActive) {
    const mainHtml = splitMainEmpty ? renderSplitPaneWelcomeHtml(projectWelcome) : renderMainHtml();
    const sideTimelineKey = sideActive
      ? `desktop:side:${getSideChatSession()?.id || ''}`
      : `desktop:side:background:${backgroundAgentRecord?.id || ''}`;
    // Chat-tab splits label panes by chat (plus project); true side chats keep "Main chat".
    const mainPaneSession = getChatSessionById(window.activeChatSessionId);
    const tabSplit = sideActive && isMultiChatSideLink(getActiveSideChatLink());
    const mainPaneKicker = tabSplit ? desktopSplitPaneKicker(mainPaneSession) : 'Main chat';
    const mainPaneTitle = mainPaneSession?.title || (splitMainEmpty ? 'New chat' : 'Current chat');
    const splitHtml = `
      <section class="side-chat-main-pane" data-chat-pane-key="main:${escHtml(window.activeChatSessionId)}" aria-label="${escHtml(tabSplit ? `${mainPaneTitle} (left pane)` : 'Main chat')}">
        <div class="side-chat-pane-header">
          <div class="side-chat-title-wrap">
            ${mainPaneKicker ? `<div class="side-chat-kicker">${escHtml(mainPaneKicker)}</div>` : ''}
            <div class="side-chat-title">${escHtml(mainPaneTitle)}</div>
          </div>
        </div>
        <div class="side-chat-main-messages">${mainHtml}</div>
      </section>
      ${sideActive ? renderSideChatPaneHtml(paneBudgets.side) : renderBackgroundAgentSidePaneHtml(backgroundAgentRecord, paneBudgets.side)}
    `;
    container.classList.add('side-chat-split-shell');
    const panesReconciled = reconcileKeyedTimelinePanes(container, splitHtml, { setContents: setInnerHTMLPreservingVisuals, ...visualRowAdoption });
    if (!panesReconciled) setInnerHTMLPreservingVisuals(container, splitHtml);
    const mainPane = container.querySelector('.side-chat-main-messages');
    const sidePane = container.querySelector('#side-chat-messages, #background-agent-side-messages');
    if (sideActive && sidePane?.id === 'side-chat-messages') {
      sidePane.dataset.streamSession = String(getSideChatSession()?.id || '');
      sidePane.dataset.streamHistoryCount = String((getSideChatSession()?.history || []).length);
    }

    if (!panesReconciled && !window.chatMessagesUserScrolledUp) {
      if (mainPane) mainPane.scrollTop = mainPane.scrollHeight;
      if (sidePane) sidePane.scrollTop = sidePane.scrollHeight;
    }
    wireDesktopTimelineScroller(mainPane, mainTimelineKey, { trackPrimary: true });
    wireDesktopTimelineScroller(sidePane, sideTimelineKey);
    restoreProcessPanelScroll(_panelScroll);
    syncDesktopQuestionComposerPopover(window.activeChatSessionId);
    restoreQuestionDraftState(_questionDraft);
    restoreApprovalDetailsState(_approvalDetailsState);
    restoreApprovalProcessState(_approvalProcessState);
    renderDesktopNewChatContextDock();
    renderChatMessageNavigator();
    dispatchDesktopChatLifecycle('chat-rendered', { sessionId: window.activeChatSessionId, split: true });
    return;
  }

  container.classList.remove('side-chat-split-shell');
  const commitRows = (html) => reconcileKeyedTimelineRows(container, html, {
    scroller: container,
    scrollState: keepChatPlace ? {..._timelineScroll,nearBottom:false} : _timelineScroll,
    followBottom: !keepChatPlace && !window.chatMessagesUserScrolledUp,
    setContents: setInnerHTMLPreservingVisuals,
    ...visualRowAdoption,
  });
  if (commitRows(renderMainHtml(mountedTimelineRows(container))).missing) commitRows(renderMainHtml());
  container.classList.toggle('has-deep-history', container.childElementCount > DEEP_HISTORY_ROWS);
  restoreProcessPanelScroll(_panelScroll);
  syncDesktopQuestionComposerPopover(window.activeChatSessionId);
  restoreQuestionDraftState(_questionDraft);
  restoreApprovalDetailsState(_approvalDetailsState);
  restoreApprovalProcessState(_approvalProcessState);
  renderDesktopNewChatContextDock();
  renderChatMessageNavigator();
  dispatchDesktopChatLifecycle('chat-rendered', { sessionId: window.activeChatSessionId, split: false });
}

window.addEventListener('prometheus:tool-activity-ready', () => {
  if (window.currentMode === 'chat') renderChatMessages();
});

// Message navigator rail. Single chat: one rail for #chat-messages. Split view:
// one rail per transcript pane, each scoped to its own pane's scroller, history
// and timeline (Raul, Dec 8 2026: the rail vanished in side-by-side chats).
const chatMessageNavigatorByScroller = new WeakMap();

function renderChatMessageNavigator() {
  const chatView = document.getElementById('chat-view');
  const container = document.getElementById('chat-messages');
  if (!chatView || !container) return;
  chatView.querySelectorAll(':scope > .chat-message-navigator').forEach((node) => node.remove());
  if (!container.classList.contains('side-chat-split-shell')) {
    mountChatMessageNavigator(chatView, {
      scroller: container,
      history: Array.isArray(window.chatHistory) ? window.chatHistory : [],
      sessionId: window.activeChatSessionId,
      timelineKey: `desktop:main:${window.activeChatSessionId}`,
      primary: true,
    });
    return;
  }
  const mainScroller = container.querySelector('.side-chat-main-messages');
  if (mainScroller) {
    mountChatMessageNavigator(chatView, {
      scroller: mainScroller,
      history: Array.isArray(window.chatHistory) ? window.chatHistory : [],
      sessionId: window.activeChatSessionId,
      timelineKey: `desktop:main:${window.activeChatSessionId}`,
      primary: true,
      pane: 'main',
    });
  }
  const sideScroller = container.querySelector('#side-chat-messages');
  const side = sideScroller ? getSideChatSession() : null;
  if (sideScroller && side) {
    mountChatMessageNavigator(chatView, {
      scroller: sideScroller,
      history: Array.isArray(side.history) ? side.history : [],
      sessionId: side.id,
      timelineKey: `desktop:side:${side.id}`,
      primary: false,
      pane: 'side',
    });
  }
}

function mountChatMessageNavigator(chatView, { scroller, history, sessionId, timelineKey, primary, pane = '' }) {
  const messages = boundDesktopNavigatorEntries(desktopTimelineEntries(history, sessionId)
    .filter((entry) => String(entry.msg?.role || '').toLowerCase() === 'user'));
  if (!messages.length) return;

  const textForPreview = (value, fallback) => String(value || '').replace(/\s+/g, ' ').trim().slice(0, 180) || fallback;
  const pairedResponseFor = (historyIndex) => {
    for (let index = historyIndex + 1; index < history.length; index += 1) {
      const entry = history[index];
      if (String(entry?.role || '').toLowerCase() === 'user') break;
      if (isInternalChatMessage(entry)) continue;
      if (entry?.role === 'ai' || entry?.role === 'assistant') {
        const content = textForPreview(entry.content, '');
        if (content) return content;
      }
    }
    return 'Prometheus is still preparing a response.';
  };
  const findTarget = (index) => scroller.querySelector(`.msg-shell[data-chat-message-index="${CSS.escape(String(index || ''))}"]`);

  const navigator = document.createElement('nav');
  navigator.className = 'chat-message-navigator';
  if (pane) navigator.dataset.chatPane = pane;
  navigator.setAttribute('aria-label', pane === 'side' ? 'Right pane message navigator' : 'Message navigator');
  navigator.innerHTML = messages.map((entry, position) => {
    const historyIndex = entry.originalIndex;
    const index = String(historyIndex);
    const prompt = textForPreview(history[historyIndex]?.content, `Message ${position + 1}`);
    const response = pairedResponseFor(historyIndex);
    return `<button type="button" class="chat-message-nav-marker" data-chat-message-target="${escHtml(index)}" aria-label="Go to message ${position + 1}"><span class="chat-message-nav-preview"><strong>${escHtml(prompt)}</strong><small>${escHtml(response)}</small></span></button>`;
  }).join('');
  navigator.querySelectorAll('[data-chat-message-target]').forEach((button) => button.addEventListener('click', () => {
    const index = button.getAttribute('data-chat-message-target');
    let target = findTarget(index);
    if (primary) window.chatMessagesUserScrolledUp = true;
    if (!target) {
      const entries = desktopTimelineEntries(history, sessionId);
      const position = entries.findIndex((entry) => entry.originalIndex === Number(index));
      if (position >= 0) desktopTimelineController.focusIndex(timelineKey, entries, position);
      renderChatMessages();
      // The render may have replaced the pane scroller; look the row up again.
      const liveScroller = pane === 'side'
        ? document.getElementById('side-chat-messages')
        : (pane === 'main' ? document.querySelector('#chat-messages .side-chat-main-messages') : scroller);
      target = liveScroller?.querySelector(`.msg-shell[data-chat-message-index="${CSS.escape(String(index || ''))}"]`) || null;
    }
    requestAnimationFrame(() => {
      if (!target?.isConnected) return;
      target.scrollIntoView({ behavior: 'smooth', block: 'center' });
      target.classList.remove('navigator-target');
      void target.offsetWidth;
      target.classList.add('navigator-target');
      setTimeout(() => target.classList.remove('navigator-target'), 1400);
    });
  }));
  bindMessageNavigatorWave(navigator);
  chatView.appendChild(navigator);
  chatMessageNavigatorByScroller.set(scroller, navigator);
  // #chat-messages has its own scroll listener (wired once at boot); split
  // pane scrollers are created by the split render and need their own.
  if (pane && scroller.dataset.navigatorScrollBound !== '1') {
    scroller.dataset.navigatorScrollBound = '1';
    scroller.addEventListener('scroll', () => updateChatMessageNavigatorActive(scroller), { passive: true });
  }
  updateChatMessageNavigatorActive(scroller);
}

function updateChatMessageNavigatorActive(container = document.getElementById('chat-messages')) {
  if (!container) return;
  const navigator = chatMessageNavigatorByScroller.get(container);
  if (!navigator?.isConnected) return;
  const targets = Array.from(container.querySelectorAll('.msg-shell.user[data-chat-message-index]'));
  let active = targets[0] || null;
  if (container.id === 'chat-messages') {
    const readLine = container.scrollTop + (container.clientHeight * 0.38);
    targets.forEach((node) => { if (node.offsetTop <= readLine) active = node; });
  } else {
    // Pane rows are offset by the pane header, so compare viewport positions.
    const readLine = container.getBoundingClientRect().top + (container.clientHeight * 0.38);
    targets.forEach((node) => { if (node.getBoundingClientRect().top <= readLine) active = node; });
  }
  const activeIndex = String(active?.getAttribute('data-chat-message-index') || '');
  const markers = Array.from(navigator.querySelectorAll('[data-chat-message-target]'));
  markers.forEach((button) => {
    button.classList.toggle('active', button.getAttribute('data-chat-message-target') === activeIndex);
  });
}

function setupChatMessageScrollbarFade() {
  observeShellState();
  const messages = document.getElementById('chat-messages');
  if (!messages || messages.dataset.scrollbarFadeBound === '1') return;
  messages.dataset.scrollbarFadeBound = '1';
  let fadeTimer = null;

  const hideSoon = (delay = 560) => {
    if (fadeTimer) clearTimeout(fadeTimer);
    fadeTimer = setTimeout(() => {
      messages.classList.remove('chat-scroller-active');
      fadeTimer = null;
    }, delay);
  };

  const reveal = () => {
    if (!messages.classList.contains('chat-scroller-active')) messages.classList.add('chat-scroller-active');
    hideSoon();
  };

  // Only the reader's own scrolling shows the bar. Stream follow, scroll anchoring
  // (a sidebar/panel slide reflowing the chat) and scroll restores also fire
  // 'scroll'; showing the bar for those flipped scrollbar-color, an inherited
  // property, which restyled the whole transcript mid-stream and mid-slide.
  let intentAt = -Infinity;
  let pointerHeld = false;
  const noteIntent = () => { intentAt = performance.now(); reveal(); };
  const releasePointer = () => { if (pointerHeld) { pointerHeld = false; intentAt = performance.now(); } };
  messages.addEventListener('scroll', () => {
    if (pointerHeld || performance.now() - intentAt < 700) reveal();
  }, { passive: true });
  messages.addEventListener('wheel', noteIntent, { passive: true });
  messages.addEventListener('touchmove', noteIntent, { passive: true });
  messages.addEventListener('keydown', noteIntent);
  messages.addEventListener('pointerdown', () => { pointerHeld = true; noteIntent(); });
  window.addEventListener('pointerup', releasePointer, { passive: true });
  window.addEventListener('pointercancel', releasePointer, { passive: true });

  wireDesktopTimelineScroller(messages, () => `desktop:main:${window.activeChatSessionId}`, { trackPrimary: true });
  messages.addEventListener('scroll', () => updateChatMessageNavigatorActive(messages), { passive: true });
}
window.renderChatMessages = renderChatMessages;
window.setupChatMessageScrollbarFade = setupChatMessageScrollbarFade;
