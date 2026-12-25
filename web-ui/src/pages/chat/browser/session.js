// Browser panel state, session tabs and surface switching.
import { wsSend } from '../../../ws.js';
import { SOURCE_PANEL_SURFACE } from '../../../source-panel-context.js';
import { applySessionCreativeMode, normalizeCreativeMode, persistCreativeMode } from '../creative/mode.js';
import { persistActiveChat } from '../session/session-switch.js';
import { clearBrowserTransientHighlight, renderBrowserCanvasSurface, setBrowserCanvasSurface } from './surface.js';
import { clearQueuedBrowserControlInputs, syncBrowserControlCapture } from './control.js';
import { normalizeNativeBrowserTabs, syncBrowserCanvasStream } from './native-surface.js';
import { syncCanvasSurfaceWidthLock } from '../canvas/panel-layout.js';
import {
  createEmptyBrowserTeachSession, normalizeBrowserInteractionMode, restoreBrowserTeachSessionState, snapshotBrowserTeachSession,
} from './teach.js';
import { getActiveCanvasTab } from '../canvas/editor.js';
import { cloneBrowserDesignSelection } from '../design/browser-design.js';
import { requestBrowserKnowledge } from './navigation.js';
import { decodeBase64FrameToBlobUrl } from './events.js';

export function getBrowserCanvasState() {
  if (!window.browserCanvasState || typeof window.browserCanvasState !== 'object') {
    window.browserCanvasState = {
      surface: 'files',
      interactionMode: 'agent',
      controlCaptured: false,
      controlOwner: 'agent',
      streamActive: false,
      streamTransport: '',
      streamFocus: 'passive',
      streamStatus: '',
      streamLastFrameAt: 0,
      loading: false,
      lastError: '',
      frameFormat: 'png',
      active: false,
      browserDesignMode: false,
      browserDesignSelectMode: false,
      browserDesignSelections: [],
       profileKind: '',
       inhouseProfile: 'main',
       browserTarget: '',
      profileLabel: '',
      browserSessions: {},
      nativeTabs: [],
      activeNativeTabId: '',
      sessionId: '',
      followSessionId: '',
      url: '',
      title: '',
      lastRestorableUrl: '',
      lastRestorableTitle: '',
      lastTool: '',
      statusLabel: 'Browser idle',
      frameBase64: '',
      frameBlobUrl: '',
      frameWidth: 0,
      frameHeight: 0,
      frameBitmapWidth: 0,
      frameBitmapHeight: 0,
      frameViewportWidth: 0,
      frameViewportHeight: 0,
      frameScrollX: 0,
      frameScrollY: 0,
      frameDevicePixelRatio: 1,
      selectedElement: null,
      hoverElement: null,
      interactableMap: null,
      interactableMapRequestedAt: 0,
      interactableMapRequestId: '',
      namedElements: [],
      itemRoots: [],
      extractionSchemas: [],
      elementNameDraft: '',
      elementNameDraftKey: '',
      transientHighlight: null,
      knowledgeSite: '',
      knowledgeRequestedFor: '',
      selectionPending: false,
      teachSession: createEmptyBrowserTeachSession(),
      updatedAt: 0,
    };
  }
  return window.browserCanvasState;
}

