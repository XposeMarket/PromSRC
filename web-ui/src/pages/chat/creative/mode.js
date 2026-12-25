// Creative mode switching and controls.
import { syncRightPanelDockState } from '../../../features/shell/shell-state.js';
import { showToast } from '../../../utils.js';
import {
  assignCreativeSceneDoc, creativeSceneDoc, ensureCreativeSceneForMode, isStructuredCreativeMode, setCreativeHistoryFuture,
  setCreativeHistoryPast, setCreativeSelectedId, setCreativeTimelineMs,
} from './scene-state.js';
import { createSceneDocument } from './scene-graph.js';
import { addProcessEntry } from '../runtime.js';
import { creativeFeatureRuntime, ensureCreativeFeatureRuntime } from './feature-loaders.js';
import { toggleBrowserDesignMode } from '../browser/surface.js';
import { renderCanvasPublishControls } from '../canvas/project.js';
import {
  CREATIVE_MODE_PANEL_WIDTH, canvasOpen, getCanvasWidthLockMessage, setRightPanelWidth, syncCanvasSurfaceWidthLock,
  syncHeaderCanvasChrome, toggleCanvas,
} from '../canvas/panel-layout.js';
import { normalizeBrowserInteractionMode } from '../browser/teach.js';
import { applyCanvasViewMode, canvasRenderTabs, getActiveCanvasTab } from '../canvas/editor.js';
import {
  closeBrowserModeForCreativeSwitch, getBrowserCanvasState, getCurrentChatModeSessionId, isBrowserCanvasInHouseProvider,
  isBrowserCanvasSurfaceActive,
} from '../browser/session.js';
import { saveChatSessions } from '../session/session-storage.js';
import { assignCreativeHtmlMotionClip } from './html-motion-clips.js';
import { getCreativeCompositionBridge } from './composition.js';
import { updateDesignSelectionChip } from '../design/design-popovers.js';
import { restoreSavedVideoOnEntry } from './composition-view.js';

let creativeFeatureUiRequestToken = 0;

const CREATIVE_MODE_META = {
  design: {
    label: 'Design',
    title: 'Prometheus Design',
    accent: '#38bdf8',
    glow: 'rgba(56,189,248,0.18)',
  },
  canvas: {
    label: 'Image',
    title: 'Prometheus Image',
    accent: '#d6b75e',
    glow: 'rgba(214,183,94,0.18)',
  },
  image: {
    label: 'Image',
    title: 'Prometheus Image',
    accent: '#d6b75e',
    glow: 'rgba(214,183,94,0.18)',
  },
  video: {
    label: 'Video',
    title: 'Prometheus Video',
    accent: '#ef4444',
    glow: 'rgba(239,68,68,0.18)',
  },
};
let creativeModeSavedPanelWidth = null;

export function normalizeCreativeMode(mode) {
  const key = String(mode || '').trim().toLowerCase();
  if (key === 'canvas') return 'image';
  return Object.prototype.hasOwnProperty.call(CREATIVE_MODE_META, key) ? key : null;
}

export function getCreativeModeMeta(mode) {
  const key = normalizeCreativeMode(mode);
  return key ? CREATIVE_MODE_META[key] : null;
}

export function isCreativeModeLocked() {
  return !!normalizeCreativeMode(window.currentCreativeMode);
}

