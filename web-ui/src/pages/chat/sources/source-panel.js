// Source panel: resources, git, processes, browser rows and coding diff.
import { createSourcePanelData } from '../../../components/source-panel-data.js';
import { createSourceGitWorkspace } from '../../../components/source-git-workspace.js';
import { createDesktopSourcesRenderers, resizeSources } from '../../../components/desktop-sources-renderers.js';
import { api } from '../../../api.js';
import { escHtml, openInlineMediaLightbox, showToast, workspaceMediaUrl } from '../../../utils.js';
import { wsEventBus } from '../../../ws.js';
import { loadCodingDiffRenderer, loadSourcePanelEnvironment } from '../../../features/chat/optional/chat-detail-runtime.js';
import {
  SOURCE_PANEL_SURFACE, normalizeSourcePanelContext, sourcePanelContextIsVisible, sourcePanelResourceBelongsToContext,
} from '../../../source-panel-context.js';
import {
  backgroundAgentAgeLabel, backgroundAgentLaneRecords, backgroundAgentPreview, backgroundAgentWorkForSession,
  resolveBackgroundAgentIdentity,
} from '../../../background-agent-work.js';
import { encodeInlineJsString } from '../shared.js';
import { getChatSessionById, isAssistantLikeMessage } from '../session/session-store.js';
import { openBackgroundAgentDetail } from '../background-agents/detail.js';
import { getCanvasProjectDisplayName } from '../canvas/project.js';
import { toggleCanvas, toggleRightPanel } from '../canvas/panel-layout.js';
import { canvasOpenTab, canvasTabs, rightPanelTabs } from '../canvas/editor.js';
import {
  getBrowserCanvasSessionTabs, getBrowserCanvasState, getBrowserCanvasVisibleSessionId, getBrowserSessionLabel,
  returnBrowserCanvasToPrimarySession,
} from '../browser/session.js';
import { canvasPresentFile, refreshOpenCanvasFiles } from '../canvas/workspace-files.js';
import { normalizeFileChangesPayload } from '../messages/file-changes.js';
import { ensureBackgroundSpawnDockMap } from '../background-agents/lanes.js';
import { normalizeCanvasPath } from '../canvas/paths.js';

export const chatResourcesState = {
  open: true,
  expanded: false,
  loading: false,
  sessionId: '',
  resources: [],
  query: '',
  requestToken: 0,
};
const initialSourcePanelContext = normalizeSourcePanelContext(
  window.__prometheusSourcePanelContext
  || (window.currentMode === 'chat' && window.activeChatSessionId
    ? { surface: SOURCE_PANEL_SURFACE.MAIN_CHAT, sessionId: window.activeChatSessionId }
    : {}),
);
export const sourcePanelState = {
  surface: initialSourcePanelContext.surface,
  contextSessionId: initialSourcePanelContext.sessionId,
  contextAgentId: initialSourcePanelContext.agentId,
  contextKey: initialSourcePanelContext.key,
  activeSessionId: '',
  tab: 'overview',
  scope: 'thread',
  query: '',
  filterOpen: false,
  miniFilter: 'all',
  project: null,
  projectSessionId: '',
  projectLoaded: false,
  git: null,
  codingContext: null,
  gitSessionId: '',
  gitRoot: '',
  sessionWorkspaceRoot: '',
  gitScopeKey: '',
  gitLoaded: false,
  gitLoading: false,
  gitError: '',
  gitRemoteData: null,
  gitRemoteKey: '',
  gitRemoteLoading: false,
  gitRemoteRequestToken: 0,
  workRefreshTimer: null,
  processRuns: [],
  processSessionId: '',
  processLoaded: false,
  processRequestToken: 0,
  processRefreshTimer: null,
  miniProcessExpanded: false,
  miniEnvExpanded: false,
  miniSourcesExpanded: false,
  fullProcessExpanded: false,
  initialized: false,
  seenResourceKeys: new Set(),
  seenEditKeys: new Set(),
  miniHideTimer: null,
  projectRequestToken: 0,
  gitRequestToken: 0,
  diffRequestToken: 0,
};
const CHAT_RESOURCES_PREVIEW_LIMIT = 6;
let chatResourcesReloadTimer = null;

function sourcePanelContext() {
  return normalizeSourcePanelContext({
    surface: sourcePanelState.surface,
    sessionId: sourcePanelState.contextSessionId,
    agentId: sourcePanelState.contextAgentId,
  });
}

export function sourcePanelActiveSessionId() {
  const context = sourcePanelContext();
  if (context.surface === SOURCE_PANEL_SURFACE.SUBAGENT_CHAT) return context.sessionId;
  if (window.currentMode === 'chat' && window.__PROM_SOURCE_PANEL_SELECTED_SESSION_ID) return window.__PROM_SOURCE_PANEL_SELECTED_SESSION_ID;

  return String(window.activeChatSessionId || context.sessionId || sourcePanelState.activeSessionId || '').trim();
}

function sourcePanelContextIsActive() {
  const context = sourcePanelContext();
  return sourcePanelContextIsVisible(context, {
    mode: String(window.currentMode || '').trim(),
    activeSessionId: sourcePanelState.activeSessionId || context.sessionId,
  });
}

function resetSourcePanelContextState() {
  if (sourcePanelState.workRefreshTimer) clearTimeout(sourcePanelState.workRefreshTimer);
  if (sourcePanelState.processRefreshTimer) clearTimeout(sourcePanelState.processRefreshTimer);
  sourcePanelState.workRefreshTimer = null;
  sourcePanelState.processRefreshTimer = null;
  sourceDockReturn = null;
  sourcePanelState.timelineFilter = 'All';
  sourcePanelState.tab = 'overview';
  sourcePanelState.scope = 'thread';
  sourcePanelState.query = '';
  sourcePanelState.filterOpen = false;
  sourcePanelState.miniFilter = 'all';
  sourcePanelState.initialized = false;
  sourcePanelState.seenResourceKeys = new Set();
  sourcePanelState.seenEditKeys = new Set();
  sourcePanelState.project = null;
  sourcePanelState.projectSessionId = '';
  sourcePanelState.projectLoaded = false;
  sourcePanelState.git = null;
  sourcePanelState.codingContext = null;
  sourcePanelState.gitSessionId = '';
  sourcePanelState.gitRoot = '';
  sourcePanelState.sessionWorkspaceRoot = '';
  sourcePanelState.gitScopeKey = '';
  sourcePanelState.gitLoaded = false;
  sourcePanelState.gitRemoteData = null;
  sourcePanelState.gitRemoteKey = '';
  sourcePanelState.gitRemoteLoading = false;
  sourcePanelState.processRuns = [];
  sourcePanelState.processSessionId = '';
  sourcePanelState.processLoaded = false;
  sourcePanelState.processRequestToken += 1;
  sourcePanelState.projectRequestToken += 1;
  sourcePanelState.gitRequestToken += 1;
  sourcePanelState.diffRequestToken += 1;
  sourcePanelState.miniProcessExpanded = false; sourcePanelState.miniEnvExpanded = false; sourcePanelState.miniSourcesExpanded = false; sourcePanelState.fullProcessExpanded = false;
}

function setSourcePanelChatContext(input = {}, options = {}) {
  const next = normalizeSourcePanelContext(input);
  const changed = sourcePanelState.contextKey !== next.key;
  if (changed && [sourcePanelState.surface, next.surface].includes(SOURCE_PANEL_SURFACE.SUBAGENT_CHAT)) {
    queueMicrotask(() => { try { returnBrowserCanvasToPrimarySession({ force: true }); } catch {} });
  }
  window.__prometheusSourcePanelContext = next;
  sourcePanelState.surface = next.surface;
  sourcePanelState.contextSessionId = next.sessionId;
  sourcePanelState.contextAgentId = next.agentId;
  sourcePanelState.contextKey = next.key;
  sourcePanelState.activeSessionId = next.sessionId;
  if (!changed) {
    if (next.surface !== SOURCE_PANEL_SURFACE.NONE
      && options.load !== false
      && chatResourcesState.sessionId !== next.sessionId) {
      loadChatResources({ sessionId: next.sessionId, background: true }).catch(() => {});
    }
    if (!sourcePanelContextIsActive()) hideSourcesMinimizedPanel({ resetFilter: false });
    return next;
  }

  hideSourcesMinimizedPanel({ resetFilter: false });
  resetSourcePanelContextState();
  chatResourcesState.requestToken += 1;
  chatResourcesState.sessionId = '';
  chatResourcesState.resources = [];
  chatResourcesState.query = '';
  chatResourcesState.expanded = false;
  chatResourcesState.loading = false;
  renderChatResourcesList();
  renderSourcePanel();
  if (next.surface !== SOURCE_PANEL_SURFACE.NONE && options.load !== false) {
    loadChatResources({ sessionId: next.sessionId }).catch(() => {});
  }
  return next;
}

function ensureMainChatSourcePanelContext(sessionId) {
  const sid = String(sessionId || '').trim();
  if (!sid || window.currentMode !== 'chat') return;
  const context = sourcePanelContext();
  if (context.surface !== SOURCE_PANEL_SURFACE.MAIN_CHAT || context.sessionId !== sid) {
    setSourcePanelChatContext({ surface: SOURCE_PANEL_SURFACE.MAIN_CHAT, sessionId: sid }, { load: false });
  }
}

export const { withAutomatedReplySources, chatResourceLocatorLabel, chatResourceTitle, chatResourceUrl, chatResourceFilePath, sourcePanelTimestamp, sourcePanelByteLabel, sourcePanelResourceSize, sourcePanelResourceIsLink, sourcePanelResourceBucket, sourcePanelResourceItem, sourcePanelEditItems, sourcePanelMatchesItem, sourcePanelWorkspaceFiles, sourcePanelResourceMeta, sourcePanelFileTag, sourcePanelSnapshot, sourcePanelRemoteRoot, sourcePanelRootKey, sourcePanelCountLabel, sourcePanelWorkItems, sourcePanelProcessItems } = createSourcePanelData({ getChatSessionById, isAssistantLikeMessage, normalizeFileChangesPayload, sourcePanelState, sourceRecordsForThread: (...args) => sourceRecordsForThread(...args) });

function chatResourceMatchesQuery(resource, query) {
  const needle = String(query || '').trim().toLowerCase();
  if (!needle) return true;
  const haystack = [
    chatResourceTitle(resource),
    chatResourceLocatorLabel(resource),
    resource?.kind,
    resource?.origin,
    resource?.metadata?.publisher,
    resource?.metadata?.snippet,
  ].filter(Boolean).join(' ').toLowerCase();
  return haystack.includes(needle);
}

