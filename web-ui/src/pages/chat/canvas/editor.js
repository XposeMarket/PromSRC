// Canvas tabs, editor, preview, diff and save.
import { api } from '../../../api.js';
import { escHtml, renderMd } from '../../../utils.js';
import { loadCodingDiffRenderer } from '../../../features/chat/optional/chat-detail-runtime.js';
import { createRightPanelTabs } from '../../../features/right-panel/right-panel-tabs.js';
import { isStructuredCreativeMode } from '../creative/scene-state.js';
import { addProcessEntry } from '../runtime.js';
import { normalizeCreativeMode } from '../creative/mode.js';
import { persistActiveChat } from '../session/session-switch.js';
import { renderBrowserCanvasSurface } from '../browser/surface.js';
import { getNativeBrowserSurfaceApi, normalizeNativeBrowserTabs } from '../browser/native-surface.js';
import { canvasProjectRoot, updateCanvasWorkspaceChrome } from './project.js';
import { canvasFullscreenMode, canvasOpen, syncCanvasPreviewDeviceFrame, syncCanvasSurfaceWidthLock, toggleCanvas } from './panel-layout.js';
import { getBrowserCanvasState, isBrowserCanvasInHouseProvider, isBrowserCanvasSurfaceActive } from '../browser/session.js';
import {
  canvasLoadWorkspaceFiles, canvasNotifyClose, canvasNotifyOpen, canvasRenderWorkspaceTree, canvasWorkspaceTree,
  setCanvasBrowserCollapsed,
} from './workspace-files.js';
import { sendChat } from '../composer/send.js';
import { sourceDockReturn, sourcePanelActiveSessionId, sourcePanelData, sourcePanelRemoteRoot, sourcePanelState } from '../sources/source-panel.js';
import { clearDesignSelectionContext, setupDesignPreviewSelection } from '../design/design-popovers.js';
import { getCanvasLang, isHtmlFile } from './paths.js';
import { renderCreativeWorkspace } from '../creative/workspace-legacy.js';
import {
  buildDesignPreviewDocument, getDesignPreviewEntryPath, protectCanvasPreviewDocument, syncDirtyDesignTabsToDisk,
} from '../design/design-sources.js';

export function getActiveCanvasTab() {
  return canvasTabs.find((tab) => tab.id === activeCanvasTabId) || null;
}

export function isPreviewLikeCanvasTab(tab) {
  if (!tab) return false;
  if (tab.isImage || tab.isBinary) return true;
  return String(tab.mode || '').toLowerCase() === 'preview';
}
export let canvasTabs = [];
export let activeCanvasTabId = null;
export let canvasEditor = null;
export let canvasEditorInitialized = false;
let canvasEditorProgrammaticUpdate = false;
let canvasPreviewUpdateVersion = 0;
let canvasDiffRequestVersion = 0;

export function setCanvasEditorValue(value) {
  if (!canvasEditor) return;
  canvasEditorProgrammaticUpdate = true;
  try {
    canvasEditor.setValue(String(value ?? ''));
  } finally {
    canvasEditorProgrammaticUpdate = false;
  }
}

export function syncCanvasFullscreenButton() {
  const btn = document.getElementById('canvas-fullscreen-btn');
  if (!btn) return;
  const active = !!canvasFullscreenMode;
  const expandIcon = btn.querySelector('[data-canvas-fullscreen-icon="expand"]');
  const exitIcon = btn.querySelector('[data-canvas-fullscreen-icon="exit"]');
  if (expandIcon) expandIcon.style.display = active ? 'none' : 'block';
  if (exitIcon) exitIcon.style.display = active ? 'block' : 'none';
  btn.title = active ? 'Exit fullscreen' : 'Fullscreen';
  btn.setAttribute('aria-label', active ? 'Exit fullscreen' : 'Fullscreen');
  btn.setAttribute('aria-pressed', active ? 'true' : 'false');
}

export function initCanvasEditor() {
  canvasEditorInitialized = true;
  const wrap = document.getElementById('canvas-editor-wrap');
  if (!wrap) return;
  if (typeof window.__PROM_LOAD_CODEMIRROR === 'function' && typeof CodeMirror === 'undefined') {
    window.__PROM_LOAD_CODEMIRROR()
      .then(() => {
        if (typeof CodeMirror === 'undefined') {
          console.warn('[chat] CodeMirror load returned without defining CodeMirror');
          return;
        }
        initCanvasEditor();
      })
      .catch((err) => {
        console.warn('[chat] CodeMirror load failed:', err);
      });
    return;
  }
  if (typeof CodeMirror === 'undefined') return;
  canvasEditor = CodeMirror(wrap, {
    value: '',
    mode: 'htmlmixed',
    lineNumbers: true,
    lineWrapping: true,
    tabSize: 2,
    indentWithTabs: false,
    theme: 'material-darker',
    extraKeys: { 'Ctrl-S': () => canvasSave(), 'Cmd-S': () => canvasSave() },
  });
  canvasEditor.on('change', () => {
    const tab = canvasTabs.find(t => t.id === activeCanvasTabId);
    if (!tab) return;
    const newVal = canvasEditor.getValue();
    if (canvasEditorProgrammaticUpdate) {
      tab.content = newVal;
      return;
    }
    if (tab.diskPath && newVal !== tab.savedContent) {
      tab.dirty = true;
    } else if (tab.diskPath) {
      tab.dirty = false;
    }
    tab.content = newVal;
    if (tab.mode === 'preview') canvasUpdatePreview();
    canvasRenderTabs();
  });
  // CodeMirror loads lazily: a file opened while it was still loading (the first file
  // opened into a closed Canvas) found no editor and showed an empty page. Load it now.
  const pendingTab = canvasTabs.find((t) => t.id === activeCanvasTabId);
  if (pendingTab) {
    setCanvasEditorValue(pendingTab.content || '');
    canvasEditor.setOption('mode', pendingTab.language || 'null');
    setTimeout(() => canvasEditor?.refresh(), 10);
  }
}

