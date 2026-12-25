// Side panel widths, collapse, fullscreen and preview device frames.
import { animatePanelWidth } from '../../../features/shell/panel-motion.js';
import { syncRightPanelDockState } from '../../../features/shell/shell-state.js';
import { isStructuredCreativeMode } from '../creative/scene-state.js';
import { addProcessEntry } from '../runtime.js';
import { getCreativeModeMeta, isCreativeModeLocked, normalizeCreativeMode, updateCreativeModeControls } from '../creative/mode.js';
import { queueNativeBrowserSurfaceSync, syncBrowserCanvasStream } from '../browser/native-surface.js';
import { updateCanvasWorkspaceChrome } from './project.js';
import { normalizeBrowserInteractionMode } from '../browser/teach.js';
import {
  activeCanvasTabId, applyCanvasViewMode, canvasEditorInitialized, canvasRenderTabs, canvasTabs, getActiveCanvasTab,
  initCanvasEditor, isPreviewLikeCanvasTab, rightPanelTabs, syncCanvasFullscreenButton,
} from './editor.js';
import { getBrowserCanvasState, isBrowserCanvasInHouseProvider, isBrowserCanvasSurfaceActive } from '../browser/session.js';
import {
  chatResourcesState, ensureSourcePanelContext, hideSourcesMinimizedPanel, loadChatResources, refreshSourcePanel,
} from '../sources/source-panel.js';
import { creativeStageZoomMode, scheduleCreativeStageViewportSync } from '../creative/fabric-stage.js';
import { repositionDesignPopovers } from '../design/design-popovers.js';

export const CANVAS_PANEL_MIN_WIDTH = 980;
const IMMERSIVE_CANVAS_PANEL_WIDTH = 1180;
const BROWSER_MODE_PANEL_WIDTH = 1040;
const BROWSER_MODE_TEACH_PANEL_WIDTH = 1260;
const BROWSER_MODE_MIN_PANEL_WIDTH = 820;
const BROWSER_MODE_TEACH_MIN_PANEL_WIDTH = 940;
const IMMERSIVE_CENTER_COL_MIN_WIDTH = 480;
// Canvas modes may be large, but must never reduce the live chat column to a
// sliver. The workspace tree belongs inside Canvas and should consume Canvas
// room before it is allowed to displace the chat surface.
const CANVAS_CHAT_COLUMN_MIN_WIDTH = 400;
const CANVAS_CHAT_COLUMN_HARD_MIN_WIDTH = 380;
export const CREATIVE_MODE_PANEL_WIDTH = IMMERSIVE_CANVAS_PANEL_WIDTH;
let canvasPreviewSavedPanelWidth = null;
let browserCanvasPanelWidthMode = '';
let rightPanelCanvasSavedScrollTop = 0;

const CANVAS_PREVIEW_DEVICES = {
  responsive: { label: 'Responsive', width: 0, height: 0, icon: 'solar:monitor-bold-duotone' },
  iphone15: { label: 'iPhone', width: 393, height: 852, icon: 'solar:smartphone-bold-duotone' },
  iphoneSE: { label: 'SE', width: 375, height: 667, icon: 'solar:smartphone-bold-duotone' },
  pixel8: { label: 'Pixel', width: 412, height: 915, icon: 'solar:smartphone-bold-duotone' },
};

function getViewportBoundPanelWidth(desiredWidth, minimumWidth = 760, options = {}) {
  if (typeof window === 'undefined') return Math.max(minimumWidth, desiredWidth);
  const viewportWidth = Math.max(0, Number(window.innerWidth) || 0);
  const reservedWidth = Math.max(0, Number(options.reservedWidth || 0) || 0);
  const maxViewportRatio = Math.max(0.1, Math.min(1, Number(options.maxViewportRatio || 1) || 1));
  const viewportReserveCap = viewportWidth > 0 ? viewportWidth - reservedWidth : desiredWidth;
  const ratioCap = viewportWidth > 0 ? viewportWidth * maxViewportRatio : desiredWidth;
  const rawMaxWidth = Math.min(viewportReserveCap, ratioCap, viewportWidth > 0 ? viewportWidth - 40 : desiredWidth);
  const maxWidth = viewportWidth > 0 ? Math.max(minimumWidth, rawMaxWidth) : desiredWidth;
  return Math.max(minimumWidth, Math.min(desiredWidth, maxWidth));
}

