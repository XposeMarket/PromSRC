// Incremental DOM updates for the streaming reply and its trace.
import { syncChatWelcomeState } from '../../../features/shell/shell-state.js';
import { animateThinkingTextSwap, patchStreamingBlocks, preserveVisualIframes, setInnerHTMLPreservingVisuals } from '../../../utils.js';
import { readerScroll } from '../../../features/chat/timeline/reader-scroll.js';
import { desktopStreamRenderScheduler } from '../runtime.js';
import { getSideChatSession, isSessionVisibleInChatSurface, renderSideChatPaneHtml } from '../session/side-chat.js';
import { getSessionStreamState, isSessionThinking } from './stream-state.js';
import { renderChatMessages } from '../messages/timeline.js';
import { hydrateLazyTraceBody, reuseLazyTraceBody } from './live-trace.js';
import { patchAgentRow } from '../background-agents/agent-rows.js';
import { renderSessionThinkingBodyHtml, renderSessionThinkingHtml } from '../messages/history-view.js';
import { getRuntimePlanItems } from '../progress-panel.js';

export function scheduleStreamingRenderFor(sessionId, renderFn) {
  const key = String(sessionId || '');
  if (!key || typeof renderFn !== 'function') { try { renderFn?.(); } catch {} return; }
  if (isSessionVisibleInChatSurface(key)) desktopStreamRenderScheduler.schedule(`desktop:${key}`, renderFn);
}

export function flushStreamingRenderFor(sessionId, renderFn) {
  const key = String(sessionId || '');
  if (key) desktopStreamRenderScheduler.flush(`desktop:${key}`, renderFn);
  else if (typeof renderFn === 'function') { try { renderFn(); } catch {} }
}

// Only the reply being written moves. Finished replies can repeat a trace group's
// id, and their two labels then swapped back and forth on every streamed word.
export function markLiveStreamMotionAfterRender(sessionId) {
  const key = String(sessionId || window.activeChatSessionId || 'chat');
  const live = Array.from(document.querySelectorAll('[data-live-stream-body]')).filter((node) => node.dataset.liveStreamBody === key);
  if (!live.length) return;
  const inLive = (selector) => live.flatMap((body) => Array.from(body.querySelectorAll(selector)));
  const seenBySession = window.__pmLiveStreamEntryIdsBySession || (window.__pmLiveStreamEntryIdsBySession = {});
  const seen = seenBySession[key] || (seenBySession[key] = new Set());
  const summaryKeysBySession = window.__pmLiveTraceSummaryKeysBySession || (window.__pmLiveTraceSummaryKeysBySession = {});
  const summaryKeys = summaryKeysBySession[key] || (summaryKeysBySession[key] = {});
  const summaryLabelsBySession = window.__pmLiveTraceSummaryLabelsBySession || (window.__pmLiveTraceSummaryLabelsBySession = {});
  const summaryLabels = summaryLabelsBySession[key] || (summaryLabelsBySession[key] = {});
  inLive('[data-live-entry-id]').forEach((node) => {
    const id = String(node.getAttribute('data-live-entry-id') || '').trim();
    if (!id) return;
    if (!seen.has(id)) {
      seen.add(id);
      node.classList.add('live-stream-enter');
    }
  });
  inLive('.live-turn-tool-summary strong[data-live-trace-summary-key]').forEach((node) => {
    const groupKey = node.closest('details.live-turn-tool-group')?.getAttribute('data-live-trace-group') || '';
    const labelKey = String(node.getAttribute('data-live-trace-summary-key') || '').trim();
    if (!groupKey || !labelKey) return;
    const currentLabel = String(node.querySelector('.t-think-text')?.textContent || node.textContent || '').trim();
    if (summaryKeys[groupKey] !== labelKey) {
      const previousLabel = String(summaryLabels[groupKey] || '').trim();
      if (previousLabel && currentLabel && previousLabel !== currentLabel) {
        animateThinkingTextSwap(node, previousLabel);
      }
      summaryKeys[groupKey] = labelKey;
    }
    if (currentLabel) summaryLabels[groupKey] = currentLabel;
  });
}