export function snapshotBrowserCanvasSessionState(state = getBrowserCanvasState()) {
  const primarySessionId = getBrowserCanvasPrimarySessionId();
  const snapshotSessionId = String(state.sessionId || '').trim();
  const belongsToPrimarySession = !primarySessionId || snapshotSessionId === primarySessionId;
  const browserSessions = {};
  Object.entries(getBrowserSessionRegistry(state)).forEach(([sessionId, record]) => {
    if (!record || typeof record !== 'object') return;
    // Browser records live in a process-wide registry, but the canvas snapshot
    // is persisted per chat. Never copy another chat's agents into this chat's
    // durable browser state.
    if (primarySessionId && String(sessionId || '').trim() !== primarySessionId) return;
    const { frameBase64, ...rest } = record;
    browserSessions[sessionId] = {
      ...rest,
      frameBase64: '',
    };
  });
  return {
    surface: String(state.surface || 'files') === 'browser' ? 'browser' : 'files',
    interactionMode: normalizeBrowserInteractionMode(state.interactionMode),
    active: belongsToPrimarySession && state.active === true,
    browserDesignMode: state.browserDesignMode === true,
    browserDesignSelectMode: state.browserDesignSelectMode === true,
    browserDesignSelections: Array.isArray(state.browserDesignSelections)
      ? state.browserDesignSelections.slice(0, 24).map((selection) => cloneBrowserDesignSelection(selection)).filter(Boolean)
      : [],
    profileKind: String(state.profileKind || '').trim(),
    inhouseProfile: String(state.inhouseProfile || '').trim() || 'main',
    browserTarget: String(state.browserTarget || '').trim(),
     profileLabel: String(state.profileLabel || '').trim(),
     browserSessions,
     nativeTabs: normalizeNativeBrowserTabs(state.nativeTabs),
     activeNativeTabId: String(state.activeNativeTabId || '').trim(),
     sessionId: belongsToPrimarySession ? snapshotSessionId : '',
    followSessionId: String(state.followSessionId || '').trim(),
    url: belongsToPrimarySession ? String(state.url || '').trim() : '',
    title: belongsToPrimarySession ? String(state.title || '').trim() : '',
    lastRestorableUrl: belongsToPrimarySession ? String(state.lastRestorableUrl || '').trim() : '',
    lastRestorableTitle: belongsToPrimarySession ? String(state.lastRestorableTitle || '').trim() : '',
    lastTool: belongsToPrimarySession ? String(state.lastTool || '').trim() : '',
    statusLabel: belongsToPrimarySession ? String(state.statusLabel || '').trim() : '',
    selectedElement: cloneBrowserDesignSelection(state.selectedElement),
    namedElements: Array.isArray(state.namedElements)
      ? state.namedElements.map((entry) => ({
          name: String(entry?.name || '').trim(),
          selector: String(entry?.selector || '').trim(),
          tagName: String(entry?.tagName || '').trim(),
          id: String(entry?.id || '').trim(),
          text: String(entry?.text || '').trim(),
          url: String(entry?.url || '').trim(),
          savedAt: Number(entry?.savedAt || 0) || 0,
        })).filter((entry) => entry.name)
      : [],
    itemRoots: Array.isArray(state.itemRoots)
      ? state.itemRoots.map((entry) => ({
          name: String(entry?.name || '').trim(),
          selector: String(entry?.selector || '').trim(),
          tagName: String(entry?.tagName || '').trim(),
          id: String(entry?.id || '').trim(),
          text: String(entry?.text || '').trim(),
          url: String(entry?.url || '').trim(),
          savedAt: Number(entry?.savedAt || 0) || 0,
        })).filter((entry) => entry.name)
      : [],
    extractionSchemas: Array.isArray(state.extractionSchemas)
      ? state.extractionSchemas.map((entry) => ({
          name: String(entry?.name || '').trim(),
          itemRoot: String(entry?.itemRoot || '').trim(),
          containerSelector: String(entry?.containerSelector || '').trim(),
          dedupeKey: String(entry?.dedupeKey || '').trim(),
          limit: Number(entry?.limit || 0) || 0,
          fields: entry?.fields && typeof entry.fields === 'object' ? { ...entry.fields } : {},
          savedAt: Number(entry?.savedAt || 0) || 0,
        })).filter((entry) => entry.name)
      : [],
    knowledgeSite: String(state.knowledgeSite || '').trim(),
    selectionPending: state.selectionPending === true,
    teachSession: snapshotBrowserTeachSession(state.teachSession),
    updatedAt: Number(state.updatedAt || 0) || 0,
  };
}