function renderChatResourceRow(resource) {
  const id = String(resource?.id || '').trim();
  const title = chatResourceTitle(resource);
  const url = chatResourceUrl(resource);
  const filePath = chatResourceFilePath(resource);
  const unavailable = ['missing', 'unavailable', 'stale', 'deleted'].includes(String(resource?.status || '').toLowerCase());
  const encodedId = encodeInlineJsString(id);
  let label = `<span class="chat-source-title">${escHtml(title)}</span>`;
  if (url) {
    label = `<a class="chat-source-title chat-source-link" href="${escHtml(url)}" target="_blank" rel="noopener noreferrer" title="Open source">${escHtml(title)}</a>`;
  } else if (filePath) {
    label = `<button class="chat-source-title chat-source-file" type="button" onclick="openChatResourceFile(${encodedId})" title="Open in Canvas">${escHtml(title)}</button>`;
  }
  const icon = url ? '↗' : filePath ? '▤' : '•';
  return `<div class="chat-source-row${unavailable ? ' is-unavailable' : ''}" data-chat-resource-row="${escHtml(id)}">
    <span class="chat-source-icon" aria-hidden="true">${icon}</span>
    <div class="chat-source-label">${label}</div>
  </div>`;
}

function renderChatResourcesList(resources = chatResourcesState.resources) {
  const host = document.getElementById('chat-resources-list');
  if (!host) return;
  const rows = (Array.isArray(resources) ? resources : []).filter((resource) => chatResourceMatchesQuery(resource, chatResourcesState.query));
  const closeButton = document.getElementById('chat-resources-expanded-close');
  if (closeButton) closeButton.style.display = chatResourcesState.expanded ? 'inline-flex' : 'none';
  if (!rows.length) {
    host.innerHTML = chatResourcesState.expanded
      ? `<div class="chat-resources-expanded-toolbar"><input id="chat-resources-search" type="search" value="${escHtml(chatResourcesState.query)}" placeholder="Search sources" oninput="filterChatResources(this.value)" autocomplete="off"></div><div class="chat-resources-empty">${chatResourcesState.query ? 'No matching sources.' : 'No sources yet.'}</div>`
      : '<div class="chat-resources-empty">No sources yet.</div>';
    return;
  }
  if (chatResourcesState.expanded) {
    host.innerHTML = `<div class="chat-resources-expanded-toolbar"><input id="chat-resources-search" type="search" value="${escHtml(chatResourcesState.query)}" placeholder="Search sources" oninput="filterChatResources(this.value)" autocomplete="off"></div><div class="chat-resources-expanded-list">${rows.map(renderChatResourceRow).join('')}</div>`;
    return;
  }
  const preview = rows.slice(0, CHAT_RESOURCES_PREVIEW_LIMIT);
  host.innerHTML = `<div class="chat-resources-preview">${preview.map(renderChatResourceRow).join('')}</div>${rows.length > CHAT_RESOURCES_PREVIEW_LIMIT ? '<button class="chat-sources-view-more" type="button" onclick="setChatResourcesExpanded(true)">View more</button>' : ''}`;
}

export async function loadChatResources(options = {}) {
  const requestedSessionId = String(options.sessionId || '').trim();
  const sessionId = (window.currentMode === 'chat' && window.__PROM_SOURCE_PANEL_SELECTED_SESSION_ID) || requestedSessionId
    || sourcePanelActiveSessionId()
    || String(window.activeChatSessionId || window.agentSessionId || '').trim();
  if (!sessionId) return;
  if (window.currentMode === 'chat') ensureMainChatSourcePanelContext(sessionId);
  if (window.currentMode && !sourcePanelContextIsActive()) return;
  if (chatResourcesState.sessionId && chatResourcesState.sessionId !== sessionId) {
    chatResourcesState.query = '';
    chatResourcesState.resources = [];
    sourcePanelState.activeSessionId = '';
  }
  const requestToken = ++chatResourcesState.requestToken;
  chatResourcesState.loading = true;
  chatResourcesState.sessionId = sessionId;
  const host = document.getElementById('chat-resources-list');
  if (host && !chatResourcesState.resources.length && options.background !== true) host.innerHTML = '<div class="chat-resources-empty">Loading sources…</div>';
  try {
    const endpoint = `/api/sessions/${encodeURIComponent(sessionId)}/resources?limit=100`;
    const data = await api(endpoint, { timeoutMs: 8000, dedupe: false });
    if (requestToken !== chatResourcesState.requestToken || sessionId !== chatResourcesState.sessionId) return;
    chatResourcesState.resources = withAutomatedReplySources(sessionId, Array.isArray(data?.resources) ? data.resources : []);
    renderChatResourcesList();
    ensureSourcePanelContext(sessionId);
    syncSourcePanelData({ sessionId, announce: true });
  } catch (error) {
    if (requestToken !== chatResourcesState.requestToken || sessionId !== chatResourcesState.sessionId) return;
    if (!chatResourcesState.resources.length && host) host.innerHTML = `<div class="chat-resources-empty">Sources unavailable.</div>`;
    ensureSourcePanelContext(sessionId);
    syncSourcePanelData({ sessionId, announce: false });
  } finally {
    if (requestToken === chatResourcesState.requestToken) chatResourcesState.loading = false;
  }
}

export function shouldRefreshChatResourcesForAction(action) {
  const normalized = String(action || '').trim().toLowerCase();
  return normalized === 'show_sources'
    || normalized === 'show_product_carousel'
    || normalized === 'show_run_result'
    || normalized === 'web_search'
    || normalized === 'web_search_single'
    || normalized === 'web_search_multi'
    || normalized === 'web_search_snippets'
    || normalized === 'web_fetch'
    || normalized === 'web_fetch_batch'
    || normalized === 'download_url';
}

export function scheduleChatResourcesReload(sessionId = '', delayMs = 180) {
  const sid = String(sessionId || window.activeChatSessionId || '').trim();
  if (!sid) return;
  if (chatResourcesReloadTimer) clearTimeout(chatResourcesReloadTimer);
  chatResourcesReloadTimer = setTimeout(() => {
    chatResourcesReloadTimer = null;
    if (String(window.activeChatSessionId || '') !== sid) return;
    loadChatResources({ sessionId: sid, background: true }).catch(() => {});
  }, Math.max(0, Number(delayMs) || 0));
}

function filterChatResources(query = '') {
  chatResourcesState.query = String(query || '').trim();
  renderChatResourcesList();
}

function setChatResourcesExpanded(expanded = false) {
  chatResourcesState.expanded = expanded === true;
  if (!chatResourcesState.expanded) chatResourcesState.query = '';
  renderChatResourcesList();
  const section = document.getElementById('chat-resources-section');
  if (chatResourcesState.expanded && section) {
    setTimeout(() => {
      section.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      document.getElementById('chat-resources-search')?.focus();
    }, 0);
  }
}

function toggleSources(nextOpen = null) {
  const panel = document.getElementById('right-panel');
  const panelOpen = panel?.classList.contains('open') === true;
  if (nextOpen === false) {
    if (panelOpen) toggleRightPanel();
    hideSourcesMinimizedPanel();
    return;
  }
  if (nextOpen === true || !panelOpen) {
    // An empty Sources notification still has a compact surface. Do not turn
    // the absence of source rows into an implicit full-drawer open; the
    // explicit Open Sources controls below remain the deliberate full-panel
    // path.
    if (panel && !panelOpen && sourcePanelMiniItems('all').length === 0) {
      showSourcesMinimizedPanel();
      return;
    }
    openFullSourcePanel();
    return;
  }
  toggleRightPanel();
}

function openChatResourceFile(resourceId) {
  const resource = chatResourcesState.resources.find((item) => String(item?.id || '') === String(resourceId || ''));
  const filePath = chatResourceFilePath(resource);
  const title = chatResourceTitle(resource);
  // The Canvas text editor cannot decode recordings. Use the same stream as inline chat media.
  if (/\.(mp4|webm|mov|m4v|mp3|wav|m4a|ogg|aac|flac)$/i.test(filePath)) {
    const kind = /\.(mp4|webm|mov|m4v)$/i.test(filePath) ? 'video' : 'audio';
    openInlineMediaLightbox({ src: workspaceMediaUrl(filePath), name: title, kind });
    return;
  }
  if (filePath && typeof canvasPresentFile === 'function') {
    Promise.resolve(canvasPresentFile(filePath, title)).catch((error) => showToast(`Could not open ${title} in Canvas`, error?.message || String(error), 'error'));
    return;
  }
  const url = chatResourceUrl(resource);
  if (url) window.open(url, '_blank', 'noopener,noreferrer');
}