function getCanvasPanelMaximumWidth() {
  const workspace = document.getElementById('workspace');
  const workspaceWidth = workspace?.getBoundingClientRect().width || workspace?.clientWidth || 0;
  if (!workspaceWidth) return Number.POSITIVE_INFINITY;
  // Keep a useful chat column on ordinary desktop sizes, while still allowing
  // Canvas to remain usable on narrower windows.
  const reservedChatWidth = Math.min(
    CANVAS_CHAT_COLUMN_MIN_WIDTH,
    Math.max(CANVAS_CHAT_COLUMN_HARD_MIN_WIDTH, Math.floor(workspaceWidth * 0.46)),
  );
  return Math.max(360, Math.floor(workspaceWidth - reservedChatWidth));
}

function clampCanvasPanelToWorkspace() {
  const rightPanel = document.getElementById('right-panel');
  if (!rightPanel || !rightPanel.classList.contains('canvas-open')) return false;
  // A hidden chat column means the panel intentionally fills the workspace.
  if (document.body?.classList.contains('immersive-center-hidden')) return false;
  const maximumWidth = getCanvasPanelMaximumWidth();
  const currentWidth = rightPanel.getBoundingClientRect().width || rightPanel.offsetWidth || 0;
  if (!Number.isFinite(maximumWidth) || !currentWidth || currentWidth <= maximumWidth) return false;
  setRightPanelWidth(maximumWidth, { minimumWidth: 1, preserveChatColumn: true });
  return true;
}

export function setRightPanelWidth(width, options = {}) {
  const rightPanel = document.getElementById('right-panel');
  if (!rightPanel) return;
  let boundedWidth = getViewportBoundPanelWidth(width, options.minimumWidth || 760, options);
  const canvasLikeSurface = rightPanel.classList.contains('canvas-open')
    || !!normalizeCreativeMode(window.currentCreativeMode);
  if (options.preserveChatColumn !== false && canvasLikeSurface) {
    boundedWidth = Math.min(boundedWidth, getCanvasPanelMaximumWidth());
  }
  rightPanel.style.width = `${boundedWidth}px`;
  // Do not pin an inline min-width: it overrides the CSS min that keeps the chat column usable.
  rightPanel.style.removeProperty('min-width');
  if (options.lockMax) rightPanel.style.maxWidth = `${boundedWidth}px`;
  else rightPanel.style.removeProperty('max-width');
}

function resetRightPanelWidth() {
  const rightPanel = document.getElementById('right-panel');
  if (!rightPanel) return;
  rightPanel.style.removeProperty('width');
  rightPanel.style.removeProperty('min-width');
  rightPanel.style.removeProperty('max-width');
}

function getBrowserCanvasPanelWidthTarget(mode = getBrowserCanvasState().interactionMode) {
  const normalizedMode = normalizeBrowserInteractionMode(mode);
  const isTeachMode = normalizedMode === 'teach';
  // Browser is a Canvas surface, so it should open at the same useful default
  // width and use the same workspace maximum instead of the old half-window cap.
  // Teach may still grow further by drag when its workflow rail is visible.
  return Math.max(
    CANVAS_PANEL_MIN_WIDTH,
    isTeachMode ? BROWSER_MODE_TEACH_MIN_PANEL_WIDTH : BROWSER_MODE_MIN_PANEL_WIDTH,
  );
}

function applyBrowserCanvasPanelDefault(options = {}) {
  const rightPanel = document.getElementById('right-panel');
  if (!rightPanel || !canvasOpen || !isBrowserCanvasSurfaceActive() || isCreativeModeLocked()) return false;
  const mode = normalizeBrowserInteractionMode(getBrowserCanvasState().interactionMode);
  if (options.force !== true && browserCanvasPanelWidthMode === mode) return false;
  browserCanvasPanelWidthMode = mode;
  setRightPanelWidth(getBrowserCanvasPanelWidthTarget(mode), {
    minimumWidth: CANVAS_PANEL_MIN_WIDTH,
    maxViewportRatio: 1,
    preserveChatColumn: true,
  });
  return true;
}