function getLiveTraceNodeKey(node, index = 0) {
  if (!node) return '';
  return String(
    node.getAttribute?.('data-live-trace-group')
    || node.getAttribute?.('data-live-trace-entry-id')
    || node.getAttribute?.('data-activity-key')
    || node.getAttribute?.('data-live-entry-id')
    || `${String(node.tagName || '').toLowerCase()}:${String(node.className || '')}:${index}`
  ).trim();
}

function getLiveTraceDisclosureKey(node, index = 0) {
  if (node?.matches?.('details.live-turn-tool-group')) {
    return `trace-group:${String(node.getAttribute('data-live-trace-group') || '')}`;
  }
  if (node?.matches?.('details.live-turn-compaction')) {
    return `trace-compaction:${String(node.getAttribute('data-live-trace-entry-id') || index)}`;
  }
  return String(
    node?.getAttribute?.('data-tool-disclosure-key')
    || node?.getAttribute?.('data-command-run-id')
    || `${node?.className || 'details'}:${index}`
  ).trim();
}

function captureLiveTraceDisclosureState(root) {
  const state = new Map();
  root?.querySelectorAll?.('details').forEach((node, index) => {
    const key = getLiveTraceDisclosureKey(node, index);
    if (!key) return;
    const scrollable = node.querySelector('.tool-activity-details, pre[data-command-terminal-output]');
    state.set(key, { open: node.open, scrollTop: Number(scrollable?.scrollTop || 0) });
  });
  return state;
}

function restoreLiveTraceDisclosureState(root, state) {
  if (!state?.size) return;
  root?.querySelectorAll?.('details').forEach((node, index) => {
    const key = getLiveTraceDisclosureKey(node, index);
    const saved = state.get(key);
    if (!saved) return;
    node.open = saved.open;
    const scrollable = node.querySelector('.tool-activity-details, pre[data-command-terminal-output]');
    if (scrollable) scrollable.scrollTop = saved.scrollTop;
  });
}

function syncLiveTraceNodeAttributes(currentNode, nextNode) {
  const preserved = new Set(['open']);
  Array.from(currentNode?.attributes || []).forEach((attribute) => {
    if (!preserved.has(attribute.name) && !nextNode.hasAttribute(attribute.name)) {
      currentNode.removeAttribute(attribute.name);
    }
  });
  Array.from(nextNode?.attributes || []).forEach((attribute) => {
    if (!preserved.has(attribute.name) && currentNode.getAttribute(attribute.name) !== attribute.value) {
      currentNode.setAttribute(attribute.name, attribute.value);
    }
  });
}

function directLiveTraceChild(parent, predicate) {
  return Array.from(parent?.children || []).find(predicate) || null;
}

// Reconcile `parent`'s children to exactly `ordered` while touching only nodes
// that are new or out of place. appendChild() on an already-attached node MOVES
// it (detach + reinsert), so the previous `ordered.forEach(appendChild)` pass
// re-inserted every tool row on every tool event: full relayout, lost hover and
// selection, and O(rows) mutations per event on long turns.
function reconcileLiveTraceChildren(parent, ordered) {
  if (!parent) return;
  const keep = new Set(ordered);
  Array.from(parent.children).forEach((node) => {
    if (!keep.has(node)) node.remove();
  });
  let cursor = parent.firstElementChild;
  for (const node of ordered) {
    if (node === cursor) {
      cursor = cursor.nextElementSibling;
      continue;
    }
    parent.insertBefore(node, cursor);
  }
}

// Merge a live tool group in place. Existing entries retain their DOM nodes
// until their own data changes, while newly observed entries are appended.
// This keeps a user-opened metadata disclosure stable while the stream grows.
function patchLiveTraceEntries(currentTrace, nextTrace) {
  if (!currentTrace || !nextTrace) return false;
  const existing = new Map();
  Array.from(currentTrace.children).forEach((node, index) => {
    existing.set(getLiveTraceNodeKey(node, index), node);
  });
  const ordered = [];
  Array.from(nextTrace.children).forEach((nextNode, index) => {
    const key = getLiveTraceNodeKey(nextNode, index);
    const currentNode = existing.get(key);
    if (currentNode && currentNode.tagName === nextNode.tagName && currentNode.className === nextNode.className) {
      const markup = nextNode.outerHTML;
      if ((liveTraceRenderedMarkup.get(currentNode) || currentNode.outerHTML) !== markup) {
        const disclosures = captureLiveTraceDisclosureState(currentNode);
        const keep = !!currentNode.querySelector('iframe[data-prom-visual]');
        if (keep) { syncLiveTraceNodeAttributes(currentNode, nextNode); setInnerHTMLPreservingVisuals(currentNode, nextNode.innerHTML); }
        const replacement = keep ? currentNode : nextNode.cloneNode(true);
        liveTraceRenderedMarkup.set(replacement, markup);
        restoreLiveTraceDisclosureState(replacement, disclosures);
        if (!keep) currentNode.replaceWith(replacement);
        ordered.push(replacement);
      } else {
        ordered.push(currentNode);
      }
      return;
    }
    ordered.push(nextNode.cloneNode(true));
  });
  reconcileLiveTraceChildren(currentTrace, ordered);
  return true;
}

