// Mobile shell — header, drawer, bottom tabbar. Pure DOM helpers.
import { mobileNavTabs, mobileDrawerItems } from './mobile-data.js';
import { ensureMobileShellStyles } from './mobile-style-owners.js';
import { initMobileStatusBarTheme } from './mobile-status-bar-theme.js';
import { timeAgo } from '../utils.js';
const isCanvasMarkdown = ext => ext === 'md' || ext === 'markdown';
let shareFileCache, shareOrDownloadFile;
let shareModulePromise;
const loadShareModule = () => shareModulePromise ||= import('../share-file-cache.js').then(m => {
  ({ shareFileCache, shareOrDownloadFile } = m);
});
import { bindMobileThemePicker } from './mobile-theme-picker.js';
let drawerMorphModule;
const loadDrawerMorph = () => drawerMorphModule ||= import('./mobile-drawer-search-morph.js').catch(error => { drawerMorphModule = null; throw error; });
import { projectView, drawerProjectPeer, projectOrderPayload, applyProjectOrder } from './mobile-drawer-projects.js';
import { resolveDrawerActiveRun } from './mobile-turn-lifecycle.js';
import { initMobileModelBadge, mobileModelBadgeSeedLabel, attachMobileButtonHaptic, attachMobileHapticGestureSurface, disposeMobileHapticGestureSurfaces, pmHaptic } from './mobile-model-badge.js';
import { mobileGatewayFetch, loadMobilePinnedSessions, buildWorkspaceCanvasUrl, attachMobileSessionToProject, detachMobileSessionFromProject, createMobileProject, updateMobileProject } from './mobile-api.js';
async function loadProjectFields() {
  try { return await import('../chat/project-folder-field.js'); }
  catch { window.pmToast?.('Could not load project settings. Try again.', 'error'); }
}
import { initHarnessSidebar, harnessProjectsHtml, harnessFilterButtonHtml, isSessionVisibleForHarnessFilter, isHarnessVisible } from '../chat/external-agent-sidebar.js';
import {
  chatTargetOf, getGateway, isCurrentGateway,
  gatewayDisplayName, getGatewayFilter, filterGatewayEntries,
  setGatewayFilter,
  loadGatewayCatalog, loadGatewayViews,
  gatewayStatusLabel,
  isMobileGatewayCatalogEnabled,
  gatewayFetchJson,
  refreshGatewayStatuses,
  onGatewayCatalogChanged,
  parseTargetNamespacedId,
  targetNamespacedId,
} from './mobile-gateway-catalog.js';

import { computerMark, computerGlyph, refreshIcons } from '../features/computers/identity.js';
export function refreshComputerIcons() {
  for (const entry of loadGatewayCatalog()) void refreshIcons(entry.gatewayId, path => gatewayFetchJson(entry, path));
}
ensureMobileShellStyles();
initMobileStatusBarTheme();

// ── Pinned sessions ───────────────────────────────────────────────────────────
// The gateway's session.pinnedAt field is the durable source of truth. The
// local list remains as an optimistic cache and as a migration source for
// clients that pinned chats before server-backed pinning was wired up.
const PM_PINNED_SESSIONS_KEY = 'pm_mobile_pinned_sessions';
const PM_PINNED_SESSIONS_MIGRATED_KEY = 'pm_mobile_pinned_sessions_server_migrated_v1';
let _pinnedSessionMigrationPromise = null;
let _drawerPinnedSessions = null;
let _drawerProjects = [];
const _projectSnapshots = new Map();
let _projectScope = '';
function _currentProjectScope() {
  if (!isMobileGatewayCatalogEnabled()) return `origin:${window.__pmMobileActiveGatewayOrigin || location.origin}`;
  return JSON.stringify(filterGatewayEntries().map(entry => [entry.gatewayId, entry.origin, entry.computers]));
}
function _clearDrawerProjects() {
  ++_drawerSearchSeq;
  clearTimeout(_drawerSearchTimer);
  _projectSnapshots.clear();
  _drawerProjects = [];
  _drawerPinnedSessions = null;
  _projectScope = '';
  for (const id of ['#pm-drawer-project-list', '#pm-drawer-pinned-list', '#pm-mobile-session-list', '#pm-mobile-search-list']) {
    _drawerEl?.querySelector(id)?.replaceChildren();
  }
}
window.addEventListener('pm-device-revoked', _clearDrawerProjects);

const _drawerExpandedProjectIds = new Set();