function canvasNewFile() {
  const name = prompt('File name:', 'untitled.html');
  if (!name || !name.trim()) return;
  const id = 'ctab_' + Math.random().toString(36).slice(2);
  canvasTabs.push({ id, name: name.trim(), content: '', mode: 'code', language: getCanvasLang(name) });
  canvasOpenTab(id);
}

// Open generated or API-provided text in the existing code canvas without
// pretending it is a writable workspace file. Project CONTEXT.md uses this
// bridge so the sidebar can show the full living document safely.
function canvasOpenContent(content, name = 'untitled.txt') {
  const tabName = String(name || 'untitled.txt');
  const tabContent = String(content || '');
  let tab = canvasTabs.find((candidate) => candidate.virtualKey === `content:${tabName}`);
  if (!tab) {
    tab = {
      id: 'ctab_' + Math.random().toString(36).slice(2),
      virtualKey: `content:${tabName}`,
      name: tabName,
      content: tabContent,
      savedContent: tabContent,
      dirty: false,
      mode: 'code',
      language: getCanvasLang(tabName),
    };
    canvasTabs.push(tab);
  } else {
    tab.content = tabContent;
    tab.savedContent = tabContent;
    tab.dirty = false;
    tab.mode = 'code';
    tab.language = getCanvasLang(tabName);
  }
  if (!canvasOpen) toggleCanvas(true);
  canvasOpenTab(tab.id);
}

export function canvasOpenTab(id) {
  activeCanvasTabId = id;
  const tab = canvasTabs.find(t => t.id === id);
  if (!tab) return;
  rightPanelTabs().onFileActivated();
  // Apply view mode FIRST so the change event fires with the correct mode already set
  applyCanvasViewMode(tab.mode || 'code', tab);
  if (canvasEditor) {
    // Temporarily disconnect change handler to avoid double-render during setValue
    const silentSet = () => {
      setCanvasEditorValue(tab.content || '');
      canvasEditor.setOption('mode', tab.language || 'null');
      setTimeout(() => canvasEditor.refresh(), 10);
    };
    silentSet();
  }
  canvasRenderTabs();
}

function canvasCloseTab(id, ev) {
  if (ev) ev.stopPropagation();
  const idx = canvasTabs.findIndex(t => t.id === id);
  if (idx === -1) return;
  // Tell server this file is no longer on the canvas
  const closingTab = canvasTabs[idx];
  if (closingTab && closingTab.diskPath) canvasNotifyClose(closingTab.diskPath);
  canvasTabs.splice(idx, 1);
  if (activeCanvasTabId === id) {
    if (canvasTabs.length > 0) {
      canvasOpenTab(canvasTabs[Math.min(idx, canvasTabs.length - 1)].id);
    } else {
      activeCanvasTabId = null;
      if (canvasEditor) setCanvasEditorValue('');
      applyCanvasViewMode('code', null);
      canvasRenderTabs();
    }
  } else {
    canvasRenderTabs();
  }
  const tree = document.getElementById('canvas-project-tree');
  if (tree && canvasWorkspaceTree.length) tree.innerHTML = canvasRenderWorkspaceTree(canvasWorkspaceTree, 0);
}

export function setCanvasMode(mode) {
  const tab = canvasTabs.find(t => t.id === activeCanvasTabId);
  if (!tab) return;
  if (tab.diffOnly && mode !== 'diff') return;
  if (mode === 'diff') {
    tab.openMode = 'diff';
    tab.diffAvailable = true;
    tab.diffView = tab.diffView || 'turn';
    tab.mode = 'code';
    applyCanvasViewMode('code', tab);
    canvasRenderTabs();
    return;
  }
  // Code and Preview are the normal editable/preview views. Leaving the diff
  // view should return to the same Canvas tab rather than creating another
  // surface or losing the file that was just reviewed.
  if (tab.openMode === 'diff') delete tab.openMode;
  // sync editor -> tab before switching
  if (canvasEditor && tab.mode !== 'preview') tab.content = canvasEditor.getValue();
  tab.mode = mode;
  applyCanvasViewMode(mode, tab);
  canvasRenderTabs();
}

function canvasDiffRoot(tab) {
  return String(
    tab?.diffRoot
    || sourcePanelState?.codingContext?.root
    || sourcePanelState?.gitRoot
    || '',
  ).trim();
}

function canvasDiffFilePath(tab) {
  // Keep the workspace-relative/native workspace path in the request when it
  // is available. This matches the mobile Canvas contract and lets the
  // gateway associate the file with the turn's workspace baseline before
  // falling back to an external/original disk path.
  return String(tab?.workspacePath || tab?.diskPath || tab?.originalPath || '').trim();
}