function patchLiveTraceGroup(currentGroup, nextGroup) {
  const wasOpen = currentGroup.open === true;
  syncLiveTraceNodeAttributes(currentGroup, nextGroup);
  const currentSummary = directLiveTraceChild(currentGroup, (node) => node.tagName === 'SUMMARY');
  const nextSummary = directLiveTraceChild(nextGroup, (node) => node.tagName === 'SUMMARY');
  if (currentSummary && nextSummary && currentSummary.innerHTML !== nextSummary.innerHTML) {
    currentSummary.innerHTML = nextSummary.innerHTML;
  }
  const currentBody = directLiveTraceChild(currentGroup, (node) => node.classList.contains('live-turn-tool-body'));
  const nextBody = directLiveTraceChild(nextGroup, (node) => node.classList.contains('live-turn-tool-body'));
  if (currentBody && nextBody?.hasAttribute('data-lazy-trace')) {
    if (!wasOpen) {
      const key = nextBody.getAttribute('data-lazy-trace');
      if (currentBody.getAttribute('data-lazy-trace') !== key) currentBody.setAttribute('data-lazy-trace', key);
      if (currentBody.firstChild) currentBody.replaceChildren();
      return true;
    }
    // Generate the next open body off-document, then reconcile individual rows.
    // Never tear down an expanded live group on each summary/token update.
    hydrateLazyTraceBody(nextBody);
    currentBody.removeAttribute('data-lazy-trace');
  }
  const currentTrace = directLiveTraceChild(currentBody, (node) => node.classList.contains('live-turn-trace'));
  const nextTrace = directLiveTraceChild(nextBody, (node) => node.classList.contains('live-turn-trace'));
  if (currentTrace && nextTrace) {
    patchLiveTraceEntries(currentTrace, nextTrace);
  } else if (currentBody && nextBody && currentBody.innerHTML !== nextBody.innerHTML) {
    const disclosures = captureLiveTraceDisclosureState(currentBody);
    setInnerHTMLPreservingVisuals(currentBody, nextBody.innerHTML);
    restoreLiveTraceDisclosureState(currentBody, disclosures);
  }
  currentGroup.open = wasOpen;
  return true;
}

const liveTraceRenderedMarkup = new WeakMap();
function patchLiveTraceTimelineNode(currentNode, nextNode) {
  if (!currentNode || !nextNode) return false;
  if (currentNode.matches('details.live-turn-tool-group') && !currentNode.open) {
    const body = node => node.classList.contains('live-turn-tool-body');
    reuseLazyTraceBody(directLiveTraceChild(currentNode, body), directLiveTraceChild(nextNode, body));
  }
  // Compare generated templates, not user-mutated disclosure DOM. Stable groups
  // need no writes, scroll reads, re-hydration, or loss of selection.
  const markup = nextNode.outerHTML;
  if (liveTraceRenderedMarkup.get(currentNode) === markup) return true;
  liveTraceRenderedMarkup.set(currentNode, markup);
  if (currentNode.matches('details.live-turn-tool-group')) return patchLiveTraceGroup(currentNode, nextNode);
  if (currentNode.matches('.live-turn-agent-group')) return patchAgentRow(currentNode, nextNode);

  const wasOpen = currentNode.matches('details') ? currentNode.open === true : false;
  syncLiveTraceNodeAttributes(currentNode, nextNode);
  if (currentNode.innerHTML !== nextNode.innerHTML) {
    const disclosures = captureLiveTraceDisclosureState(currentNode);
    setInnerHTMLPreservingVisuals(currentNode, nextNode.innerHTML);
    restoreLiveTraceDisclosureState(currentNode, disclosures);
  }
  if (currentNode.matches('details')) currentNode.open = wasOpen;
  return true;
}