export function restoreBrowserCanvasSessionState(saved) {
  const state = getBrowserCanvasState();
  const restored = saved && typeof saved === 'object' ? saved : {};
  const primarySessionId = String(window.activeChatSessionId || window.agentSessionId || '').trim();
  const restoredSessionId = String(restored.sessionId || '').trim();
  const savedRegistry = restored.browserSessions && typeof restored.browserSessions === 'object' && !Array.isArray(restored.browserSessions)
    ? restored.browserSessions
    : {};
  const currentRegistry = Object.fromEntries(Object.entries(savedRegistry).filter(([sessionId]) => (
    !primarySessionId || String(sessionId || '').trim() === primarySessionId
  )));
  const hasCurrentSessionState = !primarySessionId
    || restoredSessionId === primarySessionId
    || Object.prototype.hasOwnProperty.call(currentRegistry, primarySessionId);
  state.surface = String(restored.surface || 'files') === 'browser' ? 'browser' : 'files';
  state.interactionMode = normalizeBrowserInteractionMode(restored.interactionMode);
  state.controlCaptured = false;
  state.controlOwner = 'agent';
  state.streamActive = false;
  state.streamTransport = '';
  state.streamFocus = 'passive';
  state.streamStatus = '';
  state.streamLastFrameAt = 0;
  state.frameFormat = 'png';
  state.active = hasCurrentSessionState && restored.active === true;
  state.browserDesignMode = restored.browserDesignMode === true;
  state.browserDesignSelectMode = restored.browserDesignSelectMode === true;
  state.browserDesignSelections = Array.isArray(restored.browserDesignSelections)
    ? restored.browserDesignSelections.slice(0, 24).map((selection) => cloneBrowserDesignSelection(selection)).filter(Boolean)
    : [];
   state.browserSessions = currentRegistry && typeof currentRegistry === 'object'
    ? Object.fromEntries(Object.entries(currentRegistry).map(([sessionId, record]) => {
        const clean = record && typeof record === 'object' ? { ...record } : {};
        clean.frameBase64 = '';
        return [sessionId, clean];
      }))
     : {};
   state.nativeTabs = normalizeNativeBrowserTabs(restored.nativeTabs);
   state.activeNativeTabId = String(restored.activeNativeTabId || '').trim();
   state.sessionId = hasCurrentSessionState
     ? String(primarySessionId || restoredSessionId || '').trim()
     : '';
  const restoredFollowSessionId = String(restored.followSessionId || '').trim();
  state.followSessionId = hasCurrentSessionState && currentRegistry[restoredFollowSessionId]
    ? restoredFollowSessionId
    : '';
  state.url = hasCurrentSessionState ? String(restored.url || '').trim() : '';
  state.title = hasCurrentSessionState ? String(restored.title || '').trim() : '';
  state.lastRestorableUrl = hasCurrentSessionState ? String(restored.lastRestorableUrl || '').trim() : '';
  state.lastRestorableTitle = hasCurrentSessionState ? String(restored.lastRestorableTitle || '').trim() : '';
  state.lastTool = hasCurrentSessionState ? String(restored.lastTool || '').trim() : '';
  state.statusLabel = hasCurrentSessionState
    ? (String(restored.statusLabel || '').trim() || (state.active ? 'Browser active' : 'Browser idle'))
    : 'Browser idle';
  state.agentCursor = null;
  state.selectedElement = cloneBrowserDesignSelection(restored.selectedElement);
  state.namedElements = Array.isArray(restored.namedElements)
    ? restored.namedElements.map((entry) => ({
        name: String(entry?.name || '').trim(),
        selector: String(entry?.selector || '').trim(),
        tagName: String(entry?.tagName || '').trim(),
        id: String(entry?.id || '').trim(),
        text: String(entry?.text || '').trim(),
        url: String(entry?.url || '').trim(),
        savedAt: Number(entry?.savedAt || 0) || 0,
      })).filter((entry) => entry.name)
    : [];
  state.itemRoots = Array.isArray(restored.itemRoots)
    ? restored.itemRoots.map((entry) => ({
        name: String(entry?.name || '').trim(),
        selector: String(entry?.selector || '').trim(),
        tagName: String(entry?.tagName || '').trim(),
        id: String(entry?.id || '').trim(),
        text: String(entry?.text || '').trim(),
        url: String(entry?.url || '').trim(),
        savedAt: Number(entry?.savedAt || 0) || 0,
      })).filter((entry) => entry.name)
    : [];
  state.extractionSchemas = Array.isArray(restored.extractionSchemas)
    ? restored.extractionSchemas.map((entry) => ({
        name: String(entry?.name || '').trim(),
        itemRoot: String(entry?.itemRoot || '').trim(),
        containerSelector: String(entry?.containerSelector || '').trim(),
        dedupeKey: String(entry?.dedupeKey || '').trim(),
        limit: Number(entry?.limit || 0) || 0,
        fields: entry?.fields && typeof entry.fields === 'object' ? { ...entry.fields } : {},
        savedAt: Number(entry?.savedAt || 0) || 0,
      })).filter((entry) => entry.name)
    : [];
  state.knowledgeSite = String(restored.knowledgeSite || '').trim();
  state.knowledgeRequestedFor = '';
  state.elementNameDraft = '';
  state.elementNameDraftKey = '';
  state.transientHighlight = null;
  state.selectionPending = false;
  state.teachSession = restoreBrowserTeachSessionState(restored.teachSession);
  state.updatedAt = Number(restored.updatedAt || 0) || 0;
  state.frameBase64 = '';
  state.frameWidth = 0;
  state.frameHeight = 0;
  // Blob URLs are only valid for this page lifetime — drop any in-memory ref and
  // revoke whatever the previous run held.
  if (state.frameBlobUrl) { try { URL.revokeObjectURL(state.frameBlobUrl); } catch {} }
  state.frameBlobUrl = '';
  state.frameBitmapWidth = 0;
  state.frameBitmapHeight = 0;
  state.frameViewportWidth = 0;
  state.frameViewportHeight = 0;
  state.frameScrollX = 0;
  state.frameScrollY = 0;
  state.frameDevicePixelRatio = 1;
  state.hoverElement = null;
  state.interactableMap = null;
  state.interactableMapRequestedAt = 0;
  state.interactableMapRequestId = '';
  return state;
}