export async function renderCanvasDiffInto(host, tab) {
  if (!host || !tab) return;
  const filePath = canvasDiffFilePath(tab);
  if (!filePath) {
    host.innerHTML = '<div class="canvas-diff-loading">This file has no workspace path to compare.</div>';
    return;
  }
  const requestVersion = ++canvasDiffRequestVersion;
  host.innerHTML = '<div class="canvas-diff-loading">Loading diff…</div>';
  try {
    const params = new URLSearchParams({
      file: filePath,
      view: String(tab.diffView || 'turn'),
      sessionId: String(tab.diffSessionId || window.activeChatSessionId || window.agentSessionId || ''),
    });
    const root = canvasDiffRoot(tab);
    if (root) params.set('root', root);
    const data = await api(`/api/coding/diff?${params.toString()}`, { timeoutMs: 12000, dedupe: false });
    if (requestVersion !== canvasDiffRequestVersion || activeCanvasTabId !== tab.id || tab.openMode !== 'diff') return;
    const { renderUnifiedDiffMarkup, mountDiffControls } = await loadCodingDiffRenderer();
    if (requestVersion !== canvasDiffRequestVersion || activeCanvasTabId !== tab.id || tab.openMode !== 'diff') return;
    const baseline = data?.baselineKind === 'none' ? 'No baseline' : tab.diffView === 'turn' ? 'Session change record' : /snapshot/.test(data?.baselineKind || '') ? 'Snapshot → working copy' : data?.baselineKind === 'git-index' ? 'HEAD → index' : 'Working tree changes';
    const additions = Number(data?.insertions) || 0;
    const deletions = Number(data?.deletions) || 0;
    host.innerHTML = `
      <div class="canvas-diff-toolbar">
        <span class="canvas-diff-title">Changes</span>
        <span class="canvas-diff-meta">${escHtml(baseline)} · +${additions} · -${deletions}</span>
      </div>
      ${renderUnifiedDiffMarkup(data?.diff, { emptyText: data?.baselineKind === 'none' ? 'No comparison baseline is available for this file.' : undefined })}`;
    const selector = document.createElement('select');
    selector.setAttribute('aria-label','Comparison baseline');
    for (const [value,label] of [['working','Working copy'],['staged','Staged'],['turn','Session record']]) selector.add(new Option(label,value));
    selector.value = tab.diffView || 'turn';
    selector.onchange = () => { tab.diffView = selector.value; renderCanvasDiffInto(host,tab); };
    host.querySelector('.canvas-diff-title').replaceWith(selector);
    mountDiffControls(host, tab);
  } catch (error) {
    if (requestVersion !== canvasDiffRequestVersion) return;
    host.innerHTML = `<div class="canvas-diff-loading">${escHtml(error?.message || 'Unable to load diff.')}</div>`;
  }
}