export function updateCreativeModeControls() {
  const mode = normalizeCreativeMode(window.currentCreativeMode);
  const meta = getCreativeModeMeta(mode);
  const widthLockMessage = getCanvasWidthLockMessage();
  const browserState = getBrowserCanvasState();
  const browserSurfaceActive = isBrowserCanvasSurfaceActive();
  const canvasToggleBtn = document.getElementById('canvas-toggle-btn');
  const backBtn = document.getElementById('canvas-context-btn');
  const resizeHandle = document.getElementById('rp-resize');
  const modeButtons = document.querySelectorAll('[data-creative-mode-btn]');
  const browserSurfaceButtons = [
    document.getElementById('canvas-browser-surface-btn'),
    document.getElementById('right-panel-browser-surface-btn'),
  ].filter(Boolean);
  const browserModeRail = document.getElementById('canvas-browser-mode-rail');
  const browserLiveDots = [
    document.getElementById('canvas-browser-live-dot'),
    document.getElementById('right-panel-browser-live-dot'),
  ].filter(Boolean);
  const browserModeButtons = document.querySelectorAll('[data-browser-mode-btn]');
  const root = document.documentElement;

  if (root) root.dataset.creativeMode = mode || '';
  if (document.body) document.body.classList.toggle('browser-surface-active', browserSurfaceActive);

  modeButtons.forEach((btn) => {
    const btnMode = normalizeCreativeMode(btn.dataset.creativeModeBtn);
    const browserDesignActive = browserSurfaceActive
      && browserState.browserDesignMode === true
      && btnMode === 'design';
    const active = browserDesignActive || (!!mode && btnMode === mode);
    const activeAccent = browserDesignActive ? '#38bdf8' : (meta?.accent || 'rgba(255,255,255,0.18)');
    const activeGlow = browserDesignActive ? 'rgba(56,189,248,0.2)' : (meta?.glow || 'rgba(255,255,255,0.06)');
    btn.dataset.active = active ? 'true' : 'false';
    btn.style.borderColor = active ? activeAccent : 'rgba(255,255,255,0.12)';
    btn.style.background = active ? activeGlow : 'rgba(255,255,255,0.06)';
    btn.style.color = active ? (browserDesignActive ? '#e0f2fe' : (meta?.accent || '#e8e6e1')) : '#9a9890';
    if (btnMode === 'design' && browserSurfaceActive) {
      btn.title = browserDesignActive ? 'Close Browser Design mode' : 'Enter Browser Design mode';
    }
  });

  browserSurfaceButtons.forEach((btn) => {
    btn.dataset.active = browserSurfaceActive ? 'true' : 'false';
    btn.title = browserSurfaceActive ? 'Close browser surface' : 'Show browser activity';
  });
  browserModeButtons.forEach((btn) => {
    const btnMode = normalizeBrowserInteractionMode(btn.dataset.browserModeBtn);
    const active = browserSurfaceActive && !browserState.browserDesignMode && btnMode === normalizeBrowserInteractionMode(browserState.interactionMode);
    btn.dataset.active = active ? 'true' : 'false';
  });
  browserLiveDots.forEach((dot) => {
    dot.style.display = browserState.active ? 'inline-flex' : 'none';
  });
  if (browserModeRail) browserModeRail.style.display = browserSurfaceActive ? 'inline-flex' : 'none';

  if (canvasToggleBtn) {
    const browserInHouseActive = browserState.active === true && isBrowserCanvasInHouseProvider(browserState);
    canvasToggleBtn.classList.toggle('browser-live', browserInHouseActive);
    canvasToggleBtn.title = browserInHouseActive
      ? 'Open Canvas — in-app browser active'
      : (meta ? `${meta.title} is active` : 'Open Canvas');
    canvasToggleBtn.setAttribute('aria-label', browserInHouseActive
      ? 'Open Canvas — in-app browser active'
      : (meta ? `${meta.title} is active` : (canvasOpen ? 'Close Canvas' : 'Open Canvas')));
    canvasToggleBtn.setAttribute('aria-pressed', canvasOpen ? 'true' : 'false');
  }
  if (backBtn) {
    backBtn.title = canvasOpen ? 'Close Canvas' : 'Back to Context';
  }
  if (resizeHandle) {
    resizeHandle.style.opacity = widthLockMessage ? '0.45' : '';
    resizeHandle.style.cursor = widthLockMessage ? 'not-allowed' : '';
    resizeHandle.title = widthLockMessage || 'Drag to resize';
  }
}