function patchLiveTurnTimeline(content, nextContent) {
  const currentTimeline = directLiveTraceChild(content, (node) => node.classList.contains('live-turn-timeline'));
  const nextTimeline = directLiveTraceChild(nextContent, (node) => node.classList.contains('live-turn-timeline'));
  if (!currentTimeline || !nextTimeline) return false;

  const existing = new Map();
  Array.from(currentTimeline.children).forEach((node, index) => {
    existing.set(getLiveTraceNodeKey(node, index), node);
  });
  const ordered = [];
  Array.from(nextTimeline.children).forEach((nextNode, index) => {
    const key = getLiveTraceNodeKey(nextNode, index);
    const currentNode = existing.get(key);
    if (currentNode && currentNode.tagName === nextNode.tagName && currentNode.className === nextNode.className) {
      patchLiveTraceTimelineNode(currentNode, nextNode);
      ordered.push(currentNode);
    } else {
      ordered.push(nextNode.cloneNode(true));
    }
  });
  reconcileLiveTraceChildren(currentTimeline, ordered);
  return true;
}

function patchStreamingAnswerText(content, nextContent) {
  const currentText = content.querySelector('#streaming-text-content');
  const nextText = nextContent.querySelector('#streaming-text-content');
  // Switching between a trace-only turn and a final response changes the
  // bubble's structure, so let the caller take the safe one-time fallback.
  if (!!currentText !== !!nextText) return false;
  if (currentText && nextText) {
    patchStreamingBlocks(currentText, nextText);
    // The answer is settled; a structural pass over the bubble must not redo it.
    nextText.replaceChildren(...Array.from(currentText.childNodes, (node) => node.cloneNode(true)));
    // Error pills and save rows stay with the mounted answer; copies would show twice.
    nextText.querySelectorAll('[data-visual-adornment]').forEach((node) => node.remove());
  }
  return true;
}

// Tool events can arrive several times per second. Once a live tool timeline
// exists, update only its changed groups and append new entries. A full stream
// body render remains the safe fallback for first paint and structural changes.
export function patchStreamingChatBubble(sessionId) {
  const sid = String(sessionId || '').trim();
  if (!sid || !isSessionThinking(sid)) return false;
  // Active chat patches #chat-messages; an open side/split pane patches its own
  // #side-chat-messages container. Any other session keeps the full fallback.
  const isActive = sid === String(window.activeChatSessionId || '');
  const side = isActive ? null : getSideChatSession();
  if (!isActive && (!side || String(side.id) !== sid)) return false;
  const chatRoot = document.getElementById('chat-messages');
  const container = isActive ? chatRoot : chatRoot?.querySelector('#side-chat-messages');
  if (!container) return false;
  const historyCount = String(((isActive ? window.chatHistory : side.history) || []).length);
  if (container.dataset.streamSession !== sid
    || container.dataset.streamHistoryCount !== historyCount) {
    return false; // The frame scheduler owns the coalesced structural fallback.
  }
  const list = container.querySelector('.side-chat-main-messages') || container;
  let bubble = Array.from(list.querySelectorAll('[data-live-stream-body]'))
    .find((node) => node.dataset.liveStreamBody === sid)?.closest('.msg');
  if (!bubble) {
    // A pending question may deliberately suppress the placeholder. Insert only
    // the live row when text/tools subsequently arrive, never rebuild history.
    const html = renderSessionThinkingHtml(sid);
    if (!html) return true;
    list.querySelector('#chat-welcome')?.remove();
    syncChatWelcomeState();
    if (isActive) document.getElementById('chat-view')?.classList.remove('chat-empty');
    list.insertAdjacentHTML('beforeend', html);
    bubble = Array.from(list.querySelectorAll('[data-live-stream-body]'))
      .find((node) => node.dataset.liveStreamBody === sid)?.closest('.msg');
  }
  const content = bubble?.querySelector('[data-live-stream-content]');
  if (!content) return false;
  const reader = readerScroll(list);
  const shouldFollow = document.documentElement.dataset.chatFollow !== 'manual' && reader.follows();
  // Parse off-document without starting image loads for discarded stream frames.
  const stagingDocument = document.createElement('template').content?.ownerDocument || document;
  const nextContent = stagingDocument.createElement('div');
  nextContent.innerHTML = renderSessionThinkingBodyHtml(sid);
  // Keep placeholder styling in sync when the first answer/tool arrives.
  const st = getSessionStreamState(sid) || {};
  bubble.classList.toggle('thinking-only', !String(st.streamingAIText || '').trim()
    && !(st.liveTraceEntries || []).length
    && !nextContent.querySelector('[data-approval-id]') && !getRuntimePlanItems(st.runtimeProgressState).length);

  const patchedAnswer = patchStreamingAnswerText(content, nextContent);
  const hasTimeline = !!directLiveTraceChild(content, (node) => node.classList.contains('live-turn-timeline'))
    || !!directLiveTraceChild(nextContent, (node) => node.classList.contains('live-turn-timeline'));
  const patchedTimeline = !hasTimeline || patchLiveTurnTimeline(content, nextContent);
  if ((!patchedAnswer || !patchedTimeline
    || content.querySelector('.chat-question-card, [data-approval-id]')
    || nextContent.querySelector('.chat-question-card, [data-approval-id]')
    || !hasTimeline) && content.innerHTML !== nextContent.innerHTML) {
    const disclosures = captureLiveTraceDisclosureState(content);
    preserveVisualIframes(content, nextContent);
    restoreLiveTraceDisclosureState(content, disclosures);
  }

  // Only follow the stream when the reader was already at the bottom. Opening
  // a tool summary or reading its metadata must never pull the chat away.
  if (shouldFollow && !reader.active()) list.scrollTop = list.scrollHeight;
  reader.settle();
  // Scrolled-up readers retain their scrollTop without another layout write.
  return true;
}