export function applyCanvasViewMode(mode, tab) {
  const back = document.getElementById('sources-return');
  if (back) back.hidden = !sourceDockReturn || sourceDockReturn.sid !== sourcePanelActiveSessionId();
  const creativeShell = document.getElementById('canvas-creative-shell');
  const browserShell = document.getElementById('canvas-browser-shell');
  const editorWrap = document.getElementById('canvas-editor-wrap');
  const diffWrap = document.getElementById('canvas-diff-wrap');
  const previewShell = document.getElementById('canvas-preview-shell');
  const previewFrame = document.getElementById('canvas-preview-frame');
  const emptyState = document.getElementById('canvas-empty-state');
  const noFilesHint = document.getElementById('canvas-no-files-hint');
  const fileBrowser = document.getElementById('canvas-file-browser');
  const codeModeBtn = document.getElementById('canvas-code-btn');
  const diffModeBtn = document.getElementById('canvas-diff-btn');
  const previewModeBtn = document.getElementById('canvas-preview-btn');
  updateCanvasWorkspaceChrome();
  if (isStructuredCreativeMode()) {
    if (creativeShell) creativeShell.style.display = 'flex';
    if (browserShell) browserShell.style.display = 'none';
    if (editorWrap) editorWrap.style.display = 'none';
    if (diffWrap) diffWrap.style.display = 'none';
    if (previewShell) previewShell.style.display = 'none';
    if (previewFrame) previewFrame.style.display = 'none';
    if (emptyState) emptyState.style.display = 'none';
    if (noFilesHint) noFilesHint.style.display = 'none';
    if (fileBrowser) fileBrowser.style.display = 'none';
    if (codeModeBtn) codeModeBtn.style.display = 'none';
    if (diffModeBtn) diffModeBtn.style.display = 'none';
    if (previewModeBtn) previewModeBtn.style.display = 'none';
    renderCreativeWorkspace();
    syncCanvasSurfaceWidthLock(tab);
    return;
  }
  if (creativeShell) creativeShell.style.display = 'none';
  if (isBrowserCanvasSurfaceActive()) {
    if (browserShell) browserShell.style.display = 'flex';
    if (editorWrap) editorWrap.style.display = 'none';
    if (diffWrap) diffWrap.style.display = 'none';
    if (previewShell) previewShell.style.display = 'none';
    if (previewFrame) previewFrame.style.display = 'none';
    if (emptyState) emptyState.style.display = 'none';
    if (noFilesHint) noFilesHint.style.display = 'none';
    if (fileBrowser) fileBrowser.style.display = 'none';
    if (codeModeBtn) codeModeBtn.style.display = 'none';
    if (diffModeBtn) diffModeBtn.style.display = 'none';
    if (previewModeBtn) previewModeBtn.style.display = 'none';
    renderBrowserCanvasSurface();
    syncCanvasSurfaceWidthLock(tab);
    return;
  }
  if (browserShell) browserShell.style.display = 'none';
  if (!tab) {
    if (normalizeCreativeMode(window.currentCreativeMode) !== 'design') clearDesignSelectionContext();
    if (editorWrap) editorWrap.style.display = 'none';
    if (diffWrap) diffWrap.style.display = 'none';
    if (previewShell) previewShell.style.display = 'none';
    if (previewFrame) previewFrame.style.display = 'none';
    if (emptyState) emptyState.style.display = 'flex';
    if (noFilesHint) noFilesHint.style.display = 'flex';
    if (fileBrowser) fileBrowser.style.display = 'none';
    if (diffModeBtn) diffModeBtn.style.display = 'none';
    syncCanvasSurfaceWidthLock(tab);
    return;
  }
  if (emptyState) emptyState.style.display = 'none';
  if (noFilesHint) noFilesHint.style.display = 'none';
  if (fileBrowser) fileBrowser.style.display = 'none';
  if (diffWrap) diffWrap.style.display = 'none';
  if (normalizeCreativeMode(window.currentCreativeMode) !== 'design' || mode !== 'preview') {
    clearDesignSelectionContext();
  }
  // Image tabs always show in preview mode — hide code/preview toggle buttons
  if (tab.isImage || tab.isBinary) {
    if (editorWrap) editorWrap.style.display = 'none';
    if (diffWrap) diffWrap.style.display = 'none';
    if (previewShell) { previewShell.style.display = 'flex'; previewShell.style.flex = '1'; }
    if (previewFrame) { previewFrame.style.display = 'block'; previewFrame.style.flex = 'none'; }
    if (codeModeBtn) codeModeBtn.style.display = 'none';
    if (diffModeBtn) diffModeBtn.style.display = 'none';
    if (previewModeBtn) previewModeBtn.style.display = 'none';
    canvasUpdatePreview();
    syncCanvasPreviewDeviceFrame();
    syncCanvasSurfaceWidthLock(tab);
    return;
  }
  // Restore buttons for non-image tabs
  if (codeModeBtn) codeModeBtn.style.display = '';
  if (diffModeBtn) diffModeBtn.style.display = tab.diffAvailable || tab.openMode === 'diff' ? '' : 'none';
  if (previewModeBtn) previewModeBtn.style.display = '';
  if (tab.openMode === 'diff') {
    if (tab.diffOnly && codeModeBtn) codeModeBtn.style.display = 'none';
    if (tab.diffOnly && previewModeBtn) previewModeBtn.style.display = 'none';
    if (editorWrap) editorWrap.style.display = 'none';
    if (diffWrap) diffWrap.style.display = 'flex';
    if (previewShell) previewShell.style.display = 'none';
    if (previewFrame) previewFrame.style.display = 'none';
    if (codeModeBtn) codeModeBtn.classList.remove('active');
    if (diffModeBtn) diffModeBtn.classList.add('active');
    if (previewModeBtn) previewModeBtn.classList.remove('active');
    renderCanvasDiffInto(diffWrap, tab).catch(() => {});
    syncCanvasSurfaceWidthLock(tab);
    return;
  }
  if (diffModeBtn) diffModeBtn.classList.remove('active');
  if (mode === 'preview') {
    if (editorWrap) editorWrap.style.display = 'none';
    if (previewShell) { previewShell.style.display = 'flex'; previewShell.style.flex = '1'; }
    if (previewFrame) { previewFrame.style.display = 'block'; previewFrame.style.flex = 'none'; }
    if (codeModeBtn) codeModeBtn.classList.remove('active');
    if (previewModeBtn) previewModeBtn.classList.add('active');
    canvasUpdatePreview();
    syncCanvasPreviewDeviceFrame();
  } else {
    if (editorWrap) { editorWrap.style.display = 'flex'; editorWrap.style.flex = '1'; }
    if (previewShell) previewShell.style.display = 'none';
    if (previewFrame) previewFrame.style.display = 'none';
    if (codeModeBtn) codeModeBtn.classList.add('active');
    if (previewModeBtn) previewModeBtn.classList.remove('active');
    if (canvasEditor) {
      setTimeout(() => {
        canvasEditor.setSize('100%', '100%');
        canvasEditor.refresh();
        canvasEditor.focus();
      }, 10);
    }
  }
  syncCanvasSurfaceWidthLock(tab);
}

// Right panel tabs (features/right-panel).
export function rightPanelTabs() {
  return rightPanelTabs.api ||= createRightPanelTabs({
    fileTabs: () => canvasTabs, activeFileId: () => activeCanvasTabId, isCanvasOpen: () => canvasOpen,
    browserActive: isBrowserCanvasSurfaceActive, browserLive: () => getBrowserCanvasState().active === true,
    browserTabs: () => {
      const state = getBrowserCanvasState();
      if (!state.active || !isBrowserCanvasInHouseProvider(state) || !getNativeBrowserSurfaceApi()) return null;
      return { tabs: normalizeNativeBrowserTabs(state.nativeTabs), activeId: String(state.activeNativeTabId || '').trim() };
    },
    creativeMode: () => isStructuredCreativeMode() && normalizeCreativeMode(window.currentCreativeMode),
    showFiles: () => { setCanvasBrowserCollapsed(false); updateCanvasWorkspaceChrome(); canvasLoadWorkspaceFiles().catch(() => {}); },
    chatContext: () => ({ root: sourcePanelRemoteRoot()?.root || canvasProjectRoot, edits: sourcePanelData().edits, prs: sourcePanelState.gitRemoteData?.prs, processes: sourcePanelState.processRuns }),
  });
}