function _getPinnedSessionIds() {
  try {
    const raw = localStorage.getItem(PM_PINNED_SESSIONS_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter(Boolean) : [];
  } catch { return []; }
}

function _savePinnedSessionIds(ids) {
  try { localStorage.setItem(PM_PINNED_SESSIONS_KEY, JSON.stringify(ids)); } catch {}
}

function _isProjectPinned(project) {
  return Number(project?.pinnedAt || 0) > 0;
}

async function _toggleProjectPin(project) {
  if (!project?.id) return false;
  const result = await _projectRequest(project.id, {
    method: 'PATCH',
    body: JSON.stringify({ pinned: !_isProjectPinned(project) }),
  });
  project.pinnedAt = Number((result?.project || result)?.pinnedAt || 0) || null;
  return _isProjectPinned(project);
}

async function _loadDrawerProjects(request = mobileGatewayFetch) {
  try {
    const data = await request('/api/projects');
    const rows = Array.isArray(data) ? data : data?.projects;
    if (!Array.isArray(rows) || rows.some(p => !p?.id || (p.sessions != null && !Array.isArray(p.sessions)))) return null;
    return rows;
  } catch (err) {
    console.warn('[mobile drawer] Failed to load projects', err);
    return null;
  }
}

function _isPinned(sessionId) {
  const id = String(sessionId || '');
  if (!id) return false;
  const cached = _findCachedDrawerSession(id);
  return Number(cached?.pinnedAt || 0) > 0 || _getPinnedSessionIds().includes(id);
}

function _setLocalPinned(sessionId, pinned) {
  const id = String(sessionId || '');
  if (!id) return;
  const ids = _getPinnedSessionIds();
  const idx = ids.indexOf(id);
  if (pinned && idx < 0) ids.unshift(id);
  if (!pinned && idx >= 0) ids.splice(idx, 1);
  _savePinnedSessionIds(ids);
}

function _findCachedDrawerSession(sessionId) {
  const id = String(sessionId || '');
  if (!id) return null;
  const states = [_drawerSessionPaging?.all, _drawerSessionPaging?.settled, { sessions: _drawerPinnedSessions }];
  for (const state of states) {
    const found = (Array.isArray(state?.sessions) ? state.sessions : []).find((session) => String(session?.id || '') === id);
    if (found) return found;
  }
  return null;
}

function _setCachedSessionPinned(sessionId, pinnedAt) {
  const id = String(sessionId || '');
  if (!id) return;
  const states = [_drawerSessionPaging?.all, _drawerSessionPaging?.settled, { sessions: _drawerPinnedSessions }];
  for (const state of states) {
    for (const session of Array.isArray(state?.sessions) ? state.sessions : []) {
      if (String(session?.id || '') === id) session.pinnedAt = Number(pinnedAt || 0) || null;
    }
  }
}

function _legacyPinsMigrated() {
  try { return localStorage.getItem(PM_PINNED_SESSIONS_MIGRATED_KEY) === '1'; }
  catch { return false; }
}

async function _migrateLegacyPinnedSessionsToServer() {
  if (_legacyPinsMigrated()) return;
  if (_pinnedSessionMigrationPromise) return _pinnedSessionMigrationPromise;
  _pinnedSessionMigrationPromise = (async () => {
    const ids = _getPinnedSessionIds();
    if (ids.length) {
      const results = await Promise.allSettled(ids.map((id) => _mobileSessionRequest(id, '', {
        method: 'PATCH',
        body: JSON.stringify({ pinned: true }),
      })));
      if (results.some((result) => result.status === 'rejected')) return;
    }
    try { localStorage.setItem(PM_PINNED_SESSIONS_MIGRATED_KEY, '1'); } catch {}
  })().finally(() => { _pinnedSessionMigrationPromise = null; });
  return _pinnedSessionMigrationPromise;
}

function _syncPinnedCacheFromSessions(sessions) {
  const rows = Array.isArray(sessions) ? sessions : [];
  const ids = new Set(_getPinnedSessionIds());
  const authoritative = _legacyPinsMigrated();
  for (const session of rows) {
    const id = String(session?.id || '');
    if (!id) continue;
    if (Number(session?.pinnedAt || 0) > 0) ids.add(id);
    else if (authoritative) ids.delete(id);
  }
  _savePinnedSessionIds(Array.from(ids));
}

// Resolve the row's own computer on every request, including after a sheet
// has been open for a while. Never substitute the foreground chat's target.
function _drawerRequest(gatewayId) {
  if (!gatewayId) return mobileGatewayFetch;
  return async (path, options) => {
    const target = getGateway(gatewayId);
    if (!target) throw new Error('This chat’s gateway is unavailable. Reconnect it before trying again.');
    if (target.execution?.enabled !== true) {
      throw new Error('Remote execution is not enabled for this gateway target. Refresh the gateway connection and try again.');
    }
    return gatewayFetchJson(target, path, options);
  };
}

function _drawerTarget(id) {
  const parsed = parseTargetNamespacedId(id);
  return { id: parsed?.targetId || id, request: _drawerRequest(parsed?.gatewayId) };
}

function _mobileSessionRequest(sessionId, suffix = '', options = {}) {
  const { id, request } = _drawerTarget(String(sessionId || '').trim());
  if (!id) throw new Error('Session id required.');
  return request(`/api/sessions/${encodeURIComponent(id)}${suffix}`, options);
}

function _projectRequest(projectId, options, suffix = '') {
  const { id, request } = _drawerTarget(projectId);
  return request(`/api/projects/${encodeURIComponent(id)}${suffix}`, options);
}

export function isMobileChatPinned(sessionId) {
  return _isPinned(sessionId);
}

export async function toggleMobileChatPin(sessionId) {
  return _togglePin(sessionId);
}

async function _togglePin(sessionId) {
  const id = String(sessionId || '');
  if (!id) return false;
  const wasPinned = _isPinned(id);
  const nextPinned = !wasPinned;
  _setLocalPinned(id, nextPinned);
  _setCachedSessionPinned(id, nextPinned ? Date.now() : null);
  try {
    const result = await _mobileSessionRequest(id, '', {
      method: 'PATCH',
      body: JSON.stringify({ pinned: nextPinned }),
    });
    const pinnedAt = Number(result?.session?.pinnedAt || 0) || null;
    _setLocalPinned(id, !!pinnedAt);
    _setCachedSessionPinned(id, pinnedAt);
    return !!pinnedAt;
  } catch (err) {
    _setLocalPinned(id, wasPinned);
    _setCachedSessionPinned(id, wasPinned ? Date.now() : null);
    throw err;
  }
}

function _setCachedSessionUnread(sessionId, unread, mobileLastReadAt = null) {
  const id = String(sessionId || '');
  if (!id) return;
  const patch = { mobileUnread: unread === true };
  if (mobileLastReadAt !== null) patch.mobileLastReadAt = mobileLastReadAt;
  _patchDrawerSessionState(id, patch);
}

async function _markSessionUnread(sessionId) {
  const id = String(sessionId || '').trim();
  if (!id) return null;
  const result = await _mobileSessionRequest(id, '/mobile-unread', {
    method: 'POST',
    body: JSON.stringify({}),
  });
  const updated = result?.session || null;
  if (updated) _setCachedSessionUnread(id, updated.mobileUnread === true, Number(updated.mobileLastReadAt || 0));
  return updated;
}

// Small SVG icon set inlined so we don't depend on external icon loaders for this view.
export const ICONS = {
  menu:      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="4" y1="7"  x2="20" y2="7"/><line x1="4" y1="12" x2="20" y2="12"/><line x1="4" y1="17" x2="14" y2="17"/></svg>',
  gear:      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/></svg>',
  bell:      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9"/><path d="M13.7 21a2 2 0 0 1-3.4 0"/></svg>',
  shield:    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3 20 6v5c0 5-3.4 8.7-8 10-4.6-1.3-8-5-8-10V6z"/><path d="m9 12 2 2 4-4"/></svg>',
  back:      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 18 9 12 15 6"/></svg>',
  chat:      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>',
  mic:       '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 10a7 7 0 0 0 14 0M12 17v4M8 21h8"/></svg>',
  clipboard: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="8" y="3" width="8" height="4" rx="1"/><path d="M8 5H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-2"/></svg>',
  spark:     '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 3"/><path d="M19 5l1 1M5 5l-1 1"/></svg>',
  starburst: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.55" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2.5v19M2.5 12h19M5.3 5.3l13.4 13.4M18.7 5.3 5.3 18.7"/><path d="m12 7.4 1.25 3.35L16.6 12l-3.35 1.25L12 16.6l-1.25-3.35L7.4 12l3.35-1.25L12 7.4Z"/></svg>',
  calendar:  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="17" rx="2"/><line x1="3" y1="9" x2="21" y2="9"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="16" y1="2" x2="16" y2="6"/></svg>',
  users:     '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75"/></svg>',
  person:    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/></svg>',
  robot:     '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="7" width="16" height="12" rx="3"/><circle cx="9" cy="13" r="1.4"/><circle cx="15" cy="13" r="1.4"/><line x1="12" y1="3" x2="12" y2="7"/><line x1="2" y1="13" x2="4" y2="13"/><line x1="20" y1="13" x2="22" y2="13"/></svg>',
  doc:       '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><polyline points="9 13 12 16 17 11"/></svg>',
  plug:      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 2v6"/><path d="M15 2v6"/><path d="M6 8h12v4a6 6 0 0 1-12 0z"/><path d="M12 18v4"/></svg>',
  dots:      '<svg viewBox="0 0 24 24" fill="currentColor"><circle cx="5" cy="12" r="1.7"/><circle cx="12" cy="12" r="1.7"/><circle cx="19" cy="12" r="1.7"/></svg>',
  compose:   '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L8 18l-4 1 1-4Z"/></svg>',
  chev:      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"/></svg>',
  fork:      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="6" cy="6" r="2"/><circle cx="18" cy="6" r="2"/><circle cx="12" cy="18" r="2"/><path d="M6 8v2a4 4 0 0 0 4 4h2"/><path d="M18 8v2a4 4 0 0 1-4 4h-2"/><path d="M12 14v2"/></svg>',
  refresh:   '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="23 4 23 10 17 10"/><polyline points="1 20 1 14 7 14"/><path d="M3.5 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.65 4.36A9 9 0 0 0 20.5 15"/></svg>',
  flash:     '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M13 2 4 14h6l-1 8 9-12h-6z"/></svg>',
  plus:      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>',
  folder:    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7.5a2 2 0 0 1 2-2h4l1.7 2H19a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><path d="M3 9.5h18"/></svg>',
  x:         '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>',
  play:      '<svg viewBox="0 0 24 24" fill="currentColor"><polygon points="6 4 20 12 6 20 6 4"/></svg>',
  pause:     '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="6" y="5" width="4" height="14"/><rect x="14" y="5" width="4" height="14"/></svg>',
  trash:     '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-2 14a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6M14 11v6"/></svg>',
  unread:    '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="12" cy="12" r="7"/></svg>',
  clock:     '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><polyline points="12 7 12 12 15 14"/></svg>',
  paperclip: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21.4 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66L9.41 17.41a2 2 0 0 1-2.83-2.83l8.49-8.49"/></svg>',
  send:      '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M3 11l18-8-8 18-2-8-8-2z"/></svg>',
  micSmall:  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 10a7 7 0 0 0 14 0M12 17v4"/></svg>',
  keyboard:  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="M6 9h.01M9 9h.01M12 9h.01M15 9h.01M18 9h.01M6 13h.01M9 13h.01M12 13h.01M15 13h3"/></svg>',
  volume:    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 5 6 9H3v6h3l5 4V5z"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/><path d="M18.5 5.5a9 9 0 0 1 0 13"/></svg>',
  pin:       '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 17v5"/><path d="M9 2h6l-1 6 4 4-3 3H9l-3-3 4-4z"/></svg>',
  brain:     '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 3a3 3 0 0 0-3 3v12a3 3 0 0 0 5 2 3 3 0 0 0 5-2V6a3 3 0 0 0-5-2 3 3 0 0 0-2-1z"/></svg>',
  monitor:   '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="13" rx="2"/><path d="M8 21h8M12 17v4"/></svg>',
  globe:     '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M3 12h18"/><path d="M12 3a14 14 0 0 1 0 18"/><path d="M12 3a14 14 0 0 0 0 18"/></svg>',
  upload:    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>',
  check:     '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>',
  target:    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5"/><circle cx="12" cy="12" r="1.6" fill="currentColor"/></svg>',
  moon:      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.8A8.5 8.5 0 1 1 11.2 3a6.8 6.8 0 0 0 9.8 9.8z"/></svg>',
  sun:       '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>',
  image:     '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="10" r="2"/><path d="M21 16l-5-5-9 9"/></svg>',
  camera:    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 8h3l1.5-2h7L17 8h3a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2Z"/><circle cx="12" cy="14" r="3.5"/></svg>',
  video:     '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="6" width="13" height="12" rx="2"/><path d="M16 10l5-3v10l-5-3z"/></svg>',
  layers:    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l9 5-9 5-9-5z"/><path d="M3 13l9 5 9-5"/><path d="M3 18l9 5 9-5"/></svg>',
  preset:    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="12 2 14.9 8.6 22 9.3 16.6 14 18.2 21 12 17.4 5.8 21 7.4 14 2 9.3 9.1 8.6 12 2"/></svg>',
  download:  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>',
  eye:       '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8S1 12 1 12z"/><circle cx="12" cy="12" r="3"/></svg>',
  hf:        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="M8 3v4M16 3v4M3 11h18"/></svg>',
  wand:      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 4V2M15 16v-2M8 9h2M20 9h2M17.8 11.8L19 13M17.8 6.2L19 5M3 21l9-9"/></svg>',
};

export function icon(name, cls = '') {
  return `<span class="pm-i ${cls}" aria-hidden="true">${ICONS[name] || ''}</span>`;
}

export function escapeHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

export function el(html) {
  const t = document.createElement('template');
  t.innerHTML = String(html).trim();
  return t.content.firstElementChild;
}

let _drawerEl = null;
let _scrimEl = null;
let _drawerSearch = '';
let _drawerSearchTimer = null;
let _drawerSearchSeq = 0;
let _drawerSearchMorph = null;
let _tabResizeHandlerBound = false;
let _drawerCallbacks = null;
let _shellActiveTab = null;
let _shellOnNavigate = null;
let _drawerRefreshing = false;
let _drawerRenderInFlight = 0;
let _drawerGatewayHeartbeatTimer = null;
let _drawerGatewayStatusProbeInFlight = false;
const _drawerKnownGatewayStatus = new Map();
let _drawerRenderDeferTimer = null;
let _drawerRenderSeq = 0;
let _drawerStateCache = null;
let _drawerPinnedCollapsed = false;
let _drawerProjectsCollapsed = true;
let _mobileNoSelectGuardInstalled = false;
let _drawerGatewayFilterCleanup = null;
let _drawerSwipeCleanup = null;
const PM_DRAWER_PRIORITY_KEY = 'pm_mobile_drawer_priority_v1';
const PM_PINNED_MANUAL_ORDER_KEY = 'pm_mobile_pinned_manual_order_v1';
let _drawerPriorityMode = (() => {
  try { return localStorage.getItem(PM_DRAWER_PRIORITY_KEY) === '1'; } catch { return false; }
})();
// Long-press "lift": the held row floats above the blurred scrim; holding and
// dragging it (instead of tapping the popover) reorders it within its list.
let _sessLift = null;
let _sessLiftGlobalInstalled = false;
const PM_DRAWER_REFRESH_TTL_MS = 30_000;
const PM_DRAWER_GATEWAY_HEARTBEAT_MS = 15_000;
const PM_DRAWER_SWIPE_EDGE_PX = 28;
const PM_DRAWER_SWIPE_TRIGGER_PX = 72;
const PM_NO_SELECT_INTERACTIVE_SELECTOR = [
  'button',
  '[role="button"]',
  '[data-action]',
  '[data-route]',
  '[data-tab]',
  '.pm-tab',
  '.pm-icon-btn',
  '.pm-drawer-item',
  '.pm-drawer-new-chat',
  '.pm-drawer-search-toggle',
  '.pm-session-row',
  '.pm-channel-card',
  '.pm-command-action',
  '.pm-command-chip',
  '.pm-mobile-queued-text',
  '.pm-mobile-queued-icon',
  '.pm-scroll-latest',
  '.pm-main-plan-pill',
  '.pm-background-spawn-pill',
  '.pm-background-spawn-close',
  '.pm-background-spawn-summary',
  '.pm-msg-action',
  '.pm-msg-lp-btn',
].join(',');

function _isEditableTarget(target) {
  return !!target?.closest?.('input, textarea, select, [contenteditable=""], [contenteditable="true"], .pm-composer-input, .pm-mobile-edit-input, .pm-drawer-search input');
}

function _installMobileNoSelectGuard() {
  if (_mobileNoSelectGuardInstalled) return;
  _mobileNoSelectGuardInstalled = true;
  const suppress = (ev) => {
    if (!document.body?.classList?.contains('pm-mobile-active')) return;
    if (_isEditableTarget(ev.target)) return;
    const interactive = ev.target?.closest?.(PM_NO_SELECT_INTERACTIVE_SELECTOR);
    if (!interactive) return;
    ev.preventDefault();
    ev.stopPropagation();
  };
  document.addEventListener('selectstart', suppress, true);
  document.addEventListener('contextmenu', suppress, true);
}

// Interactive drawer swipe. Opening starts from the left edge of the chat;
// closing starts anywhere on the open drawer. The drawer and the chat shell
// follow the finger 1:1 and settle open or closed based on distance and
// release velocity, like a native iOS sidebar. Mostly-vertical gestures stay
// native so scrolling chats and the drawer list is unaffected.
function _wireDrawerSwipeGesture() {
  _drawerSwipeCleanup?.();
  _drawerSwipeCleanup = null;

  const DECIDE_PX = 10;
  const FLICK_VELOCITY = 0.35; // px per ms
  let gesture = null;
  let suppressClickUntil = 0;
  let settleTimer = null;

  const viewportWidth = () => Math.max(1, window.innerWidth || document.documentElement.clientWidth || 390);
  const appEl = () => document.getElementById('pm-app');
  const movingEls = () => [_drawerEl, appEl()].filter(Boolean);

  const clearInline = () => {
    movingEls().forEach((node) => {
      node.style.transition = '';
      node.style.transform = '';
      node.style.opacity = '';
      node.style.pointerEvents = '';
    });
  };

  // Batch drag writes to one per frame; iOS can deliver several touchmoves
  // per frame and synchronous style writes on each one make the drag judder.
  let progressFrame = 0;
  let pendingProgress = null;
  const scheduleProgress = (progress) => {
    pendingProgress = progress;
    if (progressFrame) return;
    progressFrame = requestAnimationFrame(() => {
      progressFrame = 0;
      if (pendingProgress != null) applyProgress(pendingProgress);
      pendingProgress = null;
    });
  };
  const flushProgress = () => {
    if (progressFrame) cancelAnimationFrame(progressFrame);
    progressFrame = 0;
    pendingProgress = null;
  };

  // A rightward swipe inside content that can still scroll left belongs to
  // that content (code blocks, tables, carousels), not to the drawer.
  const insideLeftScrollable = (target) => {
    for (let node = target; node && node !== document.body && node.nodeType === 1; node = node.parentElement) {
      if (node.scrollWidth > node.clientWidth + 1 && node.scrollLeft > 0) {
        const ox = getComputedStyle(node).overflowX;
        if (ox === 'auto' || ox === 'scroll') return true;
      }
    }
    return false;
  };

  const applyProgress = (progress) => {
    const p = Math.max(0, Math.min(1, progress));
    const app = appEl();
    if (_drawerEl) {
      _drawerEl.style.transition = 'none';
      _drawerEl.style.opacity = '1';
      _drawerEl.style.pointerEvents = 'auto';
      _drawerEl.style.transform = `translate3d(${(p - 1) * 100}%, 0, 0)`;
    }
    if (app) {
      app.style.transition = 'none';
      app.style.transform = `translate3d(${p * viewportWidth()}px, 0, 0)`;
    }
  };

  const settle = (open, velocity = 0) => {
    flushProgress();
    const remaining = open ? 1 - (gesture?.progress ?? 0) : (gesture?.progress ?? 1);
    const speed = Math.max(0.9, Math.abs(velocity));
    const duration = Math.round(Math.max(150, Math.min(300, (remaining * viewportWidth()) / speed)));
    const ease = 'cubic-bezier(.22,.74,.22,1)';
    movingEls().forEach((node) => { node.style.transition = `transform ${duration}ms ${ease}, opacity 180ms ease`; });
    if (_drawerEl) _drawerEl.style.transform = open ? 'translate3d(0, 0, 0)' : 'translate3d(-100%, 0, 0)';
    const app = appEl();
    if (app) app.style.transform = open ? `translate3d(${viewportWidth()}px, 0, 0)` : 'translate3d(0, 0, 0)';
    const wasOpen = document.body.classList.contains('pm-mobile-drawer-open');
    if (open && !wasOpen) openDrawer();
    if (!open && wasOpen) closeDrawer();
    if (open !== wasOpen) pmHaptic(8);
    clearTimeout(settleTimer);
    settleTimer = setTimeout(clearInline, duration + 40);
  };

  const onTouchStart = (event) => {
    gesture = null;
    if (event.touches?.length !== 1 || !_drawerEl) return;
    if (_sessLift || document.documentElement.classList.contains('pm-session-context-open')) return;
    if (document.getElementById('pm-msheet')?.classList.contains('open')) return;
    const target = event.target;
    if (_isEditableTarget(target)) return;
    if (target?.closest?.('.pm-drawer-gateway-pills, .pm-reasoning-control, input[type="range"]')) return;
    const touch = event.touches[0];
    const drawerOpen = document.body.classList.contains('pm-mobile-drawer-open');
    const edge = Math.max(24, Math.min(44, viewportWidth() * 0.09));
    const fromEdge = !drawerOpen && touch.clientX <= edge;
    if (drawerOpen && !_drawerEl.contains(target)) return;
    if (!drawerOpen && !fromEdge) {
      // Open from anywhere on the page (like iOS back-swipe apps), except where
      // a horizontal drag already means something else.
      if (target?.closest?.('.pm-tabbar, .pm-msheet, #pm-msheet, [role="dialog"], [data-pm-no-drawer-swipe], .pm-composer, input[type="range"]')) return;
      if (document.querySelector('.pm-haptic-gesture-surface:not(.pm-tabbar-haptic-gesture-surface)')?.contains?.(target)) return;
      if (insideLeftScrollable(target)) return;
    }
    const now = performance.now();
    gesture = {
      fromEdge,
      mode: drawerOpen ? 'close' : 'open',
      startX: touch.clientX,
      startY: touch.clientY,
      locked: false,
      progress: drawerOpen ? 1 : 0,
      samples: [{ x: touch.clientX, t: now }],
    };
  };

  const onTouchMove = (event) => {
    if (!gesture || event.touches?.length !== 1) return;
    if (_sessLift) { gesture = null; return; }
    const touch = event.touches[0];
    const dx = touch.clientX - gesture.startX;
    const dy = touch.clientY - gesture.startY;
    if (!gesture.locked) {
      if (Math.abs(dx) < DECIDE_PX && Math.abs(dy) < DECIDE_PX) return;
      const wrongWay = gesture.mode === 'open' ? dx <= 0 : dx >= 0;
      // Edge and close drags accept up to ~42deg; a mid-page open must be
      // clearly horizontal (~27deg) so diagonal scrolls never grab the drawer.
      const maxSlope = gesture.mode === 'open' && !gesture.fromEdge ? 0.5 : 0.9;
      if (Math.abs(dy) > Math.abs(dx) * maxSlope || wrongWay) { gesture = null; return; }
      gesture.locked = true;
      gesture.startX = touch.clientX - Math.sign(dx) * DECIDE_PX;
      clearTimeout(settleTimer);
      // A drawer drag must never become a row long-press or a text selection.
      document.documentElement.classList.remove('pm-session-long-press-pending');
      try { window.getSelection?.()?.removeAllRanges(); } catch {}
    }
    if (event.cancelable) event.preventDefault();
    const shift = (touch.clientX - gesture.startX) / viewportWidth();
    gesture.progress = gesture.mode === 'open' ? shift : 1 + shift;
    scheduleProgress(gesture.progress);
    const now = performance.now();
    gesture.samples.push({ x: touch.clientX, t: now });
    while (gesture.samples.length > 2 && now - gesture.samples[0].t > 90) gesture.samples.shift();
  };

  const releaseVelocity = () => {
    const samples = gesture?.samples || [];
    if (samples.length < 2) return 0;
    const first = samples[0];
    const last = samples[samples.length - 1];
    const dt = Math.max(1, last.t - first.t);
    return (last.x - first.x) / dt;
  };

  const onTouchEnd = () => {
    if (!gesture) return;
    if (gesture.locked) {
      const v = releaseVelocity();
      const p = gesture.progress;
      const open = v > FLICK_VELOCITY ? true
        : v < -FLICK_VELOCITY ? false
        : p >= 0.5;
      suppressClickUntil = Date.now() + 400;
      settle(open, v);
    }
    gesture = null;
  };

  const onTouchCancel = () => {
    if (gesture?.locked) settle(gesture.mode === 'close');
    gesture = null;
  };

  const onClick = (event) => {
    if (Date.now() >= suppressClickUntil) return;
    suppressClickUntil = 0;
    event.preventDefault();
    event.stopPropagation();
  };

  document.addEventListener('touchstart', onTouchStart, { capture: true, passive: true });
  document.addEventListener('touchmove', onTouchMove, { capture: true, passive: false });
  document.addEventListener('touchend', onTouchEnd, { capture: true, passive: true });
  document.addEventListener('touchcancel', onTouchCancel, { capture: true, passive: true });
  document.addEventListener('click', onClick, true);

  // iOS can suspend a swipe without touchcancel. A leftover transform makes
  // the transcript, not the viewport, the fixed tab bar's containing block.
  const resetSwipe = () => {
    gesture = null;
    suppressClickUntil = 0;
    clearTimeout(settleTimer);
    flushProgress();
    clearInline();
  };
  const onVisibility = () => { if (document.hidden) resetSwipe(); };
  window.addEventListener('pagehide', resetSwipe);
  document.addEventListener('visibilitychange', onVisibility);
  _drawerSwipeCleanup = () => {
    window.removeEventListener('pagehide', resetSwipe);
    document.removeEventListener('visibilitychange', onVisibility);
    document.removeEventListener('touchstart', onTouchStart, true);
    document.removeEventListener('touchmove', onTouchMove, true);
    document.removeEventListener('touchend', onTouchEnd, true);
    document.removeEventListener('touchcancel', onTouchCancel, true);
    document.removeEventListener('click', onClick, true);
    resetSwipe();
  };
}
export async function refreshMobileDrawerSessions({ force = false } = {}) {
  if (!_drawerEl || !_drawerCallbacks || window.__pmMobilePairingActive || !_isDrawerOpen()) return;
  if (_drawerSearch) return;
  if (_drawerRefreshing && !force) return;
  _drawerRefreshing = true;
  try {
    const state = _drawerPageStateFor();
    const freshEnough = state.initialized
      && Number(state.loadedAt || 0) > 0
      && Date.now() - Number(state.loadedAt || 0) < PM_DRAWER_REFRESH_TTL_MS;
    // Gateway-backed session lists are liveness-sensitive. Re-run the target
    // probes whenever the drawer is reopened so an offline computer cannot
    // leave its old chats selectable from the cache.
    const gatewayAware = isMobileGatewayCatalogEnabled() && loadGatewayCatalog().length > 0;
    if (!force && freshEnough && !gatewayAware) return;
    _resetDrawerPageState();
    refreshComputerIcons();
    await _renderDrawerSessions(_drawerCallbacks);
  } catch (err) {
    console.warn('[mobile drawer] refresh failed', err);
  } finally {
    _drawerRefreshing = false;
  }
}

// Drag-down-to-refresh for the drawer session list (mobile-drawer-pull-refresh.js).
// Rebound to each new drawer: createMobileShell builds a new drawer whenever
// #mobile-root was cleared, and a module-wide "already bound" flag left every
// later drawer without the gesture.
let _drawerPullRefreshCleanup = null;
async function _wireDrawerPullToRefresh() {
  _drawerPullRefreshCleanup?.();
  _drawerPullRefreshCleanup = null;
  const drawer = _drawerEl;
  if (!drawer) return;
  const gestures = await import('./mobile-drawer-pull-refresh.js').catch(() => null);
  if (!gestures || drawer !== _drawerEl || _drawerPullRefreshCleanup) return;
  _drawerPullRefreshCleanup = gestures.attachDrawerPullToRefresh(drawer, {
    isEnabled: () => !_drawerSearch && _isDrawerOpen() && !window.__pmMobilePairingActive,
    onRefresh: () => refreshMobileDrawerSessions({ force: true }),
  });
}

const PM_DRAWER_STATE_KEY = 'pm_mobile_drawer_sessions_view';
const PM_DRAWER_LAYOUT_STATE_KEY = 'pm_mobile_drawer_layout_v1';
const PM_DRAWER_SESSION_STATE_KEY = 'pm_mobile_drawer_session_state_v1';
const PM_MOBILE_ACTIVE_RUN_KEY = 'pm_mobile_active_chat_run';
const PM_MOBILE_ACTIVE_RUNS_KEY = 'pm_mobile_active_chat_runs';
const PM_DRAWER_SESSION_STATE_ACTIVE_MAX_AGE_MS = 2 * 60 * 60 * 1000;
const PM_DRAWER_SESSION_STATE_MAX_ENTRIES = 400;
const PM_THEME_KEY = 'prometheus_theme';
const PM_ACTIVE_TAB_KEY = 'pm_mobile_active_tab';
const PM_DRAWER_SESSION_PAGE_SIZE = 20;
let _drawerSessionStateCache = null;
let _drawerSessionView = 'active';
const _drawerSessionPaging = {
  all: { sessions: [], total: 0, offset: 0, hasMore: false, loading: false, initialized: false },
  settled: { sessions: [], total: 0, offset: 0, hasMore: false, loading: false, initialized: false },
};

function _newDrawerPageState() {
  return { sessions: [], total: 0, offset: 0, hasMore: false, loading: false, initialized: false, pending: null, loadedAt: 0 };
}

function _drawerPageStateFor() {
  return _drawerSessionPaging[_drawerSessionView === 'settled' ? 'settled' : 'all'];
}

// Refreshes (run-state flips, gateway heartbeats, status events) reset paging
// while the drawer is open. Remember how deep the user had paged so the reload
// restores that many chats instead of collapsing back to the first page.
// The depth is sticky: it is raised the moment Load more is tapped (before the
// page arrives, so a refresh racing the fetch cannot record the old length) and
// survives every rebuild. It only resets when the list itself changes identity
// (gateway filter, drawer view switch) via _clearDrawerKeepDepth().
let _drawerKeepDepth = { all: 0, settled: 0 };
function _raiseDrawerKeepDepth(key, depth) {
  const k = key === 'settled' ? 'settled' : 'all';
  _drawerKeepDepth[k] = Math.max(Number(_drawerKeepDepth[k] || 0), Number(depth || 0));
}
function _clearDrawerKeepDepth() {
  _drawerKeepDepth = { all: 0, settled: 0 };
}
function _resetDrawerPageState() {
  _raiseDrawerKeepDepth('all', _drawerSessionPaging.all?.sessions?.length || 0);
  _raiseDrawerKeepDepth('settled', _drawerSessionPaging.settled?.sessions?.length || 0);
  _drawerSessionPaging.all = _newDrawerPageState();
  _drawerSessionPaging.settled = _newDrawerPageState();
  // Keep the last known pinned list across refreshes. Nulling it made every
  // run-state flip fall back to "pinned chats inside the first page", so older
  // pinned threads vanished until the (slow, often superseded) pinned fetch
  // landed. The fresh fetch replaces it; unpins are filtered via _isPinned.
}

export function invalidateMobileDrawerSessions() {
  _resetDrawerPageState();
  if (_drawerEl?.classList?.contains('open')) {
    refreshMobileDrawerSessions({ force: true }).catch(() => {});
  }
}

function _currentDrawerSessionScope() {
  return 'all';
}

function _isDrawerSideChatSession(session) {
  const id = String(session?.targetSessionId || session?.id || '').trim();
  return /^side_/i.test(id) || session?.sideChat === true || !!String(session?.parentSessionId || '').trim();
}

function _isDrawerBackgroundAgentSession(session) {
  const id = String(session?.targetSessionId || session?.id || '').trim();
  const kind = String(
    session?.kind
      || session?.executionMode
      || session?.agentExecutionMode
      || session?.messageKind
      || '',
  ).trim().toLowerCase();
  return /^background_/i.test(id)
    || session?.backgroundAgent === true
    || !!String(session?.backgroundAgentId || '').trim()
    || String(session?.channel || '').trim().toLowerCase() === 'background_agent'
    || kind === 'background_agent'
    || kind === 'background_task'
    || kind === 'background_agent_run';
}

function _isDrawerHiddenRuntimeSession(session) {
  return _isDrawerSideChatSession(session) || _isDrawerBackgroundAgentSession(session);
}

async function _loadDrawerSessionPage({ loadSessions, reset = false, onGatewayPage, onVerified } = {}) {
  const state = _drawerPageStateFor();
  if (state.loading) return state.pending || state;
  if (!reset && state.initialized && !state.hasMore) return state;
  state.loading = true;
  state.error = '';
  const offset = reset ? 0 : (state.initialized ? state.offset : 0);
  state.pending = (async () => {
    try {
      const loader = loadSessions?.loadPage;
      let page;
      if (typeof loader === 'function') {
        page = await loader({ onGatewayPage, onVerified, limit: PM_DRAWER_SESSION_PAGE_SIZE, offset, offsets: reset ? undefined : state.offsets, state: _drawerSessionView === 'settled' ? 'settled' : 'active' });
      } else if (typeof loadSessions === 'function') {
        const data = await loadSessions({ limit: PM_DRAWER_SESSION_PAGE_SIZE, offset, state: _drawerSessionView === 'settled' ? 'settled' : 'active' });
        const list = Array.isArray(data?.sessions)
          ? data.sessions
          : (Array.isArray(data?.mobile) ? data.mobile : []);
        page = { sessions: list, total: list.length, offset, hasMore: false, gateways: data?.mobilePage?.gateways };
      } else {
        page = { sessions: [], total: 0, offset, hasMore: false };
      }

      if (state !== _drawerPageStateFor()) return state;
      state.projectsResolved ??= new Set();
      state.projectRuns = new Map(page?.gateways?.map(g => [g.gateway.gatewayId, g.activeSessionIds]) || [['', page?.activeSessionIds]]);
      state.offsets = page?.offsets;
      if (page?.gateways) {
        const visible = s => state.projectRuns.has(s.gatewayId);
        state.sessions = state.sessions.filter(visible);
        _drawerPinnedSessions = _drawerPinnedSessions?.filter(visible) || null;
        for (const id of _projectSnapshots.keys()) {
          if (!state.projectRuns.has(id)) { _projectSnapshots.delete(id); state.projectsResolved.delete(id); }
        }
      }
      const incoming = _hydrateDrawerSessionStates(
        (Array.isArray(page?.sessions) ? page.sessions : [])
          .filter((session) => !_isDrawerHiddenRuntimeSession(session)),
      );
      _syncPinnedCacheFromSessions(incoming);
      // Replace provisional first-page rows with the final cross-computer order.
      const merged = reset || !state.initialized ? [] : state.sessions.slice();
      const seen = new Set(merged.map(s => String(s?.id || '')));
      state.unreachable = page?.gateways?.length === 0;
      for (const session of incoming) {
        const id = String(session?.id || '');
        if (!id || seen.has(id)) continue;
        seen.add(id);
        merged.push(session);
      }
      state.sessions = merged;
      const received = page?.sessions?.length || 0;
      state.total = Math.max(merged.length, Math.floor(Number(page?.total || merged.length) || merged.length));
      state.offset = offset + received;
      state.hasMore = page?.hasMore === true || (!page?.offsets && (state.offset < state.total || received >= PM_DRAWER_SESSION_PAGE_SIZE));
      state.initialized = true;
      state.loadedAt = Date.now();
    } catch (err) {
      console.warn('[mobile drawer] Failed to load unified session page', { offset, err });
      state.error = err?.message || 'Could not load sessions.';
      state.initialized = true;
      state.hasMore = false;
    } finally {
      state.loading = false;
      state.pending = null;
    }
    return state;
  })();
  return state.pending;
}


function _getThemeList() {
  // Registry is loaded by both entry documents before the mobile shell.
  // P1 is light; dark is never a compatibility alias for a different palette.
  const list = typeof window.PROM_THEMES_FOR_SURFACE === 'function'
    ? window.PROM_THEMES_FOR_SURFACE('mobile')
    : (window.PROM_THEMES || []);
  return list.map((theme) => ({ ...theme }));
}


function _stopDrawerGatewayHeartbeat() {
  if (_drawerGatewayHeartbeatTimer) clearInterval(_drawerGatewayHeartbeatTimer);
  _drawerGatewayHeartbeatTimer = null;
}

async function _pollDrawerGatewayStatuses() {
  if (!_drawerEl?.classList?.contains('open') || _drawerGatewayStatusProbeInFlight) return;
  if (!isMobileGatewayCatalogEnabled() || !loadGatewayCatalog().length) return;
  const before = new Map(loadGatewayCatalog().map((entry) => [entry.gatewayId, String(entry.status || '')]));
  _drawerGatewayStatusProbeInFlight = true;
  let changed = false;
  try {
    await refreshGatewayStatuses();
    const after = loadGatewayCatalog();
    changed = after.some((entry) => before.get(entry.gatewayId) !== String(entry.status || ''))
      || after.length !== before.size;
  } catch {}
  _drawerGatewayStatusProbeInFlight = false;
  if (changed) invalidateMobileDrawerSessions('gateway-status-heartbeat');
}

function _startDrawerGatewayHeartbeat() {
  _stopDrawerGatewayHeartbeat();
  if (!isMobileGatewayCatalogEnabled() || !loadGatewayCatalog().length) return;
  _drawerGatewayHeartbeatTimer = setInterval(() => {
    _pollDrawerGatewayStatuses().catch(() => {});
  }, PM_DRAWER_GATEWAY_HEARTBEAT_MS);
}

function _resolveTheme(themeId) {
  // Shared registry owns aliases (legacy `light` -> `p1`) and surface filtering
  // (Default Dark is desktop-only), so mobile never invents its own mapping.
  if (typeof window.PROM_RESOLVE_THEME === 'function') return window.PROM_RESOLVE_THEME(themeId, 'mobile');
  const themes = _getThemeList();
  return themes.find((t) => t.id === String(themeId || '')) || themes[0] || { id: 'p1', label: 'Prometheus One', base: 'dark' };
}

function _getTheme() {
  const list = _getThemeList();
  // The document attributes are only first-paint hints. The persisted choice
  // is authoritative on a fresh load; otherwise an early fallback attribute
  // can overwrite a valid blue/purple choice before the mobile shell starts.
  try {
    const saved = typeof window.PROM_READ_SAVED_THEME === 'function'
      ? window.PROM_READ_SAVED_THEME('mobile')
      : localStorage.getItem(PM_THEME_KEY);
    if (saved === 'system') return 'system';
    if (saved) {
      const resolved = _resolveTheme(saved);
      if (list.some((t) => t.id === resolved.id)) return resolved.id;
    }
  } catch {}

  const currentSkin = document.documentElement.getAttribute('data-skin');
  if (list.some((t) => t.id === currentSkin)) return currentSkin;

  return list[0]?.id || 'p1';
}

function _applyMobileTheme(themeId) {
  // The registry persists the choice (`system` stays `system`) and writes attributes.
  const viaRegistry = typeof window.PROM_SET_THEME === 'function';
  const theme = viaRegistry ? window.PROM_SET_THEME(themeId) : _resolveTheme(themeId);
  if (!viaRegistry) {
    if (typeof window.PROM_APPLY_THEME_ATTRIBUTES === 'function') window.PROM_APPLY_THEME_ATTRIBUTES(theme);
    else {
      document.documentElement.setAttribute('data-theme', theme.base === 'light' ? 'light' : 'dark');
      document.documentElement.setAttribute('data-skin', theme.id);
    }
    try { localStorage.setItem(PM_THEME_KEY, theme.id); } catch {}
  }
  // Was an undefined identifier, so the prom-theme-change dispatch below
  // threw (silently caught) on every mobile theme change.
  const resolved = document.documentElement.getAttribute('data-theme') || theme.base || 'dark';

  // Safari paints its translucent top chrome from the document/theme color,
  // not from the nested .pm-app background. Keep that native-composited area
  // synchronized with the active mobile skin.
  try {
    const mobileBg = getComputedStyle(document.documentElement).getPropertyValue('--pm-bg').trim();
    if (mobileBg) {
      document.documentElement.style.backgroundColor = mobileBg;
      document.body.style.backgroundColor = mobileBg;
      const themeMeta = document.querySelector('meta[name="theme-color"]');
      themeMeta?.setAttribute('content', mobileBg);
    }
  } catch {}

  const desktopToggle = document.getElementById('theme-toggle');
  if (desktopToggle) {
    desktopToggle.setAttribute('data-theme-state', resolved);
    const themes = _getThemeList();
    const currentIndex = Math.max(0, themes.findIndex((entry) => entry.id === theme.id));
    const nextTheme = themes[(currentIndex + 1) % themes.length] || themes[0];
    const title = `Theme: ${theme.label} — switch to ${nextTheme?.label || 'Prometheus One'}`;
    desktopToggle.title = title;
    desktopToggle.setAttribute('aria-label', title);
  }

  const mobileToggle = _drawerEl?.querySelector('[data-mobile-theme-toggle]');
  if (mobileToggle) {
    const themes = _getThemeList();
    const currentIndex = Math.max(0, themes.findIndex((entry) => entry.id === theme.id));
    const nextTheme = themes[(currentIndex + 1) % themes.length] || themes[0];
    const title = `Theme: ${theme.label} — switch to ${nextTheme?.label || 'Prometheus One'}`;
    mobileToggle.innerHTML = ICONS.sun;
    mobileToggle.setAttribute('aria-pressed', 'true');
    mobileToggle.setAttribute('aria-label', title);
    mobileToggle.title = title;
    mobileToggle.setAttribute('aria-pressed-label', `Current theme: ${theme.label}`);
    mobileToggle.setAttribute('data-theme-id', theme.id);
  }

  try {
    document.dispatchEvent(new CustomEvent('prom-theme-change', { detail: { id: theme.id, base: resolved } }));
  } catch {}
}

// Settings → Appearance uses the same path as the drawer toggle.
export function applyMobileTheme(themeId) {
  _applyMobileTheme(themeId);
}

// Match system: re-sync the status bar/meta color when the device flips.
document.addEventListener('prom-system-scheme-change', () => {
  setTimeout(() => _applyMobileTheme('system'), 0);
});

// Registry repainted from the stored choice (bfcache restore after Settings,
// app resumed, other tab): re-sync status bar, meta color and toggle labels.
document.addEventListener('prom-theme-change', (event) => {
  if (event?.detail?.reason === 'sync') setTimeout(() => _applyMobileTheme(_getTheme()), 0);
});

function _toggleMobileTheme() {
  const themes = _getThemeList();
  if (!themes.length) {
    _applyMobileTheme('dark');
    return;
  }

  // Preserve registry order, including Match system when it is offered.
  // Step from the theme actually on screen; the persisted choice can be
  // `system` or lag behind, and stepping from a stale base looked like taps
  // stopping after one change.
  const shown = document.documentElement.getAttribute('data-skin');
  const choice = themes.some((theme) => theme.id === shown) ? shown : _getTheme();
  const currentThemeId = themes.some((theme) => theme.id === choice)
    ? choice : _resolveTheme(choice).id;
  const currentIndex = themes.findIndex((t) => t.id === currentThemeId);
  const nextTheme = themes[(currentIndex + 1) % themes.length] || themes[0];
  _applyMobileTheme(nextTheme?.id || 'dark');
}

function _tabIndex(tabId) {
  return Math.max(0, mobileNavTabs.findIndex((tab) => tab.id === tabId));
}

function _rememberActiveTab(activeTab) {
  if (!activeTab) return;
  try { sessionStorage.setItem(PM_ACTIVE_TAB_KEY, activeTab); } catch {}
}

function _lastActiveTab() {
  try { return sessionStorage.getItem(PM_ACTIVE_TAB_KEY) || ''; } catch { return ''; }
}

// ---- Tab-bar magnifying loupe (CSS clip-mask, WebKit-reliable) -------------
// The lens is a pure-CSS effect now: a scaled clone of the icon row clipped to a
// feathered circle that follows --pm-lens-x (see .pm-tab-magnify in mobile.css).
// CSS moves the mask, so there is ZERO per-frame JS during a drag — that keeps
// the slider free and smooth (the old feImage/feDisplacementMap approach didn't
// magnify in iOS WebKit and re-encoding its data-URI every pointermove is what
// made the slider lag and feel like it was locking onto tabs).


// Position the sliding glass pill exactly over a tab button by measuring its
// real layout box. Percentages on `transform: translateX` are relative to the
// element's own width, so we drive `left`/`width` in pixels instead.
function _positionTabIndicator(tabbar, tabId, { animate = true } = {}) {
  if (!tabbar) return;
  const target = tabbar.querySelector(`.pm-tab[data-tab="${tabId}"]`);
  const indicator = tabbar.querySelector('.pm-tab-indicator');
  if (!target || !indicator) return;
  const place = () => {
    const left = target.offsetLeft;
    const width = target.offsetWidth;
    if (!width) return; // ResizeObserver handles the bar becoming visible.
    indicator.style.setProperty('--pm-ind-x', `${left}px`);
    indicator.style.setProperty('--pm-ind-w', `${width}px`);
    // Glue the magnify lens center to the resting pill center.
    const center = left + width / 2;
    tabbar.style.setProperty('--pm-lens-x', `${center}px`);
    const barW = tabbar.offsetWidth;
    tabbar.style.setProperty('--pm-pill-left', `${left}px`);
    tabbar.style.setProperty('--pm-pill-right', `${Math.max(0, barW - (left + width))}px`);
    tabbar.style.setProperty('--pm-pill-span', `${width}px`);
    tabbar.style.setProperty('--pm-lens-r', `${width / 2}px`);
  };
  if (animate) {
    indicator.classList.add('is-moving');
    window.setTimeout(() => indicator.classList.remove('is-moving'), 520);
    window.requestAnimationFrame(place);
  } else {
    // Skip the transition on first paint / resize so it just snaps into place.
    const prev = indicator.style.transition;
    indicator.style.transition = 'none';
    place();
    window.requestAnimationFrame(() => { indicator.style.transition = prev; });
  }
}

// Make the bottom tabbar behave like a slider: the glass pill can be tapped
// (jumps + slides to that tab) or pressed and dragged across the bar, snapping
// to whichever tab you release over. Navigation fires once, on release.
function _wireTabbarSlider(tabbar, { onNavigate, getActiveTab }) {
  let pointerId = null;
  let startX = 0;
  let lastX = 0;
  let lastSliderCenterX = 0;
  let velocity = 0;            // px between the last two pointermove samples
  let dragging = false;
  let pendingTab = null;       // currently highlighted tab during the gesture
  let requestGestureNativeHaptic = null;
  let gestureGeometry = null;
  let dragFrame = 0;
  let pendingDragX = 0;
  // While pressed/dragging the pill swells past the bar so it reads as a lens
  // lifting off the surface (and the icon underneath magnifies via CSS).
  // The active pill should grow a touch farther than the bar itself, like the
  // iOS tab slider's lifted pressed state.
  const PRESS_GROW = 1.22;

  const tabs = () => Array.from(tabbar.querySelectorAll('.pm-tab'));
  const indicator = () => tabbar.querySelector('.pm-tab-indicator');
  const measureTabs = () => {
    const rect = tabbar.getBoundingClientRect();
    return {
      left: rect.left,
      width: rect.width,
      items: tabs().map((element) => {
        const left = element.offsetLeft;
        const width = element.offsetWidth;
        return { element, left, width, center: left + width / 2 };
      }),
    };
  };
  const geometry = () => gestureGeometry || measureTabs();
  const geometryFor = (element) => geometry().items.find((item) => item.element === element);

  // Nearest tab to a clientX, by horizontal centre distance.
  const tabAtX = (clientX) => {
    const measured = geometry();
    const x = clientX - measured.left;
    let best = null;
    let bestDist = Infinity;
    for (const item of measured.items) {
      const d = Math.abs(item.center - x);
      if (d < bestDist) { bestDist = d; best = item.element; }
    }
    return best;
  };

  // The glass pill follows the finger but is clamped to the first and last
  // tab. Use its actual center for haptic timing, not the nearest-tab midpoint.
  const sliderCenterAtX = (clientX) => {
    const measured = geometry();
    const first = measured.items[0];
    const last = measured.items[measured.items.length - 1];
    if (!first || !last) return Number(clientX) || 0;
    const minCenter = measured.left + first.center;
    const maxCenter = measured.left + last.center;
    return Math.max(minCenter, Math.min(maxCenter, Number(clientX) || minCenter));
  };

  const setActive = (tabEl) => {
    tabs().forEach((item) => {
      const on = item === tabEl;
      item.classList.toggle('active', on);
      item.setAttribute('aria-selected', String(on));
    });
  };

  // 1:1 follow with a velocity-driven elastic stretch: the pill leans and
  // stretches in the direction of travel like a blob of liquid being pulled.
  const followDrag = (clientX) => {
    const ind = indicator();
    const measured = geometry();
    const tab = geometryFor(pendingTab) || measured.items[0];
    if (!ind || !tab) return;
    const width = tab.width;
    const first = measured.items[0];
    const last = measured.items[measured.items.length - 1];
    const minLeft = first ? first.left : 0;
    const maxLeft = last ? last.left : 0;
    let left = (clientX - measured.left) - width / 2;
    left = Math.max(minLeft, Math.min(maxLeft, left));
    ind.style.setProperty('--pm-ind-x', `${left}px`);
    ind.style.setProperty('--pm-ind-w', `${width}px`);
    // Track the lens center to the live pill center so the magnify follows
    // the finger 1:1 across the bar (half-over-icon = half-magnified).
    const pillCenterX = left + width / 2;
    tabbar.style.setProperty('--pm-lens-x', `${pillCenterX}px`);
    // Elastic stretch and lean — same as before.
    const stretch = 1 + Math.min(Math.abs(velocity) * 0.024, 0.42);
    const lean = Math.max(-22, Math.min(22, velocity * 0.9));
    // Expose pill left/right edges in tabbar-space so the CSS clip-path
    // inset() can match the pill rectangle exactly on BOTH sides — a circle
    // radius was asymmetric (bled early on the leading edge).
    const visualHalfW = (width * stretch) / 2;
    const barW = measured.width;
    const pillLeft  = pillCenterX - visualHalfW;
    const pillRight = barW - (pillCenterX + visualHalfW);
    const pillSpan  = visualHalfW * 2;  // visual width of pill
    tabbar.style.setProperty('--pm-pill-left',  `${pillLeft}px`);
    tabbar.style.setProperty('--pm-pill-right', `${pillRight}px`);
    tabbar.style.setProperty('--pm-pill-span',  `${pillSpan}px`);
    // Keep legacy --pm-lens-r for any other consumers.
    tabbar.style.setProperty('--pm-lens-r', `${visualHalfW}px`);
    ind.style.transform = `translateX(${lean}px) scaleX(${stretch}) scaleY(${PRESS_GROW})`;

  };
  const scheduleFollowDrag = (clientX) => {
    pendingDragX = clientX;
    if (dragFrame) return;
    dragFrame = window.requestAnimationFrame(() => {
      dragFrame = 0;
      followDrag(pendingDragX);
    });
  };

  // Spring the pill onto a tab and let the elastic stretch relax to rest.
  const settle = (tabEl) => {
    const ind = indicator();
    const tab = geometryFor(tabEl);
    if (!ind || !tab) return;
    ind.style.setProperty('--pm-ind-x', `${tab.left}px`);
    const ctr = tab.center;
    tabbar.style.setProperty('--pm-lens-x', `${ctr}px`);
    // Reset pill bounds to resting (un-stretched) so inverse mask clears correctly.
    const hw = tab.width / 2;
    const barW = geometry().width;
    tabbar.style.setProperty('--pm-pill-left',  `${ctr - hw}px`);
    tabbar.style.setProperty('--pm-pill-right', `${barW - (ctr + hw)}px`);
    tabbar.style.setProperty('--pm-pill-span',  `${hw * 2}px`);
    ind.style.transform = '';     // relax to identity via the CSS spring transition
  };

  // Tick only when the center of the glass pill crosses a page icon. This is
  // deliberately independent from the nearest-tab preview used for the UI.
  const pulseTab = (tabId, requestNativeHaptic = requestGestureNativeHaptic) => {
    const id = String(tabId || '');
    if (!id) return;
    requestNativeHaptic?.();
    pmHaptic(8);
  };

  const pulseIconsCrossed = (fromCenterX, toCenterX) => {
    if (!Number.isFinite(fromCenterX) || !Number.isFinite(toCenterX) || fromCenterX === toCenterX) return;
    const movingRight = toCenterX > fromCenterX;
    const measured = geometry();
    for (const tab of measured.items) {
      const iconCenterX = measured.left + tab.center;
      const crossed = movingRight
        ? iconCenterX > fromCenterX && iconCenterX <= toCenterX
        : iconCenterX < fromCenterX && iconCenterX >= toCenterX;
      if (crossed) pulseTab(tab.element.getAttribute('data-tab'));
    }
  };

  const finish = (e, gesture = {}) => {
    if (pointerId === null || (e && e.pointerId !== undefined && e.pointerId !== pointerId)) return;
    if (dragFrame) window.cancelAnimationFrame(dragFrame);
    dragFrame = 0;
    const wasDragging = dragging;
    try { tabbar.releasePointerCapture(pointerId); } catch {}
    tabbar.classList.remove('pm-tabbar-dragging');
    tabbar.classList.remove('pm-tabbar-pressing');
    pointerId = null;
    dragging = false;
    velocity = 0;
    // Use the release coordinate for the final drop. `pendingTab` is only the
    // most recent pointermove sample and can lag behind a fast finger lift.
    const target = e && Number.isFinite(e.clientX) ? tabAtX(e.clientX) : pendingTab;
    if (!target) {
      requestGestureNativeHaptic = null;
      gestureGeometry = null;
      return;
    }
    // Plain taps use the native switch click (plus the fallback vibration).
    // Drags already tick once per page tab as the pill crosses it.
    if (!wasDragging) pmHaptic(8);
    const id = target.getAttribute('data-tab');
    const tabObj = mobileNavTabs.find((x) => x.id === id);
    // During a drag setActive() intentionally moves the visual highlight, so
    // the DOM's `.active` tab is the drop candidate—not the loaded page. Read
    // the router-owned tab first or every dragged release looks like a no-op.
    const currentId = (getActiveTab ? getActiveTab() : '')
      || tabbar.querySelector('.pm-tab.active')?.getAttribute('data-tab') || '';
    // Remember the tab we're leaving so the post-navigation re-render glides the
    // pill *from* it rather than snapping.
    try { if (currentId) sessionStorage.setItem(PM_ACTIVE_TAB_KEY, currentId); } catch {}
    setActive(target);
    settle(target);
    gestureGeometry = null;
    if (id !== currentId && tabObj && typeof onNavigate === 'function') {
      onNavigate(tabObj.route);
    }
    requestGestureNativeHaptic = null;
  };

  const cancel = () => {
    if (pointerId === null) return;
    if (dragFrame) window.cancelAnimationFrame(dragFrame);
    dragFrame = 0;
    try { tabbar.releasePointerCapture(pointerId); } catch {}
    tabbar.classList.remove('pm-tabbar-dragging', 'pm-tabbar-pressing');
    pointerId = null;
    dragging = false;
    velocity = 0;
    pendingTab = null;
    requestGestureNativeHaptic = null;
    settle(tabbar.querySelector('.pm-tab.active'));
    gestureGeometry = null;
  };

  // Fallback: a click that reaches a real tab button (haptic sensor briefly
  // misplaced, keyboard, VoiceOver) still navigates. The sensor is a body
  // child that stops its own clicks, so a normal tap never navigates twice.
  tabbar.addEventListener('click', (event) => {
    if (pointerId !== null) return;
    const tabEl = event.target?.closest?.('.pm-tab');
    if (!tabEl || !tabbar.contains(tabEl)) return;
    const id = tabEl.getAttribute('data-tab');
    const tabObj = mobileNavTabs.find((x) => x.id === id);
    const currentId = (getActiveTab ? getActiveTab() : '')
      || tabbar.querySelector('.pm-tab.active')?.getAttribute('data-tab') || '';
    if (!tabObj || id === currentId) return;
    try { if (currentId) sessionStorage.setItem(PM_ACTIVE_TAB_KEY, currentId); } catch {}
    setActive(tabEl);
    settle(tabEl);
    if (typeof onNavigate === 'function') onNavigate(tabObj.route);
  });

  attachMobileHapticGestureSurface(tabbar, {
    onPointerDown: (e, gesture) => {
      gestureGeometry = measureTabs();
      const t = tabAtX(e.clientX);
      if (!t) { gestureGeometry = null; return; }
      requestGestureNativeHaptic = gesture?.requestNativeHaptic || null;
      pointerId = e.pointerId;
      startX = lastX = e.clientX;
      lastSliderCenterX = sliderCenterAtX(e.clientX);
      velocity = 0;
      dragging = false;
      pendingTab = t;
      // Swell the pill immediately on press (before any drag) so a press-and-hold
      // already magnifies, then the swell tracks through the drag.
      tabbar.classList.add('pm-tabbar-pressing');
      const ind = indicator();
      if (ind) ind.style.transform = `scaleY(${PRESS_GROW})`;
      // Set pill bounds immediately on press so the inverse mask hides the icon
      // right away (before any drag starts).
      const pillEl = indicator();
      if (pillEl) {
        const tab = geometryFor(t);
        const pl = parseFloat(pillEl.style.getPropertyValue('--pm-ind-x') || tab.left);
        const pw = parseFloat(pillEl.style.getPropertyValue('--pm-ind-w') || tab.width);
        const barW2 = gestureGeometry.width;
        tabbar.style.setProperty('--pm-pill-left',  `${pl}px`);
        tabbar.style.setProperty('--pm-pill-right', `${barW2 - (pl + pw)}px`);
        tabbar.style.setProperty('--pm-pill-span',  `${pw}px`);
      }
    },
    onPointerMove: (e, gesture) => {
      if (pointerId === null || e.pointerId !== pointerId) return;
      requestGestureNativeHaptic = gesture?.requestNativeHaptic || requestGestureNativeHaptic;
      const previousSliderCenterX = lastSliderCenterX;
      velocity = e.clientX - lastX;
      lastX = e.clientX;
      lastSliderCenterX = sliderCenterAtX(e.clientX);
      if (!dragging) {
        if (Math.abs(e.clientX - startX) < 6) return;   // tap, not a drag (yet)
        dragging = true;
        tabbar.classList.add('pm-tabbar-dragging');
      }
      pulseIconsCrossed(previousSliderCenterX, lastSliderCenterX);
      const nearest = tabAtX(e.clientX);
      if (nearest && nearest !== pendingTab) {
        pendingTab = nearest;
        setActive(nearest);
      }
      scheduleFollowDrag(e.clientX);
    },
    onPointerUp: finish,
    onPointerCancel: cancel,
    nativeHapticsOnMove: false,
  });
}

// Inject the SVG filter the glass layers reference (#pm-liquid-glint). It lives
// in the document once; building it via a detached <div> lets the HTML parser
// namespace the SVG/filter children correctly (setting innerHTML on an <svg>
// element directly does not). Element filters like this DO render in WebKit,
// unlike SVG filters routed through backdrop-filter.
function _ensureLiquidGlassFilters() {
  if (document.getElementById('pm-liquid-glass-defs')) return;
  const wrap = document.createElement('div');
  wrap.innerHTML = `
    <svg id="pm-liquid-glass-defs" aria-hidden="true" width="0" height="0"
         style="position:absolute;width:0;height:0;overflow:hidden;pointer-events:none;">
      <defs>
        <filter id="pm-liquid-glint" x="-30%" y="-30%" width="160%" height="160%" color-interpolation-filters="sRGB">
          <feTurbulence type="fractalNoise" baseFrequency="0.006 0.009" numOctaves="2" seed="5" result="n" />
          <feGaussianBlur in="n" stdDeviation="0.6" result="nb" />
          <feDisplacementMap in="SourceGraphic" in2="nb" scale="10" xChannelSelector="R" yChannelSelector="G" />
        </filter>
      </defs>
    </svg>`;
  const svg = wrap.firstElementChild;
  if (svg) document.body.appendChild(svg);
}

function _normalizeDrawerState(state) {
  // Older installs may have persisted a Channels drill-down. Always return to
  // the one unified session timeline when the drawer opens.
  return { view: 'sessions' };
}

function _loadDrawerState() {
  if (_drawerStateCache) return { ..._drawerStateCache };
  try {
    const raw = JSON.parse(localStorage.getItem(PM_DRAWER_STATE_KEY) || '{}');
    _drawerStateCache = _normalizeDrawerState(raw);
  } catch {
    _drawerStateCache = { view: 'sessions' };
  }
  return { ..._drawerStateCache };
}

function _saveDrawerState(state) {
  _drawerStateCache = _normalizeDrawerState(state);
  try { localStorage.setItem(PM_DRAWER_STATE_KEY, JSON.stringify(_drawerStateCache)); } catch {}
  return { ..._drawerStateCache };
}

function _loadDrawerLayoutState() {
  const fallback = { pinnedCollapsed: false, expandedProjectIds: [] };
  try {
    const raw = JSON.parse(localStorage.getItem(PM_DRAWER_LAYOUT_STATE_KEY) || '{}');
    const expandedProjectIds = Array.isArray(raw?.expandedProjectIds)
      ? [...new Set(raw.expandedProjectIds.map((id) => String(id || '').trim()).filter(Boolean))]
      : [];
    return {
      pinnedCollapsed: raw?.pinnedCollapsed === true,
      expandedProjectIds,
    };
  } catch {
    return fallback;
  }
}

function _restoreDrawerLayoutState() {
  const state = _loadDrawerLayoutState();
  _drawerPinnedCollapsed = state.pinnedCollapsed;
  _drawerProjectsCollapsed = true;
  _drawerExpandedProjectIds.clear();
  state.expandedProjectIds.forEach((id) => _drawerExpandedProjectIds.add(id));
}

function _saveDrawerLayoutState() {
  try {
    localStorage.setItem(PM_DRAWER_LAYOUT_STATE_KEY, JSON.stringify({
      pinnedCollapsed: _drawerPinnedCollapsed,
      expandedProjectIds: Array.from(_drawerExpandedProjectIds),
    }));
  } catch {}
}

function _readDrawerSessionStateCache() {
  if (_drawerSessionStateCache) return _drawerSessionStateCache;
  try {
    const parsed = JSON.parse(localStorage.getItem(PM_DRAWER_SESSION_STATE_KEY) || '{}');
    _drawerSessionStateCache = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed
      : {};
  } catch {
    _drawerSessionStateCache = {};
  }
  return _drawerSessionStateCache;
}

function _writeDrawerSessionStateCache() {
  const cache = _readDrawerSessionStateCache();
  const entries = Object.entries(cache)
    .filter(([id, state]) => id && state && typeof state === 'object')
    .sort((a, b) => Number(b[1]?.updatedAt || 0) - Number(a[1]?.updatedAt || 0))
    .slice(0, PM_DRAWER_SESSION_STATE_MAX_ENTRIES);
  _drawerSessionStateCache = entries.reduce((result, [id, state]) => {
    result[id] = state;
    return result;
  }, {});
  try { localStorage.setItem(PM_DRAWER_SESSION_STATE_KEY, JSON.stringify(_drawerSessionStateCache)); } catch {}
}

function _drawerSessionStateIsFresh(state) {
  const updatedAt = Number(state?.updatedAt || 0);
  return updatedAt > 0 && (Date.now() - updatedAt) <= PM_DRAWER_SESSION_STATE_ACTIVE_MAX_AGE_MS;
}

function _readDrawerLocalActiveRun(sessionIds = []) {
  const ids = [...new Set((Array.isArray(sessionIds) ? sessionIds : [sessionIds])
    .map((id) => String(id || '').trim())
    .filter(Boolean))];
  if (!ids.length) return null;
  try {
    const runs = JSON.parse(localStorage.getItem(PM_MOBILE_ACTIVE_RUNS_KEY) || '{}') || {};
    for (const id of ids) {
      if (runs[id]?.sessionId) return runs[id];
    }
    const legacy = JSON.parse(localStorage.getItem(PM_MOBILE_ACTIVE_RUN_KEY) || 'null');
    if (legacy?.sessionId && ids.includes(String(legacy.sessionId || '').trim())) return legacy;
  } catch {}
  return null;
}

function _drawerLiveActiveRun(sessionIds = []) {
  const ids = new Set((Array.isArray(sessionIds) ? sessionIds : [sessionIds])
    .map((id) => String(id || '').trim())
    .filter(Boolean));
  if (!ids.size) return false;
  const chat = window.__pmChat;
  if (chat?.drawerRunSessionIds instanceof Set) {
    for (const id of ids) if (chat.drawerRunSessionIds.has(id)) return true;
  }
  if (chat?.activeRuns && typeof chat.activeRuns === 'object') {
    for (const id of ids) if (chat.activeRuns[id]?.busy === true) return true;
  }
  return false;
}

// Last applied stream event of a foreground session (0 when not foreground).
function _drawerForegroundLiveEventAt(sessionIds = []) {
  const chat = window.__pmChat;
  const active = String(chat?.activeSessionId || '').trim();
  if (!active) return 0;
  const ids = (Array.isArray(sessionIds) ? sessionIds : [sessionIds]).map((id) => String(id || '').trim());
  if (!ids.includes(active)) return 0;
  return Number(chat?.activeRuns?.[active]?.lastEventAt || 0) || 0;
}

function _drawerSessionStateView(session) {
  const id = String(session?.id || '').trim();
  const cached = id ? (_readDrawerSessionStateCache()[id] || {}) : {};
  const sessionIds = !session?.gatewayId || session.gatewayId === window.__pmMobileActiveGatewayId
    ? [id, session?.targetSessionId] : [id];
  const localRun = _readDrawerLocalActiveRun(sessionIds);
  const localRunFresh = _drawerSessionStateIsFresh(localRun);
  const cachedRunFresh = _drawerSessionStateIsFresh(cached);
  const has = (key) => Object.prototype.hasOwnProperty.call(session || {}, key);
  const activeRunKnown = session?.activeRunKnown === true
    || (has('activeRun') && session?.activeRunKnown !== false);
  // A remembered run record only counts while the server state is unknown;
  // otherwise a turn that ended while backgrounded showed Working for 2h.
  // When the server says activeRun:false, a local live run only wins for the
  // foreground session that applied a stream event in the last ~15s.
  const liveEventAt = _drawerForegroundLiveEventAt(sessionIds);
  const activeRun = resolveDrawerActiveRun({
    serverActiveRun: session?.activeRun === true,
    activeRunKnown,
    liveActiveRun: _drawerLiveActiveRun(sessionIds),
    liveEventAt,
    foreground: liveEventAt > 0,
    localRunFresh,
    cachedRunFresh: cachedRunFresh && cached.activeRun === true,
  });
  const mobileUnreadKnown = session?.mobileUnreadKnown === true
    || (has('mobileUnread') && session?.mobileUnreadKnown !== false);
  const mobileUnread = session?.mobileUnread === true
    || (!mobileUnreadKnown && cached.mobileUnread === true);
  const mobileLastReadAt = has('mobileLastReadAt')
    ? (Number(session?.mobileLastReadAt || 0) || null)
    : (Number(cached.mobileLastReadAt || 0) || null);
  const settledAt = has('settledAt')
    ? (Number(session?.settledAt || 0) || null)
    : (Number(cached.settledAt || 0) || null);
  const settled = has('settled') || has('settledAt')
    ? session?.settled === true || Number(session?.settledAt || 0) > 0
    : cached.settled === true || Number(cached.settledAt || 0) > 0;
  const stateName = activeRun
    ? 'working'
    : (mobileUnread ? 'unread' : (settled ? 'settled' : 'idle'));
  return {
    activeRun,
    mobileUnread,
    mobileLastReadAt,
    settled,
    settledAt,
    stateName,
  };
}

function _storeDrawerSessionState(session, state = _drawerSessionStateView(session)) {
  const id = String(session?.id || '').trim();
  if (!id) return;
  const cache = _readDrawerSessionStateCache();
  cache[id] = {
    activeRun: state.activeRun === true,
    mobileUnread: state.mobileUnread === true,
    mobileLastReadAt: state.mobileLastReadAt || null,
    settled: state.settled === true,
    settledAt: state.settledAt || null,
    lastKnownState: state.stateName || 'idle',
    updatedAt: Date.now(),
  };
}

function _hydrateDrawerSessionState(session) {
  if (!session || !String(session?.id || '').trim()) return session;
  const state = _drawerSessionStateView(session);
  _storeDrawerSessionState(session, state);
  return {
    ...session,
    activeRun: state.activeRun,
    mobileUnread: state.mobileUnread,
    mobileLastReadAt: state.mobileLastReadAt,
    settled: state.settled,
    settledAt: state.settledAt,
  };
}

function _hydrateDrawerSessionStates(sessions) {
  const rows = Array.isArray(sessions) ? sessions : [];
  const hydrated = rows.map(_hydrateDrawerSessionState);
  if (hydrated.some((session) => String(session?.id || '').trim())) _writeDrawerSessionStateCache();
  return hydrated;
}

function _sessionStateNameFromCache(state) {
  if (state?.activeRun === true) return 'working';
  if (state?.mobileUnread === true) return 'unread';
  if (state?.settled === true || Number(state?.settledAt || 0) > 0) return 'settled';
  return 'idle';
}

function _forEachDrawerSession(callback) {
  const rows = [
    ...(_drawerSessionPaging?.all?.sessions || []),
    ...(_drawerSessionPaging?.settled?.sessions || []),
    ...(_drawerPinnedSessions || []),
    ..._drawerProjects.flatMap((project) => Array.isArray(project?.sessions) ? project.sessions : []),
  ];
  const seen = new Set();
  rows.forEach((session) => {
    const id = String(session?.id || '').trim();
    if (!id || seen.has(id)) return;
    seen.add(id);
    callback(session, id);
  });
}

function _patchDrawerSessionState(sessionId, patch = {}) {
  const id = String(sessionId || '').trim();
  if (!id) return;
  const cache = _readDrawerSessionStateCache();
  const next = { ...(cache[id] || {}) };
  ['activeRun', 'mobileUnread', 'settled'].forEach((key) => {
    if (Object.prototype.hasOwnProperty.call(patch, key)) next[key] = patch[key] === true;
  });
  ['mobileLastReadAt', 'settledAt'].forEach((key) => {
    if (Object.prototype.hasOwnProperty.call(patch, key)) next[key] = Number(patch[key] || 0) || null;
  });
  next.lastKnownState = _sessionStateNameFromCache(next);
  next.updatedAt = Date.now();
  cache[id] = next;
  _forEachDrawerSession((session, sessionIdForRow) => {
    if (sessionIdForRow !== id) return;
    ['activeRun', 'mobileUnread', 'settled'].forEach((key) => {
      if (Object.prototype.hasOwnProperty.call(patch, key)) session[key] = patch[key] === true;
    });
    ['mobileLastReadAt', 'settledAt'].forEach((key) => {
      if (Object.prototype.hasOwnProperty.call(patch, key)) session[key] = Number(patch[key] || 0) || null;
    });
  });
  _writeDrawerSessionStateCache();
}

function _forgetDrawerSessionState(sessionId) {
  const id = String(sessionId || '').trim();
  if (!id) return;
  delete _readDrawerSessionStateCache()[id];
  _writeDrawerSessionStateCache();
}

function _drawerGatewayStatusTone(status) {
  const value = String(status || '').toLowerCase();
  if (value === 'online') return 'online';
  if (value === 'suspect') return 'suspect';
  if (value === 'offline' || value === 'revoked') return 'offline';
  return 'unknown';
}

function _renderDrawerGatewayFilterPanel() {
  const panel = _drawerEl?.querySelector?.('#pm-drawer-gateway-filter');
  if (!panel) return;
  // Pairing is a single-target setup surface. Do not show the hub's gateway
  // catalog beside it; that makes a completed request look like it reopened
  // pairing when the URL still contains the one-time QR envelope.
  if (window.__pmMobilePairingActive === true) {
    panel.hidden = true;
    panel.innerHTML = '';
    return;
  }
  const entries = loadGatewayViews();
  if (!isMobileGatewayCatalogEnabled() || entries.length <= 1) {
    panel.hidden = true;
    panel.innerHTML = '';
    return;
  }
  const filter = getGatewayFilter();
  const selected = new Set(filter.mode === 'selected' ? filter.gatewayIds : []);
  const pill = (id, label, active, extra = '') => `<button type="button" class="pm-drawer-gateway-pill${active ? ' is-active' : ''}" data-drawer-gateway-filter="${escapeHtml(id)}" aria-pressed="${String(active)}"${extra}>${label}</button>`;
  panel.hidden = false;
  panel.innerHTML = `<div class="pm-drawer-gateway-pills" role="group" aria-label="Gateway view filter">${pill('all', 'All', filter.mode === 'all')}${entries.map((entry) => {
    const tone = _drawerGatewayStatusTone(entry.status);
    const label = `<span class="pm-drawer-gateway-pill-icon" aria-hidden="true">${computerGlyph(entry.worksFor || entry.gatewayId, entry.uses?.[0]?.computer)}</span><span class="pm-drawer-gateway-pill-dot is-${tone}" aria-hidden="true"></span><span class="pm-drawer-gateway-pill-label">${escapeHtml(gatewayDisplayName(entry))}</span>`;
    return pill(entry.gatewayId, label, filter.mode === 'selected' && selected.has(entry.gatewayId), ` title="${escapeHtml(`${gatewayDisplayName(entry)} · ${gatewayStatusLabel(entry.status)}`)}"`);
  }).join('')}</div>`;
  panel.querySelectorAll('[data-drawer-gateway-filter]').forEach((button) => {
    button.addEventListener('click', () => {
      const id = String(button.getAttribute('data-drawer-gateway-filter') || '').trim();
      const current = getGatewayFilter();
      const currentEntries = loadGatewayViews();
      const currentSelected = new Set(current.mode === 'all' ? currentEntries.map((entry) => entry.gatewayId) : current.gatewayIds);
      if (id === 'all') {
        setGatewayFilter(currentEntries.map((entry) => entry.gatewayId));
      } else if (current.mode === 'all' || (currentEntries.length === 2 && !currentSelected.has(id))) {
        setGatewayFilter([id]);
      } else if (currentSelected.has(id)) {
        currentSelected.delete(id);
        setGatewayFilter([...currentSelected]);
      } else {
        currentSelected.add(id);
        setGatewayFilter([...currentSelected]);
      }
    });
  });
}

function _mountDrawerGatewayFilterPanel() {
  _drawerGatewayFilterCleanup?.();
  // Seed with persisted statuses so the first real flip is still detected.
  try {
    for (const entry of loadGatewayCatalog()) {
      if (!_drawerKnownGatewayStatus.has(String(entry.gatewayId || ''))) _drawerKnownGatewayStatus.set(String(entry.gatewayId || ''), String(entry.status || ''));
    }
  } catch {}
  _drawerGatewayFilterCleanup = onGatewayCatalogChanged((detail) => {
    const type = String(detail?.type || '');
    if (['filter_changed', 'gateway_upserted', 'gateway_forgotten', 'computers_changed'].includes(type) && _projectScope !== _currentProjectScope()) {
      _clearDrawerProjects();
      _resetDrawerPageState();
      _clearDrawerKeepDepth();
      if (_isDrawerOpen() && _drawerCallbacks) _renderDrawerSessions(_drawerCallbacks).catch(() => {});
    }
    if (type === 'status_changed') {
      // Every successful probe re-persists the gateway (fresh lastContactAt)
      // and emits status_changed even when nothing changed. Session loads and
      // the pinned/projects enrichment probe too, so reacting to unchanged
      // statuses re-rendered the open drawer ~10x/second forever, detaching
      // any row the user was long-pressing. Only a real status flip matters.
      const gatewayId = String(detail?.gateway?.gatewayId || '');
      const nextStatus = String(detail?.gateway?.status || '');
      const prevStatus = _drawerKnownGatewayStatus.get(gatewayId);
      _drawerKnownGatewayStatus.set(gatewayId, nextStatus);
      const statusFlipped = prevStatus !== undefined && prevStatus !== nextStatus;
      if (!statusFlipped) return;
      // Search has its own results and debounce; a page reset alone leaves stale hits tappable.
      if (_drawerSearch && _isDrawerOpen() && _drawerCallbacks) _renderDrawerSearchState(_drawerCallbacks);
      // Session visibility itself is refreshed by the in-flight loader. Do
      // not recursively start another probe while that loader is running.
      const pageState = _drawerPageStateFor();
      if (!_drawerGatewayStatusProbeInFlight && !_drawerRefreshing && !_drawerRenderInFlight && !pageState.loading) {
        _resetDrawerPageState();
        if (_drawerEl?.classList?.contains('open') && !_drawerSearch) {
          refreshMobileDrawerSessions({ force: true }).catch(() => {});
        }
      }
    }
    if (!detail || ['filter_changed', 'gateway_upserted', 'gateway_forgotten', 'nickname_changed', 'status_changed', 'computers_changed'].includes(String(detail.type || ''))) {
      _renderDrawerGatewayFilterPanel();
    }
  });
  _renderDrawerGatewayFilterPanel();
}

export function createMobileShell({ activeTab, onNavigate, onNewChat, onOpenSession, loadSessions, searchSessions }) {
  const root = document.getElementById('mobile-root');
  _shellOnNavigate = onNavigate;
  if (!window.__pmMobilePairingActive) initMobileModelBadge();
  if (!window.__pmMobilePairingActive) initHarnessSidebar({
    surface: 'mobile',
    request: mobileGatewayFetch,
    rerender: () => { if (_isDrawerOpen() && _drawerEl?.isConnected && _drawerCallbacks) _renderDrawerSessions({ ..._drawerCallbacks, preserveScroll: true }).catch(() => {}); },
    newChat: async () => { closeDrawer(); await _drawerCallbacks?.onNewChat?.(); },
  });
  const existingApp = root?.querySelector(':scope > #pm-app');
  const existingPage = existingApp?.querySelector(':scope > #pm-page');
  const existingTabbar = existingApp?.querySelector(':scope > .pm-tabbar');
  if (existingApp?.isConnected && existingPage && existingTabbar && _drawerEl?.isConnected) {
    _drawerCallbacks = { onOpenSession, loadSessions, searchSessions, onNewChat };
    const previousTab = _shellActiveTab;
    _shellActiveTab = activeTab;
    existingTabbar.querySelectorAll('.pm-tab').forEach((tab) => {
      const selected = tab.getAttribute('data-tab') === activeTab;
      tab.classList.toggle('active', selected);
      tab.setAttribute('aria-selected', String(selected));
    });
    if (activeTab) _positionTabIndicator(existingTabbar, activeTab, { animate: !!previousTab && previousTab !== activeTab });
    _rememberActiveTab(activeTab);
    return { app: existingApp, page: existingPage, tabbar: existingTabbar };
  }
  _restoreDrawerLayoutState();
  _stopDrawerGatewayHeartbeat();
  _drawerSwipeCleanup?.();
  _drawerSwipeCleanup = null;
  disposeMobileHapticGestureSurfaces();
  root.innerHTML = '';
  root.hidden = false;

  _ensureLiquidGlassFilters();
  _installMobileNoSelectGuard();

  const app = el(`<div class="pm-app" id="pm-app"></div>`);
  root.appendChild(app);

  // Drawer lives behind the app panel; opening the menu slides the app right.
  _scrimEl = el(`<div class="pm-drawer-scrim" aria-hidden="true"></div>`);
  _drawerGatewayFilterCleanup?.();
  _drawerGatewayFilterCleanup = null;
  _drawerEl = el(`
    <aside class="pm-drawer" role="dialog" aria-label="Menu" aria-modal="true">
      <div class="pm-drawer-brand">
        <img class="pm-brand-p1-mark" src="/static/assets/prometheus-one/p1-mark-ring.png?v=pm-v260-2026-08-09-mobile-theme-palette" alt="" decoding="async">
        <span class="pm-drawer-brand-p1" aria-hidden="true"></span>
      </div>
      <button class="pm-drawer-priority-toggle" type="button" data-drawer-priority-toggle aria-pressed="false" aria-label="Priority mode">${ICONS.bell}<span class="pm-drawer-priority-dot" aria-hidden="true"></span></button>
      <button class="pm-drawer-close" type="button" data-mobile-drawer-close aria-label="Back to chat" title="Back to chat">${ICONS.chev}</button>
      <div class="pm-drawer-scroll">
        <div class="pm-drawer-gateway-filter" id="pm-drawer-gateway-filter" hidden></div>
        <nav class="pm-drawer-list">
          ${mobileDrawerItems.map(it => `
            <button class="pm-drawer-item" data-route="${it.route}">
              <span class="pm-icon">${ICONS[it.icon] || ''}</span>
              <span class="pm-flex">${escapeHtml(it.label)}</span>
              <span class="pm-chev">${ICONS.chev}</span>
            </button>
          `).join('')}
        </nav>
        <section class="pm-drawer-sessions" id="pm-drawer-sessions" aria-label="Sessions">
          <div class="pm-drawer-divider"></div>
          <div class="pm-drawer-pinned-list" id="pm-drawer-pinned-list"></div>
          <div class="pm-drawer-project-list" id="pm-drawer-project-list"></div>
          <div class="pm-drawer-session-head" id="pm-drawer-session-head"></div>
          <div class="pm-drawer-session-list" id="pm-mobile-session-list"><div class="pm-session-empty">Loading...</div></div>
        </section>
        <section class="pm-drawer-search-results" id="pm-drawer-search-results" aria-label="Search results" hidden>
          <div class="pm-drawer-section-title">Search Results</div>
          <div class="pm-drawer-session-list" id="pm-mobile-search-list"></div>
        </section>
        <div id="pm-install-slot" style="margin-top:auto;"></div>
      </div>
      <div class="pm-drawer-bottom-bar" aria-label="Drawer actions">
        <label class="pm-drawer-search" aria-label="Search chats">
          ${_searchIcon()}
          <input id="pm-drawer-search-input" type="search" autocomplete="off" spellcheck="false" placeholder="Search chats..." value="">
        </label>
        <div class="pm-drawer-bottom-actions">
          <button class="pm-theme-toggle pm-drawer-bottom-action" type="button" data-mobile-theme-toggle aria-label="Toggle dark mode"></button>
          <button class="pm-drawer-new-chat-icon pm-drawer-bottom-action" type="button" data-mobile-new-chat aria-label="New chat" title="New chat">${ICONS.compose}</button>
        </div>
      </div>
    </aside>
  `);
  root.insertBefore(_drawerEl, app);
  root.insertBefore(_scrimEl, app);
  _mountDrawerGatewayFilterPanel();

  // Shell-level delegated fallback for the hamburger. Per-page code also wires
  // this via wireHeaderActions(), but if a page's render throws before that
  // call, the menu would otherwise stop opening — this guarantees it always
  // works. openDrawer() is idempotent, so the double-wiring is harmless.
  app.addEventListener('click', (ev) => {
    const menuBtn = ev.target?.closest?.('[data-action="menu"]');
    if (menuBtn && app.contains(menuBtn)) {
      openDrawer();
      return;
    }
    if (document.body.classList.contains('pm-mobile-drawer-open')) {
      ev.preventDefault();
      ev.stopPropagation();
      closeDrawer();
    }
  }, true);

  _scrimEl.addEventListener('click', closeDrawer);
  // Dynamic session/channel content is replaced as the user drills through the
  // drawer, so use one delegated haptic listener instead of repeatedly wrapping
  // every rendered button. Controls with a native iOS haptic overlay already
  // call pmHaptic themselves and are skipped here to avoid a double pulse.
  _drawerEl.addEventListener('click', (ev) => {
    const btn = ev.target?.closest?.('button');
    if (!btn || !_drawerEl.contains(btn) || btn.dataset.pmHaptic === '1') return;
    pmHaptic(10);
  }, true);
  _drawerEl.querySelectorAll('.pm-drawer-item').forEach(btn => {
    btn.addEventListener('click', () => {
      const route = btn.getAttribute('data-route');
      closeDrawer();
      if (typeof _shellOnNavigate === 'function') _shellOnNavigate(route);
    });
  });
  _drawerEl.querySelector('[data-route="#mobile/gateways"]')?.addEventListener('click', (event) => {
    event.preventDefault();
    closeDrawer();
    if (typeof _shellOnNavigate === 'function') _shellOnNavigate('#mobile/gateways');
  });
  const _drawerNewChatBtn = _drawerEl.querySelector('[data-mobile-new-chat]');
  // Haptic feedback on the drawer's New Chat button
  if (_drawerNewChatBtn) {
    try { attachMobileButtonHaptic(_drawerNewChatBtn, () => _drawerNewChatBtn.click()); } catch {}
  }
  _drawerNewChatBtn?.addEventListener('click', () => {
    closeDrawer();
    Promise.resolve(typeof _drawerCallbacks?.onNewChat === 'function' ? _drawerCallbacks.onNewChat() : null)
      .then(() => {
        _saveDrawerState({ view: 'mobile', channel: '' });
        _resetDrawerPageState();
      })
      .catch(() => {});
  });

  _drawerEl.querySelector('[data-mobile-drawer-close]')?.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    closeDrawer();
  });
  // Theme and priority toggles get the real iOS switch haptic. The overlay
  // swallows the tap and calls the action directly, so there is no double fire.
  const _drawerThemeBtn = _drawerEl.querySelector('[data-mobile-theme-toggle]');
  if (_drawerThemeBtn) {
    bindMobileThemePicker(_drawerThemeBtn, { themes: _getThemeList, current: _getTheme, apply: _applyMobileTheme, cycle: _toggleMobileTheme });
  }
  const _drawerPriorityBtn = _drawerEl.querySelector('[data-drawer-priority-toggle]');
  if (_drawerPriorityBtn) {
    _drawerPriorityBtn.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      _toggleDrawerPriorityMode();
    });
    try { attachMobileButtonHaptic(_drawerPriorityBtn, _toggleDrawerPriorityMode); } catch {}
  }
  _syncDrawerPriorityUi();
  _drawerEl.querySelector('#pm-drawer-search-input')?.addEventListener('input', (ev) => {
    _drawerSearch = String(ev.target?.value || '').trim();
    _renderDrawerSearchState(_drawerCallbacks);
  });
  _drawerSearchMorph?.dispose?.();
  _drawerSearchMorph = null;
  const morphDrawer = _drawerEl;
  const morphInput = morphDrawer.querySelector('#pm-drawer-search-input');
  const prepareMorph = () => loadDrawerMorph().then(({ attachDrawerSearchMorph }) => {
    if (_drawerEl !== morphDrawer || !morphInput?.isConnected || _drawerSearchMorph) return;
    _drawerSearchMorph = attachDrawerSearchMorph(morphDrawer);
    if (document.activeElement === morphInput) morphInput.dispatchEvent(new Event('focus'));
  }).catch(() => {});
  morphInput?.addEventListener('pointerdown', prepareMorph, { once: true });
  morphInput?.addEventListener('focus', prepareMorph, { once: true });
  _applyMobileTheme(_getTheme());
  // Capture live callbacks so refreshMobileDrawerSessions() and pull-to-refresh
  // can re-render the session list later (e.g. when the drawer is reopened after
  // a new chat was created). Without this, refreshMobileDrawerSessions() early-returns.
  _drawerCallbacks = { onOpenSession, loadSessions, searchSessions, onNewChat };
  // openDrawer reconciles the latest list; a closed drawer must not probe all PCs.
  _wireDrawerPullToRefresh();
  _wireDrawerSwipeGesture();

  document.addEventListener('keydown', _escHandler, { passive: true });
  _renderInstallSlot();

  // Page slot (header + body live in here, replaced per page)
  const page = el(`<div class="pm-page" id="pm-page" style="display:flex;flex-direction:column;flex:1;min-height:0;"></div>`);
  app.appendChild(page);

  // Tabbar
  const previousTab = _lastActiveTab();
  const shouldAnimateTab = !!activeTab && !!previousTab && previousTab !== activeTab;
  const tabbar = el(`
    <nav
      class="pm-tabbar"
      role="tablist"
      aria-label="Primary"
    >
      <span class="pm-tabbar-sheen" aria-hidden="true"></span>
      <span class="pm-glass-lens" aria-hidden="true"></span>
      <span class="pm-glass-border" aria-hidden="true"></span>
      <span class="pm-tab-indicator" aria-hidden="true"></span>
    </nav>
  `);
  mobileNavTabs.forEach((tab, i) => {
    const b = el(`
      <button class="pm-tab ${tab.id === activeTab ? 'active' : ''}" data-tab="${tab.id}" role="tab" aria-label="${escapeHtml(tab.label)}" aria-selected="${tab.id === activeTab ? 'true' : 'false'}">
        ${ICONS[tab.icon] || ''}
        <input type="checkbox" switch class="pm-haptic-switch-overlay" aria-hidden="true" tabindex="-1" />
      </button>
    `);
    tabbar.appendChild(b);
    // Set the tab's left-offset custom prop once it's laid out so the inverse
    // mask circle (which is in tabbar coords) can be shifted into each tab's
    // own coordinate space. We do this after first paint.
    window.requestAnimationFrame(() => {
      b.style.setProperty('--pm-tab-left-px', `${b.offsetLeft}px`);
    });
  });
  // True magnifying-lens layer (iOS liquid glass): an icon-only clone of the 4
  // tabs, scaled up and stacked exactly over the real row, then clipped to a
  // feathered circle that follows the pill (--pm-lens-x). Only the icon pixels
  // physically under the glass enlarge, so a half-covered icon is only half
  // magnified — instead of the old binary whole-icon scale.
  const magnify = el(`<div class="pm-tab-magnify" aria-hidden="true"></div>`);
  mobileNavTabs.forEach(tab => {
    const cell = el(`<div class="pm-tab-magnify-cell">${ICONS[tab.icon] || ''}</div>`);
    magnify.appendChild(cell);
  });
  tabbar.appendChild(magnify);
  // The loupe magnify + feathered clip is pure CSS driven by --pm-lens-x; no JS
  // filter setup needed (see .pm-tab-magnify in mobile.css).
  // Tap OR drag the glass pill across the bar to switch pages. Tapping lands on
  // the native switch overlay (iOS haptic) and navigates on release; dragging
  // lets the pill track the finger and snaps to the tab you let go over.
  app.appendChild(tabbar);
  _shellActiveTab = activeTab;
  _wireTabbarSlider(tabbar, { onNavigate: (route) => _shellOnNavigate?.(route), getActiveTab: () => _shellActiveTab });
  _rememberActiveTab(activeTab);
  // Snap the pill onto the active tab once laid out; animate from the previous
  // tab if we just navigated here from another tab.
  window.requestAnimationFrame(() => {
    if (shouldAnimateTab) {
      // Park the pill on the previous tab, then glide to the active one.
      _positionTabIndicator(tabbar, previousTab, { animate: false });
      window.requestAnimationFrame(() => _positionTabIndicator(tabbar, activeTab, { animate: true }));
    } else {
      _positionTabIndicator(tabbar, activeTab, { animate: false });
    }
  });
  const syncTabs = () => {
    const bar = document.querySelector('.pm-tabbar');
    if (!bar || !bar.offsetWidth) return;
    if (_shellActiveTab) _positionTabIndicator(bar, _shellActiveTab, { animate: false });
    for (const t of bar.querySelectorAll('.pm-tab')) {
      t.style.setProperty('--pm-tab-left-px', `${t.offsetLeft}px`);
    }
  };
  if (!_tabResizeHandlerBound) {
    _tabResizeHandlerBound = true;
    const resumeTabs = () => { if (!document.hidden) requestAnimationFrame(syncTabs); };
    window.addEventListener('resize', syncTabs, { passive: true });
    window.addEventListener('pageshow', resumeTabs);
    document.addEventListener('visibilitychange', resumeTabs);
  }
  // WebKit may restore the bar's real width after the last window resize.
  let lastWidth = tabbar.offsetWidth;
  new ResizeObserver(() => {
    if (!tabbar.isConnected || lastWidth === tabbar.offsetWidth) return;
    lastWidth = tabbar.offsetWidth;
    syncTabs();
  }).observe(tabbar);

  initMobileCanvasSheet();

  try { window.__PROM_PERF_MARK?.('mobile_shell_paint', { surface: 'mobile' }); } catch {}

  return { app, page, tabbar };
}