function restoreCanvasPreviewSavedPanelWidth(rightPanel = document.getElementById('right-panel')) {
  if (!rightPanel || canvasPreviewSavedPanelWidth === null) return false;
  if (canvasPreviewSavedPanelWidth && !/^0px$/i.test(canvasPreviewSavedPanelWidth)) {
    rightPanel.style.width = canvasPreviewSavedPanelWidth;
  } else {
    rightPanel.style.removeProperty('width');
    rightPanel.style.removeProperty('min-width');
  }
  rightPanel.style.removeProperty('max-width');
  canvasPreviewSavedPanelWidth = null;
  return true;
}

export function getCanvasWidthLockMessage(tab = getActiveCanvasTab()) {
  const creativeMeta = getCreativeModeMeta(window.currentCreativeMode);
  if (creativeMeta) return `Exit ${creativeMeta.title} to resize the canvas.`;
  if (canvasOpen && isPreviewLikeCanvasTab(tab)) {
    return 'Switch the canvas back to code to resize the panel.';
  }
  return '';
}

function isCanvasWidthLocked(tab = getActiveCanvasTab()) {
  return !!getCanvasWidthLockMessage(tab);
}

export function syncCanvasSurfaceWidthLock(tab = getActiveCanvasTab()) {
  const rightPanel = document.getElementById('right-panel');
  if (!rightPanel) return;
  clampCanvasPanelToWorkspace();
  if (isCreativeModeLocked()) {
    updateCreativeModeControls();
    if (typeof window._syncPageViewPositions === 'function') window._syncPageViewPositions();
    return;
  }
  if (canvasOpen && isBrowserCanvasSurfaceActive()) {
    restoreCanvasPreviewSavedPanelWidth(rightPanel);
    applyBrowserCanvasPanelDefault();
    updateCreativeModeControls();
    if (typeof window._syncPageViewPositions === 'function') window._syncPageViewPositions();
    return;
  }
  const shouldLock = !!(canvasOpen && isPreviewLikeCanvasTab(tab));
  if (shouldLock) {
    if (canvasPreviewSavedPanelWidth === null) {
      const measuredWidth = rightPanel.offsetWidth || 0;
      canvasPreviewSavedPanelWidth =
        rightPanel.style.width
        || rightPanel.style.minWidth
        || (measuredWidth ? `${measuredWidth}px` : '');
    }
    setRightPanelWidth(IMMERSIVE_CANVAS_PANEL_WIDTH, { minimumWidth: 960, lockMax: true });
  } else if (canvasPreviewSavedPanelWidth !== null) {
    restoreCanvasPreviewSavedPanelWidth(rightPanel);
  }
  updateCreativeModeControls();
  if (typeof window._syncPageViewPositions === 'function') window._syncPageViewPositions();
}

function getCanvasPreviewDevice() {
  return CANVAS_PREVIEW_DEVICES[canvasPreviewDevice] ? canvasPreviewDevice : 'responsive';
}

function setCanvasPreviewDevice(deviceKey) {
  canvasPreviewDevice = CANVAS_PREVIEW_DEVICES[deviceKey] ? deviceKey : 'responsive';
  syncCanvasPreviewDeviceFrame();
  const tab = getActiveCanvasTab();
  if (tab?.mode === 'preview' || tab?.isImage || tab?.isBinary) {
    addProcessEntry('info', `Preview device: ${CANVAS_PREVIEW_DEVICES[canvasPreviewDevice].label}.`);
  }
}