export function applyCreativeModeUI(options = {}) {
  const mode = normalizeCreativeMode(window.currentCreativeMode);
  if (!mode) creativeFeatureUiRequestToken += 1;
  if (mode && !creativeFeatureRuntime) {
    const requestToken = ++creativeFeatureUiRequestToken;
    const expectedSessionId = String(window.activeChatSessionId || window.agentSessionId || '').trim();
    ensureCreativeFeatureRuntime()
      .then(() => {
        const activeSessionId = String(window.activeChatSessionId || window.agentSessionId || '').trim();
        if (requestToken !== creativeFeatureUiRequestToken) return;
        if (expectedSessionId && activeSessionId !== expectedSessionId) return;
        if (normalizeCreativeMode(window.currentCreativeMode) !== mode) return;
        applyCreativeModeUI(options);
      })
      .catch((error) => {
        console.error('[creative] Failed to load feature runtime:', error);
        showToast('Could not load Creative workspace', String(error?.message || error), 'error');
      });
    return;
  }
  const suppressAutoOpen = window.__pmSuppressCreativeAutoOpen === true;
  const shouldAutoOpen = options.autoOpen === true && !suppressAutoOpen;
  const rightPanel = document.getElementById('right-panel');
  const panel = document.getElementById('canvas-panel');
  const topbar = document.getElementById('right-panel-topbar');
  const body = document.body;
  if (mode) {
    if (isStructuredCreativeMode(mode)) ensureCreativeSceneForMode(mode);
    if (shouldAutoOpen && rightPanel && !rightPanel.classList.contains('open')) {
      if (typeof window.toggleRightPanel === 'function') window.toggleRightPanel();
    }
    if (shouldAutoOpen && body) body.classList.remove('right-collapsed');
    if ((shouldAutoOpen || canvasOpen) && rightPanel && !creativeModeSavedPanelWidth) {
      creativeModeSavedPanelWidth = rightPanel.style.width || `${rightPanel.offsetWidth || 0}px`;
    }
    if (shouldAutoOpen || canvasOpen) {
      setRightPanelWidth(CREATIVE_MODE_PANEL_WIDTH, {
        minimumWidth: 960,
        lockMax: true,
        preserveChatColumn: true,
      });
      if (shouldAutoOpen && !canvasOpen) toggleCanvas(true, { force: true });
    }
  } else if (rightPanel && creativeModeSavedPanelWidth !== null) {
    // Only restore a width Creative actually took over. Ordinary session
    // refreshes must leave the user's Browser/Canvas resize intact.
    if (creativeModeSavedPanelWidth && !/^0px$/i.test(creativeModeSavedPanelWidth)) {
      rightPanel.style.width = creativeModeSavedPanelWidth;
      rightPanel.style.removeProperty('min-width');
    } else {
      rightPanel.style.removeProperty('width');
      rightPanel.style.removeProperty('min-width');
    }
    rightPanel.style.removeProperty('max-width');
    creativeModeSavedPanelWidth = null;
  }
  if (!suppressAutoOpen && canvasOpen && rightPanel && panel) {
    rightPanel.classList.add('canvas-open');
    syncRightPanelDockState();
    rightPanel.scrollTop = 0;
    panel.style.display = 'flex';
    if (topbar) topbar.style.display = 'none';
  }
  updateCreativeModeControls();
  if (canvasOpen) {
    // Reapply the active view when the creative mode changes. In particular,
    // entering Design Mode must reload the preview so its selection/hover
    // handlers can be attached to a preview that was opened beforehand.
    const activeTab = getActiveCanvasTab();
    applyCanvasViewMode(activeTab?.mode || 'code', activeTab || null);
    canvasRenderTabs();
  }
  renderCanvasPublishControls();
  syncCanvasSurfaceWidthLock();
  if (typeof window._syncPageViewPositions === 'function') window._syncPageViewPositions();
  window.prometheusCreativeCompositionBridge = getCreativeCompositionBridge();
  if (creativeFeatureRuntime) {
    creativeFeatureRuntime.syncCreativeEditor({
      mode: normalizeCreativeMode(window.currentCreativeMode),
      shell: document.getElementById('canvas-creative-shell'),
      scene: window.prometheusCreativeScene,
      api: window.prometheusCreativeCore,
      compositionBridge: window.prometheusCreativeCompositionBridge,
    });
  }
}

export function revealCreativeCanvasForWorkspaceOutput(mode = window.currentCreativeMode) {
  const normalizedMode = normalizeCreativeMode(mode);
  if (!isStructuredCreativeMode(normalizedMode)) return;
  if (normalizeCreativeMode(window.currentCreativeMode) !== normalizedMode) {
    window.currentCreativeMode = normalizedMode;
  }
  ensureCreativeSceneForMode(normalizedMode);
  applyCreativeModeUI({ autoOpen: true });
}