async function _renderDrawerSessions({ onOpenSession, loadSessions, searchSessions, onNewChat, preserveScroll = false }) {
  // Never rebuild the list under a lifted/dragged row; the drop re-renders.
  if (_sessLift) return;
  const renderSeq = ++_drawerRenderSeq;
  const renderDrawer = _drawerEl;
  const head = renderDrawer?.querySelector('#pm-drawer-session-head');
  const sessionList = renderDrawer?.querySelector('#pm-mobile-session-list');
  if (!head || !sessionList || typeof loadSessions !== 'function') return;
  const scope = _currentProjectScope();
  if (_projectScope !== scope) { _clearDrawerProjects(); _projectScope = scope; }
  const requestedPage = _drawerPageStateFor();
  const isCurrent = () => requestedPage === _drawerPageStateFor() && renderSeq === _drawerRenderSeq && renderDrawer === _drawerEl
    && scope === _projectScope && scope === _currentProjectScope();
  const scrollEl = renderDrawer?.querySelector('.pm-drawer-scroll') || renderDrawer;
  const preservedScrollTop = preserveScroll ? Math.max(0, Number(scrollEl?.scrollTop) || 0) : null;
  const restoreScroll = () => {
    if (preservedScrollTop === null || !isCurrent()) return;
    const apply = () => {
      if (!isCurrent()) return;
      const maxScrollTop = Math.max(0, scrollEl.scrollHeight - scrollEl.clientHeight);
      scrollEl.scrollTop = Math.min(preservedScrollTop, maxScrollTop);
    };
    apply();
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(apply);
  };
  _drawerRenderInFlight += 1;
  try {
    if (_drawerSearch) {
      const pinnedEl = renderDrawer.querySelector('#pm-drawer-pinned-list');
      if (pinnedEl) pinnedEl.innerHTML = '';
      const projectsEl = renderDrawer.querySelector('#pm-drawer-project-list');
      if (projectsEl) projectsEl.innerHTML = '';
      _renderDrawerSearchState({ onOpenSession, loadSessions, searchSessions, onNewChat });
      return;
    }
    // A completed same-view paint is better than a partial refresh. Scope
    // changes clear all three lists before this point. Never gate a cold open.
    const keepPaint = sessionList.dataset.completeView === _drawerSessionView &&
      !!renderDrawer.querySelector('#pm-mobile-session-list [data-session-id], #pm-drawer-pinned-list [data-session-id], .pm-project-group[data-project-id]');
    let refreshing = keepPaint && !requestedPage.initialized;
    let peerGrace, frame = 0;
    function schedulePaint() {
      if (!refreshing && !frame) frame = requestAnimationFrame(() => { frame = 0; renderContent(); });
    }
    const enriched = new Set();
    function onVerified(gateway) {
      if (!isCurrent() || _drawerSearch || requestedPage.initialized) return;
      requestedPage.projectsResolved ??= new Set();
      requestedPage.projectRuns ??= new Map();
      requestedPage.projectRuns.set(gateway.gatewayId, null);
      enrich(gateway.gatewayId);
    }
    function onGatewayPage({ gateway, sessions, activeSessionIds }) {
      if (!isCurrent() || _drawerSearch || requestedPage.initialized) return;
      requestedPage.projectsResolved ??= new Set();
      requestedPage.projectRuns ??= new Map();
      requestedPage.projectRuns.set(gateway.gatewayId, activeSessionIds);
      const incoming = _hydrateDrawerSessionStates(sessions.filter(s => !_isDrawerHiddenRuntimeSession(s)));
      _syncPinnedCacheFromSessions(incoming);
      requestedPage.sessions.push(...incoming);
      // A silent peer must not keep stale chats tappable for its entire probe
      // timeout. Slow session reads from verified computers are not failures.
      if (refreshing && !peerGrace) peerGrace = setTimeout(() => {
        if (!isCurrent() || requestedPage.projectRuns.size >= filterGatewayEntries().length) return;
        refreshing = false;
        schedulePaint();
      }, 800);
      schedulePaint();
      enrich(gateway.gatewayId);
    }
    // Paint chats before waiting on optional project lists or older pins.
    if (!requestedPage.initialized) {
      if (!keepPaint) {
        delete sessionList.dataset.completeView;
        sessionList.innerHTML = '<div class="pm-session-empty">Loading...</div>';
      }
      await _loadDrawerSessionPage({ loadSessions, onGatewayPage, onVerified });
      clearTimeout(peerGrace);
      const depthKey = _drawerSessionView === 'settled' ? 'settled' : 'all';
      const keepDepth = Number(_drawerKeepDepth[depthKey] || 0);
      let guard = 0;
      while (isCurrent() && guard++ < 50) {
        const st = _drawerPageStateFor();
        if (st.error || !st.hasMore || st.sessions.length >= keepDepth) break;
        const before = st.sessions.length;
        await _loadDrawerSessionPage({ loadSessions });
        if (_drawerPageStateFor().sessions.length <= before) break;
      }
    }
    if (!isCurrent()) return;
    refreshing = false;
    if (frame) { cancelAnimationFrame(frame); frame = 0; }
    function renderContent() {
      if (!isCurrent() || _drawerSearch || _sessLift) return;
      // Rebuilding the list mid long-press detaches the held row (popover
      // then anchors to a 0x0 rect at the top and the lift never attaches).
      // Defer until the press resolves; isCurrent() drops stale retries.
      if (_sessLongPressTimer || document.documentElement.classList.contains('pm-session-context-open')) {
        clearTimeout(_drawerRenderDeferTimer);
        _drawerRenderDeferTimer = setTimeout(renderContent, 350);
        return;
      }
      const scrollTop = Math.max(0, Number(scrollEl?.scrollTop) || 0);
      const pageState = _drawerPageStateFor();
      head.innerHTML = '<div class="pm-drawer-section-title">' + (_drawerSessionView === 'settled' ? 'Settled' : 'Sessions') + '</div>';
      _renderDrawerProjects();
      sessionList.innerHTML = _sessionPageHtml(pageState, _noChatsText());
      if (pageState.initialized) sessionList.dataset.completeView = _drawerSessionView;
      const pins = _drawerPinnedSessions?.filter(s => pageState.projectRuns?.has(s.gatewayId || ''));
      _renderDrawerPinnedSessions(_drawerSessionView === 'settled' ? null : pageState, pins);
      _wireDrawerInfiniteScroll({ loadSessions, onOpenSession, searchSessions, onNewChat });
      _syncDrawerPriorityUi();
      _wireDrawerSessionControls({ onOpenSession, loadSessions, searchSessions, onNewChat });
      if (scrollEl) scrollEl.scrollTop = scrollTop;
    };
    renderContent();

    // Enrich the already-visible list as each optional request completes.
    // A late response from an old drawer render must not overwrite the new one.
    for (const gatewayId of requestedPage.projectRuns?.keys() || []) enrich(gatewayId);
    function enrich(gatewayId) {
      if (_drawerSessionView === 'settled' || enriched.has(gatewayId)) return;
      enriched.add(gatewayId);
      _loadDrawerProjects(_drawerRequest(gatewayId)).then((projects) => {
          if (!isCurrent() || !projects || requestedPage !== _drawerPageStateFor() || !requestedPage.projectRuns.has(gatewayId)) return;
          _projectSnapshots.set(gatewayId, projects);
          requestedPage.projectsResolved.add(gatewayId);
          schedulePaint();
        }).catch((err) => console.warn('[mobile drawer] Could not render projects', err));
      _migrateLegacyPinnedSessionsToServer()
        .then(() => gatewayId ? loadSessions.loadPinned({ verifiedGatewayId: gatewayId }) : loadMobilePinnedSessions())
        .then((remotePinned) => {
          if (!isCurrent() || !requestedPage.projectRuns.has(gatewayId) || !Array.isArray(remotePinned)) return;
          const otherPins = (_drawerPinnedSessions || []).filter(s => (s.gatewayId || '') !== gatewayId);
          _drawerPinnedSessions = [...otherPins, ..._hydrateDrawerSessionStates(remotePinned)];
          _syncPinnedCacheFromSessions(_drawerPinnedSessions);
          schedulePaint();
        })
        .catch((err) => console.warn('[mobile drawer] Failed to load pinned sessions', err));
    }
  } catch (err) {
    if (!isCurrent()) return;
    console.warn('[mobile drawer] render failed', err);
    if (head) head.innerHTML = '<div class="pm-drawer-section-title">' + (_drawerSessionView === 'settled' ? 'Settled' : 'Sessions') + '</div>';
    sessionList.innerHTML = '<div class="pm-session-empty">Could not load sessions.</div>';
  } finally {
    _drawerRenderInFlight = Math.max(0, _drawerRenderInFlight - 1);
    restoreScroll();
  }
}