function sourcePanelAge(value) {
  const timestamp = sourcePanelTimestamp(value);
  if (!timestamp) return '';
  const delta = Math.max(0, Date.now() - timestamp);
  const minutes = Math.floor(delta / 60000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;
  return new Date(timestamp).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function sourcePanelGitItems() {
  const repository = sourcePanelSnapshot();
  if (!repository || repository.vcs?.kind === 'none') return [];
  const items = [];
  if (repository.connected || repository.repoFullName || repository.name) {
    items.push({
      key: 'git:repository',
      type: 'git-repo',
      title: repository.repoFullName || repository.name || 'Local repository',
      provider: repository.provider || 'Git',
      updatedAt: sourcePanelTimestamp(repository.updatedAt),
      repository,
    });
  }
  (Array.isArray(repository.commits) ? repository.commits : []).forEach((commit) => {
    items.push({
      key: `git:commit:${String(commit.hash || commit.shortHash || commit.message || '')}`,
      type: 'git-commit',
      title: `Commit ${commit.shortHash || String(commit.hash || '').slice(0, 7)}`.trim(),
      message: String(commit.message || '').trim(),
      author: String(commit.author || '').trim(),
      at: commit.at,
      updatedAt: sourcePanelTimestamp(commit.at),
      repository,
      commit,
    });
  });
  return items;
}

let sourcePanelEnvironmentFeature = null;
let sourcePanelEnvironmentRequest = null;

export function sourcePanelEnvironmentIsVisible() {
  return document.getElementById('right-panel')?.classList.contains('open') === true
    || document.body?.classList.contains('sources-minimized-open') === true;
}

function ensureSourcePanelEnvironmentFeature() {
  if (sourcePanelEnvironmentFeature) return Promise.resolve(sourcePanelEnvironmentFeature);
  if (!sourcePanelEnvironmentRequest) {
    sourcePanelEnvironmentRequest = loadSourcePanelEnvironment()
      .then((module) => {
        sourcePanelEnvironmentFeature = module;
        if (sourcePanelEnvironmentIsVisible()) renderSourcePanel();
        return module;
      })
      .catch((error) => {
        sourcePanelEnvironmentRequest = null;
        throw error;
      });
  }
  return sourcePanelEnvironmentRequest;
}

function sourcePanelEnvironmentItems(data = {}) {
  if (!sourcePanelEnvironmentFeature) {
    if (sourcePanelEnvironmentIsVisible()) void ensureSourcePanelEnvironmentFeature().catch(() => {});
    return [];
  }
  const state = sourcePanelEnvironmentFeature.buildSourcePanelEnvironmentState({
    context: sourcePanelState.codingContext,
    loaded: sourcePanelState.gitLoaded,
    loading: sourcePanelState.gitLoading,
    error: sourcePanelState.gitError,
    remoteData: sourcePanelState.gitRemoteData,
    remoteLoading: sourcePanelState.gitRemoteLoading,
    fallbackFiles: data.workspaceFiles,
  });
  if (!state.visible) return [];
  const changes = state.changedCount
    ? `${state.insertions ? `+${sourcePanelCountLabel(state.insertions)}` : '0'} ${state.deletions ? `-${sourcePanelCountLabel(state.deletions)}` : '0'}`
    : state.changesValue;
  const gitAction = state.repositoryReady ? "openFullSourcePanel(); setSourcePanelTab('git')" : '';
  const codingAction = state.root ? `openCodingWorkspace(${encodeInlineJsString(state.root)})` : '';
  return [
    { glyph: '⊞', label: 'Changes', value: changes, valueClass: state.changedCount ? 'is-negative' : state.contextStatus === 'ready' ? 'is-positive' : 'is-muted' },
    { glyph: '▱', label: 'Local', value: state.localValue, valueClass: state.repositoryStatus === 'dirty' ? 'is-negative' : state.repositoryStatus === 'clean' ? 'is-positive' : 'is-muted', chevron: Boolean(gitAction), action: gitAction },
    { glyph: '⑂', label: state.branchLabel, value: state.branchValue, valueClass: state.contextStatus === 'ready' && state.repositoryReady ? '' : 'is-muted', chevron: Boolean(gitAction), action: gitAction },
    { glyph: '⇧', label: 'Commit or push', value: state.repositoryReady ? '' : state.interactionValue, valueClass: state.repositoryReady ? '' : 'is-muted', action: codingAction },
    { glyph: '◉', label: 'Pull request status', value: state.remoteValue, valueClass: ['unavailable', 'error', 'empty'].includes(state.remoteStatus) ? 'is-muted' : '' },
    { glyph: '↗', label: 'Compare branch', value: state.repositoryReady ? '' : state.interactionValue, valueClass: state.repositoryReady ? '' : 'is-muted', action: gitAction },
  ];
}

function sourcePanelEnvironmentRowMarkup(item, { mini = false } = {}) {
  const action = String(item?.action || '').trim();
  const tag = action ? 'button' : 'div';
  const attrs = action ? ` type="button" onclick="${action}"` : '';
  return `<${tag} class="source-panel-environment-row${mini ? ' source-panel-environment-row--mini' : ''}${action ? ' is-link' : ''}"${attrs}>
    <span class="source-panel-environment-glyph" aria-hidden="true">${escHtml(item?.glyph || '·')}</span>
    <span class="source-panel-environment-label">${escHtml(item?.label || '')}</span>
    ${item?.value ? `<span class="source-panel-environment-value ${escHtml(item?.valueClass || '')}">${escHtml(item.value)}</span>` : ''}
    ${item?.chevron ? '<span class="source-panel-environment-chevron" aria-hidden="true">⌄</span>' : ''}
  </${tag}>`;
}

function sourcePanelMiniSlice(items, collapsedLimit, expandedLimit, expanded) {
  const list = Array.isArray(items) ? items : [];
  const limit = expanded ? expandedLimit : collapsedLimit;
  const visible = list.slice(0, limit);
  return { visible, remaining: Math.max(0, list.length - visible.length), expandable: list.length > collapsedLimit };
}

function sourcePanelMiniToggleLabel(slice, expanded) {
  if (!slice?.expandable) return '';
  return expanded ? 'Show less' : `+${slice.remaining} more`;
}

function sourcePanelMiniDisplayTitle(title) {
  const text = String(title || '');
  return /^https?:\/\//i.test(text) ? text.replace(/^https?:\/\//i, '').replace(/\/$/, '') : text;
}

function renderSourcePanelEnvironment(data, { mini = false } = {}) {
  const allItems = sourcePanelEnvironmentItems(data);
  const envSlice = mini ? sourcePanelMiniSlice(allItems, 3, allItems.length, sourcePanelState.miniEnvExpanded) : { visible: allItems, expandable: false };
  const rows = envSlice.visible.map((item) => sourcePanelEnvironmentRowMarkup(item, { mini })).join('');
  const envToggle = mini && envSlice.expandable ? `<button class="source-panel-mini-more" type="button" onclick="toggleSourcePanelMiniEnv()">${sourcePanelState.miniEnvExpanded ? 'Less' : 'More'}</button>` : '';
  if (!rows) return '';
  return `<section class="source-panel-section source-panel-environment-section${mini ? ' source-panel-section--mini' : ''}">
    <div class="source-panel-section-heading"><h3 class="source-panel-section-title">Environment</h3>${mini ? '<button class="source-panel-section-add" type="button" aria-label="Open environment" title="Open environment" onclick="openFullSourcePanel(); setSourcePanelTab(\'git\')">＋</button>' : ''}</div>
    <div class="source-panel-environment-card">${rows}${envToggle}</div>
  </section>`;
}

function sourcePanelProcessRowMarkup(item, { mini = false } = {}) {
  const run = item?.run || {};
  const state = String(item?.status || 'running').toLowerCase();
  const status = state === 'exited' ? (Number(run.exitCode) === 0 ? 'complete' : 'failed') : state.replace(/_/g, ' ');
  const cwd = String(item?.cwd || '').split(/[\\/]/).filter(Boolean).pop() || '';
  const meta = [status, cwd].filter(Boolean).join(' • ');
  return `<button type="button" class="source-panel-row source-panel-row--process${mini ? ' source-panel-row--mini' : ''}" onclick="openSourcePanelProcess(${encodeInlineJsString(run.runId || '')})" title="Open process details">
    ${sourcePanelIconMarkup('process', '›_')}
    ${mini
      ? `<span class="source-item-copy source-item-copy--inline"><span class="source-item-title">${escHtml(item.title)}</span><span class="source-item-meta">· ${escHtml(status)}</span></span>`
      : `<span class="source-item-copy"><span class="source-item-title">${escHtml(item.title)}</span><span class="source-item-meta"><span class="source-meta-path">${escHtml(meta || 'Background process')}</span></span></span>`}
  </button>`;
}

function renderSourcePanelProcesses(data, { mini = false } = {}) {
  const items = Array.isArray(data?.processes) ? data.processes : sourcePanelProcessItems();
  if (!items.length) return '';
  const procSlice = mini
    ? sourcePanelMiniSlice(items, 2, 8, sourcePanelState.miniProcessExpanded)
    : sourcePanelMiniSlice(items, 4, items.length, sourcePanelState.fullProcessExpanded);
  const toggleLabel = sourcePanelMiniToggleLabel(procSlice, mini ? sourcePanelState.miniProcessExpanded : sourcePanelState.fullProcessExpanded);
  const visible = procSlice.visible;
  return `<section class="source-panel-section source-panel-process-section${mini ? ' source-panel-section--mini' : ''}">
    <h3 class="source-panel-section-title">Background processes</h3>
    <div class="source-panel-list source-panel-process-list">${visible.map((item) => sourcePanelProcessRowMarkup(item, { mini })).join('')}</div>${toggleLabel ? `<button class="source-panel-link-button source-panel-process-more source-panel-mini-more" type="button" onclick="${mini ? 'toggleSourcePanelMiniProcesses()' : 'toggleSourcePanelFullProcesses()'}">${toggleLabel}</button>` : ''}
  </section>`;
}

function sourcePanelBrowserItems(sessionId = sourcePanelActiveSessionId()) {
  const browserState = typeof getBrowserCanvasState === 'function'
    ? getBrowserCanvasState()
    : (window.browserCanvasState || {});
  const currentSessionId = String(sessionId || '').trim();
  const visibleSessionId = typeof getBrowserCanvasVisibleSessionId === 'function'
    ? getBrowserCanvasVisibleSessionId()
    : String(browserState.followSessionId || browserState.sessionId || '');
  // The browser registry also contains detached/background agents from other
  // chats. The minimized Sources panel is chat-scoped, so it must never render
  // those records just because they are still alive in this renderer.
  const records = typeof getBrowserCanvasSessionTabs === 'function'
    ? getBrowserCanvasSessionTabs().filter((record) => (
      currentSessionId && String(record?.sessionId || '').trim() === currentSessionId
    ))
    : [];
  const visible = records.filter((record) => record?.active || record?.streamActive || record?.url || record?.title || record?.nativeTabs?.length);
  if (!visible.length) return [{ key: 'browser:new-tab', type: 'browser', title: 'New tab', meta: '', record: null, active: browserState.active === true }];
  return visible.map((record, index) => ({
    key: `browser:${String(record.sessionId || index)}`,
    type: 'browser',
    title: String(record.title || record.url || getBrowserSessionLabel(record, index) || 'Browser').trim(),
    meta: String(record.url || record.statusLabel || '').trim(),
    record,
    active: Boolean(
      record.active
      || record.streamActive
      || (record.sessionId && String(record.sessionId) === String(visibleSessionId || '')),
    ),
  }));
}

function sourcePanelBrowserRowMarkup(item, { mini = false } = {}) {
  const record = item?.record;
  const sessionId = record?.sessionId || '';
  const action = sessionId
    ? `followBrowserCanvasSession(${encodeInlineJsString(sessionId)}); openBrowserCanvasSurface()`
    : 'openBrowserCanvasSurface()';
  let meta = item?.meta || '';
  if (/^https?:\/\//i.test(meta)) {
    try { meta = new URL(meta).hostname.replace(/^www\\./i, ''); } catch {}
  }
  return `<button type="button" class="source-panel-info-row source-panel-browser-row${item?.active ? ' is-active' : ''}${mini ? ' source-panel-browser-row--mini' : ''}" onclick="${action}" title="Open Browser">
    <span class="source-panel-browser-glyph" aria-hidden="true"><span class="source-panel-browser-dot"></span></span><span class="source-panel-browser-title">${escHtml(item.title || 'Browser')}</span>${meta ? `<span class="info-value">${escHtml(meta)}</span>` : ''}
  </button>`;
}

function renderSourcePanelBrowser(data, { mini = false } = {}) {
  const items = Array.isArray(data?.browserItems) ? data.browserItems : sourcePanelBrowserItems();
  return `<section class="source-panel-section source-panel-browser-section${mini ? ' source-panel-section--mini' : ''}">
    <h3 class="source-panel-section-title">Browser</h3>
    <div class="source-panel-info-card">${items.slice(0, mini ? 4 : 8).map((item) => sourcePanelBrowserRowMarkup(item, { mini })).join('')}</div>
  </section>`;
}

export function sourcePanelData(sessionId = sourcePanelActiveSessionId()) {
  const context = sourcePanelContext();
  const isSubagentChat = context.surface === SOURCE_PANEL_SURFACE.SUBAGENT_CHAT;
  const resourceItems = (Array.isArray(chatResourcesState.resources) ? chatResourcesState.resources : [])
    .filter((resource) => sourcePanelResourceBelongsToContext(resource, context))
    .map(sourcePanelResourceItem);
  const links = resourceItems.filter((item) => item.bucket === 'links' && sourcePanelMatchesItem(item));
  const files = resourceItems.filter((item) => item.bucket !== 'links');
  const inputs = files.filter((item) => item.bucket === 'inputs' && sourcePanelMatchesItem(item));
  const outputs = files.filter((item) => item.bucket === 'outputs' && sourcePanelMatchesItem(item));
  const edits = isSubagentChat ? [] : sourcePanelEditItems(sessionId).filter((item) => sourcePanelMatchesItem(item));
  const workspaceFiles = isSubagentChat ? [] : sourcePanelWorkspaceFiles().filter((item) => sourcePanelMatchesItem(item));
  const recent = resourceItems.filter(item => item.bucket !== 'outputs' && sourcePanelMatchesItem(item))
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  const data = { resourceItems, links, inputs, outputs, edits, workspaceFiles, recent, gitItems: isSubagentChat ? [] : sourcePanelGitItems().filter((item) => sourcePanelMatchesItem(item)) };
  data.processes = isSubagentChat ? [] : sourcePanelProcessItems(sessionId);
  data.environment = isSubagentChat ? [] : sourcePanelEnvironmentItems(data);
  data.browserItems = sourcePanelBrowserItems(sessionId);
  return data;
}

function sourcePanelIconMarkup(kind, label) {
  const className = String(kind || 'file').replace(/[^a-z0-9_-]/gi, '');
  return `<span class="source-item-icon source-item-icon--${className}" aria-hidden="true">${escHtml(String(label || 'file'))}</span>`;
}

function sourcePanelResourceRowMarkup(item, { mini = false } = {}) {
  const resource = item.resource;
  const url = chatResourceUrl(resource);
  const fileTag = sourcePanelFileTag(resource);
  const iconKind = url ? 'web' : fileTag === 'img' ? 'image' : fileTag;
  const iconLabel = url ? '↗' : fileTag === 'video' ? '▶' : fileTag;
  const age = sourcePanelAge(resource?.updatedAt || resource?.createdAt || resource?.lastVisitedAt);
  const meta = [sourcePanelResourceMeta(resource), age].filter(Boolean).join(' • ');
  const unavailable = ['missing', 'unavailable', 'stale', 'deleted'].includes(String(resource?.status || '').toLowerCase());
  return `<button type="button" class="source-panel-row source-panel-row--resource${unavailable ? ' is-unavailable' : ''}" onclick="openSourcePanelItem(${encodeInlineJsString(item.key)})" title="${escHtml(url ? 'Open source' : 'Open file')}" data-source-item="${escHtml(item.key)}">
    ${sourcePanelIconMarkup(iconKind, iconLabel)}
    <span class="source-item-copy"><span class="source-item-title">${escHtml(mini ? sourcePanelMiniDisplayTitle(chatResourceTitle(resource)) : chatResourceTitle(resource))}</span><span class="source-item-meta"><span class="source-meta-path">${escHtml(meta || chatResourceLocatorLabel(resource) || 'Source')}</span></span></span>
    <span class="source-item-chevron" aria-hidden="true">›</span>
  </button>`;
}

function sourcePanelEditRowMarkup(item) {
  const age = sourcePanelAge(item.updatedAt);
  const counts = `${item.insertions ? `<span class="source-count-add">+${item.insertions}</span>` : ''}${item.deletions ? `${item.insertions ? '<span class="source-count-muted"> • </span>' : ''}<span class="source-count-del">-${item.deletions}</span>` : ''}`;
  const meta = [counts, escHtml(item.displayPath), age].filter(Boolean).join('<span class="source-count-muted"> • </span>');
  return `<button type="button" class="source-panel-row source-panel-row--edit" onclick="openSourcePanelItem(${encodeInlineJsString(item.key)})" title="Open ${escHtml(item.displayPath)}" data-source-item="${escHtml(item.key)}">
    ${sourcePanelIconMarkup('edit', 'Δ')}
    <span class="source-item-copy"><span class="source-item-title">${escHtml(item.title)}</span><span class="source-item-meta"><span class="source-meta-path">${meta}</span></span></span>
    <span class="source-item-chevron" aria-hidden="true">›</span>
  </button>`;
}

function sourcePanelWorkspaceFileRowMarkup(item) {
  const status = String(item.status || 'modified').toLowerCase();
  const statusLabel = status === 'added' ? 'A' : status === 'deleted' ? 'D' : status === 'renamed' ? 'R' : 'M';
  const counts = `${item.insertions ? `<span class="source-count-add">+${item.insertions}</span>` : ''}${item.deletions ? `${item.insertions ? '<span class="source-count-muted"> • </span>' : ''}<span class="source-count-del">-${item.deletions}</span>` : ''}`;
  const baseline = item.baselineKind === 'none' ? 'no baseline' : item.baselineKind === 'git-index' ? 'staged' : item.baselineKind === 'git-commit' ? 'committed' : item.baselineKind === 'turn-snapshot' || item.baselineKind === 'session-snapshot' ? 'snapshot' : 'working tree';
  const meta = [statusLabel, counts, baseline].filter(Boolean).join('<span class="source-count-muted"> • </span>');
  return `<button type="button" class="source-panel-row source-panel-row--workspace-file source-panel-row--status-${escHtml(status)}" onclick="openSourcePanelItem(${encodeInlineJsString(item.key)})" title="Open diff for ${escHtml(item.displayPath)}" data-source-item="${escHtml(item.key)}">
    ${sourcePanelIconMarkup('edit', statusLabel)}
    <span class="source-item-copy"><span class="source-item-title">${escHtml(item.displayPath)}</span><span class="source-item-meta"><span class="source-meta-path">${meta}</span></span></span>
    <span class="source-item-chevron" aria-hidden="true">›</span>
  </button>`;
}

function sourcePanelGitRowMarkup(item) {
  const repository = item.repository || {};
  if (item.type === 'git-commit') {
    const meta = [item.message, item.author, sourcePanelAge(item.at)].filter(Boolean).join(' • ');
    return `<button type="button" class="source-panel-row source-panel-row--git" onclick="openSourcePanelItem(${encodeInlineJsString(item.key)})" title="Open commit" data-source-item="${escHtml(item.key)}">
      ${sourcePanelIconMarkup('git', '↗')}
      <span class="source-item-copy"><span class="source-item-title">${escHtml(item.title)}</span><span class="source-item-meta"><span class="source-meta-path">${escHtml(meta || 'Git activity')}</span></span></span>
      <span class="source-item-chevron" aria-hidden="true">›</span>
    </button>`;
  }
  const branch = repository.branch || repository.defaultBranch || 'local';
  return `<button type="button" class="source-panel-row source-panel-row--git" onclick="openSourcePanelItem(${encodeInlineJsString(item.key)})" title="Open repository" data-source-item="${escHtml(item.key)}">
    ${sourcePanelIconMarkup('git', '⌘')}
    <span class="source-item-copy"><span class="source-item-title">${escHtml(item.title)}</span><span class="source-item-meta"><span class="source-meta-path">${escHtml([item.provider, branch].filter(Boolean).join(' • ') || 'Repository')}</span></span></span>
    <span class="source-item-chevron" aria-hidden="true">›</span>
  </button>`;
}

function sourcePanelItemMarkup(item, options = {}) {
  if (item?.type === 'resource') return sourcePanelResourceRowMarkup(item, options);
  if (item?.type === 'edit') return sourcePanelEditRowMarkup(item, options);
  if (item?.type === 'workspace-file') return sourcePanelWorkspaceFileRowMarkup(item, options);
  if (item?.type === 'git-repo' || item?.type === 'git-commit') return sourcePanelGitRowMarkup(item, options);
  return '';
}

function sourcePanelSectionMarkup(title, items, emptyText, footerLabel = '') {
  const visible = Array.isArray(items) ? items.slice(0, 3) : [];
  return `<section class="source-panel-section"><h3 class="source-panel-section-title">${escHtml(title)}</h3>${visible.length ? `<div class="source-panel-list">${visible.map((item) => sourcePanelItemMarkup(item)).join('')}</div>${items.length > visible.length ? `<button class="source-panel-link-button" type="button" onclick="clearSourcePanelFilter()">· ${escHtml(footerLabel || `View all ${title.toLowerCase()} (${items.length})`)}</button>` : ''}` : `<div class="source-panel-empty">${escHtml(emptyText)}</div>`}</section>`;
}

function sourcePanelCountMarkup(label, value, glyph) {
  return `<div class="source-panel-count-card"><span class="count-label"><span aria-hidden="true">${escHtml(glyph)}</span>${escHtml(label)}</span><span class="count-value">${escHtml(String(value))}</span></div>`;
}

const { renderSourcesPeek, renderSourcePanelOverview, renderSourcePanelTimeline, renderSourcePanelFiles, panelModel, renderReferenceGit } = createDesktopSourcesRenderers({
  sourcePanelState, SOURCE_PANEL_SURFACE, sourcePanelActiveSessionId, sourcePanelWorkItems, sourcePanelMatchesItem,
  sourcePanelTimestamp, getChatSessionById, sourcePanelWorkspaceRoot, chatResourceTitle, chatResourceUrl,
  sourcePanelResourceMeta, sourcePanelSnapshot, encodeInlineJsString, sourcePanelRemoteReviewMarkup,
  runListState: sid => sourceRunSnapshot.sid === sid ? sourceRunSnapshot.state : 'idle'
});

// Read-only, scoped snapshot. Never persist another client's run data into this browser's chat history.
export let sourceRunSnapshot = { sid: '', records: [], state: 'idle' };
async function loadSourceRuns(sid, force = false) {
  if (!sid || sid !== sourcePanelState.activeSessionId || sourcePanelState.surface === SOURCE_PANEL_SURFACE.SUBAGENT_CHAT) return;
  const prev = sourceRunSnapshot;
  if (prev.sid === sid && (prev.state === 'loading' || (!force && Date.now() - prev.fetchedAt < 15000))) return;
  const request = sourceRunSnapshot = { sid, records: prev.sid === sid ? prev.records : [], state: 'loading', fetchedAt: Date.now() };
  try {
    const data = await api(`/api/background?sessionId=${encodeURIComponent(sid)}`);
    if (!Array.isArray(data?.statuses)) throw Error('Missing run list');
    request.records = data.statuses.filter(r => r?.id && r.spawnerSessionId === sid).map(r => ({
      id: r.id, sessionId: sid, status: r.state === 'in_progress' ? 'running' : r.state, startedAt: r.startedAt, completedAt: r.completedAt,
      updatedAt: r.completedAt || r.startedAt, providerId: r.providerId, model: r.model, reasoningEffort: r.reasoningEffort || r.executor_reasoning_effort,
      agentName: r.agentName, taskTitle: r.taskTitle || r.tags?.find(t => typeof t === 'string' && !t.includes(':')),
      task: r.promptPreview, result: r.result, error: r.error, fileChanges: r.fileChanges,
    }));
    request.state = 'ready';
  } catch { request.state = 'unavailable'; }
  if (sourceRunSnapshot === request && sourcePanelState.activeSessionId === sid) renderSourcePanel();
}
export function sourceRecordsForThread(sid) {
  const records = new Map(backgroundAgentWorkForSession(sid).map(r => [r.id, r]));
  for (const live of backgroundAgentLaneRecords(ensureBackgroundSpawnDockMap().values(), sid, window.activeChatSessionId)) {
    const local = records.get(live.id);
    records.set(live.id, { ...local, ...live, agentName: local?.agentName || resolveBackgroundAgentIdentity(live.id, {}).name });
  }
  for (const r of sourceRunSnapshot.sid === sid ? sourceRunSnapshot.records : []) {
    const local = records.get(r.id);
    records.set(r.id, { ...local, ...r,
      agentName: resolveBackgroundAgentIdentity(r.id, { existingName: r.agentName || local?.agentName }).name,
      taskTitle: r.taskTitle || local?.taskTitle, task: local?.task || r.task,
      model: r.model || local?.model, providerId: r.providerId || local?.providerId,
      reasoningEffort: r.reasoningEffort || local?.reasoningEffort, fileChanges: r.fileChanges || local?.fileChanges });
  }
  return records;
}
function sourcePanelWorkRowMarkup(item) {
  if (item.workType === 'background') {
    const color = String(item.agentColor || '#1677d2').trim();
    const age = backgroundAgentAgeLabel(item.completedAt || item.updatedAt);
    return `<button type="button" class="source-panel-row source-panel-row--work source-panel-row--background-agent" style="--source-agent-color:${escHtml(color)}" onclick="openSourcePanelWork(${encodeInlineJsString(item.workType)}, ${encodeInlineJsString(item.workId)})" title="Open ${escHtml(item.title)}">
      ${sourcePanelIconMarkup('work', '•')}
      <span class="source-item-copy"><span class="source-item-title"><span class="source-agent-name" style="color:${escHtml(color)}">${escHtml(item.title)}</span><time class="source-agent-age">${escHtml(age)}</time></span><span class="source-item-meta"><span class="source-meta-path">${escHtml(backgroundAgentPreview(item.preview, 150))}</span></span></span>
      <span class="source-item-chevron" aria-hidden="true">›</span>
    </button>`;
  }
  const icon = item.workType === 'task' ? '✓' : item.workType === 'proposal' ? '◇' : item.workType === 'subagent' ? '•' : '⌁';
  return `<button type="button" class="source-panel-row source-panel-row--work" onclick="openSourcePanelWork(${encodeInlineJsString(item.workType)}, ${encodeInlineJsString(item.workId)})" title="Open ${escHtml(item.title)}">
    ${sourcePanelIconMarkup('work', icon)}
    <span class="source-item-copy"><span class="source-item-title">${escHtml(item.title)}</span><span class="source-item-meta"><span class="source-meta-path">${escHtml([item.workType, item.status].filter(Boolean).join(' • '))}</span></span></span>
    <span class="source-item-chevron" aria-hidden="true">›</span>
  </button>`;
}

window.openSourceRunInTimeline = id => { openFullSourcePanel(); sourcePanelState.timelineFilter = 'Agents'; setSourcePanelTab('timeline'); const row = [...document.querySelectorAll('#source-panel-body details[data-run]')].find(el => el.dataset.run === id); if (row) { row.open = true; row.scrollIntoView({block:'nearest'}); row.querySelector('summary')?.focus(); } };
window.setDockTimelineFilter = filter => { sourcePanelState.timelineFilter = filter; renderSourcePanel(); };
function sourcePanelGitEnvRow(glyph, label, value, valueClass = '') {
  return `<div class="source-panel-env-row"><span aria-hidden="true">${escHtml(glyph)}</span><span>${escHtml(label)}</span><span class="env-value ${valueClass}">${escHtml(String(value || '—'))}</span></div>`;
}

function sourcePanelInfoRow(glyph, label, value, action = '') {
  return `<div class="source-panel-info-row${action ? ' is-link' : ''}"${action ? ` onclick="${action}"` : ''}><span aria-hidden="true">${escHtml(glyph)}</span><span>${escHtml(label)}</span>${value ? `<span class="info-value">${escHtml(String(value))}</span>` : ''}</div>`;
}

function sourcePanelRemoteReviewMarkup(root) {
  const remote = sourcePanelState.gitRemoteData;
  if (!remote || sourcePanelRootKey(remote.root) !== sourcePanelRootKey(root)) return sourcePanelState.gitRemoteLoading ? '<section class="source-panel-section"><div class="source-panel-empty">Loading remote review data…</div></section>' : '';
  if (sourcePanelRemoteRoot()?.repository?.provider && sourcePanelRemoteRoot().repository.provider !== 'GitHub') return '<section class="source-panel-section"><h3 class="source-panel-section-title">Remote review</h3><div class="source-panel-empty">Remote review actions are currently available for GitHub-linked repositories.</div></section>';
  if (sourcePanelState.gitRemoteLoading) return '<section class="source-panel-section"><div class="source-panel-empty">Loading remote review data…</div></section>';
  if (remote.error) return `<section class="source-panel-section"><h3 class="source-panel-section-title">Remote review</h3><div class="source-panel-empty">Remote review unavailable: ${escHtml(remote.error)}</div><button class="source-panel-link-button" type="button" onclick="refreshSourcePanel()">↻ Retry remote review</button></section>`;
  if (!remote.connected) return '<section class="source-panel-section"><h3 class="source-panel-section-title">Remote review</h3><div class="source-panel-empty">Connect GitHub to load pull requests and checks. Local Git stays available.</div></section>';
  const prs = Array.isArray(remote.prs) ? remote.prs : [];
  const checks = Array.isArray(remote.checks) ? remote.checks : [];
  const prMarkup = prs.length ? prs.slice(0, 5).map((pr) => `<button type="button" class="source-panel-row source-panel-row--git" onclick="openSourcePanelUrl(${encodeInlineJsString(pr.url)})" title="Open pull request"><span class="source-item-icon source-item-icon--git" aria-hidden="true">↗</span><span class="source-item-copy"><span class="source-item-title">#${escHtml(String(pr.number))} ${escHtml(pr.title)}</span><span class="source-item-meta"><span class="source-meta-path">${escHtml([pr.state, pr.draft ? 'draft' : pr.head ? `${pr.head} → ${pr.base}` : '', pr.author].filter(Boolean).join(' • '))}</span></span></span><span class="source-item-chevron" aria-hidden="true">›</span></button>`).join('') : '<div class="source-panel-empty">No open pull requests.</div>';
  const checkMarkup = checks.length ? checks.slice(0, 5).map((check) => `<button type="button" class="source-panel-row source-panel-row--git"${check.url ? ` onclick="openSourcePanelUrl(${encodeInlineJsString(check.url)})"` : ''}><span class="source-item-icon source-item-icon--git" aria-hidden="true">${check.conclusion === 'success' ? '✓' : check.conclusion === 'failure' ? '!' : '·'}</span><span class="source-item-copy"><span class="source-item-title">${escHtml(check.name)}</span><span class="source-item-meta"><span class="source-meta-path">${escHtml([check.status, check.conclusion].filter(Boolean).join(' • ') || 'queued')}</span></span></span></button>`).join('') : '<div class="source-panel-empty">No checks reported for this branch.</div>';
  return `<section class="source-panel-section"><h3 class="source-panel-section-title">Pull requests</h3><div class="source-panel-list">${prMarkup}</div></section><section class="source-panel-section"><h3 class="source-panel-section-title">Checks</h3><div class="source-panel-list">${checkMarkup}</div></section>`;
}

function sourcePanelScopeMarkup() {
  if (sourcePanelState.surface === SOURCE_PANEL_SURFACE.SUBAGENT_CHAT) return '';
  const scope = sourcePanelState.scope === 'project' ? 'project' : 'thread';
  return `<div class="scope"><span>Scope</span><div class="seg" role="group" aria-label="Source scope"><button type="button" class="${scope === 'thread' ? 'on' : ''}" onclick="setSourcePanelScope('thread')">Thread</button><button type="button" class="${scope === 'project' ? 'on' : ''}" onclick="setSourcePanelScope('project')">Project</button></div></div>`;
}

function setSourcePanelScope(scope = 'thread') {
  sourcePanelState.scope = scope === 'project' ? 'project' : 'thread';
  loadSourcePanelGit(sourcePanelState.activeSessionId || window.activeChatSessionId).catch(() => {});
}

export function renderSourcePanel() {
  const body = document.getElementById('source-panel-body');
  if (!body) return;
  const subagentChatSurface = sourcePanelState.surface === SOURCE_PANEL_SURFACE.SUBAGENT_CHAT;
  if (subagentChatSurface) sourcePanelState.tab = 'overview';
  const tab = ['overview', 'timeline', 'files', 'git'].includes(sourcePanelState.tab) ? sourcePanelState.tab : 'overview';
  sourcePanelState.tab = tab;
  document.querySelectorAll('[data-source-tab]').forEach((button) => {
    const isOverview = button.getAttribute('data-source-tab') === 'overview';
    button.hidden = subagentChatSurface && !isOverview;
    const active = button.getAttribute('data-source-tab') === tab;
    button.classList.toggle('is-active', active);
    button.setAttribute('aria-selected', active ? 'true' : 'false');
  });
  const filterRow = document.getElementById('source-panel-filter-row');
  if (filterRow) filterRow.hidden = !sourcePanelState.filterOpen;
  const filterButton = document.getElementById('source-panel-filter');
  if (filterButton) filterButton.setAttribute('aria-pressed', sourcePanelState.filterOpen ? 'true' : 'false');
  const data = panelModel(sourcePanelData());
  document.querySelectorAll('[data-source-tab]').forEach(b => { const k = b.dataset.sourceTab; const n = data.counts[k]; const label = k[0].toUpperCase() + k.slice(1); const next = label + (n == null ? '' : ` <span>${n}</span>`); if (b.innerHTML !== next) b.innerHTML = next; });
  const html = `${tab === 'overview' ? sourcePanelScopeMarkup() : ''}${tab === 'overview' ? renderSourcePanelOverview(data) : tab === 'timeline' ? renderSourcePanelTimeline(data) : tab === 'files' ? renderSourcePanelFiles(data) : renderReferenceGit(data)}`;
  // Agent ticks re-render often; identical markup is skipped (flicker, lost hover/scroll).
  if (body.__sourceHtml !== html || !body.childElementCount) {
    const expanded = new Set(Array.from(body.querySelectorAll('details[open]'), d => d.dataset.run || 'environment'));
    body.innerHTML = html;
    body.__sourceHtml = html;
    for (const d of body.querySelectorAll('details')) if (expanded.has(d.dataset.run || 'environment')) d.open = true;
  }
  const mini = document.getElementById('sources-minimized-panel');
  if (mini?.classList.contains('is-visible')) renderSourcesMinimizedPanel();
}

function setSourcePanelTab(tab = 'overview') {
  if (sourcePanelState.surface === SOURCE_PANEL_SURFACE.SUBAGENT_CHAT) tab = 'overview';
  sourcePanelState.tab = ['overview', 'timeline', 'files', 'git'].includes(tab) ? tab : 'overview';
  resizeSources(document.getElementById('source-panel-body'), renderSourcePanel);
  if (sourcePanelState.tab === 'git') {
    const sid = sourcePanelState.activeSessionId || window.activeChatSessionId;
    loadSourcePanelGit(sid).catch(() => {});
    loadSourcePanelRemoteData(sid).catch(() => {});
  }
}

function toggleSourcePanelFilter(nextOpen = null) {
  sourcePanelState.filterOpen = typeof nextOpen === 'boolean' ? nextOpen : !sourcePanelState.filterOpen;
  renderSourcePanel();
  if (sourcePanelState.filterOpen) setTimeout(() => document.getElementById('source-panel-filter-input')?.focus(), 0);
}

function filterSourcePanel(query = '') {
  sourcePanelState.query = String(query || '');
  renderSourcePanel();
  const input = document.getElementById('source-panel-filter-input');
  if (input && input.value !== sourcePanelState.query) input.value = sourcePanelState.query;
}

function clearSourcePanelFilter() {
  sourcePanelState.query = '';
  sourcePanelState.filterOpen = false;
  renderSourcePanel();
}

function sourcePanelIsAbsolutePath(value) {
  const normalized = String(value || '').trim().replace(/\\/g, '/');
  return /^\/(?:\/)?/.test(normalized) || /^[A-Za-z]:\//.test(normalized);
}

function sourcePanelResolveGitPath(value, baseRoot = '') {
  const raw = String(value || '').trim();
  if (!raw || /^(?:https?|file):\/\//i.test(raw)) return '';
  const normalized = normalizeCanvasPath(raw);
  if (!normalized) return '';
  if (sourcePanelIsAbsolutePath(normalized) || !baseRoot) return normalized;
  const base = normalizeCanvasPath(baseRoot).replace(/\/+$/, '');
  const relative = normalized.replace(/^\/+/, '');
  return base ? normalizeCanvasPath(`${base}/${relative}`) : relative;
}

function sourcePanelGitFilePaths(sessionId = sourcePanelState.activeSessionId || window.activeChatSessionId) {
  const paths = [];
  const seen = new Set();
  const baseRoot = sourcePanelWorkspaceRoot(sessionId);
  const add = (value) => {
    const normalized = sourcePanelResolveGitPath(value, baseRoot);
    if (!normalized || seen.has(normalized)) return;
    seen.add(normalized);
    paths.push(normalized);
  };
  // Edits are the strongest signal: a repository should follow the files the
  // active chat actually changed, not the gateway process's own checkout.
  sourcePanelWorkspaceFiles().forEach((item) => add(item.path));
  sourcePanelEditItems(sessionId).forEach((item) => add(item.path || item.displayPath));
  const resources = (Array.isArray(chatResourcesState.resources) ? chatResourcesState.resources : [])
    .map(sourcePanelResourceItem)
    .filter((item) => item.bucket !== 'links' && !sourcePanelResourceIsLink(item.resource))
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  resources.forEach((item) => add(chatResourceFilePath(item.resource)));
  return paths;
}

function sourcePanelGitScopeKey(sessionId = sourcePanelState.activeSessionId || window.activeChatSessionId) {
  return [sourcePanelState.scope, sourcePanelWorkspaceRoot(sessionId), ...sourcePanelGitFilePaths(sessionId)].join('|');
}

async function sourcePanelSessionWorkspaceRoot(sessionId) {
  const sid = String(sessionId || '').trim();
  if (!sid) return '';
  try {
    const data = await api(`/api/coding/session?sessionId=${encodeURIComponent(sid)}`, { timeoutMs: 8000, dedupe: false });
    return String(data?.session?.root || '').trim();
  } catch {
    return '';
  }
}

function sourcePanelWorkspaceRoot(sessionId = sourcePanelState.activeSessionId || window.activeChatSessionId) {
  const session = getChatSessionById(String(sessionId || '').trim());
  return String(
    sourcePanelState.project?.workspacePath
    || sourcePanelState.project?.root
    || sourcePanelState.project?.rootPath
    || session?.canvasProjectRoot
    || (String(sessionId || '').trim() === String(sourcePanelState.activeSessionId || '').trim()
      ? sourcePanelState.sessionWorkspaceRoot
      : '')
    || '',
  ).trim();
}

function sourcePanelFallbackProject(sessionId) {
  const session = getChatSessionById(String(sessionId || '').trim());
  const workspacePath = sourcePanelWorkspaceRoot(sessionId);
  return {
    id: session?.projectId || '',
    name: session?.projectName || session?.canvasProjectLabel || (workspacePath ? getCanvasProjectDisplayName(workspacePath) : 'Current project'),
    workspacePath,
  };
}

async function loadSourcePanelProject(sessionId = window.activeChatSessionId) {
  const sid = String(sessionId || '').trim();
  if (!sid) return;
  const token = ++sourcePanelState.projectRequestToken;
  const session = getChatSessionById(sid);
  const projectId = String(session?.projectId || '').trim();
  if (!projectId) {
    sourcePanelState.project = sourcePanelFallbackProject(sid);
    sourcePanelState.projectSessionId = sid;
    sourcePanelState.projectLoaded = true;
    renderSourcePanel();
    loadSourcePanelGit(sid).catch(() => {});
    return;
  }
  try {
    const project = await api(`/api/projects/${encodeURIComponent(projectId)}`, { timeoutMs: 8000, dedupe: false });
    if (token !== sourcePanelState.projectRequestToken || sid !== sourcePanelState.activeSessionId) return;
    sourcePanelState.project = project || sourcePanelFallbackProject(sid);
  } catch {
    if (token !== sourcePanelState.projectRequestToken || sid !== sourcePanelState.activeSessionId) return;
    sourcePanelState.project = sourcePanelFallbackProject(sid);
  }
  sourcePanelState.projectSessionId = sid;
  sourcePanelState.projectLoaded = true;
  renderSourcePanel();
  loadSourcePanelGit(sid).catch(() => {});
}

async function loadSourcePanelProcesses(sessionId = sourcePanelState.activeSessionId || window.activeChatSessionId) {
  const sid = String(sessionId || '').trim();
  if (!sid) return;
  const token = ++sourcePanelState.processRequestToken;
  sourcePanelState.processSessionId = sid;
  sourcePanelState.processLoaded = false;
  try {
    // Server-side session filter: the unfiltered list was ~400 KB per call.
    const data = await api(`/api/processes?limit=100&sessionId=${encodeURIComponent(sid)}`, { timeoutMs: 8000, dedupe: false });
    if (token !== sourcePanelState.processRequestToken || sid !== sourcePanelState.activeSessionId) return;
    sourcePanelState.processRuns = Array.isArray(data?.runs) ? data.runs : [];
  } catch {
    if (token !== sourcePanelState.processRequestToken || sid !== sourcePanelState.activeSessionId) return;
    sourcePanelState.processRuns = [];
  } finally {
    if (token === sourcePanelState.processRequestToken && sid === sourcePanelState.activeSessionId) {
      sourcePanelState.processLoaded = true;
      renderSourcePanel();
    }
  }
}

async function loadSourcePanelGit(sessionId = sourcePanelState.activeSessionId || window.activeChatSessionId) {
  const sid = String(sessionId || '').trim();
  if (!sid || sid !== sourcePanelState.activeSessionId) return;
  const token = ++sourcePanelState.gitRequestToken;
  // The session endpoint is the authoritative fallback for ordinary chats.
  // Project/canvas roots are already available locally; only resolve the
  // session root when those scoped roots are absent.  This keeps the source
  // panel aligned with the gateway's session-aware coding context instead of
  // silently rendering the empty/no-workspace state.
  let workspaceRoot = sourcePanelWorkspaceRoot(sid);
  if (!workspaceRoot) {
    workspaceRoot = await sourcePanelSessionWorkspaceRoot(sid);
    if (token !== sourcePanelState.gitRequestToken || sid !== sourcePanelState.activeSessionId) return;
    sourcePanelState.sessionWorkspaceRoot = workspaceRoot;
  }
  const filePaths = sourcePanelGitFilePaths(sid);
  const scopeKey = [sourcePanelState.scope, workspaceRoot, ...filePaths].join('|');
  sourcePanelState.gitSessionId = sid;
  sourcePanelState.gitRoot = '';
  sourcePanelState.gitScopeKey = scopeKey;
  sourcePanelState.git = null;
  sourcePanelState.codingContext = null;
  sourcePanelState.gitLoading = true;
  sourcePanelState.gitError = '';
  sourcePanelState.gitRemoteData = null;
  sourcePanelState.gitRemoteKey = '';
  sourcePanelState.gitRemoteLoading = false;
  sourcePanelState.gitRemoteRequestToken += 1;
  sourcePanelState.gitLoaded = false;
  renderSourcePanel();
  try {
    const params = new URLSearchParams({ sessionId: sid, scope: sourcePanelState.scope === 'project' ? 'project' : 'thread' });
    if (workspaceRoot) params.set('root', workspaceRoot);
    if (filePaths.length) params.set('paths', filePaths.map((value) => encodeURIComponent(value)).join('|'));
    const data = await api(`/api/coding/context?${params.toString()}`, { timeoutMs: 10000, dedupe: false });
    if (token !== sourcePanelState.gitRequestToken || sid !== sourcePanelState.activeSessionId) return;
    sourcePanelState.codingContext = data || null;
    const primary = data?.roots?.[0];
    sourcePanelState.git = primary?.repository ? { root: primary.root, repository: primary.repository } : null;
    sourcePanelState.gitRoot = String(primary?.root || data?.root || '').trim();
  } catch (error) {
    if (token !== sourcePanelState.gitRequestToken || sid !== sourcePanelState.activeSessionId) return;
    sourcePanelState.git = null;
    sourcePanelState.codingContext = null;
    sourcePanelState.gitRoot = '';
    sourcePanelState.gitError = error?.message || 'Workspace context could not be loaded.';
  }
  if (token !== sourcePanelState.gitRequestToken || sid !== sourcePanelState.activeSessionId) return;
  sourcePanelState.gitLoaded = true;
  sourcePanelState.gitLoading = false;
  renderSourcePanel();
  loadSourcePanelRemoteData(sid).catch(() => {});
}

async function loadSourcePanelRemoteData(sessionId = sourcePanelState.activeSessionId || window.activeChatSessionId) {
  const sid = String(sessionId || '').trim();
  if (!sid || sid !== sourcePanelState.activeSessionId || !sourcePanelState.gitLoaded) return;
  const token = ++sourcePanelState.gitRemoteRequestToken;
  const rootItem = sourcePanelRemoteRoot();
  const repository = rootItem?.repository || {};
  const root = String(rootItem?.root || '').trim();
  const key = [sourcePanelState.scope, root, repository.branch || '', repository.repoFullName || ''].join('|');
  if (!root || !repository.remoteUrl || repository.provider !== 'GitHub') {
    sourcePanelState.gitRemoteData = { root, connected: false, prs: [], checks: [] };
    sourcePanelState.gitRemoteKey = key;
    sourcePanelState.gitRemoteLoading = false;
    sourcePanelState.gitRemoteRequestToken = token;
    renderSourcePanel();
    return;
  }
  if (sourcePanelState.gitRemoteKey === key && sourcePanelState.gitRemoteData) return;
  sourcePanelState.gitRemoteLoading = true;
  sourcePanelState.gitRemoteData = null;
  sourcePanelState.gitRemoteKey = key;
  renderSourcePanel();
  try {
    const baseParams = new URLSearchParams({ root, sessionId: sid });
    const checkParams = new URLSearchParams({ root, sessionId: sid, ref: repository.branch || '' });
    const [prs, checks] = await Promise.all([
      api(`/api/coding/prs?${baseParams.toString()}`, { timeoutMs: 12000, dedupe: false }),
      api(`/api/coding/checks?${checkParams.toString()}`, { timeoutMs: 12000, dedupe: false }),
    ]);
    if (token !== sourcePanelState.gitRemoteRequestToken || sid !== sourcePanelState.activeSessionId) return;
    sourcePanelState.gitRemoteData = {
      root,
      connected: prs?.connected === true || checks?.connected === true,
      prs: Array.isArray(prs?.prs) ? prs.prs : [],
      checks: Array.isArray(checks?.checks) ? checks.checks : [],
      error: prs?.error || checks?.error || '',
    };
    sourcePanelState.gitRemoteKey = key;
  } catch (error) {
    if (token !== sourcePanelState.gitRemoteRequestToken || sid !== sourcePanelState.activeSessionId) return;
    sourcePanelState.gitRemoteData = { root, connected: false, prs: [], checks: [], error: error?.message || 'Remote review data unavailable.' };
    sourcePanelState.gitRemoteKey = key;
  } finally {
    if (token === sourcePanelState.gitRemoteRequestToken && sid === sourcePanelState.activeSessionId) {
      sourcePanelState.gitRemoteLoading = false;
      renderSourcePanel();
    }
  }
}

export function ensureSourcePanelContext(sessionId = window.activeChatSessionId) {
  const sid = String(sessionId || '').trim();
  if (!sid) return;
  if (sourcePanelState.activeSessionId !== sid) {
    sourcePanelState.activeSessionId = sid;
    sourcePanelState.initialized = false;
    sourcePanelState.seenResourceKeys = new Set();
    sourcePanelState.seenEditKeys = new Set();
    sourcePanelState.project = null;
    sourcePanelState.projectSessionId = '';
    sourcePanelState.projectLoaded = false;
    sourcePanelState.git = null;
    sourcePanelState.codingContext = null;
    sourcePanelState.gitSessionId = '';
    sourcePanelState.gitRoot = '';
    sourcePanelState.sessionWorkspaceRoot = '';
    sourcePanelState.gitScopeKey = '';
    sourcePanelState.gitLoaded = false;
    sourcePanelState.gitLoading = false;
    sourcePanelState.gitError = '';
    sourcePanelState.gitRemoteData = null;
    sourcePanelState.gitRemoteKey = '';
    sourcePanelState.gitRemoteLoading = false;
    sourcePanelState.gitRemoteRequestToken += 1;
    sourcePanelState.processRuns = [];
    sourcePanelState.processSessionId = '';
    sourcePanelState.processLoaded = false;
    sourcePanelState.processRequestToken += 1;
    sourcePanelState.miniProcessExpanded = false; sourcePanelState.miniEnvExpanded = false; sourcePanelState.miniSourcesExpanded = false; sourcePanelState.fullProcessExpanded = false;
  }
  if (sourcePanelState.surface === SOURCE_PANEL_SURFACE.SUBAGENT_CHAT) return;
  scheduleSourcePanelSideLoads(sid);
}

// Chat-switch priority: the session GET must not queue behind the source
// panel's git context and process list (measured 2026-10-01: a desktop switch
// sat 1.5-4.2 s behind /api/coding/context and /api/processes). Side loads
// wait until the switch settles, collapse rapid A->B->C clicks into one load
// for the final chat, and still run when the panel is closed because the
// minimized Sources card shows the same environment/process data.
const SOURCE_PANEL_SIDE_LOAD_DELAY_MS = 450;
function runSourcePanelSideLoads(sid) {
  if (!sid || sid !== sourcePanelState.activeSessionId) return;
  if (sourcePanelState.surface === SOURCE_PANEL_SURFACE.SUBAGENT_CHAT) return;
  void loadSourceRuns(sid);
  if (!sourcePanelState.projectLoaded || sourcePanelState.projectSessionId !== sid) loadSourcePanelProject(sid).catch(() => {});
  else {
    const scopeKey = sourcePanelGitScopeKey(sid);
    if (!sourcePanelState.gitLoaded || sourcePanelState.gitSessionId !== sid || sourcePanelState.gitScopeKey !== scopeKey) loadSourcePanelGit(sid).catch(() => {});
  }
  if (!sourcePanelState.processLoaded || sourcePanelState.processSessionId !== sid) loadSourcePanelProcesses(sid).catch(() => {});
}

function scheduleSourcePanelSideLoads(sid) {
  if (sourcePanelState.sideLoadTimer) clearTimeout(sourcePanelState.sideLoadTimer);
  const panelOpen = Boolean(document.getElementById('right-panel')?.classList.contains('open'));
  sourcePanelState.sideLoadTimer = setTimeout(() => {
    sourcePanelState.sideLoadTimer = null;
    const run = () => runSourcePanelSideLoads(sid);
    if (!panelOpen && typeof window.requestIdleCallback === 'function') window.requestIdleCallback(run, { timeout: 1500 });
    else run();
  }, panelOpen ? 150 : SOURCE_PANEL_SIDE_LOAD_DELAY_MS);
}

function syncSourcePanelData({ sessionId = window.activeChatSessionId, announce = true } = {}) {
  const sid = String(sessionId || '').trim();
  if (window.currentMode === 'chat' && window.__PROM_SOURCE_PANEL_SELECTED_SESSION_ID && sid !== sourcePanelActiveSessionId()) return [];

  if (sid) ensureSourcePanelContext(sid);
  const data = sourcePanelData(sid);
  const resourceKeys = new Set(data.resourceItems.map((item) => `${item.key}:${item.resource?.updatedAt || item.resource?.versionCount || ''}`));
  const editKeys = new Set(data.edits.map((item) => `${item.key}:${item.updatedAt}:${item.insertions}:${item.deletions}:${item.status}`));
  if (!sourcePanelState.initialized) {
    sourcePanelState.seenResourceKeys = resourceKeys;
    sourcePanelState.seenEditKeys = editKeys;
    sourcePanelState.initialized = true;
    renderSourcePanel();
    return [];
  }
  const additions = [];
  resourceKeys.forEach((key) => { if (!sourcePanelState.seenResourceKeys.has(key)) additions.push(key); });
  editKeys.forEach((key) => { if (!sourcePanelState.seenEditKeys.has(key)) additions.push(key); });
  sourcePanelState.seenResourceKeys = resourceKeys;
  sourcePanelState.seenEditKeys = editKeys;
  renderSourcePanel();
  if (announce && additions.length && !document.getElementById('right-panel')?.classList.contains('open')) showSourcesMinimizedPanel();
  return additions;
}

export function announceSourcePanelFileChanges(sessionId = window.activeChatSessionId) {
  return syncSourcePanelData({ sessionId, announce: true });
}

function scheduleSourcePanelWorkRefresh() {
  if (!sourcePanelState.activeSessionId || !sourcePanelState.initialized) return;
  const rightPanel = document.getElementById('right-panel');
  if (!rightPanel?.classList.contains('open') && !document.body.classList.contains('sources-minimized-open')) return;
  if (sourcePanelState.workRefreshTimer) clearTimeout(sourcePanelState.workRefreshTimer);
  sourcePanelState.workRefreshTimer = setTimeout(() => {
    sourcePanelState.workRefreshTimer = null;
    void loadSourceRuns(sourcePanelState.activeSessionId, true);
    loadSourcePanelGit(sourcePanelState.activeSessionId).catch(() => {});
  }, 650);
}

function scheduleSourcePanelProcessRefresh() {
  const sid = String(sourcePanelState.activeSessionId || window.activeChatSessionId || '').trim();
  if (!sid) return;
  // Every command fires started/update/exited. Only refetch while the panel
  // is actually visible; opening it loads fresh data anyway.
  if (!document.getElementById('right-panel')?.classList.contains('open')) return;
  if (sourcePanelState.processRefreshTimer) clearTimeout(sourcePanelState.processRefreshTimer);
  sourcePanelState.processRefreshTimer = setTimeout(() => {
    sourcePanelState.processRefreshTimer = null;
    loadSourcePanelProcesses(sid).catch(() => {});
  }, 180);
}

function handleWorkspaceChangePresentation(event = {}) {
  const run = event?.run && typeof event.run === 'object' ? event.run : {};
  const sessionId = String(event.sessionId || run.sessionId || '').trim();
  void refreshOpenCanvasFiles(event);
  if (!sessionId || sessionId !== sourcePanelState.activeSessionId) return;
  loadSourcePanelGit(sessionId)
    .then(() => syncSourcePanelData({ sessionId, announce: true }))
    .catch(() => {});
}

wsEventBus.on('workspace_changes', handleWorkspaceChangePresentation);
wsEventBus.on('process_run_exited', (event = {}) => {
  if (event?.workspaceChanges || event?.run?.workspaceChanges) handleWorkspaceChangePresentation(event);
});
wsEventBus.on('workspace_history_restored', (event = {}) => {
  const restoredChanges = [
    ...(Array.isArray(event?.restored) ? event.restored : []).map((pathValue) => ({ path: pathValue, status: 'modified' })),
    ...(Array.isArray(event?.deleted) ? event.deleted : []).map((pathValue) => ({ path: pathValue, status: 'deleted' })),
  ];
  if (restoredChanges.length) void refreshOpenCanvasFiles({ workspaceChanges: restoredChanges }, { force: true });
  const sid = String(sourcePanelState.activeSessionId || window.activeChatSessionId || '').trim();
  if (sid) {
    loadSourcePanelGit(sid).then(() => syncSourcePanelData({ sessionId: sid, announce: true })).catch(() => {});
  }
});

['task_running', 'task_complete', 'task_paused', 'task_failed', 'task_step_done', 'task_panel_update', 'approval_created', 'approval_approved', 'approval_denied', 'agent_spawned', 'bg_agent_done'].forEach((eventName) => {
  wsEventBus.on(eventName, () => scheduleSourcePanelWorkRefresh());
});

['process_run_started', 'process_run_update', 'process_run_exited'].forEach((eventName) => {
  wsEventBus.on(eventName, () => scheduleSourcePanelProcessRefresh());
});

function sourcePanelFindItem(key, sessionId = sourcePanelState.activeSessionId || window.activeChatSessionId) {
  const data = sourcePanelData(sessionId);
  const found = [...data.resourceItems, ...data.edits, ...data.workspaceFiles, ...data.gitItems, ...sourcePanelWorkItems(sessionId)].find(item => item.key === key);
  if (found || !key.startsWith('workspace-file:')) return found || null;
  for (const r of sourcePanelState.codingContext?.roots || []) {
    const file = r.files?.find(f => `workspace-file:${f.id || f.path}` === key);
    if (file) return {...file, file, type:'workspace-file', key, root:r.root, title:file.displayPath || file.path};
  }
  return null;
}

function openSourcePanelUrl(url) {
  const value = String(url || '').trim();
  if (!value) return;
  if (typeof window.openPrometheusExternalLink === 'function') window.openPrometheusExternalLink(value, { target: '_blank', features: 'noopener,noreferrer' });
  else window.open(value, '_blank', 'noopener,noreferrer');
}

async function copySourcePanelText(value) {
  const text = String(value || '');
  if (!text) return;
  try { await navigator.clipboard.writeText(text); showToast?.('Copied', 'Clone URL copied to clipboard.', 'success', 2200); }
  catch { showToast?.('Copy unavailable', text, 'info', 3000); }
}

const { codingDiffWorkspaceElement, closeCodingWorkspace, codingDiffFileItems, sourcePanelDiffRoot, loadCodingDiffFile, loadCodingWorkspaceTree, loadCodingBranches, loadCodingFileHistory, renderCodingDiffWorkspace, openCodingWorkspace } = createSourceGitWorkspace({ api, canvasPresentFile, escHtml, loadCodingDiffRenderer, loadSourcePanelGit, loadSourcePanelRemoteData, showToast, sourcePanelState, sourcePanelWorkspaceFiles });

function openSourcePanelWork(type, id) {
  const cleanType = String(type || '').trim();
  const cleanId = String(id || '').trim();
  if (!cleanId) return;
  if (cleanType === 'task') {
    if (typeof window.setMode === 'function') window.setMode('bgtasks');
    if (typeof window.openBgtPanel === 'function') window.openBgtPanel(cleanId);
    return;
  }
  if (cleanType === 'proposal') {
    if (typeof window.setMode === 'function') window.setMode('proposals');
    return;
  }
  if (cleanType === 'subagent') {
    if (typeof window.setMode === 'function') window.setMode('bgtasks');
    if (typeof window.openBgtPanel === 'function') window.openBgtPanel(cleanId);
    return;
  }
  if (cleanType === 'background') {
    openBackgroundAgentDetail(cleanId, sourcePanelActiveSessionId());
    return;
  }
  if (typeof window.openPrometheusLink === 'function') window.openPrometheusLink(`/tasks/${encodeURIComponent(cleanId)}`);
}

function openSourcePanelProcess(runId) {
  rightPanelTabs().openProcess(runId);
}

function openSourcePanelItem(key) {
  const item = sourcePanelFindItem(String(key || ''));
  if (!item) return;
  if (item.type === 'resource') {
    const url = chatResourceUrl(item.resource);
    if (url) openSourcePanelUrl(url);
    else openChatResourceFile(item.resource?.id);
    return;
  }
  if (item.type === 'edit' || item.type === 'workspace-file') {
    openSourceDockChange(item);
    return;
  }
  if (item.type === 'git-repo') {
    if (item.repository?.htmlUrl) openSourcePanelUrl(item.repository.htmlUrl);
    else setSourcePanelTab('git');
    return;
  }
  if (item.type === 'git-commit') {
    const base = item.repository?.htmlUrl;
    if (base && item.commit?.hash) openSourcePanelUrl(`${base}/commit/${encodeURIComponent(item.commit.hash)}`);
    else setSourcePanelTab('git');
  }
}

export let sourceDockReturn = null;
function openSourceDockChange(item) {
  if (!item.path) return;
  const sid = sourcePanelActiveSessionId();
  const mini = document.body.classList.contains('sources-minimized-open');
  sourceDockReturn = {sid, tab:mini ? 'files' : sourcePanelState.tab, key:item.key, scroll:mini ? 0 : document.getElementById('source-panel-body')?.scrollTop || 0};
  hideSourcesMinimizedPanel();
  const view = item.type === 'edit' || /snapshot/.test(item.baselineKind || '') ? 'turn' : item.baselineKind === 'git-index' ? 'staged' : 'working';
  const options = {openMode:'diff', diffView:view, diffRoot:sourcePanelDiffRoot(item), diffSessionId:sid, skipTreeFocus:true};
  if (item.status === 'deleted') {
    const id = `deleted:${JSON.stringify([sid,options.diffRoot,item.path])}`;
    if (!canvasTabs.some(t => t.id === id)) canvasTabs.push({id,name:item.title,originalPath:item.path,mode:'code',diffOnly:true,diffAvailable:true,...options});
    toggleCanvas(true); canvasOpenTab(id);
  } else canvasPresentFile(item.path, item.title, options).catch(() => showToast('Could not open this file.', 'error'));
}
window.returnToSources = () => {
  const from = sourceDockReturn; sourceDockReturn = null;
  toggleCanvas(false); setSourcePanelTab(from?.sid === sourcePanelActiveSessionId() ? from.tab : 'overview');
  const body = document.getElementById('source-panel-body');
  if (body && from?.sid === sourcePanelActiveSessionId()) {body.scrollTop = from.scroll; body.querySelector(`[data-source-item="${CSS.escape(from.key)}"]`)?.focus({preventScroll:true});}
};
function sourcePanelMiniFilterLabel(filter) {
  return ({ all: 'All sources', links: 'Web links', files: 'Files', git: 'Git' })[filter] || 'All sources';
}

function sourcePanelMiniItems(filter = sourcePanelState.miniFilter) {
  const data = sourcePanelData();
  if (filter === 'links') return data.links;
  if (filter === 'files') return [...data.inputs, ...data.outputs, ...data.edits, ...data.workspaceFiles].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  if (filter === 'git') return data.gitItems;
  return [...data.recent, ...data.gitItems].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

function toggleSourcePanelMiniFilter() {
  const order = ['all', 'links', 'files', 'git'];
  const currentIndex = Math.max(0, order.indexOf(sourcePanelState.miniFilter));
  sourcePanelState.miniFilter = order[(currentIndex + 1) % order.length];
  renderSourcesMinimizedPanel();
}

function toggleSourcePanelMiniEnv() {
  sourcePanelState.miniEnvExpanded = !sourcePanelState.miniEnvExpanded;
  renderSourcesMinimizedPanel();
}

function toggleSourcePanelMiniSources() {
  sourcePanelState.miniSourcesExpanded = !sourcePanelState.miniSourcesExpanded;
  renderSourcesMinimizedPanel();
}

function toggleSourcePanelFullProcesses() {
  sourcePanelState.fullProcessExpanded = !sourcePanelState.fullProcessExpanded;
  renderSourcePanel();
}

function toggleSourcePanelMiniProcesses() {
  sourcePanelState.miniProcessExpanded = !sourcePanelState.miniProcessExpanded;
  renderSourcesMinimizedPanel();
}

export function renderSourcesMinimizedPanel() {
  const panel = document.getElementById('sources-minimized-panel');
  if (!panel) return;
  const opened = panel.querySelector('details.dock-env')?.open;
  const data = panelModel(sourcePanelData());
  panel.innerHTML = renderSourcesPeek(data);
  if (opened && panel.querySelector('.dock-env')) panel.querySelector('.dock-env').open = true;
}

function setSourcePanelMiniFilter(filter = 'all') {
  sourcePanelState.miniFilter = ['all', 'links', 'files', 'git'].includes(filter) ? filter : 'all';
  renderSourcesMinimizedPanel();
}

function syncSourcesMinimizedLayout(open) {
  const panel = document.getElementById('sources-minimized-panel');
  const body = document.body;
  const root = document.documentElement;
  if (!open || !panel) {
    body?.classList.remove('sources-minimized-open');
    root?.style.removeProperty('--sources-minimized-layout-width');
  } else {
    root?.style.removeProperty('--sources-minimized-layout-width');
    body?.classList.add('sources-minimized-open');
  }
  if (typeof window._syncPageViewPositions === 'function') window._syncPageViewPositions();
}

function showSourcesMinimizedPanel() {
  const panel = document.getElementById('sources-minimized-panel');
  const rightPanel = document.getElementById('right-panel');
  if (!panel || rightPanel?.classList.contains('open') || !sourcePanelContextIsActive()) return;
  void loadSourceRuns(sourcePanelActiveSessionId());
  if (!sourcePanelMiniItems('all').length) sourcePanelState.miniFilter = 'all';
  if (sourcePanelState.miniHideTimer) clearTimeout(sourcePanelState.miniHideTimer);
  renderSourcesMinimizedPanel();
  panel.hidden = false;
  panel.classList.remove('is-closing');
  syncSourcesMinimizedLayout(true);
  requestAnimationFrame(() => panel.classList.add('is-visible'));
}

export function hideSourcesMinimizedPanel(options = {}) {
  const panel = document.getElementById('sources-minimized-panel');
  if (!panel) return;
  syncSourcesMinimizedLayout(false);
  panel.classList.remove('is-visible');
  panel.classList.add('is-closing');
  if (sourcePanelState.miniHideTimer) clearTimeout(sourcePanelState.miniHideTimer);
  sourcePanelState.miniHideTimer = setTimeout(() => {
    panel.hidden = true;
    panel.classList.remove('is-closing');
  }, 230);
  if (options.resetFilter !== false) sourcePanelState.miniFilter = 'all';
}

function openFullSourcePanel() {
  if (!sourcePanelContextIsActive()) return;
  void loadSourceRuns(sourcePanelActiveSessionId());
  hideSourcesMinimizedPanel({ resetFilter: false });
  const panel = document.getElementById('right-panel');
  if (panel && !panel.classList.contains('open')) toggleRightPanel();
  setSourcePanelTab('overview');
}

export function refreshSourcePanel() {
  if (!sourcePanelContextIsActive()) {
    hideSourcesMinimizedPanel({ resetFilter: false });
    return;
  }
  const sid = sourcePanelActiveSessionId();
  if (sid) {
    void loadSourceRuns(sid, true);
    loadChatResources({ sessionId: sid, background: true }).catch(() => {});
    loadSourcePanelProject(sid).catch(() => {});
    loadSourcePanelGit(sid).catch(() => {});
    loadSourcePanelProcesses(sid).catch(() => {});
  }
  renderSourcePanel();
}

export function initSourcePanelEdgeReveal() {
  if (window.matchMedia?.('(pointer: coarse)').matches) return;
  let revealTimer = null;
  const cancel = () => {
    if (revealTimer) clearTimeout(revealTimer);
    revealTimer = null;
  };
  document.addEventListener('pointermove', (event) => {
    if (event.pointerType && event.pointerType !== 'mouse') return cancel();
    const atRightEdge = event.clientX >= window.innerWidth - 10;
    const rightPanel = document.getElementById('right-panel');
    if (!atRightEdge || rightPanel?.classList.contains('open') || !sourcePanelContextIsActive()) return cancel();
    if (revealTimer) return;
    revealTimer = setTimeout(() => {
      revealTimer = null;
      showSourcesMinimizedPanel();
    }, 120);
  }, { passive: true });
}
window.toggleSources = toggleSources;
window.setSourcePanelChatContext = setSourcePanelChatContext;
window.loadChatResources = loadChatResources;
window.filterChatResources = filterChatResources;
window.setChatResourcesExpanded = setChatResourcesExpanded;
window.openChatResourceFile = openChatResourceFile;
window.setSourcePanelTab = setSourcePanelTab;
window.setSourcePanelScope = setSourcePanelScope;
window.refreshSourcePanel = refreshSourcePanel;
window.toggleSourcePanelFilter = toggleSourcePanelFilter;
window.filterSourcePanel = filterSourcePanel;
window.clearSourcePanelFilter = clearSourcePanelFilter;
window.openSourcePanelItem = openSourcePanelItem;
window.openSourcePanelProcess = openSourcePanelProcess;
window.openSourcePanelWork = openSourcePanelWork;
window.openCodingWorkspace = openCodingWorkspace;
window.closeCodingWorkspace = closeCodingWorkspace;
window.openSourcePanelUrl = openSourcePanelUrl;
window.copySourcePanelText = copySourcePanelText;
window.toggleSourcePanelMiniFilter = toggleSourcePanelMiniFilter;
window.setSourcePanelMiniFilter = setSourcePanelMiniFilter;
window.showSourcesMinimizedPanel = showSourcesMinimizedPanel;
window.hideSourcesMinimizedPanel = hideSourcesMinimizedPanel;
window.openFullSourcePanel = openFullSourcePanel;
