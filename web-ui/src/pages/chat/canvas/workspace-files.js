// Workspace file browser, import, drop and present file.
import { escHtml, showToast } from '../../../utils.js';
import { lazyFolderRow, loadLazyFolder, canvasListPages } from '../../../features/right-panel/canvas-lazy-folders.js';
import { addProcessEntry } from '../runtime.js';
import { persistActiveChat } from '../session/session-switch.js';
import {
  addCanvasAllowedDirectory, canvasProjectLabel, canvasProjectRoot, ensureCanvasTreeFocusedForFile, getCanvasProjectDisplayName,
  persistCanvasProjectRoot, promptAllowCanvasDirectory, setCanvasProjectState, updateCanvasWorkspaceChrome,
} from './project.js';
import { canvasOpen, toggleCanvas } from './panel-layout.js';
import {
  activeCanvasTabId, applyCanvasViewMode, canvasEditor, canvasOpenTab, canvasRenderTabs, canvasTabs, canvasUpdatePreview,
  canvasFileState, renderCanvasDiffInto, setCanvasEditorValue,
} from './editor.js';
import { getCanvasLang, normalizeCanvasPath } from './paths.js';
import { getMimeType } from '../composer/attachments.js';

export function canvasDownloadFile(diskPath, filename) {
  const targetPath = String(diskPath || '').trim();
  if (!targetPath) return;
  const anchor = document.createElement('a');
  anchor.href = `/api/canvas/download?path=${encodeURIComponent(targetPath)}`;
  anchor.download = filename || targetPath.split('/').pop() || 'file';
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
}
export let canvasWorkspaceTree = [];
export let canvasWorkspaceRootPath = '';
// The file tree is an optional Canvas utility, not part of the default work
// surface. Keep it closed until the user deliberately expands it.
export let canvasBrowserCollapsed = true;
export const canvasFolderExpanded = new Set();

function canvasInitDrop() {
  const panel = document.getElementById('canvas-panel');
  if (!panel) return;
  panel.addEventListener('dragover', (e) => { e.preventDefault(); panel.classList.add('canvas-drag-over'); });
  panel.addEventListener('dragleave', (e) => { if (!panel.contains(e.relatedTarget)) panel.classList.remove('canvas-drag-over'); });
  panel.addEventListener('drop', async (e) => {
    e.preventDefault();
    panel.classList.remove('canvas-drag-over');
    const files = Array.from(e.dataTransfer.files || []);
    if (!files.length) return;
    if (files.some((file) => file.webkitRelativePath)) {
      await canvasImportDirectory(files);
    } else {
      await canvasImportLooseFiles(files);
    }
  });
}

function sanitizeCanvasImportSegment(value) {
  return String(value || '').replace(/[^a-zA-Z0-9._\-() ]/g, '_');
}

function getCanvasNativeFilePath(file) {
  const legacyPath = file?.path || file?.webkitRelativePathNative || '';
  if (legacyPath) return normalizeCanvasPath(legacyPath);
  // In the desktop app Electron's preload resolves the OS path for a File.
  // Browsers deliberately cannot reveal that path, so they fall through to
  // the existing workspace upload flow below.
  try {
    return normalizeCanvasPath(window.prometheusFiles?.getCanvasFilePath?.(file) || '');
  } catch {
    return '';
  }
}

function inferCanvasNativeFolderPath(files) {
  const file = Array.from(files || []).find((candidate) => getCanvasNativeFilePath(candidate) && candidate.webkitRelativePath);
  if (!file) return '';
  const nativePath = getCanvasNativeFilePath(file);
  const relPath = normalizeCanvasPath(file.webkitRelativePath || '');
  const relSegments = relPath.split('/').filter(Boolean);
  if (!nativePath || relSegments.length < 2) return '';
  const nestedPath = relSegments.slice(1).join('/');
  if (!nativePath.endsWith(nestedPath)) return '';
  return normalizeCanvasPath(nativePath.slice(0, nativePath.length - nestedPath.length).replace(/\/+$/, ''));
}

async function readCanvasImportFile(file) {
  const fullName = file.name || 'file';
  const ext = String(fullName).split('.').pop().toLowerCase();
  const textExts = new Set(['txt', 'md', 'json', 'js', 'ts', 'jsx', 'tsx', 'css', 'html', 'htm', 'xml', 'svg', 'py', 'sh', 'yml', 'yaml', 'toml', 'ini', 'env', 'csv']);
  if (textExts.has(ext)) {
    return await new Promise((resolve) => {
      const reader = new FileReader();
      reader.onload = (event) => resolve({ name: fullName, ext, text: event.target.result, base64: null });
      reader.onerror = () => resolve({ name: fullName, ext, text: null, base64: null });
      reader.readAsText(file);
    });
  }
  return await new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = (event) => {
      const bytes = new Uint8Array(event.target.result);
      let binary = '';
      for (let i = 0; i < bytes.byteLength; i++) binary += String.fromCharCode(bytes[i]);
      resolve({ name: fullName, ext, text: null, base64: btoa(binary) });
    };
    reader.onerror = () => resolve({ name: fullName, ext, text: null, base64: null });
    reader.readAsArrayBuffer(file);
  });
}