function _activeDrawerSessionId() {
  const normalize = (value) => {
    const sid = String(value || '').trim();
    return sid && sid !== 'mobile_default' ? sid : '';
  };
  const liveSid = normalize(window.__pmChat?.activeSessionId);
  if (liveSid) return isMobileGatewayCatalogEnabled() ? targetNamespacedId(window.__pmMobileActiveGatewayId, liveSid) || liveSid : liveSid;
  const hash = String(window.location?.hash || '');
  const match = hash.match(/^#mobile\/chat\/([^/?#]+)/);
  if (match) {
    try { return normalize(decodeURIComponent(match[1])); }
    catch { return normalize(match[1]); }
  }
  try { return normalize(localStorage.getItem('pm_mobile_last_chat_session')); }
  catch { return ''; }
}

function _isActiveDrawerSession(sessionId) {
  const activeId = _activeDrawerSessionId();
  return !!activeId && String(sessionId || '').trim() === activeId;
}


function _sessionPageHtml(pageState, emptyText) {
  const sessions = Array.isArray(pageState?.sessions) ? pageState.sessions : [];
  if (!sessions.length && pageState?.loading) return '<div class="pm-session-empty">Loading...</div>';
  if (!sessions.length && pageState?.unreachable) return '<div class="pm-session-empty">Selected computers unavailable. Pull down to retry.</div>';
  if (!sessions.length && pageState?.error) return '<div class="pm-session-empty">Could not load sessions.</div>';
  // Filter out pinned sessions — they appear in the dedicated pinned section above
  const projectSessionIds = new Set(_drawerProjects.flatMap((project) => (project.sessions || []).map((session) => String(session?.id || ''))));
  const inProject = (session) => projectSessionIds.has(String(session?.id || ''))
    || (_drawerSessionView === 'settled' && (session?.projectId || session?.source === 'project'));

  const visibleSessions = sessions.filter((session) => !_isDrawerHiddenRuntimeSession(session) && isSessionVisibleForHarnessFilter(session));
  const unpinned = _drawerSessionView === 'settled'
    ? visibleSessions.filter((session) => !inProject(session))
    : visibleSessions.filter((session) => !_isPinned(session?.id) && !inProject(session));
  if (_isDrawerPriorityMode()) return _prioritySessionPageHtml({ ...pageState, sessions: unpinned });
  const showLoadMore = pageState?.hasMore === true;
  if (!unpinned.length && !showLoadMore && !pageState?.loading) {
    return `<div class="pm-session-empty">${emptyText}</div>` + harnessFilterButtonHtml() + (_drawerSessionView === 'settled'
      ? '<button class="pm-session-load-more pm-settled-back" type="button" data-active-session-view>Back to chats</button>'
      : '<button class="pm-session-load-more pm-settled-entry" type="button" data-settled-session-view>Settled</button>');
  }
  return [
    unpinned.map((s) => _sessionButtonHtml(s)).join(''),
    pageState?.error ? '<div class="pm-session-empty">Could not load more chats.</div>' : '',
    showLoadMore ? `<button class="pm-session-load-more" type="button" data-session-load-more>${_drawerSessionView === 'settled' ? 'Load more settled chats' : 'Load more chats'}</button>` : '',
    pageState?.loading ? '<div class="pm-session-empty pm-session-loading">Loading more...</div>' : '',
    harnessFilterButtonHtml(),
    _drawerSessionView === 'settled'
      ? '<button class="pm-session-load-more pm-settled-back" type="button" data-active-session-view>Back to chats</button>'
      : '<button class="pm-session-load-more pm-settled-entry" type="button" data-settled-session-view>Settled</button>',
  ].filter(Boolean).join('');
}

// Long-press wiring for session rows — 480ms hold triggers haptic + context sheet.
const _SESS_LONG_PRESS_MS = 480;
const _SESS_MOVE_CANCEL_PX = 10;
let _sessLongPressTimer = null;
let _sessLongFired = false;
let _sessLongTargetId = null;
let _sessLongTargetTitle = null;
let _sessLongTargetType = 'session';
let _sessLongStartX = 0;
let _sessLongStartY = 0;
let _sessLongCallbacks = null;

function _wireDrawerLongPress(callbacks) {
  if (!_drawerEl) return;
  // Store callbacks so the context sheet can use them
  _sessLongCallbacks = callbacks;

  // Resolve a session button from either the button itself or the haptic overlay host.
  var _resolveSessionButton = function(node) {
    if (!node || !node.closest) return null;
    var btn = node.closest('[data-session-id], [data-project-toggle]');
    if (btn) return btn;
    var host = node.closest('.pm-haptic-host');
    if (host) return host.querySelector('[data-session-id], [data-project-toggle]');
    return null;
  };

  // Remove old delegated handlers if already bound (re-wired on every render)
  if (_drawerEl._pmLongPressDown) _drawerEl.removeEventListener('pointerdown', _drawerEl._pmLongPressDown);
  if (_drawerEl._pmLongPressMove) _drawerEl.removeEventListener('pointermove', _drawerEl._pmLongPressMove);
  if (_drawerEl._pmLongPressUp) { _drawerEl.removeEventListener('pointerup', _drawerEl._pmLongPressUp); _drawerEl.removeEventListener('pointercancel', _drawerEl._pmLongPressUp); }
  if (_drawerEl._pmLongPressContextMenu) _drawerEl.removeEventListener('contextmenu', _drawerEl._pmLongPressContextMenu, true);

  var onDown = function(e) {
    if (e.target.closest?.('.pm-drawer-branch')) return;
    var sessionBtn = _resolveSessionButton(e.target);
    if (!sessionBtn) return;
    // Disable WebKit's text-selection gesture before its long-press threshold.
    // The class is removed immediately for scrolling/taps and stays during the menu.
    document.documentElement.classList.add('pm-session-long-press-pending');
    _sessLongFired = false;
    _sessLongTargetId = sessionBtn.getAttribute('data-session-id') || sessionBtn.getAttribute('data-project-toggle');
    _sessLongTargetType = sessionBtn.hasAttribute('data-project-toggle') ? 'project' : 'session';
    _sessLongTargetTitle = (sessionBtn.querySelector('.pm-session-title') || {}).textContent || '';
    _sessLongStartX = e.clientX;
    _sessLongStartY = e.clientY;
    if (_sessLongPressTimer) clearTimeout(_sessLongPressTimer);
    _sessLongPressTimer = setTimeout(function() {
      _sessLongPressTimer = null;
      _sessLongFired = true;
      pmHaptic(18);
      // iOS can otherwise select drawer text and show its native copy menu.
      try { window.getSelection?.()?.removeAllRanges(); } catch {}
      document.documentElement.classList.remove('pm-session-long-press-pending');
      // If a background refresh swapped the row out, re-find its replacement
      // (same id, same section) under the finger instead of using a dead node.
      if (!sessionBtn.isConnected) {
        var attr = _sessLongTargetType === 'project' ? 'data-project-toggle' : 'data-session-id';
        var esc = window.CSS && CSS.escape ? CSS.escape(_sessLongTargetId) : String(_sessLongTargetId).replace(/"/g, '\\"');
        var candidates = Array.from(_drawerEl.querySelectorAll('[' + attr + '="' + esc + '"]'));
        var under = document.elementFromPoint(_sessLongStartX, _sessLongStartY);
        sessionBtn = (under && _resolveSessionButton(under)) && candidates.indexOf(_resolveSessionButton(under)) >= 0
          ? _resolveSessionButton(under)
          : candidates[0];
        if (!sessionBtn) { _sessLongFired = false; return; }
      }
      var rowRect = _sessionRowUnit(sessionBtn).getBoundingClientRect();
      var anchor = { x: _sessLongStartX, y: _sessLongStartY, rect: rowRect };
      var lift = _liftDrawerSessionRow(sessionBtn);
      if (lift) {
        lift.mouse = e.pointerType === 'mouse';
        lift.downX = _sessLongStartX;
        lift.downY = _sessLongStartY;
      } else {
        sessionBtn.classList.add('pm-session-long-pressed');
        setTimeout(function() { sessionBtn.classList.remove('pm-session-long-pressed'); }, 300);
      }
      _openSessionContextSheet(_sessLongTargetId, _sessLongTargetTitle, _sessLongCallbacks || {}, anchor, _sessLongTargetType);
      document.documentElement.classList.add('pm-session-context-open');
    }, _SESS_LONG_PRESS_MS);
  };

  var onMove = function(e) {
    if (!_sessLongPressTimer) return;
    var dx = Math.abs(e.clientX - _sessLongStartX);
    var dy = Math.abs(e.clientY - _sessLongStartY);
    // Cancel on any movement — vertical scroll or horizontal swipe
    if (dx > _SESS_MOVE_CANCEL_PX || dy > _SESS_MOVE_CANCEL_PX) {
      clearTimeout(_sessLongPressTimer);
      _sessLongPressTimer = null;
      _sessLongFired = false;
      document.documentElement.classList.remove('pm-session-long-press-pending');
    }
  };

  var onUp = function() {
    if (_sessLongPressTimer) {
      clearTimeout(_sessLongPressTimer);
      _sessLongPressTimer = null;
      document.documentElement.classList.remove('pm-session-long-press-pending');
    }
  };

  _drawerEl._pmLongPressDown = onDown;
  _drawerEl._pmLongPressMove = onMove;
  _drawerEl._pmLongPressUp = onUp;
  _drawerEl._pmLongPressContextMenu = function(e) {
    if (_resolveSessionButton(e.target)) e.preventDefault();
  };
  _drawerEl.addEventListener('pointerdown', onDown);
  _drawerEl.addEventListener('pointermove', onMove);
  _drawerEl.addEventListener('pointerup', onUp);
  _drawerEl.addEventListener('pointercancel', onUp);
  _drawerEl.addEventListener('contextmenu', _drawerEl._pmLongPressContextMenu, true);

  // Suppress the normal click that fires after a long-press release
  if (!_drawerEl._pmLongPressClickGuard) {
    _drawerEl._pmLongPressClickGuard = true;
    _drawerEl.addEventListener('click', function(e) {
      if (_sessLongFired) {
        var sessionBtn = _resolveSessionButton(e.target);
        if (sessionBtn) { e.stopImmediatePropagation(); e.preventDefault(); _sessLongFired = false; }
      }
    }, true);
  }
}


function _renderDrawerPinnedSessions(pageState, pinnedOverride = null) {
  var pinnedEl = _drawerEl && _drawerEl.querySelector('#pm-drawer-pinned-list');
  if (!pinnedEl) return;
  // The Settled view lists settled pinned chats in its own page. Active pins shown
  // here were treated as settled by the context sheet and offered a wrong Unsettle.
  if (_drawerSessionView === 'settled') { pinnedEl.innerHTML = ''; return; }
  // Union the durable pinned list with pinned rows on the current page, so a
  // chat pinned since the last pinned fetch (or a fresher copy of its run
  // state) is never dropped.
  var pageSessions = Array.isArray(pageState && pageState.sessions) ? pageState.sessions : [];
  var sourceSessions = pageSessions.slice();
  if (Array.isArray(pinnedOverride)) {
    var pageIds = new Set(pageSessions.map(function(s) { return String(s && s.id || ''); }));
    pinnedOverride.forEach(function(s) { if (!pageIds.has(String(s && s.id || ''))) sourceSessions.push(s); });
  }
  var sessions = _hydrateDrawerSessionStates(sourceSessions);
  var localOrder = _getPinnedSessionIds();
  var pinnedSessions = sessions.filter(function(session) {
    // A settled pinned chat lives in the Settled view until it is reopened;
    // the kept pinned list must not show it as active.
    if (session && (session.settled === true || Number(session.settledAt || 0) > 0)) return false;
    return !_isDrawerHiddenRuntimeSession(session) && _isPinned(session && session.id) && isSessionVisibleForHarnessFilter(session);
  });
  pinnedSessions.sort(function(a, b) {
    // Most recent activity first. A drag rank (server sidebarOrder, shared with
    // desktop) holds only until a chat gets a newer message.
    var rankDelta = _drawerSessionRank(b) - _drawerSessionRank(a);
    if (rankDelta) return rankDelta;
    var timeDelta = Number(b && b.pinnedAt || 0) - Number(a && a.pinnedAt || 0);
    if (timeDelta) return timeDelta;
    return localOrder.indexOf(String(a && a.id)) - localOrder.indexOf(String(b && b.id));
  });
  if (!pinnedSessions.length) { pinnedEl.innerHTML = ''; return; }
  pinnedEl.innerHTML =
    '<div class="pm-drawer-pinned-section">' +
      '<button class="pm-drawer-section-title pm-drawer-pinned-toggle" type="button" data-drawer-pinned-toggle aria-expanded="' + String(!_drawerPinnedCollapsed) + '" aria-controls="pm-drawer-pinned-content">' +
        '<span>Pinned</span><span class="pm-drawer-pinned-chevron" aria-hidden="true">' + ICONS.chev + '</span>' +
      '</button>' +
      '<div class="pm-drawer-pinned-content" id="pm-drawer-pinned-content"' + (_drawerPinnedCollapsed ? ' hidden' : '') + '>' +
        pinnedSessions.map(function(s) { return _sessionButtonHtml(s); }).join('') +
      '</div>' +
    '</div>';
}

// WebKit cannot consistently interpolate a hidden list to its natural height.
// Measure only on a tap, and reverse from the visible height on a second tap.
function _discloseDrawerList(content, collapsed) {
  if (!content) return;
  const from = content.getBoundingClientRect().height;
  content.getAnimations?.().find(a => a.id === 'drawer-list')?.cancel();
  if (!content.animate || window.matchMedia('(prefers-reduced-motion: reduce)').matches || window.PROM_READING?.reduceMotion?.()) {
    content.hidden = collapsed;
    return;
  }
  content.hidden = false;
  const to = collapsed ? 0 : content.scrollHeight;
  const motion = content.animate([
    { height: `${from}px`, overflow: 'hidden' }, { height: `${to}px`, overflow: 'hidden' },
  ], { id: 'drawer-list', duration: 200, easing: 'cubic-bezier(.2,.8,.2,1)', fill: 'both' });
  motion.onfinish = () => { content.hidden = collapsed; motion.cancel(); };
}

function _wireDrawerSessionControls({ onOpenSession, loadSessions, searchSessions, onNewChat }) {
  _drawerEl.querySelector('[data-drawer-pinned-toggle]')?.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    _drawerPinnedCollapsed = !_drawerPinnedCollapsed;
    _saveDrawerLayoutState();
    const toggle = event.currentTarget;
    const content = _drawerEl.querySelector('#pm-drawer-pinned-content');
    toggle.setAttribute('aria-expanded', String(!_drawerPinnedCollapsed));
    _discloseDrawerList(content, _drawerPinnedCollapsed);
  });
  _drawerEl.querySelector('[data-drawer-project-toggle]')?.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    _drawerProjectsCollapsed = !_drawerProjectsCollapsed;
    const toggle = event.currentTarget;
    const content = _drawerEl.querySelector('#pm-drawer-project-content');
    toggle.setAttribute('aria-expanded', String(!_drawerProjectsCollapsed));
    _discloseDrawerList(content, _drawerProjectsCollapsed);
  });
  _drawerEl.querySelector('[data-session-load-more]')?.addEventListener('click', () => _loadNextDrawerSessionPage({ loadSessions, onOpenSession, searchSessions, onNewChat }));
  _drawerEl.querySelector('[data-settled-session-view]')?.addEventListener('click', () => {
    _drawerSessionView = 'settled';
    _renderDrawerSessions({ onOpenSession, loadSessions, searchSessions, onNewChat }).catch(() => {});
  });
  _drawerEl.querySelector('[data-active-session-view]')?.addEventListener('click', () => {
    _drawerSessionView = 'active';
    _renderDrawerSessions({ onOpenSession, loadSessions, searchSessions, onNewChat }).catch(() => {});
  });
  _drawerEl.querySelectorAll('[data-project-toggle]').forEach((row) => {
    row.addEventListener('click', (event) => {
      if (event.target?.closest?.('[data-project-pin]')) return;
      const id = String(row.getAttribute('data-project-toggle') || '');
      if (!id) return;
      if (_drawerExpandedProjectIds.has(id)) _drawerExpandedProjectIds.delete(id);
      else _drawerExpandedProjectIds.add(id);
      _saveDrawerLayoutState();
      _renderDrawerSessions({ onOpenSession, loadSessions, searchSessions, onNewChat, preserveScroll: true }).catch(() => {});
    });
  });
  _drawerEl.querySelectorAll('[data-project-pin]').forEach((button) => {
    button.addEventListener('click', async (event) => {
      event.preventDefault();
      event.stopPropagation();
      const project = _drawerProjects.find((item) => String(item?.id || '') === String(button.dataset.projectPin || ''));
      if (!project) return;
      button.disabled = true;
      try {
        const pinned = await _toggleProjectPin(project);
        _resetDrawerPageState();
        await _renderDrawerSessions({ onOpenSession, loadSessions, searchSessions, onNewChat, preserveScroll: true });
        try { window.pmToast?.(pinned ? 'Project pinned to top' : 'Project unpinned', 'success'); } catch {}
      } catch (err) {
        button.disabled = false;
        try { window.pmToast?.(err?.message || 'Could not update project pin', 'error'); } catch {}
      }
    });
  });
  _syncDrawerBranches();
  _drawerEl.querySelectorAll('[data-session-id]').forEach((btn) => {
    const openSession = () => {
      const sessionId = btn.getAttribute('data-session-id');
      const sessionChannel = btn.getAttribute('data-session-channel') || '';
      _patchDrawerSessionState(sessionId, { mobileUnread: false });
      closeDrawer();
      if (typeof onOpenSession === 'function') onOpenSession(sessionId, sessionChannel);
    };
    // A native switch overlay can turn the end of an iOS scroll into a click.
    // Keep rows native so WebKit suppresses activation after a drag, and only
    // trigger haptics after an actual button click.
    btn.addEventListener('click', () => {
      openSession();
    });
  });
  _wireDrawerLongPress({ onOpenSession, loadSessions, searchSessions, onNewChat });
}

async function _loadNextDrawerSessionPage({ loadSessions, onOpenSession, searchSessions, onNewChat } = {}) {
  const pageState = _drawerPageStateFor();
  if (pageState.loading || !pageState.hasMore) return;
  _raiseDrawerKeepDepth(_drawerSessionView, (pageState.sessions?.length || 0) + PM_DRAWER_SESSION_PAGE_SIZE);
  const previousGateways = pageState.projectRuns;
  _renderVisibleDrawerSessionPage();
  await _loadDrawerSessionPage({ loadSessions });
  // A returning computer needs its older pins and projects, not just this page's summaries.
  const joined = [...(pageState.projectRuns?.keys() || [])].some(id => !previousGateways?.has(id));
  if ((_drawerPageStateFor() !== pageState || joined) && _drawerCallbacks) {
    await _renderDrawerSessions(_drawerCallbacks);
    return;
  }
  _renderVisibleDrawerSessionPage();
  _wireDrawerSessionControls({ onOpenSession, loadSessions, searchSessions, onNewChat });
}

function _renderVisibleDrawerSessionPage() {
  const sessionList = _drawerEl?.querySelector('#pm-mobile-session-list');
  if (!sessionList || _sessLift) return;
  _syncDrawerPriorityUi();
  const pageState = _drawerPageStateFor();
  _renderDrawerProjects();
  sessionList.innerHTML = _sessionPageHtml(pageState, _noChatsText());
  _renderDrawerPinnedSessions(_drawerSessionView === 'settled' ? null : pageState, _drawerPinnedSessions);
}

function _wireDrawerInfiniteScroll({ loadSessions, onOpenSession, searchSessions, onNewChat }) {
  if (!_drawerEl) return;
  // Pagination is intentionally explicit on mobile. Scrolling to the bottom
  // must leave the Load more and Settled controls available instead of
  // fetching another page and moving the target out from under the user.
  const scrollEl = _drawerEl.querySelector('.pm-drawer-scroll') || _drawerEl;
  scrollEl.onscroll = null;
}

function _renderDrawerSearchState({ onOpenSession, loadSessions, searchSessions, onNewChat }) {
  const nav = _drawerEl?.querySelector('.pm-drawer-list');
  const sessions = _drawerEl?.querySelector('#pm-drawer-sessions');
  const results = _drawerEl?.querySelector('#pm-drawer-search-results');
  const list = _drawerEl?.querySelector('#pm-mobile-search-list');
  const query = _drawerSearch;
  if (!nav || !sessions || !results || !list) return;

  if (!query) {
    nav.hidden = false;
    sessions.hidden = false;
    results.hidden = true;
    list.innerHTML = '';
    if (_isDrawerOpen()) _renderDrawerSessions({ onOpenSession, loadSessions, searchSessions, onNewChat });
    return;
  }

  const scrollEl = _drawerEl.querySelector('.pm-drawer-scroll') || _drawerEl;
  scrollEl.onscroll = null;

  nav.hidden = true;
  sessions.hidden = true;
  results.hidden = false;
  list.innerHTML = '<div class="pm-session-empty">Searching chats...</div>';

  if (_drawerSearchTimer) clearTimeout(_drawerSearchTimer);
  const seq = ++_drawerSearchSeq;
  _drawerSearchTimer = setTimeout(async () => {
    const renderMatches = (items) => {
      const hydratedItems = _hydrateDrawerSessionStates(items);
      list.innerHTML = hydratedItems.map((s) => _searchResultButtonHtml(s, query)).join('');
      _syncDrawerBranches();
      list.querySelectorAll('[data-session-id]').forEach((btn) => {
        const openSession = () => {
          const sessionId = btn.getAttribute('data-session-id');
          const sessionChannel = btn.getAttribute('data-session-channel') || '';
          _patchDrawerSessionState(sessionId, { mobileUnread: false });
          closeDrawer();
          if (typeof onOpenSession === 'function') onOpenSession(sessionId, sessionChannel);
        };
        btn.addEventListener('click', () => {
          pmHaptic(10);
          openSession();
        });
      });
      _wireDrawerLongPress({ onOpenSession, loadSessions, searchSessions, onNewChat });
    };
    let titleMatches = [];
    let matches = [];
    let failed = false;
    try {
      // Session titles are in the compact index, so show those immediately.
      // A second request fills in message-body matches without blocking typing.
      if (typeof searchSessions === 'function') titleMatches = await searchSessions(query, { limit: 30, mode: 'title', state: _drawerSessionView === 'settled' ? 'settled' : 'active' });
    } catch {
      failed = true;
      titleMatches = [];
    }
    if (seq !== _drawerSearchSeq || query !== _drawerSearch) return;
    titleMatches = (Array.isArray(titleMatches) ? titleMatches : []).filter((session) => !_isDrawerHiddenRuntimeSession(session));
    if (titleMatches.length) renderMatches(titleMatches);

    try {
      if (typeof searchSessions === 'function') matches = await searchSessions(query, { limit: 100, mode: 'content', state: _drawerSessionView === 'settled' ? 'settled' : 'active' });
    } catch {
      failed = true;
      matches = titleMatches;
    }
    if (seq !== _drawerSearchSeq || query !== _drawerSearch) return;
    matches = (Array.isArray(matches) ? matches : []).filter((session) => !_isDrawerHiddenRuntimeSession(session));
    if (!matches.length) matches = await _localSessionSearchFallback(loadSessions, query);
    if (seq !== _drawerSearchSeq || query !== _drawerSearch) return;

    if (!matches.length) {
      list.innerHTML = failed
        ? '<div class="pm-session-empty">Search is unavailable right now.</div>'
        : `<div class="pm-session-empty">No chats match "${escapeHtml(query)}".</div>`;
      return;
    }

    renderMatches(matches);

  }, 180);
}