export function isBrowserCanvasSurfaceActive() {
  return String(getBrowserCanvasState().surface || 'files') === 'browser';
}

export function isBrowserDesignMode(state = getBrowserCanvasState()) {
  return isBrowserCanvasSurfaceActive() && state?.browserDesignMode === true;
}

export function getCurrentChatModeSessionId() {
  return String(window.activeChatSessionId || window.agentSessionId || '').trim();
}

export function subBrowserSid() {
  const c = window.__prometheusSourcePanelContext;
  return window.currentMode === 'subagents' && c?.surface === SOURCE_PANEL_SURFACE.SUBAGENT_CHAT ? c.sessionId : '';
}

export function getBrowserCanvasPrimarySessionId() {
  return String(subBrowserSid() || getCurrentChatModeSessionId() || getBrowserCanvasState().sessionId || '').trim();
}

export function getBrowserSessionRegistry(state = getBrowserCanvasState()) {
  if (!state.browserSessions || typeof state.browserSessions !== 'object' || Array.isArray(state.browserSessions)) {
    state.browserSessions = {};
  }
  return state.browserSessions;
}

export function getBrowserSessionRecord(sessionId, state = getBrowserCanvasState()) {
  const sid = String(sessionId || '').trim();
  if (!sid) return null;
  return getBrowserSessionRegistry(state)[sid] || null;
}

export function getBrowserSessionLabel(record, index = 0) {
  const ownerType = String(record?.browserOwnerType || record?.ownerType || '').trim().toLowerCase();
  const rawLabel = String(record?.browserLabel || record?.label || '').trim();
  if (ownerType === 'background') return `Browser ${Math.max(2, index + 1)}: ${rawLabel || 'Subagent'}`;
  return rawLabel || 'Main Agent';
}