async function uploadCanvasImportFiles(files, options = {}) {
  const imported = [];
  for (const file of files) {
    const parsed = await readCanvasImportFile(file);
    const relativePath = normalizeCanvasPath(options.relativePathForFile ? options.relativePathForFile(file) : '');
    try {
      let response;
      if (parsed.text !== null) {
        response = await fetch('/api/canvas/upload', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ filename: parsed.name, content: parsed.text, relativePath }),
        });
      } else if (parsed.base64) {
        response = await fetch('/api/canvas/upload-binary', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ filename: parsed.name, base64: parsed.base64, mimeType: getMimeType(parsed.ext), relativePath }),
        });
      } else {
        imported.push({ success: false, name: parsed.name, error: 'Unsupported file type' });
        continue;
      }
      const data = await response.json();
      if (!response.ok || !data.success) {
        imported.push({ success: false, name: parsed.name, error: data.error || `HTTP ${response.status}` });
        continue;
      }
      imported.push({ success: true, name: parsed.name, absPath: data.absPath, relPath: normalizeCanvasPath(data.relPath) });
    } catch (err) {
      imported.push({ success: false, name: parsed.name, error: err.message });
    }
  }
  return imported;
}

async function canvasImportLooseFiles(files) {
  if (!files.length) return;
  const nativePaths = files.map(getCanvasNativeFilePath).filter(Boolean);
  if (nativePaths.length === files.length) {
    for (let i = 0; i < nativePaths.length; i += 1) {
      await canvasPresentFile(nativePaths[i], files[i]?.name || getCanvasProjectDisplayName(nativePaths[i]));
    }
    addProcessEntry('info', `Canvas: connected ${nativePaths.length} file${nativePaths.length === 1 ? '' : 's'} without copying.`);
    return;
  }
  const uploads = await uploadCanvasImportFiles(files);
  const successful = uploads.filter((item) => item.success);
  for (const item of successful) {
    await canvasPresentFile(item.absPath, item.name);
  }
  if (successful.length > 0) {
    await canvasLoadWorkspaceFiles();
    addProcessEntry('info', `Canvas: imported ${successful.length} file${successful.length === 1 ? '' : 's'} into workspace/uploads.`);
  }
}

async function canvasImportDirectory(files) {
  if (!files.length) return;
  const firstRelPath = normalizeCanvasPath(files.find((file) => file.webkitRelativePath)?.webkitRelativePath || '');
  const rootNameRaw = firstRelPath.split('/').filter(Boolean)[0] || 'project';
  const nativeFolderPath = inferCanvasNativeFolderPath(files);
  if (nativeFolderPath) {
    await canvasConnectFolderPath(nativeFolderPath, rootNameRaw);
    return;
  }
  const rootSlug = `${sanitizeCanvasImportSegment(rootNameRaw) || 'project'}_${Date.now()}`;
  const basePrefix = normalizeCanvasPath(`projects/${rootSlug}`);
  const uploads = await uploadCanvasImportFiles(files, {
    relativePathForFile: (file) => {
      const rel = normalizeCanvasPath(file.webkitRelativePath || file.name);
      const segments = rel.split('/').filter(Boolean);
      const nested = segments.length > 1
        ? segments.slice(1).map(sanitizeCanvasImportSegment).join('/')
        : sanitizeCanvasImportSegment(file.name);
      return `${basePrefix}/${nested}`;
    },
  });
  const successful = uploads.filter((item) => item.success);
  if (successful.length === 0) {
    showToast('Folder import failed.', 'error');
    return;
  }
  const firstFile = successful[0];
  const absNorm = normalizeCanvasPath(firstFile.absPath);
  const relNorm = normalizeCanvasPath(firstFile.relPath);
  const workspacePrefix = relNorm && absNorm.endsWith(relNorm)
    ? absNorm.slice(0, absNorm.length - relNorm.length).replace(/\/+$/, '')
    : '';
  const projectRootRel = normalizeCanvasPath(`uploads/${basePrefix}`);
  const projectRootAbs = workspacePrefix ? `${workspacePrefix}/${projectRootRel}` : '';
  try {
    const saved = await persistCanvasProjectRoot(projectRootAbs, rootNameRaw);
    setCanvasProjectState(saved?.projectRoot, saved?.projectLabel);
  } catch (err) {
    showToast(`Canvas project root error: ${err.message}`, 'error');
  }
  await canvasLoadWorkspaceFiles(projectRootAbs);
  await canvasPresentFile(firstFile.absPath, firstFile.name, { skipTreeFocus: true });
  addProcessEntry('info', `Canvas: imported folder "${rootNameRaw}" (${successful.length} files).`);
}

function canvasHasNativePathPicker() {
  return !!(
    window.prometheusFiles
    && typeof window.prometheusFiles.selectCanvasFiles === 'function'
    && typeof window.prometheusFiles.selectCanvasFolder === 'function'
  );
}