export function syncCanvasPreviewDeviceFrame() {
  const shell = document.getElementById('canvas-preview-shell');
  const stage = document.getElementById('canvas-preview-stage');
  const deviceFrame = document.getElementById('canvas-preview-device-frame');
  const iframe = document.getElementById('canvas-preview-frame');
  const sizeLabel = document.getElementById('canvas-preview-size-label');
  if (!shell || !stage || !deviceFrame || !iframe) return;

  const key = getCanvasPreviewDevice();
  const device = CANVAS_PREVIEW_DEVICES[key];
  shell.dataset.device = key;
  document.querySelectorAll('[data-canvas-preview-device]').forEach((button) => {
    button.classList.toggle('active', button.getAttribute('data-canvas-preview-device') === key);
  });

  if (key === 'responsive') {
    stage.style.overflow = 'hidden';
    deviceFrame.style.width = '100%';
    deviceFrame.style.height = '100%';
    deviceFrame.style.padding = '0';
    iframe.style.width = '100%';
    iframe.style.height = '100%';
    iframe.style.transform = '';
    iframe.style.borderRadius = '0';
    iframe.style.boxShadow = '';
    if (sizeLabel) sizeLabel.textContent = 'Fluid viewport';
    return;
  }

  const stageRect = stage.getBoundingClientRect();
  const availableWidth = Math.max(240, stageRect.width - 48);
  const availableHeight = Math.max(320, stageRect.height - 48);
  const scale = Math.min(1, availableWidth / device.width, availableHeight / device.height);
  const scaledWidth = Math.round(device.width * scale);
  const scaledHeight = Math.round(device.height * scale);
  stage.style.overflow = 'auto';
  deviceFrame.style.width = `${scaledWidth}px`;
  deviceFrame.style.height = `${scaledHeight}px`;
  deviceFrame.style.padding = '0';
  iframe.style.width = `${device.width}px`;
  iframe.style.height = `${device.height}px`;
  iframe.style.transform = `scale(${scale})`;
  iframe.style.borderRadius = '28px';
  iframe.style.boxShadow = '0 24px 70px rgba(0,0,0,0.45)';
  if (sizeLabel) sizeLabel.textContent = `${device.width} x ${device.height}`;
}

function shouldHideCenterColumnForImmersivePanels() {
  if (String(window.currentMode || 'chat') !== 'chat') return false;
  const sidebar = document.getElementById('sidebar');
  const rightPanel = document.getElementById('right-panel');
  const workspace = document.getElementById('workspace');
  if (!sidebar || !rightPanel || !workspace) return false;
  if (sidebar.classList.contains('collapsed')) return false;
  if (!rightPanel.classList.contains('open')) return false;
  // With the primary sidebar open, a Design workspace should be genuinely
  // immersive. Keeping a narrow live-chat strip beside it only produces a
  // clipped, unusable column.
  if (isCreativeModeLocked() && rightPanel.classList.contains('canvas-open')) return true;
  const immersiveRightPanelActive = isCreativeModeLocked() || (canvasOpen && isBrowserCanvasSurfaceActive());
  if (!immersiveRightPanelActive) return false;
  const workspaceWidth = workspace.getBoundingClientRect().width || workspace.clientWidth || 0;
  const rightPanelWidth =
    rightPanel.getBoundingClientRect().width
    || rightPanel.offsetWidth
    || Number.parseFloat(rightPanel.style.width)
    || Number.parseFloat(rightPanel.style.minWidth)
    || 0;
  // Same reserve getCanvasPanelMaximumWidth() keeps, so a panel dragged to its
  // maximum still leaves the chat column visible instead of hiding it.
  const minimumCenterWidth = isCreativeModeLocked()
    ? CANVAS_CHAT_COLUMN_HARD_MIN_WIDTH
    : Math.min(
      CANVAS_CHAT_COLUMN_MIN_WIDTH,
      Math.max(CANVAS_CHAT_COLUMN_HARD_MIN_WIDTH, Math.floor(workspaceWidth * 0.46)),
    );
  return (workspaceWidth - rightPanelWidth) < minimumCenterWidth;
}

function syncCenterColumnVisibility() {
  const body = document.body;
  const centerCol = document.getElementById('centerCol');
  const shouldHide = shouldHideCenterColumnForImmersivePanels();
  const wasHidden = body?.classList.contains('immersive-center-hidden') === true;
  if (body) body.classList.toggle('immersive-center-hidden', shouldHide);
  if (centerCol) {
    if (shouldHide) centerCol.setAttribute('aria-hidden', 'true');
    else centerCol.removeAttribute('aria-hidden');
  }
  const rightPanel = document.getElementById('right-panel');
  const workspace = document.getElementById('workspace');
  const browserImmersive = canvasOpen && isBrowserCanvasSurfaceActive() && !isCreativeModeLocked();
  // While the user drags the panel edge, the drag owns the width; the fill or
  // restore below runs once on release.
  const dragging = document.getElementById('rp-resize')?.classList.contains('dragging') === true;
  if (shouldHide && rightPanel && workspace && (isCreativeModeLocked() || (browserImmersive && !dragging))) {
    // With the chat column hidden, the panel takes the whole workspace. Leaving
    // it at its old width left a dead gap on the right (browser + open sidebar).
    const workspaceWidth = workspace.getBoundingClientRect().width || workspace.clientWidth || 0;
    if (workspaceWidth) {
      setRightPanelWidth(workspaceWidth, { minimumWidth: 1, preserveChatColumn: false });
    }
  } else if (!shouldHide && wasHidden && rightPanel && browserImmersive && !dragging) {
    // The chat column is back (for example the sidebar collapsed): cap the
    // browser panel to the normal maximum again.
    clampCanvasPanelToWorkspace();
  } else if (wasHidden && rightPanel && canvasOpen && isCreativeModeLocked()) {
    // Returning the Chat column (for example when the sidebar is collapsed)
    // also restores the normal capped creative width.
    setRightPanelWidth(CREATIVE_MODE_PANEL_WIDTH, {
      minimumWidth: 960,
      lockMax: true,
      preserveChatColumn: true,
    });
  }
}