export function createBlankCreativeScene(mode = window.currentCreativeMode) {
  const normalized = normalizeCreativeMode(mode);
  return createSceneDocument({
    width: normalized === 'video' ? 1080 : 1080,
    height: normalized === 'video' ? 1920 : 1080,
    background: normalized === 'video' ? '#050816' : '#ffffff',
    durationMs: normalized === 'video' ? 8000 : 12000,
    frameRate: 60,
  });
}

export function applySessionCreativeMode(sessionId, mode, options = {}) {
  const sid = String(sessionId || window.activeChatSessionId || window.agentSessionId || '').trim();
  if (!sid) return;
  const normalizedMode = normalizeCreativeMode(mode);
  const session = (window.chatSessions || []).find((s) => s.id === sid);
  if (session) session.creativeMode = normalizedMode;
  if (sid === window.activeChatSessionId || sid === window.agentSessionId) {
    if (normalizedMode) {
      closeBrowserModeForCreativeSwitch({
        persist: false,
        reason: `${getCreativeModeMeta(normalizedMode)?.title || 'Creative workspace'} opened.`,
        statusLabel: 'Browser mode closed.',
      });
    }
    window.currentCreativeMode = normalizedMode;
    if (options.resetScene === true && isStructuredCreativeMode(normalizedMode)) {
      assignCreativeSceneDoc(createBlankCreativeScene(normalizedMode));
      setCreativeSelectedId(null);
      setCreativeTimelineMs(0);
      setCreativeHistoryPast([]);
      setCreativeHistoryFuture([]);
      assignCreativeHtmlMotionClip(null);
      window.prometheusCreativeScene = creativeSceneDoc;
      window.prometheusCreativeSelectionId = null;
      if (session) {
        session.creativeSceneDoc = creativeSceneDoc;
        session.creativeSelectedId = null;
        session.creativeTimelineMs = 0;
        session.creativeHistoryPast = [];
        session.creativeHistoryFuture = [];
        session.creativeHtmlMotionClip = null;
      }
    }
    applyCreativeModeUI({ autoOpen: options.autoOpen === true });
    updateDesignSelectionChip();
    syncHeaderCanvasChrome();
  }
  if (options.persist !== false) saveChatSessions();
  if (typeof window.renderSessionsList === 'function') window.renderSessionsList();
}

export async function persistCreativeMode(sessionId, mode) {
  const res = await fetch('/api/creative-mode', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId, mode: normalizeCreativeMode(mode) }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.success === false) {
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  return normalizeCreativeMode(data.creativeMode);
}

async function setCreativeModeFromUI(mode) {
  const sid = getCurrentChatModeSessionId();
  const nextMode = normalizeCreativeMode(mode);
  if (!sid || !nextMode) return;
  if (nextMode === 'design' && isBrowserCanvasSurfaceActive()) {
    await toggleBrowserDesignMode();
    return;
  }
  try {
    await ensureCreativeFeatureRuntime();
    const savedMode = await persistCreativeMode(sid, nextMode);
    applySessionCreativeMode(sid, savedMode, { autoOpen: true });
    if (savedMode === 'video') await restoreSavedVideoOnEntry(sid);
    const meta = getCreativeModeMeta(savedMode);
    addProcessEntry('info', `${meta?.title || 'Creative workspace'} opened for this chat.`);
    showToast(`${meta?.title || 'Creative workspace'} opened`);
  } catch (err) {
    showToast(`Could not open Creative workspace: ${err.message}`, 'error');
  }
}

async function exitCreativeModeFromUI() {
  const sid = getCurrentChatModeSessionId();
  if (!sid || !isCreativeModeLocked()) return;
  try {
    await persistCreativeMode(sid, null);
    applySessionCreativeMode(sid, null);
    addProcessEntry('info', 'Creative workspace closed for this chat.');
    showToast('Creative workspace closed');
  } catch (err) {
    showToast(`Could not close Creative workspace: ${err.message}`, 'error');
  }
}
window.isCreativeModeLocked = isCreativeModeLocked;
window.setCreativeModeFromUI = setCreativeModeFromUI;
window.exitCreativeModeFromUI = exitCreativeModeFromUI;
window.applySessionCreativeMode = applySessionCreativeMode;