async function canvasPickFiles() {
  if (!canvasHasNativePathPicker()) {
    document.getElementById('canvas-file-input')?.click();
    return;
  }
  const paths = await window.prometheusFiles.selectCanvasFiles().catch((err) => {
    showToast(`Could not open file picker: ${err.message || err}`, 'error');
    return [];
  });
  const selectedPaths = Array.isArray(paths) ? paths.filter(Boolean) : [];
  for (const filePath of selectedPaths) {
    await canvasPresentFile(filePath, getCanvasProjectDisplayName(filePath));
  }
  if (selectedPaths.length > 0) {
    addProcessEntry('info', `Canvas: connected ${selectedPaths.length} file${selectedPaths.length === 1 ? '' : 's'} without copying.`);
  }
}

async function canvasConnectFolderPath(folderPath, label = '') {
  const normalizedFolderPath = normalizeCanvasPath(folderPath);
  if (!normalizedFolderPath) return;
  try {
    const saved = await persistCanvasProjectRoot(normalizedFolderPath, label || getCanvasProjectDisplayName(normalizedFolderPath));
    setCanvasProjectState(saved?.projectRoot, saved?.projectLabel);
    canvasFolderExpanded.clear();
    await canvasLoadWorkspaceFiles(saved?.projectRoot || normalizedFolderPath);
    addProcessEntry('info', `Canvas: connected folder ${saved?.projectLabel || label || normalizedFolderPath} without copying.`);
  } catch (err) {
    if (/outside workspace|allowed|invalid project root/i.test(String(err?.message || ''))) {
      const added = await addCanvasAllowedDirectory(
        normalizedFolderPath,
        `Prometheus can't browse this folder yet because it is outside the workspace.\n\nAllow directory:\n${normalizedFolderPath}\n\nThis will add it to Settings > Security > Allowed Paths.`
      );
      if (added) {
        await canvasConnectFolderPath(normalizedFolderPath, label);
        return;
      }
    }
    showToast(`Could not connect folder: ${err.message || err}`, 'error');
  }
}

async function canvasPickFolder() {
  if (!canvasHasNativePathPicker()) {
    document.getElementById('canvas-folder-input')?.click();
    return;
  }
  const paths = await window.prometheusFiles.selectCanvasFolder().catch((err) => {
    showToast(`Could not open folder picker: ${err.message || err}`, 'error');
    return [];
  });
  const folderPath = Array.isArray(paths) ? paths.find(Boolean) : '';
  if (folderPath) await canvasConnectFolderPath(folderPath);
}

// Handle files selected via the "Add File" button (OS file picker)
async function canvasHandleFileInput(input) {
  const files = Array.from(input.files || []);
  if (!files.length) return;
  await canvasImportLooseFiles(files);
  input.value = '';
}

async function canvasHandleFolderInput(input) {
  const files = Array.from(input.files || []);
  if (!files.length) return;
  await canvasImportDirectory(files);
  input.value = '';
}

// ---- Canvas Workspace Integration ----

// Present a workspace file in the canvas (called from SSE handler or "Open in Canvas" button).
// Fetches content from the server and opens/updates a tab.
// Notify the server which files are open in the canvas so the AI always
// knows exact paths without guessing.
export function canvasNotifyOpen(diskPath) {
  if (!diskPath || !window.agentSessionId) return;
  fetch('/api/canvas/open', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId: window.agentSessionId, path: diskPath }),
  }).catch(() => {});
}
export function canvasNotifyClose(diskPath) {
  if (!diskPath || !window.agentSessionId) return;
  fetch('/api/canvas/close', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId: window.agentSessionId, path: diskPath }),
  }).catch(() => {});
}

function normalizeCanvasChangePath(value) {
  return String(value || '').trim().replace(/\\/g, '/').replace(/\/+/g, '/').replace(/\/$/, '').toLowerCase();
}

function canvasChangePathMatches(tabPath, changePath) {
  const tabValue = normalizeCanvasChangePath(tabPath);
  const changeValue = normalizeCanvasChangePath(changePath);
  if (!tabValue || !changeValue) return false;
  return tabValue === changeValue
    || tabValue.endsWith(`/${changeValue}`)
    || changeValue.endsWith(`/${tabValue}`);
}

function canvasChangesFromPayload(payload = {}) {
  const candidates = [
    ...(Array.isArray(payload?.files) ? payload.files : []),
    ...(Array.isArray(payload?.workspaceChanges) ? payload.workspaceChanges : []),
    ...(Array.isArray(payload?.workspace_changes) ? payload.workspace_changes : []),
    ...(Array.isArray(payload?.run?.workspaceChanges) ? payload.run.workspaceChanges : []),
  ];
  return Array.from(new Map(candidates
    .filter((file) => file && typeof file === 'object')
    .map((file) => [normalizeCanvasChangePath(file.path || file.displayPath || file.file), file])
    .filter(([key]) => key)).values());
}