export function upsertBrowserSessionRecord(msg, options = {}) {
  const state = getBrowserCanvasState();
  const sid = String(msg?.sessionId || '').trim();
  if (!sid) return null;
  const registry = getBrowserSessionRegistry(state);
  const previous = registry[sid] || {};
  const primarySessionId = getBrowserCanvasPrimarySessionId();
  const ownerType = String(msg?.browserOwnerType || previous.browserOwnerType || (sid === primarySessionId ? 'main' : '') || '').trim().toLowerCase();
  const next = {
    ...previous,
    sessionId: sid,
    browserOwnerType: ownerType || 'main',
    browserOwnerId: String(msg?.browserOwnerId || previous.browserOwnerId || '').trim(),
    browserLabel: String(msg?.browserLabel || previous.browserLabel || (ownerType === 'background' ? 'Subagent' : 'Main Agent')).trim(),
    browserTaskPrompt: String(msg?.browserTaskPrompt || previous.browserTaskPrompt || '').trim(),
    browserSpawnerSessionId: String(msg?.browserSpawnerSessionId || previous.browserSpawnerSessionId || '').trim(),
     profileKind: String(msg?.profileKind || previous.profileKind || '').trim(),
     inhouseProfile: String(msg?.inhouseProfile || previous.inhouseProfile || 'main').trim() || 'main',
     browserTarget: String(msg?.browserTarget || previous.browserTarget || msg?.profileKind || previous.profileKind || '').trim(),
    profileLabel: String(msg?.profileLabel || previous.profileLabel || '').trim(),
    active: typeof msg?.active === 'boolean' ? msg.active === true : previous.active === true,
    url: String(msg?.url || previous.url || '').trim(),
    title: String(msg?.title || previous.title || '').trim(),
    tool: String(msg?.tool || msg?.lastTool || previous.tool || '').trim(),
    statusLabel: String(msg?.statusLabel || previous.statusLabel || '').trim(),
    streamActive: typeof msg?.streamActive === 'boolean' ? msg.streamActive === true : previous.streamActive === true,
    nativeTabs: Array.isArray(msg?.nativeTabs)
      ? normalizeNativeBrowserTabs(msg.nativeTabs)
      : (Array.isArray(previous.nativeTabs) ? normalizeNativeBrowserTabs(previous.nativeTabs) : []),
    activeNativeTabId: String(msg?.activeNativeTabId || previous.activeNativeTabId || '').trim(),
    frameBase64: typeof msg?.frameBase64 === 'string' && msg.frameBase64.trim() ? msg.frameBase64 : previous.frameBase64,
    frameWidth: Number.isFinite(Number(msg?.frameWidth)) ? Number(msg.frameWidth) : (Number(previous.frameWidth) || 0),
    frameHeight: Number.isFinite(Number(msg?.frameHeight)) ? Number(msg.frameHeight) : (Number(previous.frameHeight) || 0),
    frameFormat: String(msg?.frameFormat || previous.frameFormat || 'png').trim().toLowerCase() === 'jpeg' ? 'jpeg' : 'png',
    updatedAt: Number(msg?.timestamp || Date.now()) || Date.now(),
    registeredAt: Number(previous.registeredAt || Date.now()) || Date.now(),
  };
  registry[sid] = next;
  if (options.copyToCanvas === true) {
    state.sessionId = sid;
    state.active = next.active;
    state.url = next.url || state.url;
    state.title = next.title || state.title;
    state.lastTool = next.tool || state.lastTool;
    state.statusLabel = next.statusLabel || state.statusLabel;
    state.streamActive = next.streamActive;
    state.profileKind = next.profileKind || state.profileKind || '';
    state.inhouseProfile = next.inhouseProfile || state.inhouseProfile || 'main';
    state.browserTarget = next.browserTarget || state.browserTarget || '';
    state.profileLabel = next.profileLabel || state.profileLabel || '';
    if (Array.isArray(msg?.nativeTabs)) state.nativeTabs = normalizeNativeBrowserTabs(msg.nativeTabs);
    if (msg?.activeNativeTabId !== undefined) state.activeNativeTabId = next.activeNativeTabId;
     if (next.frameBase64) {
      state.frameBase64 = next.frameBase64;
      state.frameWidth = next.frameWidth;
      state.frameHeight = next.frameHeight;
      state.frameFormat = next.frameFormat;
    }
    state.updatedAt = next.updatedAt;
  }
  return next;
}

export function getBrowserCanvasSessionTabs(state = getBrowserCanvasState()) {
  const primarySessionId = getBrowserCanvasPrimarySessionId();
  const registry = getBrowserSessionRegistry(state);
  if (primarySessionId && !registry[primarySessionId]) {
    upsertBrowserSessionRecord({
      sessionId: primarySessionId,
      browserOwnerType: 'main',
      browserLabel: 'Main Agent',
      active: state.active,
      url: state.url,
      title: state.title,
      tool: state.lastTool,
      statusLabel: state.statusLabel,
      frameBase64: state.frameBase64,
      frameWidth: state.frameWidth,
      frameHeight: state.frameHeight,
      frameFormat: state.frameFormat,
      profileKind: state.profileKind,
      browserTarget: state.browserTarget,
      profileLabel: state.profileLabel,
      timestamp: state.updatedAt || Date.now(),
    });
  }
  const records = Object.values(registry)
    .filter((record) => record && record.sessionId)
    .sort((a, b) => {
      if (a.sessionId === primarySessionId) return -1;
      if (b.sessionId === primarySessionId) return 1;
      return Number(a.registeredAt || a.updatedAt || 0) - Number(b.registeredAt || b.updatedAt || 0);
    });
  return records.length ? records : [];
}