async function _localSessionSearchFallback(loadSessions, query) {
  if (typeof loadSessions !== 'function') return [];
  const q = String(query || '').trim().toLowerCase();
  if (!q) return [];
  const data = await loadSessions({ state: _drawerSessionView === 'settled' ? 'settled' : 'active' }).catch(() => null);
  const all = Array.isArray(data?.sessions)
    ? data.sessions
    : (Array.isArray(data?.mobile) ? data.mobile : []);
  return all.filter((s) => !_isDrawerHiddenRuntimeSession(s)).filter((s) => {
    const title = String(s?.title || '').toLowerCase();
    const preview = String(s?.preview || '').toLowerCase();
    return title.includes(q) || preview.includes(q);
  }).slice(0, 100);
}

function _sessionStateMeta(session) {
  if (session?.needsYou === true) return { activeRun: false, unread: false, stateClass: ' is-needs-you', stateName: 'needs-you', stateLabel: `<span class="pm-session-state">${session.attentionReason === 'question' ? 'Question' : session.attentionReason === 'approval' ? 'Approval' : session.attentionReason === 'failed' ? 'Failed' : 'Needs you'}</span>` };
  const cachedState = _drawerSessionStateView(session);
  const activeRun = cachedState.activeRun;
  const unread = cachedState.mobileUnread === true && !activeRun;
  const settled = cachedState.settled;
  return {
    activeRun,
    unread,
    stateClass: activeRun ? ' is-working' : (unread ? ' is-unread' : ''),
    stateName: activeRun ? 'working' : (unread ? 'unread' : (settled ? 'settled' : 'idle')),
    stateLabel: activeRun ? '<span class="pm-session-working-spinner" role="status" aria-label="Working" style="animation-delay:-' + (Date.now() % 800) + 'ms"></span>' : (unread ? '<span class="pm-session-state">Unread</span>' : (settled ? '<span class="pm-session-state">Settled</span>' : '')),
  };
}

const _onlyUsedComputers = (gatewayId) => Boolean(gatewayId && isMobileGatewayCatalogEnabled() && filterGatewayEntries().find(entry => entry.gatewayId === gatewayId)?.computers);
// Agent folders come from the open chat's gateway. Unless all of its chats are chosen, only those in the list count.
function _agentChatsShown(rows) {
  const active = String(window.__pmMobileActiveGatewayId || '');
  if (!isMobileGatewayCatalogEnabled() || !getGateway(active) || filterGatewayEntries().some(entry => entry.gatewayId === active && !entry.computers)) return undefined;
  return new Set(rows.filter(s => s.gatewayId === active).map(s => s.targetSessionId));
}
function _noChatsText() {
  return isMobileGatewayCatalogEnabled() && filterGatewayEntries().some(entry => entry.computers) ? 'No chats on this computer yet.' : 'No chats yet.';
}

function _renderDrawerProjects() {
  const projectsEl = _drawerEl?.querySelector('#pm-drawer-project-list');
  if (!projectsEl) return;
  if (_drawerSessionView === 'settled') { projectsEl.innerHTML = ''; return; }
  const page = _drawerPageStateFor();
  const gateways = _projectScope === _currentProjectScope() ? [...(page.projectRuns?.keys() || [])] : [];
  _drawerProjects = gateways.flatMap(id => projectView(_projectSnapshots.get(id) || [], page, id, _drawerPinnedSessions, _onlyUsedComputers(id)));
  const projects = isHarnessVisible('prometheus') ? _drawerProjects : [];
  // After the last Prometheus project: one collapsible section per connected harness.
  const pageSessions = _drawerPageStateFor().sessions || [];
  const harness = harnessProjectsHtml({
    surface: 'mobile',
    only: _agentChatsShown([...pageSessions, ...(_drawerPinnedSessions || [])]),
    chatRow: (c) => _sessionButtonHtml({ id: c.id, title: c.title, lastMessageAt: c.lastMessageAt, ...(pageSessions.find((s) => String(s?.id || '') === c.id) || {}) }, { projectChild: true }),
  });
  const offline = isMobileGatewayCatalogEnabled() ? filterGatewayEntries().filter(entry => entry.status === 'offline')
    .map(entry => `<p class="pm-drawer-empty" role="status">${escapeHtml(gatewayDisplayName(entry))} is offline. Reconnect to see its projects.</p>`).join('') : '';
  projectsEl.innerHTML = (projects.length || harness || offline)
    ? '<div class="pm-drawer-project-section">' +
      '<button class="pm-drawer-section-title pm-drawer-project-toggle" type="button" data-drawer-project-toggle aria-expanded="' + String(!_drawerProjectsCollapsed) + '" aria-controls="pm-drawer-project-content"><span>Projects</span><span class="pm-drawer-pinned-chevron" aria-hidden="true">' + ICONS.chev + '</span></button>' +
      '<div class="pm-drawer-project-content" id="pm-drawer-project-content"' + (_drawerProjectsCollapsed ? ' hidden' : '') + '>' + projects.map(_projectButtonHtml).join('') + offline + harness + '</div>' +
      '</div>'
    : '';
  _wireDrawerLongPress(_sessLongCallbacks || {});
}

// Keep the mobile drawer on the same approved local source artwork as the
// desktop sidebar. These are intentionally data-driven from import
// provenance; unknown providers get an accessible no-art fallback rather than
// a fabricated or remote image.
const MOBILE_IMPORTED_SOURCE_BRANDS = Object.freeze({
  chatgpt: { key: 'chatgpt', label: 'ChatGPT', asset: '/static/assets/import-sources/chatgpt.svg' },
  'chatgpt-export': { key: 'chatgpt', label: 'ChatGPT', asset: '/static/assets/import-sources/chatgpt.svg' },
  openai: { key: 'openai', label: 'OpenAI', asset: '/static/assets/import-sources/openai.svg' },
  openai_codex: { key: 'openai', label: 'OpenAI', asset: '/static/assets/import-sources/openai.svg' },
  codex: { key: 'openai', label: 'OpenAI', asset: '/static/assets/import-sources/openai.svg' },
  'codex-local': { key: 'openai', label: 'OpenAI', asset: '/static/assets/import-sources/openai.svg' },
  claude: { key: 'claude', label: 'Claude', asset: '/static/assets/import-sources/claude.svg' },
  anthropic: { key: 'claude', label: 'Claude', asset: '/static/assets/import-sources/claude.svg' },
  'claude-code': { key: 'claude', label: 'Claude', asset: '/static/assets/import-sources/claude.svg' },
  'claude-code-local': { key: 'claude', label: 'Claude', asset: '/static/assets/import-sources/claude.svg' },
  cursor: { key: 'cursor', label: 'Cursor', asset: '/static/assets/import-sources/cursor.svg' },
  'cursor-local': { key: 'cursor', label: 'Cursor', asset: '/static/assets/import-sources/cursor.svg' },
  hermes: { key: 'hermes', label: 'Hermes', asset: '/static/assets/import-sources/nous-research.png' },
  'hermes-local': { key: 'hermes', label: 'Hermes', asset: '/static/assets/import-sources/nous-research.png' },
  openclaw: { key: 'openclaw', label: 'OpenClaw', asset: '/static/assets/import-sources/openclaw.svg' },
  'openclaw-local': { key: 'openclaw', label: 'OpenClaw', asset: '/static/assets/import-sources/openclaw.svg' },
});

function _mobileImportedSourceBrand(session) {
  const imported = session?.externalImport;
  if (!imported || typeof imported !== 'object') return null;
  const source = imported.source && typeof imported.source === 'object' ? imported.source : imported;
  const candidates = [source.provider, source.adapter, source.sourceLabel]
    .map(value => String(value || '').trim().toLowerCase())
    .flatMap(value => [value, value.replace(/\s+/g, '-'), value.replace(/[^a-z0-9]+/g, '-')])
    .filter(Boolean);
  const exact = candidates.map(candidate => MOBILE_IMPORTED_SOURCE_BRANDS[candidate]).find(Boolean);
  if (exact) return exact;
  if (candidates.some((candidate) => /openai|chatgpt/.test(candidate))) return MOBILE_IMPORTED_SOURCE_BRANDS.openai;
  return null;
}

function _mobileImportedSourceLogo(session) {
  const imported = session?.externalImport;
  if (!imported || typeof imported !== 'object') return '';
  const source = imported.source && typeof imported.source === 'object' ? imported.source : imported;
  const brand = _mobileImportedSourceBrand(session);
  const label = brand?.label || String(source.sourceLabel || source.provider || source.adapter || 'source').trim().slice(0, 80) || 'source';
  const ariaLabel = `Imported from ${label}`;
  if (!brand) {
    return `<span class="pm-session-import-logo pm-session-import-logo--fallback" title="${escapeHtml(ariaLabel)}" aria-label="${escapeHtml(ariaLabel)}" role="img"></span>`;
  }
  return `<img class="pm-session-import-logo pm-session-import-logo--${brand.key}" data-imported-source="${brand.key}" src="${brand.asset}" alt="${escapeHtml(ariaLabel)}" width="14" height="14" decoding="async" onerror="this.hidden=true;this.nextElementSibling.hidden=false"><span class="pm-session-import-logo-fallback" hidden title="${escapeHtml(ariaLabel)}" aria-label="${escapeHtml(ariaLabel)}" role="img"></span>`;
}

function _mobileSessionTimeLabel(session) {
  const timestamp = Number(session?.lastMessageAt || session?.lastActiveAt || session?.createdAt || 0);
  return Number.isFinite(timestamp) && timestamp > 0 ? timeAgo(timestamp) : '';
}

function _projectSessionRows(project) {
  const sessions = Array.isArray(project?.sessions) ? project.sessions : [];
  if (!_drawerExpandedProjectIds.has(String(project?.id || ''))) return '';
  // Pinned is a shortcut, not a replacement for project membership.
  const rows = _hydrateDrawerSessionStates(sessions.map((session) => ({
    ...session, projectId: project.id, projectName: project.name,
  })));
  return '<div class="pm-project-chat-list">' + rows.map((session) => _sessionButtonHtml(session, { projectChild: true })).join('') + '</div>';
}

function _mobileSessionModelLogo(session) {
  // An explicit per-chat route wins; otherwise the model that actually answered
  // last. Never the global default model: that painted every chat with the
  // current Settings provider's logo.
  const explicit = session?.chatModelRoute?.override || session?.chatModelRoute || {};
  const source = explicit.providerId && explicit.model ? explicit : (session?.lastModel || {});
  const provider = String(source.providerId || source.provider || '').toLowerCase();
  const model = String(source.model || '').toLowerCase();
  const brand = /(?:^|[^A-Za-z0-9])dot_[A-Za-z0-9]{8,}$/.test(String(session?.id || '')) ? MOBILE_IMPORTED_SOURCE_BRANDS.openai
    : provider === 'anthropic' || model.includes('claude') ? MOBILE_IMPORTED_SOURCE_BRANDS.claude
    : provider === 'openai_codex' || model.includes('codex') ? MOBILE_IMPORTED_SOURCE_BRANDS.openai
    : provider === 'openai' || model.startsWith('gpt-') ? MOBILE_IMPORTED_SOURCE_BRANDS.chatgpt
    : provider === 'xai' || model.includes('grok') ? { label: 'xAI', asset: '/static/assets/import-sources/xai.svg', key: 'xai' }
    : null;
  return brand ? `<img class="pm-session-model-logo pm-session-model-logo--${brand.key}" src="${brand.asset}" alt="${brand.label} model" width="14" height="14" decoding="async">` : '';
}

function _drawerComputer(item) {
  const entry = getGateway(item.gatewayId || parseTargetNamespacedId(item.id)?.gatewayId) || loadGatewayCatalog().find(isCurrentGateway);
  return computerMark(item, entry?.gatewayId || '', entry ? gatewayDisplayName(entry) : 'Home', loadGatewayViews().length > 1);
}
function _drawerRowMeta(status, time, mark = '') {
  return status || time || mark ? `<span class="pm-session-row-meta">${status || ''}${mark}${time}</span>` : '';
}

function _projectButtonHtml(project) {
  const id = String(project?.id || '');
  const title = String(project?.name || 'Project');
  const computer = _drawerComputer(project);
  const isOpen = _drawerExpandedProjectIds.has(id);
  const isPinned = _isProjectPinned(project);
  const logo = project?.externalImport ? _mobileImportedSourceLogo({ externalImport: project.externalImport }) : '';
  const activity = Number(project?.updatedAt || project?.createdAt || 0);
  const time = activity > 0 ? `<time class="pm-session-time">${escapeHtml(timeAgo(activity))}</time>` : '';
  let working;
  for (const child of project.sessions || []) {
    const state = _sessionStateMeta(child);
    if (state.activeRun) { working = state; break; }
  }
  return `<div class="pm-project-group${isOpen ? ' is-open' : ''}${isPinned ? ' is-pinned-project' : ''}" data-project-id="${escapeHtml(id)}" data-gateway="${escapeHtml(project.gatewayId || '')}">
    <div class="pm-session-row pm-project-row" data-project-toggle="${escapeHtml(id)}" role="button" tabindex="0" aria-expanded="${isOpen ? 'true' : 'false'}">
      <span class="pm-session-row-top"><span class="pm-session-title-line"><span class="pm-project-folder-icon pm-i" aria-hidden="true">${ICONS.folder}</span>${logo}<span class="pm-session-title">${escapeHtml(title)}</span></span>${_drawerRowMeta(working?.stateLabel, time, computer)}</span>
    </div>
    ${_projectSessionRows(project)}
  </div>`;
}

function _sessionButtonHtml(session, options = {}) {
  const title = String(session?.title || session?.id || 'New chat');
  const state = _sessionStateMeta(session);
  const imported = !!(session?.externalImport && typeof session.externalImport === 'object');
  const importedClass = imported ? ' is-imported-session' : '';
  const sourceLogo = _mobileSessionModelLogo(session) || _mobileImportedSourceLogo(session);
  const timestamp = state.activeRun ? '' : _mobileSessionTimeLabel(session);
  const isActive = _isActiveDrawerSession(session?.id);
  const activeClass = isActive ? ' is-active-session' : '';
  const ariaCurrent = isActive ? ' aria-current="page"' : '';
  const roomRoster = Array.isArray(session?.voiceRoom?.participants)
    ? session.voiceRoom.participants.map((participant) => String(participant?.label || '').trim()).filter(Boolean).join(' · ')
    : '';
  const time = timestamp ? `<time class="pm-session-time" datetime="${new Date(Number(session.lastMessageAt || session.lastActiveAt || session.createdAt)).toISOString()}">${escapeHtml(timestamp)}</time>` : '';
  return `
    <button class="pm-session-row${state.stateClass}${activeClass}${importedClass}${options.projectChild ? ' pm-project-chat-row' : ''}" type="button" data-session-id="${escapeHtml(session.id)}" data-session-channel="${escapeHtml(session?.channel || '')}" data-session-state="${state.stateName}"${ariaCurrent}>
      <span class="pm-session-row-top"><span class="pm-session-title-line">${sourceLogo}<span class="pm-session-title">${escapeHtml(title)}</span></span>${_drawerRowMeta(state.stateLabel, time, _drawerComputer(session))}</span>
      ${roomRoster ? `<span class="pm-session-subline"><span class="pm-session-gateway">${escapeHtml(roomRoster)}</span></span>` : ''}
    </button>
  `;
}

function _searchResultButtonHtml(session, query) {
  const title = String(session?.title || session?.id || 'New chat');
  const role = String(session?.matchedRole || '').toLowerCase();
  const label = role === 'assistant' ? 'Prom' : role === 'user' ? 'You' : 'Match';
  const matched = String(session?.matchedContent || session?.preview || '').trim();
  const snippet = matched ? _highlightSnippet(matched, session?.matchedIndex, query) : escapeHtml(session?.preview || _formatSessionDate(session.lastActiveAt));
  const state = _sessionStateMeta(session);
  const imported = !!(session?.externalImport && typeof session.externalImport === 'object');
  const importedClass = imported ? ' is-imported-session' : '';
  const sourceLogo = _mobileSessionModelLogo(session) || _mobileImportedSourceLogo(session);
  const timestamp = state.activeRun ? '' : _mobileSessionTimeLabel(session);
  const isActive = _isActiveDrawerSession(session?.id);
  const activeClass = isActive ? ' is-active-session' : '';
  const ariaCurrent = isActive ? ' aria-current="page"' : '';
  const projectLabel = escapeHtml(session?.projectName || '');
  // Origin channel is intentionally not shown in search results either.
  return `
    <button class="pm-session-row pm-search-result-row${state.stateClass}${activeClass}${importedClass}" type="button" data-session-id="${escapeHtml(session.id)}" data-session-channel="${escapeHtml(session?.channel || '')}" data-session-state="${state.stateName}"${ariaCurrent}>
      <span class="pm-session-row-top"><span class="pm-session-title-line">${sourceLogo}<span class="pm-session-title">${escapeHtml(title)}</span></span>${_drawerRowMeta(state.stateLabel, '', _drawerComputer(session))}</span>
      ${projectLabel ? `<span class="pm-search-meta">${projectLabel}</span>` : ''}
      <span class="pm-session-preview"><strong>${escapeHtml(label)}:</strong> ${snippet}</span>
      ${timestamp ? `<time class="pm-session-time" datetime="${new Date(Number(session.lastMessageAt || session.lastActiveAt || session.createdAt)).toISOString()}">${escapeHtml(timestamp)}</time>` : ''}
    </button>
  `;
}


function _escapeRegExp(text) {
  return String(text || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// ── Session context sheet (long-press menu) ───────────────────────────────────
function _closeSessionSheet({ keepLift = false } = {}) {
  if (!keepLift) _dropDrawerSessionLift();
  document.documentElement.classList.remove('pm-session-long-press-pending', 'pm-session-context-open');
  const scrim = document.getElementById('pm-sess-sheet-scrim');
  const sheet = document.getElementById('pm-sess-sheet');
  if (scrim) scrim.classList.remove('open');
  if (sheet) sheet.classList.remove('open');
  setTimeout(() => { scrim && scrim.remove(); sheet && sheet.remove(); }, 240);
}

function _closeSessionSheetImmediate({ keepLift = false } = {}) {
  if (!keepLift) _dropDrawerSessionLift({ immediate: true });
  document.documentElement.classList.remove('pm-session-long-press-pending', 'pm-session-context-open');
  document.getElementById('pm-sess-sheet-scrim') && document.getElementById('pm-sess-sheet-scrim').remove();
  document.getElementById('pm-sess-sheet') && document.getElementById('pm-sess-sheet').remove();
}

const _projectGateway = (project) => getGateway(project?.gatewayId) || loadGatewayCatalog().find(isCurrentGateway);
/** Its files can go somewhere else: it has a folder, and its Prometheus has other computers. */
function _projectCanMove(project) {
  const home = _projectGateway(project)?.gatewayId;
  return Boolean(project && (project.place || project.workspacePath)) && loadGatewayViews().some((view) => { const at = chatTargetOf(view.gatewayId); return at.gatewayId === home && at.computer; });
}

function _openSessionContextSheet(sessionId, sessionTitle, callbacks, anchor = null, itemType = 'session') {
  _closeSessionSheetImmediate({ keepLift: true });
  const isProject = itemType === 'project';
  const project = isProject ? _drawerProjects.find((item) => String(item?.id || '') === String(sessionId)) : null;
  if (isProject) sessionTitle = project?.name || 'Project';
  const pinned = isProject ? _isProjectPinned(project) : _isPinned(sessionId);
  const cachedSession = isProject ? null : _findCachedDrawerSession(sessionId);
  const settled = isProject ? project?.settled === true || Number(project?.settledAt || 0) > 0 : _drawerSessionView === 'settled' || cachedSession?.settled === true || Number(cachedSession?.settledAt || 0) > 0;
  const owningProject = isProject ? null : (_drawerProjects || []).find((item) => (item?.sessions || []).some((sess) => String(sess?.id || '') === String(sessionId))) || null;
  const cb = callbacks || {};

  const scrim = document.createElement('div');
  scrim.id = 'pm-sess-sheet-scrim';
  scrim.className = 'pm-msheet-scrim';

  const sheet = document.createElement('div');
  sheet.id = 'pm-sess-sheet';
  sheet.className = 'pm-msheet pm-msheet-session-context';
  sheet.setAttribute('role', 'dialog');
  sheet.setAttribute('aria-modal', 'true');
  sheet.setAttribute('aria-label', 'Chat options');

  const pinLabel = pinned ? 'Unpin from top' : 'Pin to top';
  const itemLabel = isProject ? 'Project' : 'Chat';
  const titleSafe = escapeHtml(sessionTitle || 'Chat');
  const pinIconSvg = ICONS.pin;
  const trashIconSvg = ICONS.trash;
  const renameIconSvg = ICONS.compose;
  const unreadIconSvg = ICONS.unread;
  const settleIconSvg = ICONS.clock;
  const projectIcon = '<span class="pm-sess-action-icon pm-i" aria-hidden="true">' + ICONS.folder + '</span>';

  sheet.innerHTML =
    '<div class="pm-msheet-handle"></div>' +
    '<div class="pm-msheet-head">' +
      '<div class="pm-msheet-title pm-sess-sheet-title">' + titleSafe + '</div>' +
      '<button type="button" class="pm-msheet-close" aria-label="Close">&times;</button>' +
    '</div>' +
    '<div class="pm-msheet-body" id="pm-sess-sheet-body">' +
      '<div class="pm-msheet-rows">' +
        '<button type="button" class="pm-msheet-row pm-sess-action-row" data-sess-action="pin">' +
          '<span class="pm-sess-action-icon pm-i">' + pinIconSvg + '</span>' +
          '<span class="pm-msheet-row-label">' + pinLabel + '</span>' +
        '</button>' +
        '<button type="button" class="pm-msheet-row pm-sess-action-row" data-sess-action="rename">' +
          '<span class="pm-sess-action-icon pm-i">' + renameIconSvg + '</span>' +
          '<span class="pm-msheet-row-label">Rename</span>' +
        '</button>' +
        (isProject ? '' : '<button type="button" class="pm-msheet-row pm-sess-action-row" data-sess-action="unread">' +
          '<span class="pm-sess-action-icon pm-i pm-sess-unread-icon">' + unreadIconSvg + '</span>' +
          '<span class="pm-msheet-row-label">Mark as unread</span>' +
        '</button>') +
        '<button type="button" class="pm-msheet-row pm-sess-action-row" data-sess-action="settle">' +
          '<span class="pm-sess-action-icon pm-i">' + settleIconSvg + '</span>' +
          '<span class="pm-msheet-row-label">' + (settled ? 'Unsettle ' : 'Settle ') + itemLabel.toLowerCase() + '</span>' +
        '</button>' +
        (isProject ? '<button type="button" class="pm-msheet-row pm-sess-action-row" data-sess-action="project-settings">' + projectIcon + '<span class="pm-msheet-row-label">Instructions & folder\u2026</span></button>' + (_projectCanMove(project) ? '<button type="button" class="pm-msheet-row pm-sess-action-row" data-sess-action="move-computer"><span class="pm-sess-action-icon pm-i" aria-hidden="true">' + ICONS.monitor + '</span><span class="pm-msheet-row-label">Move to another computer\u2026</span></button>' : '') : '<button type="button" class="pm-msheet-row pm-sess-action-row" data-sess-action="move-project">' + projectIcon + '<span class="pm-msheet-row-label">Move to project\u2026</span></button>') +
        (owningProject ? '<button type="button" class="pm-msheet-row pm-sess-action-row" data-sess-action="remove-project">' + projectIcon + '<span class="pm-msheet-row-label">Remove from project</span></button>' : '') +
        (!owningProject && (project?.gatewayId || cachedSession?.gatewayId || parseTargetNamespacedId(sessionId)) ? '<button type="button" class="pm-msheet-row pm-sess-action-row" data-sess-action="transfer">' + projectIcon + '<span class="pm-msheet-row-label">Transfer ownership…</span></button>' : '') +
        '<button type="button" class="pm-msheet-row pm-sess-action-row pm-sess-action-delete" data-sess-action="delete">' +
          '<span class="pm-sess-action-icon pm-i">' + trashIconSvg + '</span>' +
          '<span class="pm-msheet-row-label pm-sess-delete-label">Delete ' + itemLabel.toLowerCase() + '</span>' +
        '</button>' +
      '</div>' +
    '</div>';

  document.body.appendChild(scrim);
  document.body.appendChild(sheet);
  _positionSessionSheetAtPoint(sheet, anchor);
  requestAnimationFrame(function() {
    scrim.classList.add('open');
    sheet.classList.add('open');
  });

  var close = function() { _closeSessionSheet(); };
  scrim.addEventListener('click', close);
  var closeBtn = sheet.querySelector('.pm-msheet-close');
  if (closeBtn) closeBtn.addEventListener('click', close);

  var renameBtn = sheet.querySelector('[data-sess-action="rename"]');
  if (renameBtn) renameBtn.addEventListener('click', function() {
    pmHaptic(10);
    _closeSessionSheetImmediate();
    _openSessionRenameSheet(sessionId, sessionTitle, cb, itemType);
  });

  const transferButton = sheet.querySelector('[data-sess-action="transfer"]');
  transferButton?.addEventListener('click', async () => {
    transferButton.disabled = true;
    try {
      const { ownershipFlow } = await import('./mobile-ownership.js');
      const parsed = parseTargetNamespacedId(sessionId);
      await ownershipFlow(parsed?.gatewayId || project?.gatewayId || cachedSession?.gatewayId, isProject ? 'project' : 'chat', parsed?.targetId || sessionId, sessionTitle, message => { close(); window.pmToast?.(message, 'info'); });
    } catch (err) { window.pmToast?.(err.message || 'Check transfer status on both gateways.', 'error'); }
    finally { transferButton.disabled = false; }
  });
  var projectSettingsBtn = sheet.querySelector('[data-sess-action="project-settings"]');
  if (projectSettingsBtn) projectSettingsBtn.addEventListener('click', function() {
    pmHaptic(10);
    _openProjectSettingsSheet(project || { id: sessionId, name: sessionTitle });
  });

  sheet.querySelector('[data-sess-action="move-computer"]')?.addEventListener('click', async function() {
    pmHaptic(10);
    const target = _drawerTarget(project.id);
    const { openMoveProjectSheet } = await import('../chat/move-project-sheet.js');
    _closeSessionSheetImmediate();
    openMoveProjectSheet({
      project: { ...project, id: target.id }, request: target.request, hereName: gatewayDisplayName(_projectGateway(project)),
      onMoved: function() { if (_drawerEl && _drawerCallbacks) { _resetDrawerPageState(); _renderDrawerSessions(_drawerCallbacks).catch(function() {}); } },
      onAddComputer: function() { if (typeof _shellOnNavigate === 'function') _shellOnNavigate('#mobile/gateways'); },
    });
  });

  var pinBtn = sheet.querySelector('[data-sess-action="pin"]');
  if (pinBtn) pinBtn.addEventListener('click', async function() {
    pmHaptic(10);
    pinBtn.disabled = true;
    try {
      var nowPinned = isProject
        ? await _toggleProjectPin(project)
        : await _togglePin(sessionId);
      close();
      if (_drawerEl && _drawerCallbacks) {
        _resetDrawerPageState();
        _renderDrawerSessions(_drawerCallbacks).catch(function() {});
      }
      try { if (window.pmToast) window.pmToast(nowPinned ? 'Chat pinned to top' : 'Chat unpinned', 'success'); } catch(e) {}
    } catch (err) {
      pinBtn.disabled = false;
      try { if (window.pmToast) window.pmToast((err && err.message) || 'Could not update pin', 'error'); } catch(e) {}
    }
  });

  var unreadBtn = sheet.querySelector('[data-sess-action="unread"]');
  if (unreadBtn) unreadBtn.addEventListener('click', async function() {
    pmHaptic(10);
    unreadBtn.disabled = true;
    try {
      await _markSessionUnread(sessionId);
      close();
      if (_drawerEl && _drawerCallbacks) {
        _resetDrawerPageState();
        _renderDrawerSessions(_drawerCallbacks).catch(function() {});
      }
      try { if (window.pmToast) window.pmToast('Chat marked as unread', 'success'); } catch(e) {}
    } catch (err) {
      unreadBtn.disabled = false;
      try { if (window.pmToast) window.pmToast((err && err.message) || 'Could not mark chat as unread', 'error'); } catch(e) {}
    }
  });

  var settleBtn = sheet.querySelector('[data-sess-action="settle"]');
  if (settleBtn) settleBtn.addEventListener('click', async function() {
    pmHaptic(10);
    settleBtn.disabled = true;
    // Settled pinned chats leave the kept pinned list right away. It survives
    // page resets, so without this the chat stayed under Pinned until the
    // pinned refetch landed (or forever if that request failed).
    var markSettled = function() {
      if (itemType === 'project' || settled || !Array.isArray(_drawerPinnedSessions)) return;
      _drawerPinnedSessions = _drawerPinnedSessions.filter(function(s) { return String(s && s.id || '') !== String(sessionId); });
    };
    var run = function(confirmPinned) {
      return itemType === 'project'
        ? _projectRequest(sessionId, { method: 'PATCH', body: JSON.stringify({ settled: !settled }) })
        : _mobileSessionRequest(sessionId, settled ? '/unsettle' : '/settle', {
          method: 'POST',
          body: JSON.stringify(settled ? {} : { confirmPinned: confirmPinned === true }),
        });
    };
    try {
      // Settling is reversible (Unsettle in the Settled view), so a pinned chat
      // settles at once like on desktop instead of a native confirm dialog.
      await run(pinned === true);
      markSettled();
      if (settled) _drawerSessionView = 'active';
      close();
      if (_drawerEl && _drawerCallbacks) {
        _resetDrawerPageState();
        _renderDrawerSessions(_drawerCallbacks).catch(function() {});
      }
      try { if (window.pmToast) window.pmToast(settled ? 'Chat reopened' : 'Chat settled', 'success'); } catch(e) {}
    } catch (err) {
      var body = err && err.body;
      var needsPinnedConfirmation = !settled && body && body.code === 'pinned_confirmation_required';
      if (needsPinnedConfirmation && window.confirm('This chat is pinned. Settle it anyway? Its history will be kept.')) {
        try {
          await run(true);
          markSettled();
          close();
          if (_drawerEl && _drawerCallbacks) {
            _resetDrawerPageState();
            _renderDrawerSessions(_drawerCallbacks).catch(function() {});
          }
          try { if (window.pmToast) window.pmToast('Chat settled', 'success'); } catch(e) {}
          return;
        } catch (retryErr) { err = retryErr; }
      }
      settleBtn.disabled = false;
      var blockerMessage = Array.isArray(err && err.body && err.body.blockers)
        ? err.body.blockers.map(function(item) { return item && item.message; }).filter(Boolean).join(' ')
        : '';
      try { if (window.pmToast) window.pmToast(blockerMessage || (err && err.message) || 'Could not update chat state', 'error'); } catch(e) {}
    }
  });

  var moveProjBtn = sheet.querySelector('[data-sess-action="move-project"]');
  if (moveProjBtn) moveProjBtn.addEventListener('click', function() {
    pmHaptic(10);
    _closeSessionSheetImmediate();
    _openProjectPickerSheet(sessionId, sessionTitle).catch(function() {});
  });

  var removeProjBtn = sheet.querySelector('[data-sess-action="remove-project"]');
  if (removeProjBtn) removeProjBtn.addEventListener('click', async function() {
    pmHaptic(10);
    removeProjBtn.disabled = true;
    try {
      const target = _drawerTarget(owningProject.id);
      await detachMobileSessionFromProject(target.id, _drawerTarget(sessionId).id, target.request);
      close();
      if (_drawerEl && _drawerCallbacks) {
        _resetDrawerPageState();
        _renderDrawerSessions(_drawerCallbacks).catch(function() {});
      }
      try { if (window.pmToast) window.pmToast('Chat removed from project', 'success'); } catch(e) {}
    } catch (err) {
      removeProjBtn.disabled = false;
      try { if (window.pmToast) window.pmToast((err && err.message) || 'Could not remove chat from project', 'error'); } catch(e) {}
    }
  });

  var deleteBtn = sheet.querySelector('[data-sess-action="delete"]');
  if (deleteBtn) deleteBtn.addEventListener('click', function() {
    pmHaptic(10);
    _closeSessionSheetImmediate();
    _openSessionDeleteConfirmSheet(sessionId, sessionTitle, cb, itemType);
  });
}

function _openSessionRenameSheet(sessionId, currentTitle, callbacks, itemType = 'session') {
  _closeSessionSheetImmediate();
  var cb = callbacks || {};

  var scrim = document.createElement('div');
  scrim.id = 'pm-sess-sheet-scrim';
  scrim.className = 'pm-msheet-scrim';

  var sheet = document.createElement('div');
  sheet.id = 'pm-sess-sheet';
  sheet.className = 'pm-msheet pm-msheet-rename';
  sheet.setAttribute('role', 'dialog');
  sheet.setAttribute('aria-modal', 'true');

  var titleSafe = escapeHtml(currentTitle || '');
  sheet.innerHTML =
    '<div class="pm-msheet-handle"></div>' +
    '<div class="pm-msheet-head">' +
      '<div class="pm-msheet-title">Rename ' + (itemType === 'project' ? 'Project' : 'Chat') + '</div>' +
      '<button type="button" class="pm-msheet-close" aria-label="Close">&times;</button>' +
    '</div>' +
    '<div class="pm-msheet-body" id="pm-sess-sheet-body">' +
      '<div class="pm-sess-rename-wrap">' +
        '<input id="pm-sess-rename-input" class="pm-sess-rename-input" type="text" maxlength="200" placeholder="Chat name\u2026" autocomplete="off" spellcheck="false" enterkeyhint="done" inputmode="text" />' +
      '</div>' +
      '<p class="pm-sess-rename-hint">Rename applies on both desktop and mobile.</p>' +
    '</div>';

  document.body.appendChild(scrim);
  document.body.appendChild(sheet);

  // --- Keyboard-following: mirror the composer's visualViewport pattern ---
  var _renameVvCleanup = null;
  var _vv = window.visualViewport || null;
  function _applyRenameKbOffset() {
    var offset = _vv ? Math.max(0, Math.round(window.innerHeight - _vv.height - (_vv.offsetTop || 0))) : 0;
    var isOpen = offset > 90;
    sheet.style.top = isOpen ? 'auto' : '';
    sheet.style.bottom = isOpen ? (offset + 8) + 'px' : '';
    sheet.style.maxHeight = isOpen ? Math.min((_vv ? _vv.height : window.innerHeight) - 24, 420) + 'px' : '';
    // Scroll doc back to top so iOS doesn't lift the fixed sheet above the keyboard
    try {
      if (window.pageYOffset) window.scrollTo(0, 0);
      var de = document.scrollingElement || document.documentElement;
      if (de && de.scrollTop) de.scrollTop = 0;
    } catch (e) {}
  }
  if (_vv) {
    _vv.addEventListener('resize', _applyRenameKbOffset);
    _vv.addEventListener('scroll', _applyRenameKbOffset);
    _renameVvCleanup = function() {
      _vv.removeEventListener('resize', _applyRenameKbOffset);
      _vv.removeEventListener('scroll', _applyRenameKbOffset);
    };
  }

  // Focus synchronously (required for iOS keyboard to open)
  var _renameInput = document.getElementById('pm-sess-rename-input');
  if (_renameInput) { _renameInput.value = currentTitle || ''; _renameInput.focus(); _renameInput.select(); }
  requestAnimationFrame(function() {
    scrim.classList.add('open');
    sheet.classList.add('open');
    // Fallback: iOS sometimes needs a second focus call once the sheet is visible
    var input = document.getElementById('pm-sess-rename-input');
    if (input) {
      if (!input.value) input.value = currentTitle || '';
      setTimeout(function() { input.focus(); input.select(); _applyRenameKbOffset(); }, 80);
    }
  });

  var close = function() {
    if (_renameVvCleanup) { _renameVvCleanup(); _renameVvCleanup = null; }
    _closeSessionSheet();
  };
  scrim.addEventListener('click', close);
  var closeBtn = sheet.querySelector('.pm-msheet-close');
  if (closeBtn) closeBtn.addEventListener('click', close);


  var doSave = async function() {
    var input = document.getElementById('pm-sess-rename-input');
    var newTitle = input ? String(input.value || '').trim() : '';
    if (!newTitle) {
      try { if (window.pmToast) window.pmToast('Name cannot be empty', 'error'); } catch(e) {}
      return;
    }
    var saveBtn = document.getElementById('pm-sess-rename-save');
    if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = 'Saving\u2026'; }
    try {
      await (itemType === 'project'
        ? _projectRequest(sessionId, { method: 'PATCH', body: JSON.stringify({ name: newTitle }) })
        : _mobileSessionRequest(sessionId, '', { method: 'PATCH', body: JSON.stringify({ title: newTitle }) }));
      pmHaptic(10);
      close();
      if (_drawerEl && _drawerCallbacks) {
        _resetDrawerPageState();
        _renderDrawerSessions(_drawerCallbacks).catch(function() {});
      }
      try { window.dispatchEvent(new CustomEvent('pm-session-renamed', { detail: { sessionId: sessionId, title: newTitle } })); } catch(e) {}
      try { if (window.pmToast) window.pmToast((itemType === 'project' ? 'Project' : 'Chat') + ' renamed', 'success'); } catch(e) {}
    } catch(err) {
      try { if (window.pmToast) window.pmToast((err && err.message) || 'Could not rename chat', 'error'); } catch(e) {}
      if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = 'Save'; }
    }
  };

  var renameInput = document.getElementById('pm-sess-rename-input');
  if (renameInput) renameInput.addEventListener('keydown', function(e) {
    if (e.key === 'Enter') { e.preventDefault(); doSave(); }
    if (e.key === 'Escape') close();
  });
}