export async function refreshOpenCanvasFiles(payload = {}, options = {}) {
  const changes = canvasChangesFromPayload(payload);
  if (!changes.length) return 0;
  const affected = canvasTabs.filter((tab) => changes.some((change) => (
    canvasChangePathMatches(tab.diskPath, change.path || change.displayPath)
    || canvasChangePathMatches(tab.workspacePath, change.path || change.displayPath)
    || canvasChangePathMatches(tab.originalPath, change.path || change.displayPath)
    || canvasChangePathMatches(tab.diskPath, change.oldPath || change.old_path)
  )));
  if (!affected.length) return 0;
  let refreshed = 0;
  await Promise.all(affected.map(async (tab) => {
    const change = changes.find((candidate) => (
      canvasChangePathMatches(tab.diskPath, candidate.path || candidate.displayPath)
      || canvasChangePathMatches(tab.workspacePath, candidate.path || candidate.displayPath)
      || canvasChangePathMatches(tab.originalPath, candidate.path || candidate.displayPath)
      || canvasChangePathMatches(tab.diskPath, candidate.oldPath || candidate.old_path)
    ));
    if (!change) return;
    const state = canvasFileState(tab);
    const refresh = state.refresh = {};
    const before = tab.content;
    if (state.saving || (tab.dirty && options.force !== true)) {
      if (!tab.externalChanged) showToast('Canvas file changed', `${tab.name} has newer workspace content. Save or reload it to review.`, 'info', 4500);
      tab.externalChanged = true;
      return;
    }
    const oldPath = String(tab.diskPath || '').trim();
    const renamedPath = String(change.status || '').toLowerCase() === 'renamed'
      ? String(change.path || '').trim()
      : '';
    const targetPath = renamedPath || String(tab.workspacePath || tab.diskPath || '').trim();
    if (!targetPath || String(change.status || '').toLowerCase() === 'deleted') {
      tab.externalChanged = true;
      return;
    }
    try {
      const response = await fetch(`/api/canvas/file?path=${encodeURIComponent(targetPath)}`);
      const data = await response.json();
      if (state.refresh !== refresh || !canvasTabs.includes(tab) || tab.diskPath !== oldPath) return;
      if (tab.content !== before) { tab.externalChanged = true; return; }
      if (!response.ok || !data.success) throw new Error(data.error || 'File is no longer available');
      const fileName = targetPath.split(/[\\/]/).filter(Boolean).pop() || tab.name;
      if (data.isImage) {
        tab.content = `data:${data.mimeType};base64,${data.base64}`;
        tab.savedContent = tab.content;
        tab.isImage = true;
        tab.isBinary = false;
        tab.mimeType = data.mimeType;
      } else if (data.isBinary) {
        tab.content = '';
        tab.savedContent = '';
        tab.isImage = false;
        tab.isBinary = true;
        tab.mimeType = data.mimeType;
        tab.ext = data.ext || (fileName.split('.').pop() || '').toLowerCase();
        tab.size = data.size || 0;
        tab.mode = 'preview';
      } else {
        tab.content = String(data.content || '');
        tab.savedContent = tab.content;
        tab.isImage = false;
        tab.isBinary = false;
      }
      if (renamedPath && oldPath && oldPath !== renamedPath) {
        canvasNotifyClose(oldPath);
        tab.diskPath = renamedPath;
        tab.name = fileName;
        tab.workspacePath = renamedPath;
        tab.inWorkspace = true;
        canvasNotifyOpen(renamedPath);
      }
      tab.dirty = false;
      tab.externalChanged = false;
      if (canvasEditor && activeCanvasTabId === tab.id && !tab.isBinary && !tab.isImage) {
        setCanvasEditorValue(tab.content);
        canvasEditor.setOption('mode', tab.language || getCanvasLang(tab.name));
      }
      if (activeCanvasTabId === tab.id && tab.openMode === 'diff') {
        const diffWrap = document.getElementById('canvas-diff-wrap');
        if (diffWrap) renderCanvasDiffInto(diffWrap, tab).catch(() => {});
      }
      refreshed += 1;
    } catch {
      if (state.refresh === refresh) tab.externalChanged = true;
    }
  }));
  if (refreshed) {
    canvasRenderTabs();
    const activeTab = canvasTabs.find((tab) => tab.id === activeCanvasTabId);
    if (activeTab && activeTab.mode === 'preview') canvasUpdatePreview();
    const tree = document.getElementById('canvas-project-tree');
    if (tree && canvasWorkspaceTree.length) tree.innerHTML = canvasRenderWorkspaceTree(canvasWorkspaceTree, 0);
  } else if (affected.some((tab) => tab.externalChanged)) {
    canvasRenderTabs();
  }
  return refreshed;
}