export function canvasRenderTabs() {
  const tabsEl = document.getElementById('canvas-tabs');
  if (!tabsEl) return;
  if (isStructuredCreativeMode()) {
    rightPanelTabs().renderStrip(tabsEl, 'creative');
    const codeModeBtn = document.getElementById('canvas-code-btn');
    const diffModeBtn = document.getElementById('canvas-diff-btn');
    const previewModeBtn = document.getElementById('canvas-preview-btn');
    const saveBtn = document.getElementById('canvas-save-btn');
    const saveControls = document.getElementById('canvas-save-controls');
    if (codeModeBtn) codeModeBtn.style.display = 'none';
    if (diffModeBtn) diffModeBtn.style.display = 'none';
    if (previewModeBtn) previewModeBtn.style.display = 'none';
    if (saveBtn) saveBtn.style.display = 'none';
    if (saveControls) saveControls.style.display = 'none';
    renderCreativeWorkspace();
    return;
  }
  if (isBrowserCanvasSurfaceActive()) {
    rightPanelTabs().renderStrip(tabsEl, 'browser');
    const codeModeBtn = document.getElementById('canvas-code-btn');
    const diffModeBtn = document.getElementById('canvas-diff-btn');
    const previewModeBtn = document.getElementById('canvas-preview-btn');
    const saveBtn = document.getElementById('canvas-save-btn');
    const saveControls = document.getElementById('canvas-save-controls');
    if (codeModeBtn) codeModeBtn.style.display = 'none';
    if (diffModeBtn) diffModeBtn.style.display = 'none';
    if (previewModeBtn) previewModeBtn.style.display = 'none';
    if (saveBtn) saveBtn.style.display = 'none';
    if (saveControls) saveControls.style.display = 'none';
    renderBrowserCanvasSurface();
    return;
  }
  rightPanelTabs().renderStrip(tabsEl, 'files');
  const tab = canvasTabs.find(t => t.id === activeCanvasTabId);
  const codeModeBtn = document.getElementById('canvas-code-btn');
  const diffModeBtn = document.getElementById('canvas-diff-btn');
  const previewModeBtn = document.getElementById('canvas-preview-btn');
  const saveBtn = document.getElementById('canvas-save-btn');
  const saving = !!tab && !!canvasFileState(tab).saving;
  if (saveBtn && saveBtn.disabled !== saving) {
    saveBtn.disabled = saving;
    if (saving) saveBtn.textContent = 'Saving…';
    else saveBtn.innerHTML = '<iconify-icon icon="solar:diskette-bold-duotone" width="14" height="14"></iconify-icon> Save';
  }
  if (codeModeBtn) codeModeBtn.classList.toggle('active', !tab || (tab.mode !== 'preview' && tab.openMode !== 'diff'));
  if (diffModeBtn) {
    diffModeBtn.style.display = tab?.diffAvailable || tab?.openMode === 'diff' ? '' : 'none';
    diffModeBtn.classList.toggle('active', tab?.openMode === 'diff');
  }
  if (previewModeBtn) previewModeBtn.classList.toggle('active', !!(tab && tab.mode === 'preview' && tab.openMode !== 'diff'));
  // Show save controls only for non-image files with a disk path. Keep the
  // original target disabled unless this tab came from an external file.
  const saveControls = document.getElementById('canvas-save-controls');
  if (saveControls) saveControls.style.display = (tab && tab.diskPath && !tab.isImage && !tab.isBinary) ? 'flex' : 'none';
  else if (saveBtn) saveBtn.style.display = (tab && tab.diskPath && !tab.isImage && !tab.isBinary) ? 'flex' : 'none';
  const originalBtn = document.getElementById('canvas-save-original-btn');
  const originalPath = String(tab?.originalPath || '').trim();
  if (originalBtn) {
    originalBtn.disabled = !originalPath;
    originalBtn.title = originalPath ? `Save to ${originalPath}` : 'No external original for this file';
  }
}