// Project Instructions + linked folder (mobile parity with the desktop project card).
// Also opened from the project card in the Sources sheet (mobile-sources-panel.js).
window.__pmOpenProjectSettings = function(project) { _openProjectSettingsSheet(project); };
async function _openProjectSettingsSheet(project) {
  const scope = _currentProjectScope();
  const fields = await loadProjectFields();
  if (!fields || scope !== _currentProjectScope()) return;
  const { projectFolderFieldHtml, projectFolderValue, wireProjectFolderField, readProjectFolder } = fields;
  _closeSessionSheetImmediate();
  var scrim = document.createElement('div');
  scrim.id = 'pm-sess-sheet-scrim';
  scrim.className = 'pm-msheet-scrim';
  var sheet = document.createElement('div');
  sheet.id = 'pm-sess-sheet';
  sheet.className = 'pm-msheet pm-project-settings-sheet';
  sheet.setAttribute('role', 'dialog');
  sheet.setAttribute('aria-modal', 'true');
  sheet.innerHTML =
    '<div class="pm-msheet-handle"></div>' +
    '<div class="pm-msheet-head">' +
      '<div class="pm-msheet-title">' + escapeHtml(project.name || 'Project') + '</div>' +
      '<button type="button" class="pm-msheet-close" aria-label="Close">&times;</button>' +
    '</div>' +
    '<div class="pm-msheet-body" id="pm-sess-sheet-body">' +
      '<form class="pm-move-new-project pm-project-settings-form" novalidate>' +
        '<label class="pm-project-folder-label" for="pm-project-instructions">Instructions</label>' +
        '<textarea id="pm-project-instructions" class="pm-project-folder-input pm-project-instructions-input" rows="6" placeholder="Rules every chat in this project follows. Prometheus never edits these.">' + escapeHtml(project.instructions || '') + '</textarea>' +
        projectFolderFieldHtml('pm-settings', projectFolderValue(project)) +
        '<div class="pm-move-new-project-error" role="alert" hidden></div>' +
        '<div class="pm-move-new-project-actions">' +
          '<button type="button" class="pm-move-btn" data-settings-cancel>Cancel</button>' +
          '<button type="submit" class="pm-move-btn pm-move-btn-primary">Save</button>' +
        '</div>' +
      '</form>' +
    '</div>';
  document.body.appendChild(scrim);
  document.body.appendChild(sheet);
  requestAnimationFrame(function() { scrim.classList.add('open'); sheet.classList.add('open'); });
  var close = function() { _closeSessionSheet(); };
  scrim.addEventListener('click', close);
  sheet.querySelector('.pm-msheet-close').addEventListener('click', close);
  sheet.querySelector('[data-settings-cancel]').addEventListener('click', close);
  const target = _drawerTarget(project.id);
  wireProjectFolderField(sheet, target.request);
  var form = sheet.querySelector('form');
  var errorEl = sheet.querySelector('.pm-move-new-project-error');
  form.addEventListener('submit', async function(event) {
    event.preventDefault();
    var save = form.querySelector('[type="submit"]');
    save.disabled = true;
    errorEl.hidden = true;
    try {
      await updateMobileProject(target.id, {
        instructions: String(sheet.querySelector('#pm-project-instructions').value || ''),
        workspacePath: readProjectFolder(sheet) || '',
      }, target.request);
      close();
      if (_drawerEl && _drawerCallbacks) {
        _resetDrawerPageState();
        _renderDrawerSessions(_drawerCallbacks).catch(function() {});
      }
      try { if (window.pmToast) window.pmToast('Project saved', 'success'); } catch(e) {}
    } catch (err) {
      save.disabled = false;
      errorEl.textContent = (err && err.message) || 'Could not save project';
      errorEl.hidden = false;
    }
  });
}

// Project picker for "Move to project…". Reuses the session action sheet markup.
async function _openProjectPickerSheet(sessionId, sessionTitle) {
  _closeSessionSheetImmediate();
  const target = _drawerTarget(sessionId);
  const scope = _currentProjectScope();
  const projects = await _loadDrawerProjects(target.request);
  if (scope !== _currentProjectScope()) return;
  if (!projects) { window.pmToast?.('Could not load projects. Try again.', 'error'); return; }

  var scrim = document.createElement('div');
  scrim.id = 'pm-sess-sheet-scrim';
  scrim.className = 'pm-msheet-scrim';

  var sheet = document.createElement('div');
  sheet.id = 'pm-sess-sheet';
  sheet.className = 'pm-msheet';
  sheet.setAttribute('role', 'dialog');
  sheet.setAttribute('aria-modal', 'true');

  var titleSafe = escapeHtml(sessionTitle || 'This chat');
  var rows = '<button type="button" class="pm-msheet-row pm-sess-action-row pm-move-new-row" data-move-new-project><span class="pm-msheet-row-label">+ New project</span></button>' +
    projects.map(function(project) {
      return '<button type="button" class="pm-msheet-row pm-sess-action-row" data-project-id="' + escapeHtml(String(project.id)) + '"><span class="pm-msheet-row-label">' + escapeHtml(project.name || 'Untitled project') + '</span></button>';
    }).join('');
  sheet.innerHTML =
    '<div class="pm-msheet-handle"></div>' +
    '<div class="pm-msheet-head">' +
      '<div class="pm-msheet-title">Move to project\u2026</div>' +
      '<button type="button" class="pm-msheet-close" aria-label="Close">&times;</button>' +
    '</div>' +
    '<div class="pm-msheet-body" id="pm-sess-sheet-body">' +
      '<p class="pm-sess-delete-msg">\u201C<strong>' + titleSafe + '</strong>\u201D keeps its history and leaves its current project.</p>' +
      '<div class="pm-msheet-rows">' + rows + '</div>' +
    '</div>';

  document.body.appendChild(scrim);
  document.body.appendChild(sheet);
  requestAnimationFrame(function() { scrim.classList.add('open'); sheet.classList.add('open'); });

  var close = function() { _closeSessionSheet(); };
  scrim.addEventListener('click', close);
  var closeBtn = sheet.querySelector('.pm-msheet-close');
  if (closeBtn) closeBtn.addEventListener('click', close);

  var refreshAfterMove = function() {
    if (_drawerEl && _drawerCallbacks) {
      _resetDrawerPageState();
      _renderDrawerSessions(_drawerCallbacks).catch(function() {});
    }
    try { if (window.pmToast) window.pmToast('Chat moved to project', 'success'); } catch(e) {}
  };
  var newBtn = sheet.querySelector('[data-move-new-project]');
  if (newBtn) newBtn.addEventListener('click', function() {
    pmHaptic(10);
    close();
    void import('../chat/new-project-sheet.js').then(function({ openNewProjectSheet }) {
      openNewProjectSheet({
        request: target.request, hereName: gatewayDisplayName(getGateway(parseTargetNamespacedId(sessionId)?.gatewayId) || loadGatewayCatalog().find(isCurrentGateway)),
        create: async function(wanted) {
          var project = await createMobileProject(wanted.name, wanted.workspacePath, target.request);
          if (!project || !project.id) throw new Error('Prometheus did not return the new project.');
          await attachMobileSessionToProject(project.id, target.id, target.request);
          return project;
        },
        onCreated: refreshAfterMove,
      });
    });
  });

  sheet.querySelectorAll('[data-project-id]').forEach(function(btn) {
    btn.addEventListener('click', async function() {
      pmHaptic(10);
      btn.disabled = true;
      try {
        await attachMobileSessionToProject(btn.getAttribute('data-project-id'), target.id, target.request);
        close();
        refreshAfterMove();
      } catch (err) {
        btn.disabled = false;
        try { if (window.pmToast) window.pmToast((err && err.message) || 'Could not move chat', 'error'); } catch(e) {}
      }
    });
  });
}

function _openSessionDeleteConfirmSheet(sessionId, sessionTitle, callbacks, itemType = 'session') {
  _closeSessionSheetImmediate();
  var cb = callbacks || {};

  var scrim = document.createElement('div');
  scrim.id = 'pm-sess-sheet-scrim';
  scrim.className = 'pm-msheet-scrim';

  var sheet = document.createElement('div');
  sheet.id = 'pm-sess-sheet';
  sheet.className = 'pm-msheet';
  sheet.setAttribute('role', 'dialog');
  sheet.setAttribute('aria-modal', 'true');

  var titleSafe = escapeHtml(sessionTitle || 'This chat');
  var trashIconSvg = ICONS.trash;
  var isProjectDelete = itemType === 'project';
  var deleteChatsToo = false;
  sheet.innerHTML =
    '<div class="pm-msheet-handle"></div>' +
    '<div class="pm-msheet-head">' +
      '<div class="pm-msheet-title pm-sess-delete-title">' + (isProjectDelete ? 'Delete project?' : 'Delete Chat?') + '</div>' +
      '<button type="button" class="pm-msheet-close" aria-label="Close">&times;</button>' +
    '</div>' +
    '<div class="pm-msheet-body" id="pm-sess-sheet-body">' +
      '<p class="pm-sess-delete-msg">\u201C<strong>' + titleSafe + '</strong>\u201D ' + (isProjectDelete ? 'will be deleted along with its files (instructions, knowledge, and workspace folder). Its chats are kept and move back to Chats.' : 'will be permanently deleted and cannot be undone.') + '</p>' +
      (!isProjectDelete ? '<label class="pm-sess-delete-msg" style="display:flex;gap:10px;align-items:center"><input type="checkbox" id="pm-delete-references-too"> Also delete saved references from this chat</label><p class="pm-sess-delete-msg">Saved references are kept unless checked.</p>' : '') +
      '<div class="pm-msheet-rows pm-sess-confirm-rows">' +
        '<button type="button" class="pm-msheet-row pm-sess-action-row pm-sess-action-delete" id="pm-sess-confirm-delete">' +
          '<span class="pm-sess-action-icon pm-i">' + trashIconSvg + '</span>' +
          '<span class="pm-msheet-row-label pm-sess-delete-label">' + (isProjectDelete ? 'Delete project' : 'Delete permanently') + '</span>' +
        '</button>' +
        (isProjectDelete ? '<button type="button" class="pm-msheet-row pm-sess-action-row pm-sess-action-delete" id="pm-sess-delete-chats-too"><span class="pm-msheet-row-label pm-sess-delete-label">Delete project and its chats</span></button>' : '') +
        '<button type="button" class="pm-msheet-row pm-sess-action-row" id="pm-sess-cancel-delete">' +
          '<span class="pm-msheet-row-label">Cancel</span>' +
        '</button>' +
      '</div>' +
    '</div>';

  document.body.appendChild(scrim);
  document.body.appendChild(sheet);
  requestAnimationFrame(function() { scrim.classList.add('open'); sheet.classList.add('open'); });

  var close = function() { _closeSessionSheet(); };
  scrim.addEventListener('click', close);
  var closeBtn = sheet.querySelector('.pm-msheet-close');
  if (closeBtn) closeBtn.addEventListener('click', close);
  var cancelBtn = document.getElementById('pm-sess-cancel-delete');
  if (cancelBtn) cancelBtn.addEventListener('click', close);

  // Second, explicit step for "Delete project and its chats": the same confirm button now deletes with deleteSessions=true.
  var chatsTooBtn = document.getElementById('pm-sess-delete-chats-too');
  if (chatsTooBtn) chatsTooBtn.addEventListener('click', function() {
    pmHaptic(10);
    deleteChatsToo = true;
    var msg = sheet.querySelector('.pm-sess-delete-msg');
    if (msg) msg.innerHTML = '<strong>Delete the project and every chat in it?</strong> Their history will be permanently deleted and cannot be undone.';
    chatsTooBtn.style.display = 'none';
    var lblChats = document.querySelector('#pm-sess-confirm-delete .pm-msheet-row-label');
    if (lblChats) lblChats.textContent = 'Delete project and chats';
  });

  var confirmBtn = document.getElementById('pm-sess-confirm-delete');
  if (confirmBtn) confirmBtn.addEventListener('click', async function() {
    confirmBtn.disabled = true;
    var lbl = confirmBtn.querySelector('.pm-msheet-row-label');
    if (lbl) lbl.textContent = 'Deleting\u2026';
    try {
      var deleteResult = await (itemType === 'project'
         ? _projectRequest(sessionId, { method: 'DELETE' }, deleteChatsToo ? '?deleteSessions=true' : '')
         : _mobileSessionRequest(sessionId, sheet.querySelector('#pm-delete-references-too')?.checked ? '?deleteReferences=true' : '', { method: 'DELETE' }));
      if (deleteResult && deleteResult.references === 'partial') {
        try { if (window.pmToast) window.pmToast(deleteResult.warning || 'Chat deleted, but some references could not be removed. Check Memory → References.', 'warning'); } catch(e) {}
      }
      pmHaptic(14);
      if (isProjectDelete) {
        _drawerExpandedProjectIds.delete(sessionId);
      } else {
        _setLocalPinned(sessionId, false);
        _forgetDrawerSessionState(sessionId);
        try {
          const keys = Object.keys(localStorage).filter(key => key.includes(sessionId));
          for (const key of keys) localStorage.removeItem(key);
          const route = decodeURIComponent(localStorage.getItem('pm_mobile_chat_tab_route') || '');
          if (route === sessionId) localStorage.removeItem('pm_mobile_chat_tab_route');
        } catch {}
        window.dispatchEvent(new CustomEvent('pm-session-deleted', { detail: { sessionId } }));
      }
      close();
      if (_drawerEl && _drawerCallbacks) {
        _resetDrawerPageState();
        _renderDrawerSessions(_drawerCallbacks).catch(function() {});
      }
      window.pmToast?.(isProjectDelete ? 'Project deleted' : 'Chat deleted', 'success');
    } catch(err) {
      window.pmToast?.(err?.message || (isProjectDelete ? 'Could not delete project' : 'Could not delete chat'), 'error');
      confirmBtn.disabled = false;
      var lbl2 = confirmBtn.querySelector('.pm-msheet-row-label');
      if (lbl2) lbl2.textContent = isProjectDelete ? (deleteChatsToo ? 'Delete project and chats' : 'Delete project') : 'Delete permanently';
    }
  });
}


function _highlightSnippet(content, matchedIndex, query, maxLen = 132) {
  const raw = String(content || '').replace(/\s+/g, ' ').trim();
  const q = String(query || '').trim();
  if (!raw || !q) return escapeHtml(raw);
  const lower = raw.toLowerCase();
  const idx = Number.isFinite(Number(matchedIndex)) && Number(matchedIndex) >= 0
    ? Number(matchedIndex)
    : lower.indexOf(q.toLowerCase());
  const safe = idx >= 0 ? idx : 0;
  const half = Math.floor(maxLen / 2);
  let start = Math.max(0, safe - half);
  let end = Math.min(raw.length, start + maxLen);
  if (end - start < maxLen) start = Math.max(0, end - maxLen);
  let snippet = raw.slice(start, end).trim();
  if (start > 0) snippet = '...' + snippet;
  if (end < raw.length) snippet += '...';
  const escaped = escapeHtml(snippet);
  return escaped.replace(new RegExp(`(${_escapeRegExp(q)})`, 'ig'), '<mark>$1</mark>');
}

function _searchIcon() {
  return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/></svg>';
}

function _resetDrawerSearch() {
  if (!_drawerEl) return;
  const input = _drawerEl.querySelector('#pm-drawer-search-input');
  _drawerSearch = '';
  if (input) input.value = '';
  if (_drawerCallbacks) _renderDrawerSearchState(_drawerCallbacks);
}

function _formatSessionDate(value) {
  try {
    return new Date(Number(value || Date.now())).toLocaleDateString([], { month: 'short', day: 'numeric' });
  } catch {
    return '';
  }
}

function _escHandler(e) {
  if (e.key === 'Escape') closeDrawer();
}

// The drawer slide is a compositor transform. Main-thread work started during it
// (list rebuilds, refresh renders) is what makes it stutter on phones, so open and
// close defer that work until the slide has finished.
let _drawerOpenWorkTimers = [];
let _drawerCloseResetTimer = null;

function _drawerSlideMs() {
  try {
    const raw = getComputedStyle(document.body).getPropertyValue('--pm-motion-layout-duration').trim();
    const value = Number.parseFloat(raw);
    if (!Number.isFinite(value)) return 300;
    const ms = /ms$/.test(raw) ? value : /s$/.test(raw) ? value * 1000 : value;
    return Math.max(0, Math.min(800, ms));
  } catch {
    return 300;
  }
}

function _isDrawerOpen() {
  return document.body.classList.contains('pm-mobile-drawer-open');
}

let drawerBranches;
function _syncDrawerBranches() {
  if (!_isDrawerOpen()) return;
  import('./mobile-drawer-branches.js').then(({ createDrawerBranches }) => {
    if (!_isDrawerOpen()) return;
    drawerBranches ||= createDrawerBranches({ parseTargetNamespacedId, mobileGatewayFetch, gatewayFetchJson, getGateway, scope: _currentProjectScope });
    drawerBranches.observe(_drawerEl);
  }).catch(() => {});
}
window.addEventListener('pm-device-revoked', () => { drawerBranches?.reset(); drawerBranches = null; });

export function openDrawer() {
  if (!_drawerEl || !_scrimEl || window.__pmMobilePairingActive) return;
  if (_drawerCloseResetTimer) {
    // Reopened before the previous close finished: apply its pending reset now.
    clearTimeout(_drawerCloseResetTimer);
    _drawerCloseResetTimer = null;
    _resetDrawerSearch();
  }
  if (!_isDrawerOpen() && !_drawerProjectsCollapsed) {
    _drawerProjectsCollapsed = true;
    _drawerEl.querySelector('[data-drawer-project-toggle]')?.setAttribute('aria-expanded', 'false');
    const projects = _drawerEl.querySelector('#pm-drawer-project-content');
    if (projects) {
      projects.getAnimations?.().find(a => a.id === 'drawer-list')?.cancel();
      projects.hidden = true;
    }
  }
  // A newly mounted shell has no previous DOM to slide in. Restore the
  // known tree immediately, without probing the network during the slide.
  if (_projectScope && _projectScope !== _currentProjectScope()) _clearDrawerProjects();
  if (_projectScope && !_drawerSearch && _drawerCallbacks && !_drawerEl.querySelector('#pm-drawer-project-list > *')) {
    _renderDrawerProjects();
    _wireDrawerSessionControls(_drawerCallbacks);
  }
  document.body.classList.add('pm-mobile-drawer-open');
  _drawerEl.classList.add('open');
  _scrimEl.classList.add('open');
  _startDrawerGatewayHeartbeat();
  if (_drawerCallbacks) {
    _drawerOpenWorkTimers.forEach(clearTimeout);
    const settleMs = _drawerSlideMs() + 40;
    // The previously rendered list stays visible while the drawer slides in.
    _drawerOpenWorkTimers = [
      setTimeout(() => {
        _syncDrawerBranches();
        if (_isDrawerOpen()) refreshMobileDrawerSessions({ force: true }).catch(() => {});
      }, settleMs),
    ];
  }
}

export function closeDrawer() {
  drawerBranches?.stop();
  _drawerOpenWorkTimers.forEach(clearTimeout);
  _drawerOpenWorkTimers = [];
  if (!_drawerEl || !_scrimEl) {
    _resetDrawerSearch();
    return;
  }
  document.body.classList.remove('pm-mobile-drawer-open');
  const drawerSearchInput = _drawerEl.querySelector('#pm-drawer-search-input');
  if (drawerSearchInput && document.activeElement === drawerSearchInput) drawerSearchInput.blur();
  _drawerSearchMorph?.deactivate?.();
  _drawerEl.classList.remove('open');
  _scrimEl.classList.remove('open');
  _stopDrawerGatewayHeartbeat();
  // Clearing search re-renders the list; run it once the drawer is off screen.
  clearTimeout(_drawerCloseResetTimer);
  _drawerCloseResetTimer = setTimeout(() => {
    _drawerCloseResetTimer = null;
    if (!_isDrawerOpen()) _resetDrawerSearch();
  }, _drawerSlideMs() + 40);
  // Listeners (hamburger glass capture) do DOM-heavy work; keep it off the slide.
  setTimeout(() => document.dispatchEvent(new CustomEvent('pm-drawer-closed')), _drawerSlideMs() + 40);
}

export function renderMobileHeader({ title, online = true, showModelBadge = true, leftIcon = 'menu', onLeft, onSettings, extras = '', rightActions = '', hideTitle = false, hideBrand = false }) {
  const settingsButton = `<button class="pm-icon-btn" data-action="settings" aria-label="More">${ICONS.dots}</button>`;
  const modelBadge = online && showModelBadge ? `<button type="button" class="pm-online pm-model-badge" aria-live="polite" aria-label="Current model — tap for reasoning, hold to switch model">
          <span class="pm-model-speed-icon" aria-label="Fast mode" title="Fast mode" ${window.__pmModelBadgeFast ? '' : 'hidden'}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M13.4 2 4.5 13h6.7L10.6 22l8.9-11h-6.7L13.4 2Z"/></svg></span>
          <span class="pm-model-badge-label">${escapeHtml(mobileModelBadgeSeedLabel())}</span>
          <input type="checkbox" switch class="pm-haptic-switch-overlay" aria-hidden="true" tabindex="-1" />
        </button>` : '';
  const headerRightActions = String(rightActions || '').trim()
    ? `<span class="pm-header-action-cluster">
          ${rightActions}
          ${settingsButton}
        </span>`
    : settingsButton;
  return `
    <header class="pm-header${hideBrand ? ' pm-header-hide-brand' : ''}">
      <button class="pm-icon-btn" data-action="${leftIcon === 'back' ? 'back' : 'menu'}" aria-label="${leftIcon === 'back' ? 'Back' : 'Menu'}">${ICONS[leftIcon]}</button>
      ${modelBadge}
      <div class="pm-header-actions">
        ${headerRightActions}
      </div>
    </header>
    ${(!hideTitle || (extras && String(extras).trim()))
      ? `<div class="pm-title-row${hideTitle ? ' pm-title-row-compact' : ''}">${hideTitle ? '' : `<h1 class="pm-title">${escapeHtml(title)}</h1>`}${extras}</div>`
      : ''}
  `;
}

/* ---------------- PWA install affordance ---------------- */

function _isStandalone() {
  return window.matchMedia?.('(display-mode: standalone)').matches
    || window.navigator.standalone === true;
}

function _isIOS() {
  const ua = window.navigator.userAgent || '';
  return /iPad|iPhone|iPod/.test(ua) && !window.MSStream;
}

function _renderInstallSlot() {
  const slot = _drawerEl?.querySelector('#pm-install-slot');
  if (!slot) return;
  if (_isStandalone()) { slot.innerHTML = ''; return; }

  const deferred = window.__pmDeferredInstall || null;

  if (deferred) {
    slot.innerHTML = `
      <button class="pm-drawer-item" id="pm-install-btn" style="border-color:var(--pm-orange);background:var(--pm-orange-soft);">
        <span class="pm-icon" style="background:var(--pm-orange);color:#fff;">${ICONS.plus}</span>
        <span class="pm-flex"><strong>Install Prometheus</strong><br><span style="font-size:12px;color:var(--pm-muted);font-weight:500">Add to home screen</span></span>
        <span class="pm-chev">${ICONS.chev}</span>
      </button>
    `;
    slot.querySelector('#pm-install-btn').addEventListener('click', async () => {
      try {
        deferred.prompt();
        const { outcome } = await deferred.userChoice;
        window.__pmDeferredInstall = null;
        if (outcome === 'accepted') _renderInstallSlot();
      } catch (err) {
        console.warn('[pm-pwa] install prompt failed', err);
      }
    });
    return;
  }

  if (_isIOS()) {
    slot.innerHTML = `
      <div class="pm-drawer-item" style="cursor:default;flex-direction:column;align-items:flex-start;gap:6px;">
        <div style="display:flex;align-items:center;gap:10px;width:100%;">
          <span class="pm-icon" style="background:var(--pm-orange);color:#fff;">${ICONS.plus}</span>
          <strong style="flex:1;">Install Prometheus</strong>
        </div>
        <div style="font-size:12px;color:var(--pm-muted);font-weight:500;line-height:1.4;">
          Tap the Share button <span style="font-size:14px;">⎙</span> in Safari, then <strong>Add to Home Screen</strong>.
        </div>
      </div>
    `;
    return;
  }

  slot.innerHTML = '';
}

// Re-render the install slot if beforeinstallprompt arrives after the drawer mounts.
window.addEventListener('pm-install-available', () => _renderInstallSlot());