async function canvasPresentFileLegacy(diskPath, label) {
  if (!diskPath) return;
  const name = label || diskPath.split('/').pop() || diskPath;
  let tab = canvasTabs.find(t => t.diskPath === diskPath);
  if (tab) {
    try {
      const r = await fetch(`/api/canvas/file?path=${encodeURIComponent(diskPath)}`);
      const d = await r.json();
      if (d.success) {
        if (d.isImage) {
          const dataUrl = `data:${d.mimeType};base64,${d.base64}`;
          tab.content = dataUrl;
          tab.savedContent = dataUrl;
          tab.isImage = true;
          tab.isBinary = false;
          tab.mimeType = d.mimeType;
        } else if (d.isBinary) {
          tab.content = '';
          tab.savedContent = '';
          tab.isImage = false;
          tab.isBinary = true;
          tab.mimeType = d.mimeType;
          tab.ext = d.ext || (name.split('.').pop() || '').toLowerCase();
          tab.size = d.size || 0;
          tab.mode = 'preview';
        } else {
          tab.content = d.content;
          tab.savedContent = d.content;
          tab.isImage = false;
          tab.isBinary = false;
          tab.mode = (name.endsWith('.html') || name.endsWith('.htm') || name.endsWith('.md')) ? 'preview' : 'code';
          if (canvasEditor && activeCanvasTabId === tab.id) {
            setCanvasEditorValue(d.content);
            canvasEditor.setOption('mode', getCanvasLang(name));
          }
        }
        tab.dirty = false;
      }
	    } catch {}
	    if (!canvasOpen) toggleCanvas();
	    canvasOpenTab(tab.id);
	    await ensureCanvasTreeFocusedForFile(diskPath);
	    const tree = document.getElementById('canvas-project-tree');
	    if (tree && canvasWorkspaceTree.length) tree.innerHTML = canvasRenderWorkspaceTree(canvasWorkspaceTree, 0);
	    return;
	  }
  try {
    const r = await fetch(`/api/canvas/file?path=${encodeURIComponent(diskPath)}`);
    const d = await r.json();
    if (!d.success) { addProcessEntry('error', `Canvas: could not load ${diskPath}. ${d.error}`); return; }
    const id = 'ctab_' + Math.random().toString(36).slice(2);
    const ext = name.split('.').pop().toLowerCase();
    if (d.isImage) {
      const dataUrl = `data:${d.mimeType};base64,${d.base64}`;
      canvasTabs.push({
        id, name, content: dataUrl, savedContent: dataUrl,
        diskPath, dirty: false,
        mode: 'preview',
        language: 'null',
        isImage: true,
        mimeType: d.mimeType,
      });
    } else if (d.isBinary) {
      canvasTabs.push({
        id, name, content: '', savedContent: '',
        diskPath, dirty: false,
        mode: 'preview',
        language: 'null',
        isBinary: true,
        mimeType: d.mimeType,
        ext: d.ext || ext,
        size: d.size || 0,
      });
    } else {
      const autoPreview = ext === 'html' || ext === 'htm' || ext === 'md';
      canvasTabs.push({
        id, name, content: d.content, savedContent: d.content,
        diskPath, dirty: false,
        mode: autoPreview ? 'preview' : 'code',
        language: getCanvasLang(name),
      });
    }
    if (!canvasOpen) toggleCanvas();
    canvasOpenTab(id);
    canvasNotifyOpen(diskPath);
    addProcessEntry('info', `Canvas: opened ${diskPath}`);
    const tree = document.getElementById('canvas-project-tree');
    if (tree && canvasWorkspaceTree.length) tree.innerHTML = canvasRenderWorkspaceTree(canvasWorkspaceTree, 0);
    persistActiveChat();
  } catch (e) {
    addProcessEntry('error', `Canvas: fetch error. ${e.message}`);
  }
}