export async function canvasUpdatePreview() {
  const frame = document.getElementById('canvas-preview-frame');
  const tab = canvasTabs.find(t => t.id === activeCanvasTabId);
  if (!frame || !tab) return;
  const updateVersion = ++canvasPreviewUpdateVersion;
  const content = tab.content || '';
  const ext = (tab.name || '').split('.').pop().toLowerCase();
  const isDesignMode = normalizeCreativeMode(window.currentCreativeMode) === 'design';

  frame.onload = null;
  const useProjectPreview = !!canvasProjectRoot && !tab.isImage && !tab.isBinary;
  const isScriptedPreview = useProjectPreview || isHtmlFile(tab.name) || content.trim().startsWith('<');
  // Design Mode adds editing behavior directly to the preview document. A
  // sandbox without allow-same-origin gives that document an opaque origin,
  // which prevents the parent from attaching the hover/selection handlers.
  // Project previews also need the parent DOM bridge for their editable
  // preview path. Keep the rest of the sandbox restrictions in place (no
  // forms, popups, or top-level navigation), and never grant this bridge to
  // image/binary previews.
  const sandboxPermissions = [isScriptedPreview ? 'allow-scripts' : '', 'allow-downloads'];
  if (useProjectPreview || (isDesignMode && !tab.isImage && !tab.isBinary)) {
    sandboxPermissions.push('allow-same-origin');
  }
  frame.setAttribute('sandbox', sandboxPermissions.filter(Boolean).join(' '));
  if (useProjectPreview) {
    const previewPath = getDesignPreviewEntryPath(tab);
    if (previewPath) {
      // Persist in the background, but never make the visible preview wait for it.
      // Waiting here caused intermittent blank previews until the whole page reloaded.
      void syncDirtyDesignTabsToDisk().catch((err) => {
        addProcessEntry('warn', `Design preview sync failed: ${String(err?.message || err || 'Unknown error')}`);
      });
      if (updateVersion !== canvasPreviewUpdateVersion || activeCanvasTabId !== tab.id) return;
      frame.removeAttribute('src');
      frame.onload = () => {
        try {
          const doc = frame.contentDocument;
          if (!doc || !doc.body) return;
           if (isDesignMode) {
             doc.body.contentEditable = 'false';
             doc.body.spellcheck = false;
             setupDesignPreviewSelection(frame, tab);
           } else {
             doc.body.contentEditable = 'true';
             doc.body.spellcheck = false;
             doc.body.addEventListener('input', () => {
               const html = '<!DOCTYPE html>\n' + doc.documentElement.outerHTML;
               tab.content = html;
             });
           }
        } catch {}
      };
      frame.srcdoc = buildDesignPreviewDocument(content, previewPath);
      return;
    }
  }

  if (tab.isImage) {
    frame.removeAttribute('src');
    const bg = document.documentElement.getAttribute('data-theme') === 'dark' ? '#1f242d' : '#f4f6fb';
    frame.srcdoc = `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
      * { margin: 0; padding: 0; box-sizing: border-box; }
      body { background: ${bg}; display: flex; align-items: center; justify-content: center;
             min-height: 100vh; padding: 16px; }
      img { max-width: 100%; max-height: 100vh; object-fit: contain;
            border-radius: 6px; box-shadow: 0 4px 24px rgba(0,0,0,0.18); }
      .info { position: fixed; bottom: 10px; right: 12px; font-family: monospace;
              font-size: 10px; color: #888; background: rgba(0,0,0,0.45);
              padding: 3px 8px; border-radius: 4px; }
    </style></head><body>
      <img src="${escHtml(content)}" alt="${escHtml(tab.name)}">
      <div class="info">Image preview</div>
    </body></html>`;
    return;
  }

  if (tab.isBinary) {
    if (tab.diskPath) {
      frame.removeAttribute('srcdoc');
      frame.src = `/api/canvas/preview-document?path=${encodeURIComponent(String(tab.diskPath || ''))}&v=${Date.now()}`;
      return;
    }
    frame.removeAttribute('src');
    const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
    const bg = isDark ? '#12161d' : '#f5f7fb';
    const panel = isDark ? '#1b2230' : '#ffffff';
    const border = isDark ? '#2f3b51' : '#d7deeb';
    const textColor = isDark ? '#e6edf7' : '#17243b';
    const muted = isDark ? '#97a6ba' : '#5f6f86';
    const fileSize = Number(tab.size || 0);
    const sizeLabel = fileSize > 1024 * 1024
      ? `${(fileSize / (1024 * 1024)).toFixed(2)} MB`
      : fileSize > 1024
        ? `${(fileSize / 1024).toFixed(1)} KB`
        : `${fileSize} bytes`;
    frame.srcdoc = `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
      *{box-sizing:border-box}
      body{margin:0;min-height:100vh;padding:28px;background:${bg};color:${textColor};font-family:Segoe UI,system-ui,sans-serif;display:flex;align-items:center;justify-content:center}
      .card{width:min(720px,92vw);background:${panel};border:1px solid ${border};border-radius:18px;padding:24px;box-shadow:0 16px 44px rgba(0,0,0,.12)}
      .eyebrow{font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:${muted};margin-bottom:10px}
      h1{margin:0 0 8px;font-size:24px;line-height:1.2}
      p{margin:0 0 14px;color:${muted};line-height:1.6}
      .meta{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:10px;margin:18px 0}
      .meta div{padding:10px 12px;border:1px solid ${border};border-radius:12px;background:rgba(127,127,127,.04)}
      .label{display:block;font-size:11px;text-transform:uppercase;letter-spacing:.06em;color:${muted};margin-bottom:4px}
      .value{display:block;font-size:13px;word-break:break-word}
      code{font-family:Cascadia Code,Consolas,monospace;font-size:12px}
    </style></head><body><div class="card">
      <div class="eyebrow">Binary File In Canvas</div>
      <h1>${escHtml(tab.name || 'Document')}</h1>
      <p>This upload is now pinned to the canvas and available to the assistant by exact workspace path, without trying to decode the raw binary as plain text.</p>
      <div class="meta">
        <div><span class="label">Type</span><span class="value">${escHtml(String(tab.mimeType || tab.ext || 'binary'))}</span></div>
        <div><span class="label">Size</span><span class="value">${escHtml(sizeLabel)}</span></div>
        <div><span class="label">Workspace Path</span><span class="value"><code>${escHtml(String(tab.diskPath || ''))}</code></span></div>
      </div>
      <p>For Word files, the assistant should use the <code>docx-reader</code> skill. PDFs and spreadsheets can also be processed from this same workspace path.</p>
    </div></body></html>`;
    return;
  }

  if (ext === 'md') {
    frame.removeAttribute('src');
    const rendered = renderMd(content);
    frame.srcdoc = protectCanvasPreviewDocument(`<!DOCTYPE html><html><head><meta charset="utf-8"><style>
      body{font-family:system-ui,sans-serif;line-height:1.7;padding:24px 32px;max-width:800px;margin:0 auto;color:#17243b}
      h1,h2,h3{font-weight:700;margin:16px 0 8px} code{background:#f0f4fb;padding:2px 6px;border-radius:4px;font-size:0.88em}
      pre{background:#f0f4fb;padding:14px;border-radius:8px;overflow-x:auto} pre code{background:none;padding:0}
      blockquote{border-left:3px solid #3b82f6;padding-left:14px;color:#64748b;margin:10px 0}
      table{border-collapse:collapse;width:100%} th,td{border:1px solid #dbe3ee;padding:6px 10px}
      a{color:#1668e3} hr{border:none;border-top:1px solid #dbe3ee;margin:16px 0}
    </style></head><body>${rendered}</body></html>`);
    return;
  }

  if (ext === 'json') {
    frame.removeAttribute('src');
    try {
      const pretty = JSON.stringify(JSON.parse(content), null, 2);
      frame.srcdoc = `<!DOCTYPE html><html><head><meta charset="utf-8"><style>body{font-family:monospace;font-size:13px;padding:16px;white-space:pre-wrap;word-break:break-word;color:#17243b}</style></head><body>${pretty.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')}</body></html>`;
    } catch {
      frame.srcdoc = `<pre style="font-family:monospace;padding:16px;white-space:pre-wrap">${content.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')}</pre>`;
    }
    return;
  }

  if (!isHtmlFile(tab.name) && !content.trim().startsWith('<')) {
    frame.removeAttribute('src');
    frame.srcdoc = `<pre style="font-family:monospace;padding:16px;white-space:pre-wrap;word-break:break-word">${content.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')}</pre>`;
    return;
  }
  frame.removeAttribute('src');
  frame.srcdoc = protectCanvasPreviewDocument(content);
  frame.onload = () => {
    try {
      const doc = frame.contentDocument;
      if (!doc || !doc.body) return;
      if (isDesignMode) {
        doc.body.contentEditable = 'false';
        doc.body.spellcheck = false;
        setupDesignPreviewSelection(frame, tab);
      } else {
        doc.body.contentEditable = 'true';
        doc.body.spellcheck = false;
        doc.body.addEventListener('input', () => {
          const html = '<!DOCTYPE html>\n' + doc.documentElement.outerHTML;
          tab.content = html;
          if (canvasEditor && tab.mode !== 'preview') setCanvasEditorValue(html);
        });
      }
    } catch {}
  };
}