const streamingChatFlushHooks = new Map();
// Visible = the active chat plus an open side/split pane. A failed patch redraws
// only that pane (coalesced in the same frame); the active chat keeps its full fallback.
function redrawSideChatStreamPane(sid) {
  const list = document.getElementById('chat-messages')?.querySelector('#side-chat-messages');
  const side = getSideChatSession();
  if (!list || !side || String(side.id) !== sid) return false;
  const template = document.createElement('div');
  template.innerHTML = renderSideChatPaneHtml();
  const next = template.querySelector('#side-chat-messages');
  if (!next) return false;
  setInnerHTMLPreservingVisuals(list, next.innerHTML);
  list.dataset.streamSession = sid;
  list.dataset.streamHistoryCount = String((side.history || []).length);
  return true;
}
export function renderStreamingChatUpdate(sessionId, onFlushed = null) {
  const sid = String(sessionId || '').trim();
  if (!sid || document.hidden || !isSessionVisibleInChatSurface(sid)) return;
  // Reuse the cost/input-aware scheduler instead of a token-driven rAF loop.
  // Hooks still run after the DOM write (first-visible metric, motion hook).
  if (typeof onFlushed === 'function') {
    streamingChatFlushHooks.set(sid, [...(streamingChatFlushHooks.get(sid) || []), onFlushed]);
  }
  desktopStreamRenderScheduler.schedule(`desktop-bubble:${sid}`, () => {
    const hooks = streamingChatFlushHooks.get(sid) || [];
    streamingChatFlushHooks.delete(sid);
    if (document.hidden || !isSessionVisibleInChatSurface(sid)) return;
    if (!patchStreamingChatBubble(sid)) {
      const paneOnly = sid !== String(window.activeChatSessionId || '') && redrawSideChatStreamPane(sid);
      if (!paneOnly) renderChatMessages();
    }
    for (const hook of hooks) { try { hook(); } catch {} }
  }, { minimumDelay: sid === String(window.activeChatSessionId || '') && window.chatMessagesUserScrolledUp ? 250 : 0 });
}

document.addEventListener('visibilitychange', () => {
  if (!document.hidden && window.activeChatSessionId && isSessionThinking(window.activeChatSessionId)) {
    renderStreamingChatUpdate(window.activeChatSessionId);
  }
});
