// Sources sheet.
import { escapeHtml } from '../mobile-shell.js';
import { SOURCE_PANEL_SURFACE, sourcePanelResourceBelongsToContext } from '../../source-panel-context.js';
import { backgroundAgentAgeLabel, backgroundAgentPreview, backgroundAgentWorkForSession } from '../../background-agent-work.js';
import { loadMobileChatResources, loadMobileBrowserHistory } from '../mobile-api.js';
import { __pmChat } from './state.js';

export const mobileSourceState = {
  sessionId: '',
  history: false,
  resources: [],
  loading: false,
  requestToken: 0,
};

function _mobileSourceLocator(resource) {
  const locator = resource?.locator || {};
  return String(locator.url || locator.path || locator.artifactId || locator.taskId || '').trim();
}

export function _renderMobileSourceList(root = document) {
  const list = root?.querySelector?.('#pm-mobile-sources-list');
  const count = root?.querySelector?.('#pm-mobile-sources-count');
  const mode = root?.querySelector?.('#pm-mobile-sources-mode');
  if (!list) return;
  const resources = Array.isArray(mobileSourceState.resources) ? mobileSourceState.resources : [];
  const isSubagentChat = String(mobileSourceState.sessionId || '').startsWith('subagent_chat_');
  const linkedWork = !mobileSourceState.history && !isSubagentChat
    ? backgroundAgentWorkForSession(mobileSourceState.sessionId || __pmChat.activeSessionId)
    : [];
  if (count) count.textContent = resources.length ? String(resources.length) : '';
  if (mode) mode.textContent = mobileSourceState.history
    ? 'Browser history'
    : (isSubagentChat ? 'Subagent chat sources' : 'Attached to this chat');
  if (!resources.length && !linkedWork.length) {
    list.innerHTML = `<div style="padding:20px 8px;text-align:center;color:var(--pm-muted,#89909d);font-size:12px">${mobileSourceState.history ? 'No Browser history yet.' : (isSubagentChat ? 'No sources from this subagent yet.' : 'No Sources attached yet.')}</div>`;
    return;
  }
  const workMarkup = linkedWork.length
    ? `<div class="pm-mobile-sources-section-label">Linked work</div>${linkedWork.slice(0, 8).map((record) => {
      const id = String(record?.id || '');
      const color = String(record?.agentColor || '#1677d2');
      const preview = backgroundAgentPreview(record?.result || record?.error || record?.task || 'Background work', 150);
      return `<button type="button" class="pm-mobile-source-row pm-mobile-source-row--work" data-mobile-background-work="${escapeHtml(id)}" aria-label="Open ${escapeHtml(record?.agentName || 'Background agent')} background work">
        <span class="pm-mobile-source-copy"><strong><span class="pm-mobile-source-agent-name" style="color:${escapeHtml(color)}">${escapeHtml(record?.agentName || 'Background agent')}</span><time class="pm-mobile-source-age">${escapeHtml(backgroundAgentAgeLabel(record?.completedAt || record?.updatedAt))}</time></strong><small>${escapeHtml(preview)}</small></span>
        <span class="pm-mobile-source-chevron" aria-hidden="true">›</span>
      </button>`;
    }).join('')}`
    : '';
  const resourceMarkup = resources.map((resource) => {
    const id = String(resource?.id || '');
    const locator = _mobileSourceLocator(resource);
    const action = mobileSourceState.history
      ? `<button type="button" data-mobile-source-attach="${escapeHtml(id)}" class="pm-mobile-source-action">Attach</button>`
      : `<button type="button" data-mobile-source-detach="${escapeHtml(id)}" class="pm-mobile-source-action pm-mobile-source-muted">Detach</button>`;
    return `<div class="pm-mobile-source-row"><div class="pm-mobile-source-copy"><strong>${escapeHtml(resource?.title || resource?.kind || 'Source')}</strong><small>${escapeHtml([resource?.kind, resource?.hasContent ? 'saved' : 'metadata', locator].filter(Boolean).join(' · '))}</small></div>${action}</div>`;
  }).join('');
  list.innerHTML = `${workMarkup}${resourceMarkup}`;
}

export async function _loadMobileSources(root = document, options = {}) {
  const sid = String(options.sessionId || __pmChat.activeSessionId || '').trim();
  if (!sid) return;
  const history = options.history === true;
  const requestToken = ++mobileSourceState.requestToken;
  if (mobileSourceState.sessionId !== sid || mobileSourceState.history !== history) {
    mobileSourceState.resources = [];
  }
  mobileSourceState.sessionId = sid;
  mobileSourceState.history = history;
  mobileSourceState.loading = true;
  const list = root?.querySelector?.('#pm-mobile-sources-list');
  if (list && !mobileSourceState.resources.length) list.innerHTML = '<div style="padding:20px 8px;text-align:center;color:var(--pm-muted,#89909d);font-size:12px">Loading Sources…</div>';
  try {
    const data = history
      ? await loadMobileBrowserHistory(options.query || '', sid)
      : await loadMobileChatResources(sid, options.query || '');
    if (requestToken !== mobileSourceState.requestToken
      || mobileSourceState.sessionId !== sid
      || mobileSourceState.history !== history) return;
    mobileSourceState.resources = (Array.isArray(data?.resources) ? data.resources : [])
      .filter((resource) => sourcePanelResourceBelongsToContext(resource, {
        surface: SOURCE_PANEL_SURFACE.MAIN_CHAT,
        sessionId: sid,
      }));
    _renderMobileSourceList(root);
  } catch (error) {
    if (requestToken !== mobileSourceState.requestToken
      || mobileSourceState.sessionId !== sid
      || mobileSourceState.history !== history) return;
    mobileSourceState.resources = [];
    if (list) list.innerHTML = `<div style="padding:20px 8px;text-align:center;color:var(--pm-muted,#89909d);font-size:12px">Sources unavailable: ${escapeHtml(error?.message || 'request failed')}</div>`;
  } finally {
    if (requestToken === mobileSourceState.requestToken) mobileSourceState.loading = false;
  }
}

export function _refreshMobileSourcesForSession(sessionId) {
  const sid = String(sessionId || '').trim();
  const panel = document.querySelector('dialog.pm-chat-sources[open]');
  if (panel?.dataset.sessionId === sid) panel.dispatchEvent(new Event('sources-changed'));
  if (!sid || mobileSourceState.history || mobileSourceState.sessionId !== sid) return;
  const popover = document.getElementById('pm-mobile-sources-popover');
  if (!popover || popover.hidden) return;
  _loadMobileSources(popover.closest('.pm-page') || document, { sessionId: sid, history: false }).catch(() => {});
}

export function _closeMobileSources(root = document) {
  const popover = root?.querySelector?.('#pm-mobile-sources-popover');
  if (popover) popover.hidden = true;
}

export function _openMobileSources(root = document, options = {}) {
  document.getElementById('pm-chat-settings-popover')?.remove();
  document.getElementById('pm-chat-settings-popover-overlay')?.remove();
  const popover = root?.querySelector?.('#pm-mobile-sources-popover');
  if (!popover) return;
  popover.hidden = false;
  _loadMobileSources(root, {
    sessionId: options.sessionId || __pmChat.activeSessionId,
    history: options.history === true,
  });
}