export async function canvasPresentFile(diskPath, label, options = {}) {
  if (!diskPath) return;
  const shouldAutoOpen = options.autoOpen !== false;
  const notifyWhenClosed = options.notifyWhenClosed !== false;
  const markCanvasHasHiddenFile = () => {
    if (canvasOpen || !notifyWhenClosed) return;
    const dot = document.getElementById('canvas-notify-dot');
    if (dot) dot.style.display = 'block';
  };
  const name = label || diskPath.split('/').pop() || diskPath;
  const requestedDiff = String(options.openMode || '').toLowerCase() === 'diff';
  const requestedDiffRoot = String(options.diffRoot || '').trim();
  const applyRequestedOpenMode = (candidate) => {
    if (!candidate || !requestedDiff) return;
    candidate.diffSessionId = options.diffSessionId || window.activeChatSessionId || '';
    candidate.openMode = 'diff';
    candidate.diffAvailable = true;
    candidate.diffView = String(options.diffView || candidate.diffView || 'turn');
    if (requestedDiffRoot) candidate.diffRoot = requestedDiffRoot;
  };
  const requestedOpenMode = requestedDiff
    ? { openMode: 'diff', diffSessionId:options.diffSessionId || window.activeChatSessionId || '', diffAvailable: true, diffView: String(options.diffView || 'turn'), ...(requestedDiffRoot ? { diffRoot: requestedDiffRoot } : {}) }
    : {};
  let tab = canvasTabs.find((candidate) => candidate.diskPath === diskPath);
  if (tab && requestedDiff) {
    // Review the disk comparison; never replace an editor buffer with the disk copy.
    applyRequestedOpenMode(tab); if (!canvasOpen && shouldAutoOpen) toggleCanvas(true); canvasOpenTab(tab.id); return;
  }
  if (tab) {
    try {
      const response = await fetch(`/api/canvas/file?path=${encodeURIComponent(diskPath)}`);
      const data = await response.json();
      if (data.success) {
        tab.inWorkspace = data.inWorkspace !== false;
        if (tab.inWorkspace) tab.workspacePath = diskPath;
        else if (!tab.originalPath) tab.originalPath = diskPath;
        if (data.isImage) {
          const dataUrl = `data:${data.mimeType};base64,${data.base64}`;
          tab.content = dataUrl;
          tab.savedContent = dataUrl;
          tab.isImage = true;
          tab.isBinary = false;
          tab.mimeType = data.mimeType;
        } else if (data.isBinary) {
          tab.content = '';
          tab.savedContent = '';
          tab.isImage = false;
          tab.isBinary = true;
          tab.mimeType = data.mimeType;
          tab.ext = data.ext || (name.split('.').pop() || '').toLowerCase();
          tab.size = data.size || 0;
          tab.mode = 'preview';
        } else {
          tab.content = data.content;
          tab.savedContent = data.content;
          tab.isImage = false;
          tab.isBinary = false;
          tab.mode = (name.endsWith('.html') || name.endsWith('.htm') || name.endsWith('.md')) ? 'preview' : 'code';
          if (canvasEditor && activeCanvasTabId === tab.id) {
            setCanvasEditorValue(data.content);
            canvasEditor.setOption('mode', getCanvasLang(name));
          }
        }
        tab.dirty = false;
      }
    } catch {}
    applyRequestedOpenMode(tab);
    if (!canvasOpen && shouldAutoOpen) toggleCanvas();
    else markCanvasHasHiddenFile();
    canvasOpenTab(tab.id);
    if (!options.skipTreeFocus) await ensureCanvasTreeFocusedForFile(diskPath);
    const tree = document.getElementById('canvas-project-tree');
    if (tree && canvasWorkspaceTree.length) tree.innerHTML = canvasRenderWorkspaceTree(canvasWorkspaceTree, 0);
    return;
  }
  try {
    const response = await fetch(`/api/canvas/file?path=${encodeURIComponent(diskPath)}`);
    const data = await response.json();
    if (!data.success) {
      if (response.status === 403 && /allowed directories/i.test(String(data.error || ''))) {
        try {
          const added = await promptAllowCanvasDirectory(diskPath);
          if (added) {
            await canvasPresentFile(diskPath, label, options);
            return;
          }
        } catch (err) {
          showToast(`Could not add allowed directory`, err.message || 'Unknown error', 'error');
        }
      }
      addProcessEntry('error', `Canvas: could not load ${diskPath} - ${data.error}`);
      return;
    }
    const id = 'ctab_' + Math.random().toString(36).slice(2);
    const ext = name.split('.').pop().toLowerCase();
    const inWorkspace = data.inWorkspace !== false;
    const canvasPathMeta = {
      inWorkspace,
      workspacePath: inWorkspace ? diskPath : '',
      originalPath: inWorkspace ? '' : diskPath,
    };
    if (data.isImage) {
      const dataUrl = `data:${data.mimeType};base64,${data.base64}`;
      canvasTabs.push({
        id, name, content: dataUrl, savedContent: dataUrl,
        diskPath, dirty: false,
        ...canvasPathMeta,
        ...requestedOpenMode,
        mode: 'preview',
        language: 'null',
        isImage: true,
        mimeType: data.mimeType,
      });
    } else if (data.isBinary) {
      canvasTabs.push({
        id, name, content: '', savedContent: '',
        diskPath, dirty: false,
        ...canvasPathMeta,
        ...requestedOpenMode,
        mode: 'preview',
        language: 'null',
        isBinary: true,
        mimeType: data.mimeType,
        ext: data.ext || ext,
        size: data.size || 0,
      });
    } else {
      const autoPreview = ext === 'html' || ext === 'htm' || ext === 'md';
      canvasTabs.push({
        id, name, content: data.content, savedContent: data.content,
        diskPath, dirty: false,
        ...canvasPathMeta,
        ...requestedOpenMode,
        mode: autoPreview ? 'preview' : 'code',
        language: getCanvasLang(name),
      });
    }
    if (!canvasOpen && shouldAutoOpen) toggleCanvas();
    else markCanvasHasHiddenFile();
    canvasOpenTab(id);
    if (!options.skipTreeFocus) await ensureCanvasTreeFocusedForFile(diskPath);
    canvasNotifyOpen(diskPath);
    addProcessEntry('info', `Canvas: opened ${diskPath}`);
    const tree = document.getElementById('canvas-project-tree');
    if (tree && canvasWorkspaceTree.length) tree.innerHTML = canvasRenderWorkspaceTree(canvasWorkspaceTree, 0);
    persistActiveChat();
  } catch (err) {
    addProcessEntry('error', `Canvas: fetch error - ${err.message}`);
  }
}