// ---- WebSocket ----

// ─── Canvas Panel + File Upload + Context Pinning ──────────────

// ---- Canvas Panel ----
export let canvasOpen = false;
export let canvasFullscreenMode = false;
let leftPanelCollapsed = false;
export let rightPanelCollapsed = false;
let canvasPreviewDevice = 'responsive';

function toggleLeftPanel() {
  leftPanelCollapsed = !leftPanelCollapsed;
  document.body.classList.toggle('left-collapsed', leftPanelCollapsed);
  const btn = document.getElementById('sidebar-collapse-btn');
  if (btn) btn.title = leftPanelCollapsed ? 'Expand sidebar' : 'Collapse sidebar';
}

export function syncHeaderCanvasChrome() {
  syncRightPanelDockState();
  const rightPanel = document.getElementById('right-panel');
  const browserState = getBrowserCanvasState();
  const canvasButton = document.getElementById('canvas-toggle-btn');
  const isRightCanvasOpen = Boolean(
    canvasOpen &&
    rightPanel &&
    rightPanel.classList.contains('open') &&
    rightPanel.classList.contains('canvas-open')
  );
  document.body.classList.toggle('right-canvas-open', isRightCanvasOpen);
  document.body.classList.toggle('right-creative-canvas-open', isRightCanvasOpen && isStructuredCreativeMode(window.currentCreativeMode));
  const browserInHouseActive = browserState.active === true && isBrowserCanvasInHouseProvider(browserState);
  if (canvasButton) {
    canvasButton.classList.toggle('browser-live', browserInHouseActive);
    if (browserInHouseActive) {
      canvasButton.title = 'Open Canvas — in-app browser active';
      canvasButton.setAttribute('aria-label', 'Open Canvas — in-app browser active');
    }
  }
}

// Idempotent: during a collapse slide the sidebar does not carry `.collapsed` yet,
// so a plain toggle here would re-expand it.
function collapseSidebarForWidePanel() {
  if (typeof window.setSidebarCollapsed === 'function') {
    window.setSidebarCollapsed(true);
    return;
  }
  const sidebar = document.getElementById('sidebar');
  if (sidebar && !sidebar.classList.contains('collapsed') && typeof window.toggleSidebar === 'function') window.toggleSidebar();
}

export function toggleRightPanel() {
  const panel = document.getElementById('right-panel');
  const toggleBtn = document.getElementById('drawerToggle');
  if (!panel) return;
  const isOpen = !panel.classList.contains('open');
  if (toggleBtn) toggleBtn.classList.toggle('active', isOpen);
  // A closed panel is just its left border; read it while styles are clean.
  const closedWidth = isOpen ? null : (Number.parseFloat(getComputedStyle(panel).borderLeftWidth) || 0);
  // The state change runs inside the shared slide motion: it animates to the end
  // width and hands sizing back to CSS when it settles.
  const panelContent = () => [...panel.children].filter((child) => child.id !== 'canvas-panel'
    && !child.classList.contains('rp-resize-handle') && !child.classList.contains('panel-collapse-btn'));
  animatePanelWidth(panel, {
    measureTo: isOpen ? null : () => closedWidth,
    content: panelContent,
    // Opening used to snap content opacity 0 -> 1 (the CSS fade only exists on close).
    fade: isOpen ? panelContent : null,
    apply: () => {
      panel.classList.toggle('open', isOpen);
      syncRightPanelDockState();
      document.body.classList.toggle('right-collapsed', !isOpen);
      if (!isOpen) {
        // When closing: clear inline resize styles so CSS width:0 takes effect
        if (canvasOpen) toggleCanvas(false, { force: true });
        panel.style.removeProperty('width');
        panel.style.removeProperty('min-width');
        panel.style.removeProperty('max-width');
      }
    },
    onSettle: () => {
      if (typeof window._syncPageViewPositions === 'function') window._syncPageViewPositions();
      queueNativeBrowserSurfaceSync({ force: true });
    },
  });
  if (isOpen) {
    collapseSidebarForWidePanel();
    hideSourcesMinimizedPanel({ resetFilter: false });
    ensureSourcePanelContext(window.activeChatSessionId || window.agentSessionId);
    if (chatResourcesState.sessionId) loadChatResources({ sessionId: chatResourcesState.sessionId, background: true }).catch(() => {});
    refreshSourcePanel();
  }
  if (typeof window._syncPageViewPositions === 'function') window._syncPageViewPositions();
  syncHeaderCanvasChrome();
  queueNativeBrowserSurfaceSync({ force: true });
}