export function getBrowserCanvasVisibleSessionId() {
  const state = getBrowserCanvasState();
  const followSessionId = String(state.followSessionId || '').trim();
  if (followSessionId) return followSessionId;
  const visibleSessionId = String(state.sessionId || '').trim();
  return visibleSessionId || getBrowserCanvasPrimarySessionId();
}

function normalizeBrowserProviderKey(value) {
  return String(value || '').trim().toLowerCase().replace(/[-\s]+/g, '_');
}

function isInHouseBrowserProviderValue(value) {
  const key = normalizeBrowserProviderKey(value);
  return key === 'inhouse' || key === 'in_house' || key === 'in_app' || key === 'electron' || key === 'prometheus_inhouse' || key === 'prometheus_in_house';
}

export function isBrowserCanvasInHouseProvider(state = getBrowserCanvasState()) {
  const visibleRecord = getBrowserSessionRecord(getBrowserCanvasVisibleSessionId(), state);
  return isInHouseBrowserProviderValue(visibleRecord?.browserTarget)
    || isInHouseBrowserProviderValue(visibleRecord?.profileKind)
    || isInHouseBrowserProviderValue(state.browserTarget)
    || isInHouseBrowserProviderValue(state.profileKind);
}

export function isFollowingDetachedBrowserCanvasSession(state = getBrowserCanvasState()) {
  const followSessionId = String(state.followSessionId || '').trim();
  const primarySessionId = getBrowserCanvasPrimarySessionId();
  return !!followSessionId && followSessionId !== primarySessionId;
}

export function followBrowserCanvasSession(sessionId, options = {}) {
  const state = getBrowserCanvasState();
  const nextSessionId = String(sessionId || '').trim();
  if (!nextSessionId) return false;
  const primarySessionId = getBrowserCanvasPrimarySessionId();
  if (!primarySessionId || nextSessionId === primarySessionId) {
    return returnBrowserCanvasToPrimarySession(options);
  }
  state.followSessionId = nextSessionId;
  state.sessionId = nextSessionId;
  const record = getBrowserSessionRecord(nextSessionId, state);
  if (record) {
    state.active = record.active === true;
    state.url = record.url || '';
    state.title = record.title || '';
    state.lastTool = record.tool || '';
    state.statusLabel = record.statusLabel || state.statusLabel;
    state.streamActive = record.streamActive === true;
    state.profileKind = record.profileKind || '';
    state.inhouseProfile = record.inhouseProfile || 'main';
    state.browserTarget = record.browserTarget || record.profileKind || '';
    state.profileLabel = record.profileLabel || '';
    if (state.frameBlobUrl) { try { URL.revokeObjectURL(state.frameBlobUrl); } catch {} }
    state.frameBlobUrl = '';
    state.frameBase64 = record.frameBase64 || '';
    if (state.frameBase64) {
      const url = decodeBase64FrameToBlobUrl(state.frameBase64, record.frameFormat);
      if (url) state.frameBlobUrl = url;
    }
    state.frameWidth = Number(record.frameWidth || 0) || 0;
    state.frameHeight = Number(record.frameHeight || 0) || 0;
    state.frameFormat = record.frameFormat || 'png';
    state.updatedAt = Number(record.updatedAt || Date.now()) || Date.now();
  }
  state.hoverElement = null;
  state.interactableMap = null;
  state.controlCaptured = false;
  state.controlOwner = 'agent';
  state.selectionPending = false;
  clearBrowserTransientHighlight();
  clearQueuedBrowserControlInputs();
  if (options.statusLabel) state.statusLabel = String(options.statusLabel || '').trim();
  if (options.render !== false) renderBrowserCanvasSurface();
  if (options.requestData !== false) {
    requestBrowserKnowledge(true);
    syncBrowserCanvasStream({ force: true });
  }
  persistActiveChat();
  return true;
}