async function canvasClearProjectRoot() {
  try {
    const saved = await persistCanvasProjectRoot('', '');
    setCanvasProjectState(saved?.projectRoot, saved?.projectLabel);
    canvasWorkspaceTree = [];
    canvasWorkspaceRootPath = '';
    canvasFolderExpanded.clear();
    await canvasLoadWorkspaceFiles();
    const activeTab = canvasTabs.find((tab) => tab.id === activeCanvasTabId) || null;
    applyCanvasViewMode(activeTab?.mode || 'code', activeTab);
    canvasRenderTabs();
    addProcessEntry('info', 'Canvas: returned to the full workspace browser.');
  } catch (err) {
    showToast(`Could not clear project root: ${err.message}`, 'error');
  }
}

function toggleCanvasWorkspaceSidebar() {
  canvasBrowserCollapsed = !canvasBrowserCollapsed;
  updateCanvasWorkspaceChrome();
}

function toggleCanvasFolder(folderPath) {
  const nextPath = normalizeCanvasPath(folderPath);
  if (!nextPath) return;
  if (canvasFolderExpanded.has(nextPath)) canvasFolderExpanded.delete(nextPath);
  else { canvasFolderExpanded.add(nextPath); loadLazyFolder(canvasWorkspaceTree, nextPath, () => canvasRenderWorkspaceTree(canvasWorkspaceTree, 0)); }
  const tree = document.getElementById('canvas-project-tree');
  if (tree) tree.innerHTML = canvasRenderWorkspaceTree(canvasWorkspaceTree, 0);
}

async function canvasUseFolderAsProject(folderPath, folderName, ev) {
  if (ev) ev.stopPropagation();
  try {
    const saved = await persistCanvasProjectRoot(folderPath, folderName || getCanvasProjectDisplayName(folderPath));
    setCanvasProjectState(saved?.projectRoot, saved?.projectLabel);
    canvasFolderExpanded.clear();
    await canvasLoadWorkspaceFiles(saved?.projectRoot);
    addProcessEntry('info', `Canvas: project root set to ${saved?.projectLabel || folderName || folderPath}.`);
  } catch (err) {
    showToast(`Could not set project root: ${err.message}`, 'error');
  }
}

// Load workspace file list. Callers can opt into expanding the browser panel.
export async function canvasLoadWorkspaceFiles(rootOverride = null, options = {}) {
  const tree = document.getElementById('canvas-project-tree');
  if (!tree) return;
  tree.innerHTML = '<div style="padding:12px;color:var(--muted);font-size:11px">Loading…</div>';
  try {
    const sid = String(window.activeChatSessionId || window.agentSessionId || '').trim();
    const qs = new URLSearchParams();
    if (sid) qs.set('sessionId', sid);
    if (rootOverride) qs.set('root', normalizeCanvasPath(rootOverride));
    const d = await canvasListPages(qs);
    if (!d.success) { tree.innerHTML = `<div style="padding:12px;color:var(--err)">${escHtml(d.error)}</div>`; return; }
    const nextRoot = normalizeCanvasPath(d.rootAbsPath || d.rootPath || '');
    canvasFolderExpanded.clear();
    canvasWorkspaceRootPath = nextRoot;
    canvasWorkspaceTree = Array.isArray(d.files) ? d.files : [];
    if (d.projectRoot || canvasProjectRoot) {
      setCanvasProjectState(d.projectRoot || canvasProjectRoot, d.projectLabel || canvasProjectLabel, {
        persist: false,
        expandBrowser: options.expandBrowser === true,
      });
    } else {
      updateCanvasWorkspaceChrome();
    }
    tree.innerHTML = canvasRenderWorkspaceTree(canvasWorkspaceTree, 0);
    updateCanvasWorkspaceChrome();
  } catch (e) {
    tree.innerHTML = `<div style="padding:12px;color:var(--err)">${escHtml(e.message)}</div>`;
  }
}

function canvasHideFileBrowser() {
  canvasBrowserCollapsed = true;
  updateCanvasWorkspaceChrome();
}