export function toggleCanvas(nextOpen = null, options = {}) {
  const targetOpen = typeof nextOpen === 'boolean' ? nextOpen : !canvasOpen;
  canvasOpen = targetOpen;
  const panel = document.getElementById('canvas-panel');
  const btn = document.getElementById('canvas-toggle-btn');
  const topbar = document.getElementById('right-panel-topbar');
  const dot = document.getElementById('canvas-notify-dot');
  if (!panel) return;
  if (canvasOpen) {
    // Ensure right panel is open
    const rightPanel = document.getElementById('right-panel');
    if (rightPanel && !rightPanel.classList.contains('open')) {
      if (typeof window.toggleRightPanel === 'function') window.toggleRightPanel();
    }
    if (rightPanel) {
      rightPanelCanvasSavedScrollTop = rightPanel.scrollTop || 0;
      rightPanel.classList.add('canvas-open');
      syncRightPanelDockState();
      rightPanel.scrollTop = 0;
    }
    document.body.classList.remove('right-collapsed');
    // Auto-collapse sidebar for more canvas space
    collapseSidebarForWidePanel();
    panel.style.display = 'flex';
    if (isCreativeModeLocked()) {
      // Closing the right drawer clears its inline width. Reopening Canvas
      // must restore the creative workspace width instead of inheriting the
      // ordinary narrow context-drawer width.
      setRightPanelWidth(CREATIVE_MODE_PANEL_WIDTH, {
        minimumWidth: 960,
        lockMax: true,
        preserveChatColumn: true,
      });
    } else {
      const rightPanel = document.getElementById('right-panel');
      const currentWidth = rightPanel?.offsetWidth || 0;
      if (currentWidth < CANVAS_PANEL_MIN_WIDTH) {
        setRightPanelWidth(CANVAS_PANEL_MIN_WIDTH, { minimumWidth: 860 });
      }
    }
    if (topbar) topbar.style.display = 'none';
    if (btn) { btn.style.background='rgba(214,183,94,0.15)'; btn.style.borderColor='rgba(214,183,94,0.45)'; btn.style.color='#d6b75e'; }
    if (dot) dot.style.display = 'none';
    try {
      if (!canvasEditorInitialized) initCanvasEditor();
    } catch (err) {
      addProcessEntry('error', `Canvas editor init failed: ${String(err?.message || err)}`);
    }
    rightPanelTabs().onPanelOpened();
    const activeTab = canvasTabs.find((tab) => tab.id === activeCanvasTabId) || null;
    try {
      applyCanvasViewMode(activeTab?.mode || 'code', activeTab);
      canvasRenderTabs();
    } catch (err) {
      addProcessEntry('error', `Canvas view restore failed: ${String(err?.message || err)}`);
      const creativeShell = document.getElementById('canvas-creative-shell');
      const editorWrap = document.getElementById('canvas-editor-wrap');
      const previewShell = document.getElementById('canvas-preview-shell');
      const previewFrame = document.getElementById('canvas-preview-frame');
      const emptyState = document.getElementById('canvas-empty-state');
      if (creativeShell) creativeShell.style.display = 'none';
      if (editorWrap) editorWrap.style.display = 'none';
      if (previewShell) previewShell.style.display = 'none';
      if (previewFrame) previewFrame.style.display = 'none';
      if (emptyState) emptyState.style.display = 'flex';
    }
	    updateCanvasWorkspaceChrome();
	  } else {
    const rightPanel = document.getElementById('right-panel');
    if (rightPanel) {
      rightPanel.classList.remove('canvas-open');
      syncRightPanelDockState();
      rightPanel.scrollTop = rightPanelCanvasSavedScrollTop || 0;
      resetRightPanelWidth();
    }
    browserCanvasPanelWidthMode = '';
    panel.getAnimations().find(a => a.id === 'canvas-fullscreen')?.cancel();
	    // Reset fullscreen if active
	    if (canvasFullscreenMode) {
	      canvasFullscreenMode = false;
      panel.style.position = 'absolute';
      panel.style.inset = '0';
      panel.style.zIndex = '20';
      panel.style.background = '';
      syncCanvasFullscreenButton();
    }
	    panel.style.display = 'none';
	    if (topbar) topbar.style.display = 'flex';
	    if (btn) { btn.style.background=''; btn.style.borderColor=''; btn.style.color=''; }
	  }
    syncHeaderCanvasChrome();
    if (typeof window._syncPageViewPositions === 'function') window._syncPageViewPositions();
     syncCanvasSurfaceWidthLock();
    syncBrowserCanvasStream({ force: true });
    queueNativeBrowserSurfaceSync({ force: true });
	}