function closeCanvasSaveMenu() {
  const menu = document.getElementById('canvas-save-menu');
  const toggle = document.getElementById('canvas-save-menu-btn');
  if (menu) menu.hidden = true;
  if (toggle) toggle.setAttribute('aria-expanded', 'false');
}

function positionCanvasSaveMenu() {
  const menu = document.getElementById('canvas-save-menu');
  const toggle = document.getElementById('canvas-save-menu-btn');
  if (!menu || !toggle || menu.hidden) return;
  const rect = toggle.getBoundingClientRect();
  const width = Math.max(150, menu.offsetWidth || 150);
  const left = Math.max(8, Math.min(window.innerWidth - width - 8, rect.right - width));
  menu.style.position = 'fixed';
  menu.style.left = `${left}px`;
  menu.style.right = 'auto';
  menu.style.top = `${Math.min(window.innerHeight - 8, rect.bottom + 6)}px`;
  menu.style.zIndex = '100000';
}

function toggleCanvasSaveMenu(event) {
  event?.stopPropagation?.();
  const menu = document.getElementById('canvas-save-menu');
  const toggle = document.getElementById('canvas-save-menu-btn');
  if (!menu) return;
  const nextOpen = menu.hidden;
  menu.hidden = !nextOpen;
  if (toggle) toggle.setAttribute('aria-expanded', nextOpen ? 'true' : 'false');
  if (nextOpen) requestAnimationFrame(positionCanvasSaveMenu);
}

if (typeof document !== 'undefined' && !window.__promCanvasSaveMenuInstalled) {
  window.__promCanvasSaveMenuInstalled = true;
  document.addEventListener('pointerdown', (event) => {
    if (!event.target?.closest?.('#canvas-save-controls, #canvas-save-menu')) closeCanvasSaveMenu();
  }, true);
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') closeCanvasSaveMenu();
  });
  window.addEventListener('resize', positionCanvasSaveMenu, { passive: true });
  window.addEventListener('scroll', positionCanvasSaveMenu, { passive: true, capture: true });
}