export function initMobileCanvasSheet() {
  if (window.__pmCanvasSheet) return;

  const sheetEl = document.createElement('div');
  sheetEl.className = 'pm-canvas-sheet';
  sheetEl.id = 'pm-canvas-sheet';
  sheetEl.setAttribute('role', 'dialog');
  sheetEl.setAttribute('aria-modal', 'true');
  sheetEl.setAttribute('aria-label', 'File viewer');
  sheetEl.innerHTML = `
    <div class="pm-canvas-sheet-scrim" id="pm-canvas-scrim"></div>
    <div class="pm-canvas-sheet-panel" id="pm-canvas-panel">
      <div class="pm-canvas-sheet-handle-bar" id="pm-canvas-handle"></div>
      <div class="pm-canvas-sheet-header">
        <div class="pm-canvas-sheet-tabs" id="pm-canvas-tabs"></div>
        <button type="button" class="pm-canvas-sheet-close-btn" id="pm-canvas-close" aria-label="Close">✕</button>
      </div>
      <div class="pm-canvas-sheet-toolbar">
        <span class="pm-canvas-sheet-file-name" id="pm-canvas-file-name"></span>
        <span class="pm-canvas-interaction-toggle" id="pm-canvas-interaction-toggle" style="display:none;" role="group" aria-label="Canvas interaction mode">
          <button type="button" class="pm-canvas-interaction-btn" data-canvas-interaction-mode="interact" aria-pressed="false">Interact</button>
          <button type="button" class="pm-canvas-interaction-btn" data-canvas-interaction-mode="inspect" aria-pressed="false">Inspect</button>
        </span>
        <button type="button" class="pm-canvas-sheet-save-btn" id="pm-canvas-fullscreen" style="display:none;" aria-label="Open fullscreen canvas">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 3H3v5"/><path d="M16 3h5v5"/><path d="M21 16v5h-5"/><path d="M3 16v5h5"/></svg>
          Fullscreen
        </button>
        <button type="button" class="pm-canvas-sheet-save-btn" id="pm-canvas-preview" style="display:none;" aria-label="Render preview">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M8 12s1.5-3 4-3 4 3 4 3-1.5 3-4 3-4-3-4-3z"/><circle cx="12" cy="12" r="1.5" fill="currentColor"/></svg>
          Preview
        </button>
        <button type="button" class="pm-canvas-sheet-save-btn" id="pm-canvas-save" aria-label="Save current canvas file">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>
          Save
        </button>
      </div>
      <button type="button" class="pm-canvas-fullscreen-exit" id="pm-canvas-fullscreen-exit" aria-label="Exit fullscreen canvas">✕</button>
      <div class="pm-canvas-sheet-body" id="pm-canvas-body">
        <div class="pm-canvas-sheet-empty">No file open</div>
      </div>
    </div>
  `;
  document.body.appendChild(sheetEl);

  const api = {
    tabs: [],
    activeIdx: -1,

    open(file) {
      const src = String(file.src || '');
      const existing = src ? api.tabs.findIndex(t => t.src === src) : -1;
      if (existing >= 0) {
        api.activeIdx = existing;
      } else {
        api.tabs.push({
          id: `cs${Date.now()}`,
          name: String(file.name || 'File'),
          kind: String(file.kind || 'file'),
          path: String(file.path || ''),
          src,
          download: String(file.download || src),
          interactionMode: normalizeCanvasInteractionMode(file.interactionMode) || defaultCanvasInteractionMode(file),
          openMode: String(file.openMode || ''),
        });
        api.activeIdx = api.tabs.length - 1;
      }
      api._render();
      sheetEl.classList.add('open');
    },

    close() {
      api.setFullscreen(false);
      sheetEl.classList.remove('open');
    },

    switchTab(idx) {
      if (idx < 0 || idx >= api.tabs.length) return;
      api.activeIdx = idx;
      api._render();
    },

    removeTab(idx) {
      api.tabs.splice(idx, 1);
      if (!api.tabs.length) { api.close(); return; }
      api.activeIdx = Math.min(api.activeIdx, api.tabs.length - 1);
      api._render();
    },

    _render() {
      const tabsEl = document.getElementById('pm-canvas-tabs');
      const bodyEl = document.getElementById('pm-canvas-body');
      const fileNameEl = document.getElementById('pm-canvas-file-name');
      resetCanvasZoom(bodyEl); // Return the image's Save button before replacing the tab.
      const saveEl = document.getElementById('pm-canvas-save');
      const previewBtn = document.getElementById('pm-canvas-preview');
      const fullscreenBtn = document.getElementById('pm-canvas-fullscreen');
      const interactionToggle = document.getElementById('pm-canvas-interaction-toggle');
      if (!tabsEl || !bodyEl) return;

      const tab = api.tabs[api.activeIdx] || null;
      if (tab && !normalizeCanvasInteractionMode(tab.interactionMode)) {
        tab.interactionMode = defaultCanvasInteractionMode(tab);
      }
      const liveWebCanvas = !!(tab && isLiveWebCanvasFile(tab));
      bodyEl.classList.toggle('has-live-frame', liveWebCanvas);

      tabsEl.innerHTML = api.tabs.map((t, i) => `
        <button type="button" class="pm-canvas-sheet-tab${i === api.activeIdx ? ' active' : ''}" data-cs-tab="${i}" title="${escapeHtml(t.name)}">
          <span class="pm-canvas-sheet-tab-name">${escapeHtml(t.name)}</span>
          <span class="pm-canvas-sheet-tab-close" data-cs-close="${i}">×</span>
        </button>
      `).join('');

      if (fileNameEl) fileNameEl.textContent = tab?.name || '';
      if (saveEl) {
        saveEl.disabled = !tab;
        saveEl.dataset.href = tab?.download || tab?.src || '';
        saveEl.dataset.filename = tab?.name || 'file';
      }
      // Warm media files so Save can open the iOS share sheet inside the tap.
      if (tab && ['image', 'video', 'audio'].includes(tab.kind)) warmCanvasSaveFile(tab);

      // Show Preview button for file types that benefit from screenshot rendering
      const previewable = tab && tab.path && !['image', 'video', 'audio'].includes(tab.kind);
      if (previewBtn) previewBtn.style.display = previewable ? '' : 'none';
      if (fullscreenBtn) fullscreenBtn.style.display = tab ? '' : 'none';
      const iframeBacked = !!(tab && !['image', 'video', 'audio'].includes(tab.kind));
      if (interactionToggle) {
        interactionToggle.style.display = iframeBacked && !liveWebCanvas ? 'inline-flex' : 'none';
        interactionToggle.querySelectorAll('[data-canvas-interaction-mode]').forEach((button) => {
          const mode = button.getAttribute('data-canvas-interaction-mode');
          const active = mode === (tab?.interactionMode || 'inspect');
          button.classList.toggle('active', active);
          button.setAttribute('aria-pressed', String(active));
        });
      }

      if (!tab) {
        bodyEl.innerHTML = '<div class="pm-canvas-sheet-empty">No file open</div>';
        sheetEl.classList.remove('is-interacting', 'is-inspecting');
        resetCanvasZoom(bodyEl);
        return;
      }

      if (tab.kind === 'image') {
        bodyEl.innerHTML = canvasZoomHtml(`<img src="${escapeHtml(tab.src)}" alt="${escapeHtml(tab.name)}">`);
      } else if (tab.kind === 'video') {
        bodyEl.innerHTML = canvasZoomHtml(`<video src="${escapeHtml(tab.src)}" controls playsinline preload="metadata"></video>`);
      } else if (tab.kind === 'audio') {
        bodyEl.innerHTML = `<audio src="${escapeHtml(tab.src)}" controls></audio>`;
        sheetEl.classList.remove('is-interacting', 'is-inspecting');
        resetCanvasZoom(bodyEl);
      } else if (isLiveWebCanvasFile(tab)) {
        tab.interactionMode = 'interact';
        const liveSrc = canvasWorkspaceUrl(tab);
        bodyEl.innerHTML = canvasLiveFrameHtml(`<iframe src="${escapeHtml(liveSrc)}" title="${escapeHtml(tab.name)}" sandbox="allow-scripts allow-downloads" referrerpolicy="no-referrer"></iframe>`);
      } else if (tab.openMode === 'diff' && isCanvasCodeExt(getCanvasFileExt(tab)) && tab._canvasPreviewView !== 'full') {
        // Opened from the end-of-turn diff card: default to the collapsed,
        // syntax-highlighted edited-regions view (Codex-style). The Preview
        // button flips _canvasPreviewView to toggle full \u2194 edits.
        renderCanvasCodePreview(bodyEl, tab);
      } else {
        // Text-like files (md, txt, json, code, logs): render readable, scrollable
        // content into a srcdoc iframe instead of the raw byte stream. This both
        // fixes scrolling (the text iframe scrolls natively, independent of the
        // pinch-zoom viewport) and gives clean Markdown formatting.
        renderCanvasTextInto(bodyEl, tab);
      }
      applyCanvasInteractionMode(sheetEl, bodyEl, tab);
    },

    setFullscreen(enabled) {
      const active = !!enabled && !!api.tabs[api.activeIdx];
      sheetEl.classList.toggle('is-fullscreen', active);
      document.body.classList.toggle('pm-canvas-fullscreen-open', active);
      const btn = document.getElementById('pm-canvas-fullscreen');
      if (btn) {
        btn.setAttribute('aria-pressed', String(active));
        btn.setAttribute('aria-label', active ? 'Canvas is fullscreen' : 'Open fullscreen canvas');
      }
    },

    toggleFullscreen() {
      api.setFullscreen(!sheetEl.classList.contains('is-fullscreen'));
    },

    setInteractionMode(mode) {
      const tab = api.tabs[api.activeIdx];
      const nextMode = normalizeCanvasInteractionMode(mode);
      if (!tab || !nextMode || ['image', 'video', 'audio'].includes(tab.kind)) return;
      tab.interactionMode = nextMode;
      applyCanvasInteractionMode(sheetEl, document.getElementById('pm-canvas-body'), tab);
      const toggle = document.getElementById('pm-canvas-interaction-toggle');
      toggle?.querySelectorAll?.('[data-canvas-interaction-mode]')?.forEach((button) => {
        const active = button.getAttribute('data-canvas-interaction-mode') === nextMode;
        button.classList.toggle('active', active);
        button.setAttribute('aria-pressed', String(active));
      });
    },
  };

  document.getElementById('pm-canvas-tabs').addEventListener('click', (ev) => {
    const closeBtn = ev.target.closest('[data-cs-close]');
    if (closeBtn) { ev.stopPropagation(); api.removeTab(Number(closeBtn.getAttribute('data-cs-close'))); return; }
    const tabBtn = ev.target.closest('[data-cs-tab]');
    if (tabBtn) api.switchTab(Number(tabBtn.getAttribute('data-cs-tab')));
  });
  document.getElementById('pm-canvas-close').addEventListener('click', () => api.close());
  document.getElementById('pm-canvas-scrim').addEventListener('click', () => api.close());
  document.getElementById('pm-canvas-interaction-toggle')?.addEventListener('click', (ev) => {
    const btn = ev.target?.closest?.('[data-canvas-interaction-mode]');
    if (!btn) return;
    api.setInteractionMode(btn.getAttribute('data-canvas-interaction-mode'));
  });
  document.getElementById('pm-canvas-fullscreen')?.addEventListener('click', () => api.toggleFullscreen());
  document.getElementById('pm-canvas-fullscreen-exit')?.addEventListener('click', () => api.setFullscreen(false));
  document.getElementById('pm-canvas-save')?.addEventListener('click', () => saveActiveCanvasFile(api));
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && sheetEl.classList.contains('is-fullscreen')) api.setFullscreen(false);
  });

  // Preview button — render a screenshot of the current file via /api/preview/screenshot
  document.getElementById('pm-canvas-preview').addEventListener('click', async () => {
    const tab = api.tabs[api.activeIdx];
    if (!tab?.path) return;
    const bodyEl = document.getElementById('pm-canvas-body');
    const btn = document.getElementById('pm-canvas-preview');
    if (!bodyEl || !btn) return;
    // Markdown: render clean formatted MD inline (no screenshot round-trip).
    if (isCanvasMarkdown(getCanvasFileExt(tab))) {
      renderCanvasTextInto(bodyEl, tab);
      return;
    }
    // Code files: Preview is a format/scope toggle.
    //  - From a diff open (collapsed edits by default): flip to the full highlighted file, then back.
    //  - From a normal open (full file by default): flip to the collapsed edited-regions view, then back.
    if (isCanvasCodeExt(getCanvasFileExt(tab))) {
      if (tab.openMode === 'diff') {
        tab._canvasPreviewView = tab._canvasPreviewView === 'full' ? 'edits' : 'full';
        if (tab._canvasPreviewView === 'full') renderCanvasTextInto(bodyEl, tab);
        else renderCanvasCodePreview(bodyEl, tab);
      } else {
        tab._canvasPreviewView = tab._canvasPreviewView === 'edits' ? 'full' : 'edits';
        if (tab._canvasPreviewView === 'edits') renderCanvasCodePreview(bodyEl, tab);
        else renderCanvasTextInto(bodyEl, tab);
      }
      return;
    }
    btn.disabled = true;
    btn.textContent = 'Rendering…';
    bodyEl.innerHTML = '<div class="pm-canvas-sheet-empty">Rendering preview…</div>';
    try {
      // mobileGatewayFetch carries the pairing token and targets the active
      // gateway; a bare fetch is rejected over Funnel/proxied access.
      const r = await mobileGatewayFetch(`/api/preview/screenshot?path=${encodeURIComponent(tab.path)}`, { timeoutMs: 90000 });
      const chunks = Array.isArray(r?.chunks) ? r.chunks : [];
      if (!chunks.length) throw new Error('No preview generated');
      // Show all chunks stacked vertically as images
      bodyEl.innerHTML = canvasZoomHtml(`<div class="pm-canvas-preview-stack">${
        chunks.map(c => `<img src="data:image/png;base64,${c.base64}" style="width:100%;display:block;" alt="Preview">`).join('')
      }</div>`);
      const previewTab = { ...tab, kind: 'image', interactionMode: 'inspect' };
      applyCanvasInteractionMode(sheetEl, bodyEl, previewTab);
    } catch (err) {
      bodyEl.innerHTML = `<div class="pm-canvas-sheet-empty">Preview failed: ${escapeHtml(String(err?.message || err))}</div>`;
      sheetEl.classList.remove('is-interacting', 'is-inspecting');
      resetCanvasZoom(bodyEl);
    } finally {
      btn.disabled = false;
      btn.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M8 12s1.5-3 4-3 4 3 4 3-1.5 3-4 3-4-3-4-3z"/><circle cx="12" cy="12" r="1.5" fill="currentColor"/></svg> Preview`;
    }
  });

  // Drag handle to dismiss
  const handle = document.getElementById('pm-canvas-handle');
  const panel = document.getElementById('pm-canvas-panel');
  let _dragY = null;
  handle.addEventListener('touchstart', (e) => { _dragY = e.touches[0].clientY; panel.style.transition = 'none'; }, { passive: true });
  handle.addEventListener('touchmove', (e) => {
    if (_dragY === null) return;
    const dy = e.touches[0].clientY - _dragY;
    if (dy > 0) panel.style.transform = `translateY(${dy}px)`;
  }, { passive: true });
  handle.addEventListener('touchend', (e) => {
    if (_dragY === null) return;
    const dy = e.changedTouches[0].clientY - _dragY;
    panel.style.transition = '';
    panel.style.transform = '';
    if (dy > 80) api.close();
    _dragY = null;
  });

  // Global delegated handler — intercepts all generated image selectors and data-pm-media taps anywhere in the app
  document.body.addEventListener('click', (ev) => {
    const generatedThumb = ev.target?.closest?.('[data-pm-generated-thumb]');
    if (generatedThumb) {
      ev.preventDefault();
      ev.stopPropagation();
      const batch = generatedThumb.closest('.pm-generated-image-batch');
      const primary = batch?.querySelector?.('[data-pm-generated-primary]');
      const img = primary?.querySelector?.('img');
      const name = generatedThumb.getAttribute('data-name') || 'Generated image';
      const src = generatedThumb.getAttribute('data-src') || '';
      if (primary) {
        ['kind', 'src', 'download', 'name', 'path', 'index'].forEach((key) => {
          const attr = `data-${key}`;
          const value = generatedThumb.getAttribute(attr) || '';
          primary.setAttribute(attr, value);
        });
      }
      if (img && src) {
        img.src = src;
        img.alt = name;
        try { img.decode?.().catch?.(() => {}); } catch {}
      }
      const nameEl = primary?.querySelector?.('b');
      if (nameEl) nameEl.textContent = name;
      batch?.querySelectorAll?.('[data-pm-generated-thumb]')?.forEach((thumb) => thumb.classList.toggle('selected', thumb === generatedThumb));
      return;
    }

    const btn = ev.target?.closest?.('[data-pm-media]');
    if (!btn) return;
    ev.preventDefault();
    api.open({
      name: btn.getAttribute('data-name') || 'File',
      kind: btn.getAttribute('data-kind') || 'file',
      path: btn.getAttribute('data-path') || '',
      src:  btn.getAttribute('data-src')  || '',
      download: btn.getAttribute('data-download') || '',
    });
  });

  window.__pmCanvasSheet = api;
}

function canvasSheetToast(message, kind = 'info') {
  try {
    if (typeof window.pmToast === 'function') {
      window.pmToast(message, kind);
      return;
    }
  } catch {}
  try { console.info('[mobile canvas]', message); } catch {}
}

function canvasSaveHref(tab) {
  return String(tab?.download || tab?.src || '').trim();
}

function warmCanvasSaveFile(tab) {
  const href = canvasSaveHref(tab);
  if (!href || href === '#' || shareFileCache?.has(href)) return;
  loadShareModule().then(() => shareFileCache.load(href, tab.name || 'file')).catch(() => {});
}

function reportCanvasSaveOutcome(outcome) {
  if (outcome === 'needs-tap') canvasSheetToast('File is ready. Tap Save again to open the share sheet.', 'info');
  else if (outcome === 'downloaded') canvasSheetToast('Download started.', 'success');
}

async function saveActiveCanvasFile(api) {
  const tab = api?.tabs?.[api.activeIdx];
  const saveBtn = document.getElementById('pm-canvas-save');
  const href = canvasSaveHref(tab) || String(saveBtn?.dataset?.href || '').trim();
  if (!tab || !href || href === '#') {
    canvasSheetToast('No file is open to save.', 'error');
    return;
  }
  // Already downloaded: open the share sheet before any await so iOS keeps the
  // tap's user activation (otherwise share() throws NotAllowedError).
  const cached = shareFileCache?.get(href);
  if (cached) {
    try {
      reportCanvasSaveOutcome(await shareOrDownloadFile(cached));
    } catch (err) {
      canvasSheetToast(err?.message || 'Could not save this file.', 'error');
    }
    return;
  }
  const previous = saveBtn?.innerHTML || '';
  if (saveBtn) {
    saveBtn.disabled = true;
    saveBtn.innerHTML = 'Preparing...';
  }
  try {
    await loadShareModule();
    const file = await shareFileCache.load(href, tab.name || 'file');
    reportCanvasSaveOutcome(await shareOrDownloadFile(file));
  } catch (err) {
    canvasSheetToast(err?.message || 'Could not save this file.', 'error');
  } finally {
    if (saveBtn) {
      saveBtn.disabled = false;
      saveBtn.innerHTML = previous || `${ICONS.download}<span>Save</span>`;
    }
  }
}

function normalizeCanvasInteractionMode(mode) {
  const value = String(mode || '').trim().toLowerCase();
  return value === 'interact' || value === 'inspect' ? value : '';
}