function toggleCanvasFullscreen() {
  const panel = document.getElementById('canvas-panel');
  if (!panel || !canvasOpen) return;
  const from = panel.getBoundingClientRect();
  panel.getAnimations().find(a => a.id === 'canvas-fullscreen')?.cancel();
  canvasFullscreenMode = !canvasFullscreenMode;
  if (canvasFullscreenMode) {
    // Electron's titlebar is a 30px native overlay. A fixed panel does not
    // inherit the app's `.app { padding-top: ... }` inset, so keep the
    // fullscreen Canvas below that overlay instead of putting its controls
    // underneath the Windows caption buttons. Browser/PWA Canvas retains the
    // original edge-to-edge fullscreen behavior.
    const electronTitlebarInset = document.body.classList.contains('electron-shell')
      && !document.body.classList.contains('pm-mobile-active')
      ? 'var(--window-chrome-height) 0 0'
      : '0';
    panel.style.position = 'fixed';
    panel.style.inset = electronTitlebarInset;
    panel.style.zIndex = '1000';
    panel.style.background = '#2a2a2a';
  } else {
    panel.style.position = 'absolute';
    panel.style.inset = '0';
    panel.style.zIndex = '20';
    panel.style.background = '';
  }
  // Stay in viewport coordinates through restore so the dock doesn't clip the moving edge.
  if (!window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    const to = panel.getBoundingClientRect();
    const frame = rect => ({ position: 'fixed', left: `${rect.left}px`, top: `${rect.top}px`, zIndex: 1000 });
    panel.animate([frame(from), frame(to)], { id: 'canvas-fullscreen', duration: 220, easing: 'cubic-bezier(.2,.8,.2,1)' });
  }
  syncCanvasFullscreenButton();
  if (isStructuredCreativeMode(normalizeCreativeMode(window.currentCreativeMode))) {
    scheduleCreativeStageViewportSync({ force: true, center: creativeStageZoomMode !== 'manual' });
  }
}
window.isCanvasWidthLocked = isCanvasWidthLocked;
window.getCanvasWidthLockMessage = getCanvasWidthLockMessage;
window.getCanvasPanelMaximumWidth = getCanvasPanelMaximumWidth;
window.setCanvasPreviewDevice = setCanvasPreviewDevice;
window.toggleCanvas = toggleCanvas;
window.toggleCanvasFullscreen = toggleCanvasFullscreen;
window.toggleLeftPanel = toggleLeftPanel;
window.toggleRightPanel = toggleRightPanel;
window.syncCenterColumnVisibility = syncCenterColumnVisibility;

window.addEventListener('resize', () => {
  if (canvasOpen) clampCanvasPanelToWorkspace();
  if (canvasOpen && getActiveCanvasTab()?.mode === 'preview') {
    syncCanvasPreviewDeviceFrame();
    repositionDesignPopovers();
  }
});

// Imports are read-only bindings, so other modules change this state through its owner.
export function setBrowserCanvasPanelWidthMode(value) { return (browserCanvasPanelWidthMode = value); }