// Keep in-flight writes and refresh ownership out of persisted chat state.
const fileStates = new WeakMap();
export function canvasFileState(tab) {
  if (!fileStates.has(tab)) fileStates.set(tab, {});
  return fileStates.get(tab);
}

async function canvasSave(target = 'workspace') {
  const tab = canvasTabs.find(t => t.id === activeCanvasTabId);
  if (!tab) { addProcessEntry('warn', 'Canvas: no file open to save.'); return; }
  if (canvasEditor && tab.mode !== 'preview') tab.content = canvasEditor.getValue();
  closeCanvasSaveMenu();

  const saveTarget = String(target || 'workspace').toLowerCase() === 'original' ? 'original' : 'workspace';
  const originalPath = String(tab.originalPath || '').trim();
  const previousPath = String(tab.diskPath || '').trim();
  let writePath = saveTarget === 'original' ? originalPath : String(tab.workspacePath || '').trim();
  if (saveTarget === 'original' && !writePath) {
    addProcessEntry('warn', 'Canvas: this file has no external original to save.');
    return;
  }

  const { content, name, inWorkspace } = tab;
  const state = canvasFileState(tab);
  state.refresh = null;
  const previous = state.saving;
  const save = async () => {
    // A queued second save to an external file must reuse the first copy.
    if (saveTarget === 'workspace' && !writePath && inWorkspace === false) {
      writePath = tab.workspacePath || '';
    }
    let data;
    if (saveTarget === 'workspace' && !writePath && previousPath && inWorkspace === false) {
      const response = await fetch('/api/canvas/workspace-copy', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sourcePath: previousPath, filename: name, content }),
      });
      data = await response.json();
      if (!response.ok || !data.success) throw new Error(data.error || 'Could not create workspace copy');
      writePath = String(data.absPath || data.path || '').trim();
      if (!writePath) throw new Error('Missing workspace copy path');
      if (!canvasTabs.includes(tab) || tab.diskPath !== previousPath) return;
      if (previousPath !== writePath) canvasNotifyClose(previousPath);
      tab.workspacePath = writePath;
      tab.diskPath = writePath;
      tab.inWorkspace = true;
      canvasNotifyOpen(writePath);
    } else {
      writePath = writePath || previousPath;
      if (!writePath) {
        const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement('a');
        anchor.href = url; anchor.download = name; anchor.click();
        URL.revokeObjectURL(url);
        addProcessEntry('info', `Canvas: downloaded ${name}`);
        return;
      }
      const response = await fetch('/api/canvas/file', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: writePath, content }),
      });
      data = await response.json();
      if (!response.ok || !data.success) throw new Error(data.error || 'Save failed');
    }
    if (!canvasTabs.includes(tab)) return;
    // Saving an external original does not also save a distinct workspace copy.
    if (tab.diskPath === writePath) {
      tab.savedContent = content;
      tab.dirty = tab.content !== content;
      if (!tab.dirty) tab.externalChanged = false;
    }
    persistActiveChat();
    addProcessEntry('info', `Canvas: saved ${saveTarget} → ${writePath}`);
  };
  const pending = (previous || Promise.resolve()).then(save).catch(error => {
    addProcessEntry('error', `Canvas: save error — ${error?.message || error}`);
  });
  state.saving = pending;
  canvasRenderTabs();
  await pending;
  if (state.saving === pending) state.saving = null;
  canvasRenderTabs();
}

function canvasSaveOriginal() {
  return canvasSave('original');
}

function canvasAddToContext() {
  const tab = canvasTabs.find(t => t.id === activeCanvasTabId);
  if (!tab) { addProcessEntry('warn', 'Canvas: no file open.'); return; }
  if (canvasEditor && tab.mode !== 'preview') tab.content = canvasEditor.getValue();
  const ext = tab.name.split('.').pop() || 'txt';
  const block = '```' + ext + '\n' + tab.content + '\n```';
  // Send as a message to the LLM so it enters context
  const prompt = `Here is the contents of my file "${tab.name}" for reference:\n\n${block}\n\nI've loaded this file into context. What would you like me to do with it?`;
  const chatInput = document.getElementById('chat-input');
  if (chatInput) {
    chatInput.value = prompt;
    chatInput.style.height = 'auto';
    chatInput.style.height = Math.min(chatInput.scrollHeight, 140) + 'px';
  }
  sendChat();
  addProcessEntry('info', `Canvas: sent ${tab.name} to LLM as context.`);
}
window.initCanvasEditor = initCanvasEditor;
window.canvasNewFile = canvasNewFile;
window.canvasOpenTab = canvasOpenTab;
window.canvasCloseTab = canvasCloseTab;
window.setCanvasMode = setCanvasMode;
window.applyCanvasViewMode = applyCanvasViewMode;
window.canvasRenderTabs = canvasRenderTabs;
window.canvasUpdatePreview = canvasUpdatePreview;
window.canvasSave = canvasSave;
window.canvasSaveOriginal = canvasSaveOriginal;
window.toggleCanvasSaveMenu = toggleCanvasSaveMenu;
window.canvasAddToContext = canvasAddToContext;
window.canvasOpenContent = canvasOpenContent;

// Imports are read-only bindings, so other modules change this state through its owner.
export function setActiveCanvasTabId(value) { return (activeCanvasTabId = value); }
export function setCanvasTabs(value) { return (canvasTabs = value); }