function getCanvasFileExt(file = {}) {
  const source = String(file.path || file.name || file.src || '').split(/[?#]/)[0];
  const name = source.split(/[\\/]/).pop() || '';
  const idx = name.lastIndexOf('.');
  return idx >= 0 ? name.slice(idx + 1).toLowerCase() : '';
}

function defaultCanvasInteractionMode(file = {}) {
  const kind = String(file.kind || '').trim().toLowerCase();
  if (kind === 'image' || kind === 'video' || kind === 'audio') return 'inspect';
  const ext = getCanvasFileExt(file);
  return ['html', 'htm', 'js', 'mjs', 'cjs', 'css', 'jsx', 'tsx', 'ts', 'vue', 'svelte'].includes(ext)
    ? 'interact'
    : 'inspect';
}

function applyCanvasInteractionMode(sheetEl, bodyEl, tab = {}) {
  if (!bodyEl) return;
  const mode = normalizeCanvasInteractionMode(tab.interactionMode) || defaultCanvasInteractionMode(tab);
  const iframeBacked = !!bodyEl.querySelector?.('iframe');
  sheetEl?.classList?.toggle('is-interacting', iframeBacked && mode === 'interact');
  sheetEl?.classList?.toggle('is-inspecting', !iframeBacked || mode !== 'interact');
  initCanvasZoom(bodyEl, { enabled: !iframeBacked || mode !== 'interact' });
}

function canvasZoomHtml(innerHtml) {
  return `
    <div class="pm-canvas-zoom-viewport" data-canvas-zoom-viewport>
      <div class="pm-canvas-zoom-content" data-canvas-zoom-content>${innerHtml}</div>
    </div>
  `;
}

function canvasLiveFrameHtml(innerHtml) {
  return `<div class="pm-canvas-live-frame" data-canvas-live-frame>${innerHtml}</div>`;
}

// True only for files that should run as live web content (their own HTML doc).
// Everything else text-like is rendered as readable, scrollable formatted text.
function isLiveWebCanvasFile(file = {}) {
  return ['html', 'htm'].includes(getCanvasFileExt(file));
}

function canvasWorkspaceUrl(file = {}) {
  const path = String(file.path || '').trim().replace(/^\/+/, '');
  if (!path) return String(file.src || '');
  return buildWorkspaceCanvasUrl(path);
}

// Build a styled, self-contained HTML document for a text/markdown/code file.
// Mirrors the desktop ChatPage markdown render so .md shows clean formatting.
// Code file extensions that get syntax highlighting + line numbers in the canvas.
const CANVAS_CODE_EXTS = new Set([
  'js','jsx','ts','tsx','mjs','cjs','json','css','scss','less',
  'py','rb','go','rs','java','c','h','cpp','hpp','cs','php','swift','kt',
  'sh','bash','zsh','yml','yaml','toml','ini','sql','xml','vue','svelte','lua','pl'
]);

function isCanvasCodeExt(ext) {
  return CANVAS_CODE_EXTS.has(String(ext || '').toLowerCase());
}

// Self-contained, dependency-free syntax highlighter. Tokenizes a single line of
// code into spans (comments, strings, numbers, keywords, functions). Good enough
// to read code at a glance like the Codex app, with zero CDN/offline cost.
const CANVAS_CODE_KEYWORDS = new Set(('const let var function return if else for while do switch case break continue new class extends super this import from export default async await yield try catch finally throw typeof instanceof in of void delete null undefined true false public private protected static get set interface type enum namespace implements readonly as def elif lambda pass with self None True False and or not func struct map range defer go chan fn mut use pub impl trait match module require end then begin echo local').split(' '));

// Single-pass tokenizer: scans the RAW line left-to-right, classifying each token,
// and escapes every emitted segment. Because we never re-scan emitted markup, the
// keyword/function passes can't corrupt previously injected <span> attributes
// (the old multi-replace approach wrapped the literal word "class" inside
// class="tk-s", producing &class=class=... garbage).
function highlightCodeLine(line, ext) {
  const src = String(line);
  const e = String(ext || '').toLowerCase();
  const isStyle = e === 'css' || e === 'scss' || e === 'less';
  let out = '';
  let i = 0;
  const n = src.length;
  const wrap = (cls, text) => `<span class="${cls}">${escapeHtml(text)}</span>`;
  while (i < n) {
    const ch = src[i];
    const rest = src.slice(i);
    // Block comment /* ... */ (may be unterminated on this line)
    if (ch === '/' && src[i + 1] === '*') {
      const close = src.indexOf('*/', i + 2);
      const end = close === -1 ? n : close + 2;
      out += wrap('tk-c', src.slice(i, end));
      i = end; continue;
    }
    // Line comment // ... (skip CSS where // isn't a comment)
    if (ch === '/' && src[i + 1] === '/' && !isStyle) {
      out += wrap('tk-c', src.slice(i)); i = n; continue;
    }
    // Hash comment (py/sh/yaml) — but NOT CSS hex colors (#fff)
    if (ch === '#' && !isStyle) {
      out += wrap('tk-c', src.slice(i)); i = n; continue;
    }
    // Strings: " ' `
    if (ch === '"' || ch === '\'' || ch === '`') {
      let j = i + 1;
      while (j < n) {
        if (src[j] === '\\') { j += 2; continue; }
        if (src[j] === ch) { j++; break; }
        j++;
      }
      out += wrap('tk-s', src.slice(i, j));
      i = j; continue;
    }
    // Numbers
    const numMatch = /^(0x[0-9a-fA-F]+|\d+\.?\d*(?:e[+-]?\d+)?)/.exec(rest);
    if (numMatch && !/[A-Za-z_$]/.test(src[i - 1] || '')) {
      out += wrap('tk-n', numMatch[0]); i += numMatch[0].length; continue;
    }
    // Identifiers / keywords / function calls
    const idMatch = /^[A-Za-z_$][\w$]*/.exec(rest);
    if (idMatch) {
      const word = idMatch[0];
      let k = i + word.length;
      while (k < n && (src[k] === ' ' || src[k] === '\t')) k++;
      if (CANVAS_CODE_KEYWORDS.has(word)) {
        out += wrap('tk-k', word);
      } else if (src[k] === '(') {
        out += wrap('tk-f', word);
      } else {
        out += escapeHtml(word);
      }
      i += word.length; continue;
    }
    // Plain character
    out += escapeHtml(ch);
    i++;
  }
  return out;
}

// Build a styled, self-contained HTML document for a text/markdown/code file.
// opts: { changedRanges?: [{start,end}], onlyRanges?: bool, context?: number }
// - For md: clean marked render (existing behavior).
// - For code: syntax-highlighted, line-numbered rows, optional changed-line accent,
//   and optional edited-regions-only collapse with gap markers.
// - For other text: scrollable escaped <pre>.
async function loadCanvasDocument(bodyEl) {
  const loading = bodyEl.firstElementChild;
  try {
    const renderer = await import('./mobile-canvas-markdown.js');
    if (loading === bodyEl.firstElementChild) return canvasTextDocHtml.bind(null, renderer);
  } catch {
    if (loading === bodyEl.firstElementChild) loading.textContent = 'Could not load preview. Reopen the file to retry.';
  }
}

function canvasTextDocHtml({ canvasDocumentStyle, renderCanvasMarkdown }, ext, content, opts = {}) {
  const e = String(ext || '').toLowerCase();

  let inner;
  if (isCanvasMarkdown(e)) {
    inner = renderCanvasMarkdown(content);
  } else if (isCanvasCodeExt(e)) {
    const lines = String(content || '').replace(/\n$/, '').split('\n');
    const changed = Array.isArray(opts.changedRanges) ? opts.changedRanges : [];
    const isChanged = (n) => changed.some((r) => n >= r.start && n <= r.end);
    const ctx = Number.isFinite(opts.context) ? opts.context : 3;
    let visible = null; // null = all lines
    if (opts.onlyRanges && changed.length) {
      const set = new Set();
      for (const r of changed) {
        for (let n = Math.max(1, r.start - ctx); n <= Math.min(lines.length, r.end + ctx); n++) set.add(n);
      }
      visible = set;
    }
    const rows = [];
    let prevShown = 0;
    for (let i = 0; i < lines.length; i++) {
      const n = i + 1;
      if (visible && !visible.has(n)) continue;
      if (visible && prevShown && n > prevShown + 1) {
        rows.push(`<div class="gap">⋯ ${n - prevShown - 1} unchanged line${n - prevShown - 1 === 1 ? '' : 's'}</div>`);
      }
      rows.push(`<div class="ln${isChanged(n) ? ' changed' : ''}"><span class="g">${n}</span><span class="t">${highlightCodeLine(lines[i], e) || '&nbsp;'}</span></div>`);
      prevShown = n;
    }
    inner = `<div class="code">${rows.join('')}</div>`;
  } else {
    inner = `<pre style="white-space:pre-wrap">${escapeHtml(String(content || ''))}</pre>`;
  }
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${canvasDocumentStyle}</style></head><body>${inner}</body></html>`;
}

// Code-file Preview: fetch git changed line ranges + file content, then render a
// syntax-highlighted, edited-regions-only view with a "Show full file" toggle.
// Falls back to the full highlighted file when there are no detectable changes.
async function renderCanvasCodePreview(bodyEl, tab) {
  if (!bodyEl || !tab) return;
  const sheetEl = document.getElementById('pm-canvas-sheet');
  const ext = getCanvasFileExt(tab);
  const path = String(tab.path || '');
  if (!path) return;
  bodyEl.innerHTML = '<div class="pm-canvas-sheet-empty">Loading diff\u2026</div>';
  const canvasTextDocHtml = await loadCanvasDocument(bodyEl);
  if (!canvasTextDocHtml) return;
  const renderDoc = (docHtml) => {
    bodyEl.innerHTML = `<div class="pm-canvas-textframe-wrap"><iframe class="pm-canvas-textframe" title="${escapeHtml(tab.name || 'File')}" sandbox></iframe></div>`;
    const frame = bodyEl.querySelector('iframe.pm-canvas-textframe');
    if (frame) frame.srcdoc = docHtml;
    resetCanvasZoom(bodyEl);
    sheetEl?.classList.remove('is-interacting');
    sheetEl?.classList.add('is-inspecting');
  };
  try {
    const [rangesRes, fileRes] = await Promise.all([
      mobileGatewayFetch(`/api/canvas/diff-ranges?path=${encodeURIComponent(path)}`).catch(() => null),
      mobileGatewayFetch(`/api/canvas/file?path=${encodeURIComponent(path)}`).catch((err) => ({ error: String(err?.message || err || '') })),
    ]);
    const content = fileRes && typeof fileRes.content === 'string' ? fileRes.content : null;
    if (content === null) {
      const reason = fileRes?.error ? `\n\n${fileRes.error}` : '';
      renderDoc(canvasTextDocHtml('txt', `Could not load ${tab.name || 'this file'}.${reason}`));
      return;
    }
    const ranges = rangesRes && Array.isArray(rangesRes.ranges) ? rangesRes.ranges : [];
    const hasChanges = ranges.length > 0;
    // Default = edited-regions-only when there are changes. Toggle state lives on
    // the tab so it survives re-render within the session, but only an explicit
    // user toggle (true/false) overrides the collapsed-by-default behavior.
    let showFull;
    if (!hasChanges) {
      showFull = true; // nothing to collapse — show whole file
    } else if (typeof tab._canvasPreviewShowFull === 'boolean') {
      showFull = tab._canvasPreviewShowFull; // honor prior in-session toggle
    } else {
      showFull = false; // first open with changes → collapsed edited-regions view
    }
    const draw = () => {
      const docHtml = canvasTextDocHtml(ext, content, {
        changedRanges: ranges,
        onlyRanges: hasChanges && !showFull,
        context: 3,
      });
      renderDoc(docHtml);
      // Toggle button overlay (only meaningful when there are changes).
      if (hasChanges) {
        const bar = document.createElement('div');
        bar.className = 'pm-canvas-codebar';
        bar.innerHTML = `<button type="button" class="pm-canvas-codebtn">${showFull ? 'Show edited regions only' : 'Show full file'}</button>`;
        bar.querySelector('button').addEventListener('click', () => {
          showFull = !showFull;
          tab._canvasPreviewShowFull = showFull;
          draw();
        });
        const wrap = bodyEl.querySelector('.pm-canvas-textframe-wrap');
        if (wrap) wrap.appendChild(bar);
      }
    };
    draw();
  } catch (err) {
    renderDoc(canvasTextDocHtml('txt', `Preview failed: ${String(err?.message || err)}`));
  }
}

// Fetch a workspace text file and render it as a scrollable srcdoc iframe.
async function renderCanvasTextInto(bodyEl, tab) {
  if (!bodyEl || !tab) return;
  const sheetEl = document.getElementById('pm-canvas-sheet');
  bodyEl.innerHTML = '<div class="pm-canvas-sheet-empty">Loading\u2026</div>';
  const ext = getCanvasFileExt(tab);
  const path = String(tab.path || '');
  const canvasTextDocHtml = await loadCanvasDocument(bodyEl);
  if (!canvasTextDocHtml) return;
  const show = (docHtml) => {
    bodyEl.innerHTML = `<div class="pm-canvas-textframe-wrap"><iframe class="pm-canvas-textframe" title="${escapeHtml(tab.name || 'File')}" sandbox></iframe></div>`;
    const frame = bodyEl.querySelector('iframe.pm-canvas-textframe');
    if (frame) frame.srcdoc = docHtml;
    resetCanvasZoom(bodyEl);
    sheetEl?.classList.remove('is-interacting');
    sheetEl?.classList.add('is-inspecting');
  };
  if (!path) { show(canvasTextDocHtml(ext, '')); return; }
  const showError = (msg) => show(canvasTextDocHtml('txt', String(msg || 'Could not load this file.')));
  // Authenticated gateway read: bare fetch() carried no pairing token, so every
  // text/markdown file failed over Funnel with "proxied remote requests require
  // a paired device or gateway token" (2026-11-04).
  mobileGatewayFetch(`/api/canvas/file?path=${encodeURIComponent(path)}`)
    .then(async (r) => {
      if (isCanvasMarkdown(ext)) await window.__PROM_ENSURE_MARKDOWN_LIBS?.();
      if (window.__pmCanvasSheet?.tabs[window.__pmCanvasSheet.activeIdx] !== tab) return;
      if (r && typeof r.content === 'string') { show(canvasTextDocHtml(ext, r.content)); return; }
      if (r && r.isImage) {
        bodyEl.innerHTML = canvasZoomHtml(`<img src="${escapeHtml(tab.src)}" alt="${escapeHtml(tab.name)}">`);
        applyCanvasInteractionMode(document.getElementById('pm-canvas-sheet'), bodyEl, tab);
        return;
      }
      // No text content: render a clean error instead of dumping raw JSON.
      const reason = r && r.error ? String(r.error) : 'This file could not be read.';
      showError(`Could not load ${tab.name || 'this file'}.\n\n${reason}`);
    })
    .catch((err) => {
      showError(`Could not load ${tab.name || 'this file'}.\n\n${err && err.message ? err.message : 'Network error.'}`);
    });
}

function resetCanvasZoom(root) {
  if (!root) return;
  root.__pmCanvasZoomCleanup?.();
  root.__pmCanvasZoomCleanup = null;
}

function initCanvasZoom(root, options = {}) {
  resetCanvasZoom(root);
  const viewport = root?.querySelector?.('[data-canvas-zoom-viewport]');
  const content = root?.querySelector?.('[data-canvas-zoom-content]');
  if (!viewport || !content) return;
  const photo = content.querySelector('img'), save = document.getElementById('pm-canvas-save');
  if (photo && save) {
    // Keep the original image usable while the optional zoom controls load.
    let cancelled = false;
    root.__pmCanvasZoomCleanup = () => { cancelled = true; };
    import('../cards/gallery-touch.js').then(({ installGalleryTouch }) => {
      if (cancelled || !root.contains(photo) || !save.isConnected) return;
      root.__pmCanvasZoomCleanup = installGalleryTouch(viewport, photo, save).dispose;
      content.remove();
    }).catch(() => {
      if (!cancelled) window.pmToast?.('Photo zoom unavailable', 'error');
    });
    return;
  }
  if (options.enabled === false) {
    content.style.transform = '';
    content.style.willChange = 'auto';
    viewport.classList.remove('is-zoomed');
    return;
  }
  content.style.willChange = 'transform';

  const state = {
    pointers: new Map(),
    scale: 1,
    minScale: 1,
    maxScale: 5,
    x: 0,
    y: 0,
    lastTapAt: 0,
    startScale: 1,
    startDistance: 0,
    startCenter: null,
    startX: 0,
    startY: 0,
  };

  const apply = () => {
    content.style.transform = `translate3d(${state.x}px, ${state.y}px, 0) scale(${state.scale})`;
    viewport.classList.toggle('is-zoomed', state.scale > 1.01);
  };

  const clamp = () => {
    state.scale = Math.min(state.maxScale, Math.max(state.minScale, state.scale));
    if (state.scale <= 1.01) {
      state.scale = 1;
      state.x = 0;
      state.y = 0;
      return;
    }
    const rect = viewport.getBoundingClientRect();
    const maxX = Math.max(0, (rect.width * state.scale - rect.width) / 2);
    const maxY = Math.max(0, (rect.height * state.scale - rect.height) / 2);
    state.x = Math.min(maxX, Math.max(-maxX, state.x));
    state.y = Math.min(maxY, Math.max(-maxY, state.y));
  };

  const setScaleAt = (nextScale, clientX, clientY) => {
    const rect = viewport.getBoundingClientRect();
    const prevScale = state.scale || 1;
    const clampedScale = Math.min(state.maxScale, Math.max(state.minScale, nextScale));
    const originX = clientX - rect.left - rect.width / 2 - state.x;
    const originY = clientY - rect.top - rect.height / 2 - state.y;
    state.x -= originX * (clampedScale / prevScale - 1);
    state.y -= originY * (clampedScale / prevScale - 1);
    state.scale = clampedScale;
    clamp();
    apply();
  };

  const pointers = () => Array.from(state.pointers.values());
  const distance = (a, b) => Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
  const center = (a, b) => ({ clientX: (a.clientX + b.clientX) / 2, clientY: (a.clientY + b.clientY) / 2 });

  const onPointerDown = (event) => {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    state.pointers.set(event.pointerId, { clientX: event.clientX, clientY: event.clientY });
    viewport.setPointerCapture?.(event.pointerId);
    const pts = pointers();
    if (pts.length === 1) {
      state.startX = state.x;
      state.startY = state.y;
      state.startCenter = pts[0];
    } else if (pts.length === 2) {
      state.startScale = state.scale;
      state.startDistance = distance(pts[0], pts[1]) || 1;
      state.startCenter = center(pts[0], pts[1]);
      state.startX = state.x;
      state.startY = state.y;
    }
  };

  const onPointerMove = (event) => {
    if (!state.pointers.has(event.pointerId)) return;
    state.pointers.set(event.pointerId, { clientX: event.clientX, clientY: event.clientY });
    const pts = pointers();
    if (pts.length === 1 && state.scale > 1.01 && state.startCenter) {
      event.preventDefault();
      state.x = state.startX + (pts[0].clientX - state.startCenter.clientX);
      state.y = state.startY + (pts[0].clientY - state.startCenter.clientY);
      clamp();
      apply();
    } else if (pts.length >= 2) {
      event.preventDefault();
      const currentDistance = distance(pts[0], pts[1]) || state.startDistance || 1;
      const currentCenter = center(pts[0], pts[1]);
      state.scale = state.startScale * (currentDistance / (state.startDistance || currentDistance));
      state.x = state.startX + (currentCenter.clientX - state.startCenter.clientX);
      state.y = state.startY + (currentCenter.clientY - state.startCenter.clientY);
      clamp();
      apply();
    }
  };

  const onPointerEnd = (event) => {
    state.pointers.delete(event.pointerId);
    const pts = pointers();
    if (pts.length === 1) {
      state.startX = state.x;
      state.startY = state.y;
      state.startCenter = pts[0];
    } else if (!pts.length) {
      clamp();
      apply();
    }
  };

  const onDoubleTap = (event) => {
    const now = Date.now();
    if (now - state.lastTapAt < 280) {
      event.preventDefault();
      if (state.scale > 1.01) {
        state.scale = 1;
        state.x = 0;
        state.y = 0;
        apply();
      } else {
        setScaleAt(2.25, event.clientX, event.clientY);
      }
      state.lastTapAt = 0;
      return;
    }
    state.lastTapAt = now;
  };

  const onWheel = (event) => {
    if (!event.ctrlKey && !event.metaKey) return;
    event.preventDefault();
    setScaleAt(state.scale * (event.deltaY > 0 ? 0.9 : 1.1), event.clientX, event.clientY);
  };
  const onResize = () => {
    clamp();
    apply();
  };

  viewport.addEventListener('pointerdown', onPointerDown);
  viewport.addEventListener('pointermove', onPointerMove);
  viewport.addEventListener('pointerup', onPointerEnd);
  viewport.addEventListener('pointercancel', onPointerEnd);
  viewport.addEventListener('click', onDoubleTap, true);
  viewport.addEventListener('wheel', onWheel, { passive: false });
  window.addEventListener('resize', onResize);
  apply();

  root.__pmCanvasZoomCleanup = () => {
    viewport.removeEventListener('pointerdown', onPointerDown);
    viewport.removeEventListener('pointermove', onPointerMove);
    viewport.removeEventListener('pointerup', onPointerEnd);
    viewport.removeEventListener('pointercancel', onPointerEnd);
    viewport.removeEventListener('click', onDoubleTap, true);
    viewport.removeEventListener('wheel', onWheel);
    window.removeEventListener('resize', onResize);
  };
}

export function wireHeaderActions(pageEl, { onLeft, onSettings, onBack, onNewChat }) {
  pageEl.querySelectorAll('[data-action]').forEach(btn => {
    const a = btn.getAttribute('data-action');
    // Drop a real native iOS switch under the finger so a physical tap on the
    // header icon (menu / back / settings / new-chat) emits a system haptic —
    // the same trick the send button uses. The tap toggles the hidden switch
    // (iOS buzzes) and the click bubbles up to fire the handler below.
    if (btn.classList.contains('pm-icon-btn') && !btn.querySelector('.pm-haptic-switch-overlay')) {
      const sw = document.createElement('input');
      sw.type = 'checkbox';
      sw.setAttribute('switch', '');
      sw.className = 'pm-haptic-switch-overlay';
      sw.setAttribute('aria-hidden', 'true');
      sw.tabIndex = -1;
      btn.appendChild(sw);
    }
    btn.addEventListener('click', () => {
      if (a === 'menu') openDrawer();
      else if (a === 'back' && onBack) onBack();
      else if (a === 'settings') {
        // The mobile entry has its own route-owned settings surface. Keep the
        // legacy desktop helper as a fallback for older embedded documents.
        if (onSettings) onSettings();
        else if (typeof window.pmOpenSettings === 'function') window.pmOpenSettings();
        else if (typeof window.openSettings === 'function') window.openSettings();
        else window.location.hash = '#mobile/settings';
      }
      else if (a === 'new-chat' && onNewChat) onNewChat();
    });
    // Haptic feedback for all header icon buttons — use direct action callbacks
    // instead of btn.click() so the hamburger reliably opens the drawer on iOS
    // (synthetic click events from the haptic overlay don't always re-trigger the
    // delegated shell listener).
    try {
      let activateFn;
      if (a === 'menu') activateFn = () => openDrawer();
      else if (a === 'back') activateFn = () => { if (onBack) onBack(); };
      else if (a === 'settings') activateFn = () => {
        if (onSettings) onSettings();
        else if (typeof window.pmOpenSettings === 'function') window.pmOpenSettings();
        else if (typeof window.openSettings === 'function') window.openSettings();
        else window.location.hash = '#mobile/settings';
      };
      else if (a === 'new-chat') activateFn = () => { if (onNewChat) onNewChat(); };
      if (activateFn) attachMobileButtonHaptic(btn, activateFn);
    } catch {}
  
  });
}


// ── Drawer priority mode (bell), long-press lift + reorder, anchored popover ──
// Priority mode mirrors the desktop sidebar's Priority panel: a flat inbox with
// working/unread chats first, then the rest grouped by day. Pinned chats keep
// their own section above it in both modes.

function _isDrawerPriorityMode() {
  return _drawerPriorityMode === true && _drawerSessionView !== 'settled';
}

function _drawerSessionTime(session) {
  return Number(session?.lastMessageAt || session?.lastActiveAt || session?.updatedAt || session?.createdAt || 0) || 0;
}

// Same rank as the server's sessionSidebarRank: sidebarOrder uses a ms*1000
// clock and wins only until the chat has newer activity.
function _drawerSessionRank(session) {
  const activity = _drawerSessionTime(session) * 1000;
  const raw = session?.sidebarOrder;
  const order = raw === null || raw === undefined || raw === '' ? NaN : Number(raw);
  return Number.isFinite(order) ? Math.max(order, activity) : activity;
}

function _drawerPriorityDayLabel(timestamp) {
  const date = new Date(timestamp > 0 ? timestamp : Date.now());
  const now = new Date();
  const startOfDay = (value) => new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime();
  const dayDelta = Math.round((startOfDay(now) - startOfDay(date)) / 86400000);
  if (dayDelta <= 0) return 'Today';
  if (dayDelta === 1) return 'Yesterday';
  if (dayDelta < 7) return new Intl.DateTimeFormat(undefined, { weekday: 'long' }).format(date);
  return new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' }).format(date);
}

function _drawerSessionNeedsAttention(session) {
  const meta = _sessionStateMeta(session);
  return meta.stateName === 'needs-you' || meta.activeRun === true || meta.unread === true;
}

function _drawerPriorityAttentionCount() {
  const sessions = Array.isArray(_drawerSessionPaging?.all?.sessions) ? _drawerSessionPaging.all.sessions : [];
  return sessions.filter((session) => !_isDrawerHiddenRuntimeSession(session) && _drawerSessionNeedsAttention(session)).length;
}

function _prioritySessionPageHtml(pageState) {
  const sessions = (Array.isArray(pageState?.sessions) ? pageState.sessions : [])
    .filter((session) => !_isDrawerHiddenRuntimeSession(session) && !_isPinned(session?.id));
  if (!sessions.length && pageState?.loading) return '<div class="pm-session-empty">Loading...</div>';
  if (!sessions.length && pageState?.error) return '<div class="pm-session-empty">Could not load sessions.</div>';
  // Connected agents (OpenAI dots) sit at the top of Priority mode next to Prometheus chats.
  // Drawer ids may be gateway-scoped (gw_<gateway>...), so match the dot_<room> suffix.
  const agentContacts = sessions.filter((session) => /(?:^|[^A-Za-z0-9])dot_[A-Za-z0-9]{8,}$/.test(String(session?.id || '')));
  const sorted = sessions.filter((session) => !agentContacts.includes(session)).sort((a, b) => _drawerSessionTime(b) - _drawerSessionTime(a));
  const attention = [];
  const rest = [];
  sorted.forEach((session) => (_drawerSessionNeedsAttention(session) ? attention : rest).push(session));
  const groups = new Map();
  rest.forEach((session) => {
    const label = _drawerPriorityDayLabel(_drawerSessionTime(session));
    if (!groups.has(label)) groups.set(label, []);
    groups.get(label).push(session);
  });
  const section = (key, title, body, { count = 0, attentionSection = false } = {}) =>
    '<section class="pm-drawer-priority-section' + (attentionSection ? ' is-attention' : '') + '" data-priority-section="' + escapeHtml(key) + '">' +
      '<div class="pm-drawer-section-title pm-drawer-priority-title"><span>' + escapeHtml(title) + '</span>' +
        (count > 0 ? '<span class="pm-drawer-priority-count">' + count + '</span>' : '') +
      '</div>' +
      '<div class="pm-drawer-priority-list">' + body + '</div>' +
    '</section>';
  const priorityBody = attention.length
    ? attention.map((session) => _sessionButtonHtml(session)).join('')
    : '<div class="pm-session-empty pm-drawer-priority-empty">Nothing needs you right now.</div>';
  const showLoadMore = pageState?.hasMore === true || Number(pageState?.lastPageSize || 0) >= PM_DRAWER_SESSION_PAGE_SIZE;
  return [
    agentContacts.length ? section('agents', 'Agents', agentContacts.map((session) => _sessionButtonHtml(session)).join('')) : '',
    section('priority', 'Priority', priorityBody, { count: attention.length, attentionSection: true }),
    ...Array.from(groups.entries()).map(([label, list]) => section(label, label, list.map((session) => _sessionButtonHtml(session)).join(''))),
    pageState?.error ? '<div class="pm-session-empty">Could not load more chats.</div>' : '',
    showLoadMore ? '<button class="pm-session-load-more" type="button" data-session-load-more>Load more chats</button>' : '',
    pageState?.loading ? '<div class="pm-session-empty pm-session-loading">Loading more...</div>' : '',
    '<button class="pm-session-load-more pm-settled-entry" type="button" data-settled-session-view>Settled</button>',
  ].filter(Boolean).join('');
}

function _syncDrawerPriorityUi() {
  if (!_drawerEl) return;
  _drawerEl.classList.toggle('is-priority-mode', _isDrawerPriorityMode());
  const btn = _drawerEl.querySelector('[data-drawer-priority-toggle]');
  if (!btn) return;
  btn.classList.toggle('is-active', _drawerPriorityMode);
  btn.setAttribute('aria-pressed', String(_drawerPriorityMode));
  btn.setAttribute('aria-label', _drawerPriorityMode ? 'Priority mode on. Tap for default view' : 'Priority mode off. Tap for priority view');
  btn.title = _drawerPriorityMode ? 'Priority mode' : 'Default view';
  btn.classList.toggle('has-attention', _drawerPriorityAttentionCount() > 0);
}

function _toggleDrawerPriorityMode() {
  _drawerPriorityMode = !_drawerPriorityMode;
  try { localStorage.setItem(PM_DRAWER_PRIORITY_KEY, _drawerPriorityMode ? '1' : '0'); } catch {}
  if (_drawerPriorityMode && _drawerSessionView === 'settled') _drawerSessionView = 'active';
  _syncDrawerPriorityUi();
  _renderVisibleDrawerSessionPage();
  if (_drawerCallbacks) _wireDrawerSessionControls(_drawerCallbacks);
  const scrollEl = _drawerEl?.querySelector('.pm-drawer-scroll');
  if (scrollEl) scrollEl.scrollTop = 0;
}

function _sortSessionsByIds(list, ids) {
  const byId = new Map((Array.isArray(list) ? list : []).map((session) => [String(session?.id || ''), session]));
  const ordered = ids.map((id) => byId.get(id)).filter(Boolean);
  const placed = new Set(ids);
  return [...ordered, ...(Array.isArray(list) ? list : []).filter((session) => !placed.has(String(session?.id || '')))];
}

function _sessionRowUnit(row) {
  const parent = row?.parentElement;
  return parent?.classList?.contains('pm-haptic-host') ? parent : row;
}

function _liftPeers(lift) {
  return Array.from(lift.container.children).filter(el => lift.kind === 'projects'
    ? drawerProjectPeer(lift.unit, el)
    : el.matches('[data-session-id]') || el.querySelector(':scope > [data-session-id]'));
}

function _liftOrderIds(lift) {
  return _liftPeers(lift).map(el => lift.kind === 'projects' ? el.dataset.projectId
    : el.dataset.sessionId || el.querySelector(':scope > [data-session-id]').dataset.sessionId);
}

// Float a copy of the held row above the blurred scrim. The real row stays in
// the list (visibility hidden) and doubles as the drop placeholder.
function _liftDrawerSessionRow(row) {
  _dropDrawerSessionLift({ immediate: true });
  if (!row?.isConnected || !_drawerEl) return null;
  const header = row.hasAttribute('data-project-toggle');
  const group = row.closest('.pm-project-group');
  const handle = _sessionRowUnit(row);
  const unit = header ? group : handle;
  const container = unit.parentElement;
  const rect = handle.getBoundingClientRect();
  if (!container || !rect.height) return null;
  const layer = document.createElement('div');
  layer.className = 'pm-drawer pm-sess-lift-layer open';
  layer.setAttribute('aria-hidden', 'true');
  const inner = document.createElement('div');
  inner.className = String(container.className || '') + ' pm-sess-lift-inner';
  const clone = handle.cloneNode(true);
  clone.removeAttribute('id');
  clone.classList.add('pm-sess-lift-clone');
  clone.style.cssText = `position:fixed;left:${rect.left}px;top:${rect.top}px;width:${rect.width}px;height:${rect.height}px;margin:0;box-sizing:border-box;`;
  inner.appendChild(clone);
  layer.appendChild(inner);
  document.body.appendChild(layer);
  handle.classList.add('pm-sess-lift-source');
  const kind = header ? 'projects' : group ? 'project-chats'
    : container.closest('.pm-drawer-pinned-content') ? 'pinned'
    : (container.id === 'pm-mobile-session-list' && !_isDrawerPriorityMode() && _drawerSessionView !== 'settled' ? 'sessions' : '');
  const lift = {
    row, unit, handle, group, container, layer, clone, kind,
    height: rect.height,
    cloneTop: rect.top,
    reorderable: false,
    reordering: false,
    pointerDown: true,
    fromClone: false,
    downX: 0,
    downY: 0,
    lastY: rect.top,
    grabOffset: 0,
    holdTimer: null,
    scrollRaf: 0,
    initialOrder: [],
  };
  lift.initialOrder = _liftOrderIds(lift);
  lift.reorderable = !!kind && lift.initialOrder.length > 1;
  _sessLift = lift;
  requestAnimationFrame(() => clone.classList.add('is-lifted'));
  clone.addEventListener('pointerdown', (event) => {
    if (_sessLift !== lift) return;
    event.preventDefault();
    lift.pointerDown = true;
    lift.fromClone = true;
    lift.mouse = event.pointerType === 'mouse';
    lift.downX = event.clientX;
    lift.downY = event.clientY;
    clearTimeout(lift.holdTimer);
    // Holding the lifted chat (instead of tapping the menu) dismisses the menu
    // and unblurs, leaving the chat floating so it can be dragged into place.
    lift.holdTimer = setTimeout(() => {
      if (_sessLift === lift && lift.pointerDown && !lift.reordering) _beginDrawerSessionReorder(lift.downY);
    }, 260);
  });
  clone.addEventListener('click', (event) => { event.preventDefault(); event.stopPropagation(); });
  _installSessLiftGlobalHandlers();
  return lift;
}

function _dropDrawerSessionLift({ immediate = false } = {}) {
  const lift = _sessLift;
  if (!lift) return;
  _sessLift = null;
  clearTimeout(lift.holdTimer);
  if (lift.scrollRaf) cancelAnimationFrame(lift.scrollRaf);
  document.documentElement.classList.remove('pm-session-reordering');
  const finish = () => {
    lift.handle.classList.remove('pm-sess-lift-source');
    lift.layer.remove();
  };
  if (lift.children) lift.children.style.removeProperty('display');
  if (immediate || !lift.unit.isConnected || matchMedia('(prefers-reduced-motion: reduce)').matches) { finish(); return; }
  const rect = lift.handle.getBoundingClientRect();
  lift.clone.style.transition = 'top .2s cubic-bezier(.22,.74,.22,1), left .2s ease, transform .2s ease, box-shadow .2s ease';
  lift.clone.style.top = rect.top + 'px';
  lift.clone.style.left = rect.left + 'px';
  lift.clone.classList.remove('is-lifted', 'is-reordering');
  setTimeout(finish, 210);
}

function _beginDrawerSessionReorder(clientY) {
  const lift = _sessLift;
  if (!lift || lift.reordering) return;
  if (!lift.reorderable) {
    if (lift.fromClone) _closeSessionSheet();
    return;
  }
  lift.reordering = true;
  lift.lastY = clientY;
  lift.grabOffset = lift.downY - lift.cloneTop;
  if (lift.kind === 'projects') {
    lift.children = lift.unit.querySelector('.pm-project-chat-list');
    if (lift.children) lift.children.style.display = 'none';
  }
  _closeSessionSheet({ keepLift: true });
  document.documentElement.classList.add('pm-session-reordering');
  lift.clone.classList.add('is-reordering');
  pmHaptic(14);
  const scrollEl = _drawerEl?.querySelector('.pm-drawer-scroll');
  const tick = () => {
    if (_sessLift !== lift || !lift.reordering) return;
    if (scrollEl) {
      const r = scrollEl.getBoundingClientRect();
      let delta = 0;
      if (lift.lastY < r.top + 70) delta = -Math.min(14, (r.top + 70 - lift.lastY) / 4);
      else if (lift.lastY > r.bottom - 120) delta = Math.min(14, (lift.lastY - (r.bottom - 120)) / 4);
      if (delta) {
        const before = scrollEl.scrollTop;
        scrollEl.scrollTop = before + delta;
        if (scrollEl.scrollTop !== before) _reflowLiftPlaceholder();
      }
    }
    lift.scrollRaf = requestAnimationFrame(tick);
  };
  lift.scrollRaf = requestAnimationFrame(tick);
}

function _reflowLiftPlaceholder() {
  const lift = _sessLift;
  if (!lift?.reordering) return;
  const center = lift.cloneTop + lift.height / 2;
  const siblings = _liftPeers(lift).filter(el => el !== lift.unit);
  if (!siblings.length) return;
  let before = null;
  for (const sibling of siblings) {
    const r = sibling.getBoundingClientRect();
    if (center < r.top + r.height / 2) { before = sibling; break; }
  }
  if (before) {
    if (lift.unit.nextElementSibling !== before) {
      lift.container.insertBefore(lift.unit, before);
      pmHaptic(6);
    }
  } else {
    const last = siblings[siblings.length - 1];
    if (last.nextElementSibling !== lift.unit) {
      last.after(lift.unit);
      pmHaptic(6);
    }
  }
}

function _moveDrawerSessionReorder(clientY) {
  const lift = _sessLift;
  if (!lift?.reordering) return;
  lift.lastY = clientY;
  lift.cloneTop = clientY - lift.grabOffset;
  lift.clone.style.top = lift.cloneTop + 'px';
  _reflowLiftPlaceholder();
}

function _finishDrawerSessionReorder() {
  const lift = _sessLift;
  if (!lift) return;
  const ids = _liftOrderIds(lift);
  const moved = ids.join('\n') !== lift.initialOrder.join('\n');
  pmHaptic(10);
  _dropDrawerSessionLift();
  if (!moved) return;
  const save = lift.group ? _persistDrawerProjectOrder(lift, ids) : _persistDrawerSessionOrder(lift.kind, ids);
  save.catch(err => {
    if (lift.group) _renderDrawerSessions({ ..._drawerCallbacks, preserveScroll: true }).catch(() => {});
    window.pmToast?.(err?.message || 'Could not save order', 'error');
  });
}

async function _persistDrawerProjectOrder(lift, ids) {
  const { gateway, projectId } = lift.group.dataset;
  const order = projectOrderPayload(ids, lift.kind === 'project-chats' ? projectId : null, gateway, parseTargetNamespacedId);
  await _drawerRequest(gateway)('/api/projects/reorder', { method: 'POST', body: JSON.stringify(order) });
  applyProjectOrder(_projectSnapshots.get(gateway), order);
}

async function _persistDrawerSessionOrder(kind, ids) {
  if (kind === 'pinned') {
    // The drag order lives on the server (sidebarOrder) so every device agrees,
    // and it yields to recency once a chat gets a newer message. A frozen
    // phone-local order kept pinned chats from ever moving, so it is gone.
    try { localStorage.removeItem(PM_PINNED_MANUAL_ORDER_KEY); } catch {}
    // The pinned render prefers the page copy of a chat over the kept pinned copy,
    // so the new rank goes on every cached copy or the drag snaps back on render.
    const copies = [
      ...(Array.isArray(_drawerPinnedSessions) ? _drawerPinnedSessions : []),
      ...(_drawerSessionPaging?.all?.sessions || []),
      ...(_drawerSessionPaging?.settled?.sessions || []),
    ].filter((s) => ids.includes(String(s?.id || '')));
    // Like the server base: only the dragged rows' own (possibly skewed) activity lifts it.
    const top = copies.reduce((max, s) => Math.max(max, _drawerSessionRank(s)), Date.now() * 1000);
    const base = top + ids.length + 1;
    const rank = new Map(ids.map((id, index) => [id, base - index]));
    copies.forEach((s) => { s.sidebarOrder = rank.get(String(s.id)); });
    if (Array.isArray(_drawerPinnedSessions)) _drawerPinnedSessions = _sortSessionsByIds(_drawerPinnedSessions, ids);
  } else if (kind !== 'sessions') return;
  const state = kind === 'sessions' ? _drawerPageStateFor() : null;
  if (Array.isArray(state?.sessions)) {
    const positions = new Map(ids.map((id, index) => [id, index]));
    const slots = [];
    state.sessions.forEach((session, index) => { if (positions.has(String(session?.id || ''))) slots.push(index); });
    const reordered = _sortSessionsByIds(state.sessions.filter((session) => positions.has(String(session?.id || ''))), ids);
    slots.forEach((slot, index) => { state.sessions[slot] = reordered[index]; });
  }
  // POST only the dragged section's ids. Pinned rows live in their own pinnedOnly section,
  // and the server treats every posted id as moved, so untouched pins must not ride along.
  const groups = new Map();
  ids.forEach((id) => {
    const parsed = parseTargetNamespacedId(id);
    const key = parsed ? parsed.gatewayId : '';
    if (!groups.has(key)) groups.set(key, []);
    const list = groups.get(key);
    const targetId = parsed?.targetId || id;
    if (!list.includes(targetId)) list.push(targetId);
  });
  for (const [gatewayId, sessionIds] of groups.entries()) {
    const options = { method: 'POST', body: JSON.stringify({ sessionIds, channel: 'mobile', state: 'all' }) };
    if (!gatewayId) await mobileGatewayFetch('/api/sessions/reorder', options);
    else {
      const target = getGateway(gatewayId);
      if (target?.execution?.enabled === true) await gatewayFetchJson(target, '/api/sessions/reorder', options);
    }
  }
}

function _installSessLiftGlobalHandlers() {
  if (_sessLiftGlobalInstalled) return;
  _sessLiftGlobalInstalled = true;
  const onMove = (x, y, event) => {
    const lift = _sessLift;
    if (!lift?.pointerDown) return;
    if (event?.cancelable) event.preventDefault();
    if (lift.reordering) { _moveDrawerSessionReorder(y); return; }
    if (!lift.downX && !lift.downY) { lift.downX = x; lift.downY = y; return; }
    if (Math.hypot(x - lift.downX, y - lift.downY) > 8) {
      clearTimeout(lift.holdTimer);
      _beginDrawerSessionReorder(y);
      _moveDrawerSessionReorder(y);
    }
  };
  const onUp = () => {
    const lift = _sessLift;
    if (!lift?.pointerDown) return;
    lift.pointerDown = false;
    clearTimeout(lift.holdTimer);
    if (lift.reordering) _finishDrawerSessionReorder();
    else if (lift.fromClone) _closeSessionSheet();
    lift.downX = 0;
    lift.downY = 0;
  };
  document.addEventListener('touchmove', (event) => {
    const t = event.touches?.[0];
    if (t && !_sessLift?.mouse) onMove(t.clientX, t.clientY, event);
  }, { capture: true, passive: false });
  document.addEventListener('touchend', () => { if (!_sessLift?.mouse) onUp(); }, { capture: true, passive: true });
  document.addEventListener('touchcancel', () => {
    if (_sessLift?.mouse) return;
    if (!_sessLift?.group) return onUp();
    _closeSessionSheetImmediate();
    _renderDrawerSessions({ ..._drawerCallbacks, preserveScroll: true }).catch(() => {});
  }, { capture: true, passive: true });
  document.addEventListener('pointermove', (event) => {
    // WebKit may emit a mouse hover at the old pointer position during touch auto-scroll.
    if (_sessLift?.mouse && event.pointerType === 'mouse') onMove(event.clientX, event.clientY, event);
  }, true);
  document.addEventListener('pointerup', (event) => {
    if (_sessLift?.mouse && event.pointerType === 'mouse') onUp();
  }, true);
}

// Place the long-press menu next to the finger: horizontally centered on the
// touch point, below the held row when it fits, otherwise above it.
function _positionSessionSheetAtPoint(sheet, anchor) {
  if (!sheet || !anchor || !Number.isFinite(anchor.x) || !Number.isFinite(anchor.y)) return;
  const vv = window.visualViewport;
  const vw = vv?.width || window.innerWidth;
  const vh = vv?.height || window.innerHeight;
  const margin = 12;
  const gap = 10;
  const w = sheet.offsetWidth || 280;
  const h = sheet.offsetHeight || 260;
  // A detached row reports a 0x0 rect; fall back to the finger position.
  const hasRect = !!anchor.rect && Number(anchor.rect.height) > 0;
  const rowTop = hasRect ? Number(anchor.rect.top) : anchor.y - 24;
  const rowBottom = hasRect ? Number(anchor.rect.bottom) : anchor.y + 24;
  let top;
  if (rowBottom + gap + h <= vh - margin) top = rowBottom + gap;
  else if (rowTop - gap - h >= margin) top = rowTop - gap - h;
  else top = Math.min(Math.max(margin, anchor.y - h / 2), vh - margin - h);
  const left = Math.min(Math.max(margin, anchor.x - w / 2), Math.max(margin, vw - margin - w));
  sheet.classList.add('pm-sess-anchored');
  sheet.style.setProperty('--pm-sess-left', left + 'px');
  sheet.style.setProperty('--pm-sess-top', top + 'px');
  const originX = Math.min(Math.max(0, anchor.x - left), w);
  const originY = top >= rowBottom ? 0 : h;
  sheet.style.setProperty('--pm-sess-origin', `${originX}px ${originY}px`);
}