export function returnBrowserCanvasToPrimarySession(options = {}) {
  const state = getBrowserCanvasState();
  const primarySessionId = getBrowserCanvasPrimarySessionId();
  const wasFollowing = isFollowingDetachedBrowserCanvasSession(state);
  state.followSessionId = '';
  if (primarySessionId) state.sessionId = primarySessionId;
  const record = getBrowserSessionRecord(primarySessionId, state);
  if (record) {
    state.active = record.active === true;
    state.url = record.url || '';
    state.title = record.title || '';
    state.lastTool = record.tool || '';
    state.statusLabel = record.statusLabel || state.statusLabel;
    state.streamActive = record.streamActive === true;
    state.profileKind = record.profileKind || '';
    state.inhouseProfile = record.inhouseProfile || 'main';
    state.browserTarget = record.browserTarget || record.profileKind || '';
    state.profileLabel = record.profileLabel || '';
    if (state.frameBlobUrl) { try { URL.revokeObjectURL(state.frameBlobUrl); } catch {} }
    state.frameBlobUrl = '';
    state.frameBase64 = record.frameBase64 || '';
    if (state.frameBase64) {
      const url = decodeBase64FrameToBlobUrl(state.frameBase64, record.frameFormat);
      if (url) state.frameBlobUrl = url;
    }
    state.frameWidth = Number(record.frameWidth || 0) || 0;
    state.frameHeight = Number(record.frameHeight || 0) || 0;
    state.frameFormat = record.frameFormat || 'png';
    state.updatedAt = Number(record.updatedAt || Date.now()) || Date.now();
  }
  state.hoverElement = null;
  state.interactableMap = null;
  state.controlCaptured = false;
  state.controlOwner = 'agent';
  state.selectionPending = false;
  clearBrowserTransientHighlight();
  clearQueuedBrowserControlInputs();
  if (options.statusLabel) state.statusLabel = String(options.statusLabel || '').trim();
  if (options.render !== false) renderBrowserCanvasSurface();
  if ((wasFollowing || options.force === true) && options.requestData !== false) {
    requestBrowserKnowledge(true);
    syncBrowserCanvasStream({ force: true });
  }
  persistActiveChat();
  return true;
}

export function closeBrowserModeForCreativeSwitch(options = {}) {
  const state = getBrowserCanvasState();
  const surfaceActive = isBrowserCanvasSurfaceActive();
  const interactionMode = normalizeBrowserInteractionMode(state.interactionMode);
  const captureActive = state.controlCaptured === true;
  if (!surfaceActive && interactionMode === 'agent' && !captureActive) return false;

  if (captureActive) {
    syncBrowserControlCapture(false, {
      owner: 'agent',
      reason: String(options.reason || 'Creative workspace opened.').trim(),
      statusLabel: String(options.statusLabel || 'Browser control returned to agent.').trim(),
      render: false,
      syncRemote: options.syncRemote !== false,
      flushPending: false,
    });
  }

  if (interactionMode !== 'agent') {
    state.interactionMode = 'agent';
    if (options.syncRemote !== false) {
      const sessionId = getBrowserCanvasPrimarySessionId();
      if (sessionId) wsSend({ type: 'browser:mode:set', sessionId, mode: 'agent' });
    }
  }

  if (surfaceActive) {
    setBrowserCanvasSurface('files', { autoOpen: false });
  } else {
    renderBrowserCanvasSurface();
    syncCanvasSurfaceWidthLock(getActiveCanvasTab());
  }

  if (options.persist !== false) persistActiveChat();
  return true;
}

export async function exitCreativeModeForBrowserSwitch(options = {}) {
  const sid = String(options.sessionId || getCurrentChatModeSessionId()).trim();
  const activeMode = normalizeCreativeMode(options.mode === undefined ? window.currentCreativeMode : options.mode);
  if (!sid || !activeMode) return false;
  const savedMode = await persistCreativeMode(sid, null);
  applySessionCreativeMode(sid, savedMode);
  return true;
}
window.returnBrowserCanvasToPrimarySession = returnBrowserCanvasToPrimarySession;
window.followBrowserCanvasSession = followBrowserCanvasSession;