function canvasRenderFileTree(nodes, depth) {
  if (!Array.isArray(nodes) || !nodes.length) return '';
  const icons = { html:'\uD83D\uDCC4', htm:'\uD83D\uDCC4', md:'\uD83D\uDCDD', ts:'\uD83D\uDCBB', js:'\uD83D\uDCBB', json:'{ }', css:'\uD83C\uDFA8', py:'\uD83D\uDC0D', txt:'\uD83D\uDCCB', sh:'\u25BA' };
  let html = '';
  const sorted = [...nodes].sort((a, b) => {
    if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  for (const node of sorted) {
    const pad = depth * 12;
    if (node.type === 'dir') {
      html += `<div class="canvas-file-tree-dir" style="padding-left:${pad + 12}px">📁 ${escHtml(node.name)}</div>`;
      if (node.children && node.children.length) html += canvasRenderFileTree(node.children, depth + 1);
    } else {
      const ext = node.name.split('.').pop().toLowerCase();
      const icon = icons[ext] || '\uD83D\uDCC4';
      html += `<div class="canvas-file-tree-item" style="padding-left:${pad + 12}px" onclick="canvasPresentFile('${escHtml(node.path).replace(/'/g, '\\&apos;')}', '${escHtml(node.name).replace(/'/g, '\\&apos;')}')">${icon} ${escHtml(node.name)}</div>`;
    }
  }
  return html;
}

export function canvasRenderWorkspaceTree(nodes, depth) {
  if (!Array.isArray(nodes) || !nodes.length) return '';
  const icons = { html:'\uD83D\uDCC4', htm:'\uD83D\uDCC4', md:'\uD83D\uDCDD', ts:'\uD83D\uDCBB', js:'\uD83D\uDCBB', json:'{ }', css:'\uD83C\uDFA8', py:'\uD83D\uDC0D', txt:'\uD83D\uDCCB', sh:'\u25BA' };
  const sorted = [...nodes].sort((a, b) => {
    if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  return sorted.map((node) => {
    const pad = depth * 12;
    if (node.type === 'dir') {
      const folderPath = normalizeCanvasPath(node.path);
      const isOpen = canvasFolderExpanded.has(folderPath);
      const isProjectRoot = !!canvasProjectRoot && normalizeCanvasPath(canvasProjectRoot) === folderPath;
      return `
        <div>
          <div class="canvas-file-tree-dir" style="display:flex;align-items:center;gap:6px;padding:7px 8px;padding-left:${pad + 12}px;border-radius:8px;cursor:pointer;background:${isProjectRoot ? 'rgba(214,183,94,0.14)' : 'transparent'}" onclick="toggleCanvasFolder('${escHtml(folderPath).replace(/'/g, '\\&apos;')}')">
            <span style="color:var(--muted);font-size:10px;width:10px;flex-shrink:0">${isOpen ? '▼' : '▶'}</span>
            <span>📁</span>
            <span style="flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:${isProjectRoot ? '800' : '700'}">${escHtml(node.name)}</span>
            ${isProjectRoot ? `<span style="font-size:10px;color:#f0d98b;font-weight:800">ROOT</span>` : `<button onclick="canvasUseFolderAsProject('${escHtml(folderPath).replace(/'/g, '\\&apos;')}', '${escHtml(node.name).replace(/'/g, '\\&apos;')}', event)" style="border:1px solid var(--line);background:var(--panel);color:var(--muted);border-radius:6px;padding:1px 6px;font-size:10px;cursor:pointer">Use</button>`}
          </div>
          ${lazyFolderRow(node, isOpen, pad)}
          ${isOpen && node.children && node.children.length ? `<div style="margin-left:${pad + 18}px;border-left:1px solid rgba(255,255,255,0.08)">${canvasRenderWorkspaceTree(node.children, depth + 1)}</div>` : ''}
        </div>`;
    }
    const ext = node.name.split('.').pop().toLowerCase();
    const icon = icons[ext] || '\uD83D\uDCC4';
    const filePath = normalizeCanvasPath(node.path);
    const isActive = canvasTabs.some((tab) => normalizeCanvasPath(tab.diskPath) === filePath);
    return `<div class="canvas-file-tree-item" style="padding:7px 8px;padding-left:${pad + 12}px;border-radius:8px;cursor:pointer;background:${isActive ? 'rgba(214,183,94,0.14)' : 'transparent'}" onclick="canvasPresentFile('${escHtml(filePath).replace(/'/g, '\\&apos;')}', '${escHtml(node.name).replace(/'/g, '\\&apos;')}')">${icon} ${escHtml(node.name)}</div>`;
  }).join('');
}
window.canvasDownloadFile = canvasDownloadFile;
window.refreshOpenCanvasFiles = refreshOpenCanvasFiles;
window.canvasInitDrop = canvasInitDrop;
window.canvasPickFiles = canvasPickFiles;
window.canvasPickFolder = canvasPickFolder;
window.canvasHandleFileInput = canvasHandleFileInput;
window.canvasHandleFolderInput = canvasHandleFolderInput;
window.canvasNotifyOpen = canvasNotifyOpen;
window.canvasNotifyClose = canvasNotifyClose;
window.canvasPresentFile = canvasPresentFile;
window.canvasClearProjectRoot = canvasClearProjectRoot;
window.canvasLoadWorkspaceFiles = canvasLoadWorkspaceFiles;
window.canvasHideFileBrowser = canvasHideFileBrowser;
window.toggleCanvasWorkspaceSidebar = toggleCanvasWorkspaceSidebar;
window.toggleCanvasFolder = toggleCanvasFolder;
window.canvasUseFolderAsProject = canvasUseFolderAsProject;
window.canvasRenderFileTree = canvasRenderFileTree;
window.canvasRenderWorkspaceTree = canvasRenderWorkspaceTree;

// Imports are read-only bindings, so other modules change this state through its owner.
export function setCanvasBrowserCollapsed(value) { return (canvasBrowserCollapsed = value); }
export function setCanvasWorkspaceRootPath(value) { return (canvasWorkspaceRootPath = value); }
export function setCanvasWorkspaceTree(value) { return (canvasWorkspaceTree = value); }
