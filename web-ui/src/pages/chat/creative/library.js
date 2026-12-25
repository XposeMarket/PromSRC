// Element libraries, presets and saved assets.
import { showToast } from '../../../utils.js';
import {
  captureCreativeSnapshot, commitCreativeHistorySnapshot, creativeSceneDoc, ensureCreativeSceneForMode,
  getStructuredCreativeModeLabel, isCreativePlaybackActive, isStructuredCreativeMode, restoreCreativeSnapshot,
  setCreativeSceneDoc, setCreativeSelection, stopCreativePlayback,
} from './scene-state.js';
import {
  createSceneDocument, executeSceneGraphOps, getCreativeAnimationPresetCatalog, getCreativeElementLibrary,
  getCreativeLibraryPackCatalog, getEnabledCreativeLibraryIds, setCreativeLibraryRuntimePacks,
} from './scene-graph.js';
import { addProcessEntry } from '../runtime.js';
import { applySessionCreativeMode, normalizeCreativeMode, persistCreativeMode } from './mode.js';
import { persistActiveChat } from '../session/session-switch.js';
import { canvasProjectRoot, setCanvasProjectState } from '../canvas/project.js';
import { canvasLoadWorkspaceFiles } from '../canvas/workspace-files.js';
import { openInFileLocation } from '../messages/file-changes.js';
import { activeCreativeStageGesture, activeCreativeTimelineGesture, endCreativeStageGesture, endCreativeTimelineGesture } from './stage-gestures.js';
import {
  buildCreativeArtifactTimestamp, ensureCreativeStorageRootVisible, getActiveCreativeSessionId, getCreativeArtifactStem,
  getCreativeWorkspaceLabel, persistCreativeSceneSnapshot,
} from './export.js';
import { normalizeCanvasPath } from '../canvas/paths.js';
import { renderCreativeWorkspace } from './workspace-legacy.js';
import { applyCreativeAddAssetCommand } from './commands.js';

export let creativeSceneSavePending = false;
let creativeAssetsRequestToken = 0;
export let creativeAssetsState = {
  key: '',
  sessionId: '',
  mode: null,
  storageRoot: '',
  storageRootRelative: '',
  usesProjectRoot: false,
  renderJobsDir: '',
  renderJobsDirRelative: '',
  scenes: [],
  renderJobs: [],
  exports: [],
  indexedAssets: [],
  counts: { scenes: 0, exports: 0, jobs: 0, indexedAssets: 0 },
  loadedAt: 0,
  loading: false,
  error: '',
};
let creativeLibrariesRequestToken = 0;
export let creativeLibrariesState = {
  key: '',
  sessionId: '',
  mode: null,
  storageRoot: '',
  storageRootRelative: '',
  usesProjectRoot: false,
  librariesDir: '',
  librariesDirRelative: '',
  libraries: [],
  customPacks: [],
  enabledLibraryIds: [],
  loadedAt: 0,
  loading: false,
  error: '',
};
export let creativeLibraryImportDraft = {
  manifestText: '',
  sourceUrl: '',
  fileName: '',
};
let creativeLibraryBrowserState = {
  query: '',
  libraryId: '__all__',
};
export let creativePresetBrowserState = {
  query: '',
  libraryId: '__all__',
};
export let creativeLibraryNavTab = null;
export let creativeLibraryActiveCategory = null;
export let creativeIconifySearch = { query: '', results: [], loading: false, error: '' };

export function formatCreativeAssetBytes(size) {
  const fileSize = Math.max(0, Number(size) || 0);
  if (fileSize >= 1024 * 1024) return `${(fileSize / (1024 * 1024)).toFixed(2)} MB`;
  if (fileSize >= 1024) return `${(fileSize / 1024).toFixed(1)} KB`;
  return `${fileSize} bytes`;
}

export function formatCreativeAssetTimestamp(value) {
  const date = new Date(value || '');
  if (Number.isNaN(date.getTime())) return 'Unknown time';
  return date.toLocaleString([], {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

export function describeCreativeSceneAssetSummary(entry) {
  const summary = entry?.summary && typeof entry.summary === 'object' ? entry.summary : null;
  const parts = [];
  if (Number.isFinite(Number(summary?.width)) && Number.isFinite(Number(summary?.height))) {
    parts.push(`${Number(summary.width)} x ${Number(summary.height)}`);
  }
  if (Number.isFinite(Number(summary?.elementCount))) {
    parts.push(`${Number(summary.elementCount)} elements`);
  }
  if (Number(summary?.animatedCount) > 0) {
    parts.push(`${Number(summary.animatedCount)} animated`);
  }
  return parts.join(' | ') || 'Scene snapshot';
}

function getCreativeAssetsRequestKey(mode = window.currentCreativeMode) {
  const sessionId = getActiveCreativeSessionId();
  const normalizedMode = normalizeCreativeMode(mode);
  const root = normalizeCanvasPath(canvasProjectRoot || '');
  return `${sessionId}::${normalizedMode}::${root}`;
}

function syncCreativeLibrariesFromPayload(payload, options = {}) {
  const sessionId = String(options.sessionId || getActiveCreativeSessionId() || '').trim();
  const normalizedMode = normalizeCreativeMode(options.mode || window.currentCreativeMode);
  const requestKey = String(options.key || `${sessionId}::${normalizedMode}::${normalizeCanvasPath(options.root || canvasProjectRoot || '')}`);
  const customPacks = Array.isArray(payload?.customPacks) ? payload.customPacks : [];
  setCreativeLibraryRuntimePacks(customPacks);
  const libraryCatalog = Array.isArray(payload?.libraries) && payload.libraries.length
    ? payload.libraries
    : getCreativeLibraryPackCatalog(customPacks).map((pack) => ({ ...pack, enabled: !!pack.defaultEnabled, source: pack.source || 'builtin' }));
  creativeLibrariesState = {
    key: requestKey,
    sessionId,
    mode: normalizedMode,
    storageRoot: normalizeCanvasPath(payload?.storageRoot || creativeLibrariesState.storageRoot || ''),
    storageRootRelative: normalizeCanvasPath(payload?.storageRootRelative || creativeLibrariesState.storageRootRelative || ''),
    usesProjectRoot: payload?.usesProjectRoot === true,
    librariesDir: normalizeCanvasPath(payload?.librariesDir || creativeLibrariesState.librariesDir || ''),
    librariesDirRelative: normalizeCanvasPath(payload?.librariesDirRelative || creativeLibrariesState.librariesDirRelative || ''),
    libraries: libraryCatalog,
    customPacks: customPacks.slice(),
    enabledLibraryIds: Array.isArray(payload?.enabledLibraryIds) ? payload.enabledLibraryIds.map((id) => String(id || '').trim().toLowerCase()).filter(Boolean) : getEnabledCreativeLibraryIds([]),
    loadedAt: Date.now(),
    loading: false,
    error: '',
  };
  if (window.prometheusCreativeCore && typeof window.prometheusCreativeCore === 'object') {
    window.prometheusCreativeCore.libraryPacks = getCreativeLibraryPackCatalog(customPacks);
    window.prometheusCreativeCore.elementLibrary = getCreativeElementLibrary(creativeLibrariesState.enabledLibraryIds);
    window.prometheusCreativeCore.enabledLibraryIds = getActiveCreativeLibraryIds();
  }
}

function getCreativeLibrariesRequestKey(mode = window.currentCreativeMode) {
  return getCreativeAssetsRequestKey(mode);
}

export function getActiveCreativeLibraryIds() {
  return getEnabledCreativeLibraryIds(Array.isArray(creativeLibrariesState.enabledLibraryIds) ? creativeLibrariesState.enabledLibraryIds : []);
}

export function getActiveCreativeElementLibrary() {
  return getCreativeElementLibrary(getActiveCreativeLibraryIds());
}

export function getActiveCreativeAnimationPresetCatalog(elementType = '') {
  return getCreativeAnimationPresetCatalog(getActiveCreativeLibraryIds(), elementType);
}

export function getCreativeLibraryPackCatalogState() {
  return Array.isArray(creativeLibrariesState.libraries) && creativeLibrariesState.libraries.length
    ? creativeLibrariesState.libraries
    : getCreativeLibraryPackCatalog(Array.isArray(creativeLibrariesState.customPacks) ? creativeLibrariesState.customPacks : []);
}

export function getCreativeLibraryPackMap() {
  const map = new Map();
  getCreativeLibraryPackCatalogState().forEach((pack) => {
    if (pack?.id) map.set(String(pack.id).trim().toLowerCase(), pack);
  });
  return map;
}

function normalizeCreativeBrowserQuery(value) {
  return String(value || '').trim().toLowerCase();
}

export function getFilteredCreativeLibrarySections() {
  const packMap = getCreativeLibraryPackMap();
  const activeLibrary = getActiveCreativeElementLibrary();
  const query = normalizeCreativeBrowserQuery(creativeLibraryBrowserState.query);
  const selectedLibrary = String(creativeLibraryBrowserState.libraryId || '__all__').trim().toLowerCase() || '__all__';
  const sections = Object.entries(activeLibrary).map(([section, items]) => {
    const filteredItems = (Array.isArray(items) ? items : []).filter((item) => {
      const itemLibraryId = String(item?.libraryId || '').trim().toLowerCase();
      const pack = itemLibraryId ? packMap.get(itemLibraryId) : null;
      const packLabel = String(pack?.label || item?.libraryId || '').trim();
      if (selectedLibrary === '__builtin__' && String(pack?.source || 'builtin') === 'custom') return false;
      if (selectedLibrary === '__custom__' && String(pack?.source || 'builtin') !== 'custom') return false;
      if (!selectedLibrary.startsWith('__') && itemLibraryId !== selectedLibrary) return false;
      if (!query) return true;
      const haystack = [
        section,
        item?.label,
        item?.kind,
        item?.type,
        item?.libraryId,
        packLabel,
        item?.meta?.iconName,
        item?.meta?.shape,
        item?.meta?.component,
        item?.meta?.content,
      ].map((value) => String(value || '').toLowerCase()).join(' ');
      return haystack.includes(query);
    }).map((item) => {
      const itemLibraryId = String(item?.libraryId || '').trim().toLowerCase();
      return {
        ...item,
        pack: itemLibraryId ? packMap.get(itemLibraryId) || null : null,
      };
    });
    return {
      section,
      items: filteredItems,
    };
  }).filter((entry) => entry.items.length);
  const totalItems = sections.reduce((sum, entry) => sum + entry.items.length, 0);
  const matchedLibraryIds = [...new Set(sections.flatMap((entry) => entry.items.map((item) => String(item?.libraryId || '').trim().toLowerCase()).filter(Boolean)))];
  return {
    sections,
    totalItems,
    matchedLibraryIds,
  };
}

export function getFilteredCreativePresetCatalog(elementType = '') {
  const packMap = getCreativeLibraryPackMap();
  const presetCatalog = getActiveCreativeAnimationPresetCatalog(elementType);
  const query = normalizeCreativeBrowserQuery(creativePresetBrowserState.query);
  const selectedLibrary = String(creativePresetBrowserState.libraryId || '__all__').trim().toLowerCase() || '__all__';
  const filtered = presetCatalog.filter((preset) => {
    const libraryId = String(preset?.libraryId || '').trim().toLowerCase();
    const pack = libraryId ? packMap.get(libraryId) : null;
    const packLabel = String(pack?.label || libraryId || '').trim();
    if (selectedLibrary === '__builtin__' && String(pack?.source || 'builtin') === 'custom') return false;
    if (selectedLibrary === '__custom__' && String(pack?.source || 'builtin') !== 'custom') return false;
    if (!selectedLibrary.startsWith('__') && libraryId !== selectedLibrary) return false;
    if (!query) return true;
    const haystack = [
      preset?.id,
      preset?.label,
      preset?.libraryId,
      packLabel,
      ...(Array.isArray(preset?.targets) ? preset.targets : []),
    ].map((value) => String(value || '').toLowerCase()).join(' ');
    return haystack.includes(query);
  }).map((preset) => {
    const libraryId = String(preset?.libraryId || '').trim().toLowerCase();
    return {
      ...preset,
      pack: libraryId ? packMap.get(libraryId) || null : null,
    };
  });
  const grouped = filtered.reduce((acc, preset) => {
    const libraryId = String(preset?.libraryId || 'unassigned').trim().toLowerCase() || 'unassigned';
    if (!acc[libraryId]) acc[libraryId] = [];
    acc[libraryId].push(preset);
    return acc;
  }, {});
  const groups = Object.entries(grouped).map(([libraryId, presets]) => ({
    libraryId,
    pack: presets[0]?.pack || packMap.get(libraryId) || null,
    presets,
  }));
  return {
    presets: filtered,
    groups,
  };
}

function canvasSetCreativeLibraryNavTab(tab) {
  const next = String(tab || '').trim().toLowerCase() || null;
  creativeLibraryNavTab = (creativeLibraryNavTab === next) ? null : next;
  renderCreativeWorkspace({ skipStageRender: true });
}

function canvasSetCreativeLibraryCategory(cat) {
  creativeLibraryActiveCategory = cat ? String(cat).trim().toLowerCase() : null;
  renderCreativeWorkspace({ skipStageRender: true });
}

let _iconifyDebounceTimer = null;
async function canvasSearchIconify(query) {
  const q = String(query || '').trim();
  // Update query state immediately but don't re-render — that would blow away the input/focus.
  creativeIconifySearch.query = q;
  if (_iconifyDebounceTimer) { clearTimeout(_iconifyDebounceTimer); _iconifyDebounceTimer = null; }
  if (!q) {
    creativeIconifySearch = { query: '', results: [], loading: false, error: '' };
    renderCreativeWorkspace({ skipStageRender: true });
    refocusIconifySearchInput();
    return;
  }
  _iconifyDebounceTimer = setTimeout(async () => {
    creativeIconifySearch = { query: q, results: creativeIconifySearch.results, loading: true, error: '' };
    renderCreativeWorkspace({ skipStageRender: true });
    refocusIconifySearchInput();
    try {
      const res = await fetch(`https://api.iconify.design/search?query=${encodeURIComponent(q)}&limit=64`);
      const data = await res.json();
      creativeIconifySearch = { query: q, results: Array.isArray(data.icons) ? data.icons : [], loading: false, error: '' };
    } catch (err) {
      creativeIconifySearch = { ...creativeIconifySearch, loading: false, error: 'Search failed. Check connection.' };
    }
    renderCreativeWorkspace({ skipStageRender: true });
    refocusIconifySearchInput();
  }, 280);
}

function refocusIconifySearchInput() {
  setTimeout(() => {
    const input = document.querySelector('#canvas-creative-library input[type="search"]');
    if (input && document.activeElement !== input) {
      input.focus();
      const len = input.value.length;
      try { input.setSelectionRange(len, len); } catch {}
    }
  }, 0);
}

function canvasAddIconifyIcon(iconName) {
  const name = String(iconName || '').trim();
  if (!name) return;
  ensureCreativeSceneForMode(window.currentCreativeMode);
  const nextZ = creativeSceneDoc.elements.length;
  const baseX = 96 + (creativeSceneDoc.elements.length % 4) * 56;
  const baseY = 120 + (creativeSceneDoc.elements.length % 5) * 44;
  const patch = { op: 'add', type: 'icon', x: baseX, y: baseY, width: 84, height: 84, zIndex: nextZ, meta: { iconName: name, color: '#111827' } };
  const nextDoc = executeSceneGraphOps(creativeSceneDoc, [patch]);
  const added = nextDoc.elements[nextDoc.elements.length - 1];
  setCreativeSceneDoc(nextDoc, { render: false, recordHistory: true });
  setCreativeSelection(added?.id || null, { render: false });
  renderCreativeWorkspace();
}

function canvasSetCreativeLibraryBrowserField(field, value) {
  const key = String(field || '').trim();
  if (!key) return;
  creativeLibraryBrowserState = {
    ...creativeLibraryBrowserState,
    [key]: String(value || ''),
  };
  renderCreativeWorkspace();
}

function canvasSetCreativePresetBrowserField(field, value) {
  const key = String(field || '').trim();
  if (!key) return;
  creativePresetBrowserState = {
    ...creativePresetBrowserState,
    [key]: String(value || ''),
  };
  renderCreativeWorkspace();
}

export function ensureCreativeLibrariesHydrated(mode = window.currentCreativeMode) {
  const normalizedMode = normalizeCreativeMode(mode);
  const sessionId = getActiveCreativeSessionId();
  if (!sessionId || !isStructuredCreativeMode(normalizedMode)) return;
  const requestKey = getCreativeLibrariesRequestKey(normalizedMode);
  if (creativeLibrariesState.loading && creativeLibrariesState.key === requestKey) return;
  if (creativeLibrariesState.key === requestKey && creativeLibrariesState.loadedAt && !creativeLibrariesState.error) return;
  loadCreativeLibraries({ mode: normalizedMode, silent: true, renderStart: false }).catch(() => {});
}

export async function loadCreativeLibraries(options = {}) {
  const sessionId = getActiveCreativeSessionId();
  const normalizedMode = normalizeCreativeMode(options.mode || window.currentCreativeMode);
  if (!sessionId || !isStructuredCreativeMode(normalizedMode)) {
    creativeLibrariesState = {
      key: '',
      sessionId: '',
      mode: null,
      storageRoot: '',
      storageRootRelative: '',
      usesProjectRoot: false,
      librariesDir: '',
      librariesDirRelative: '',
      libraries: [],
      customPacks: [],
      enabledLibraryIds: [],
      loadedAt: 0,
      loading: false,
      error: '',
    };
    setCreativeLibraryRuntimePacks([]);
    if (window.prometheusCreativeCore && typeof window.prometheusCreativeCore === 'object') {
      window.prometheusCreativeCore.libraryPacks = getCreativeLibraryPackCatalog([]);
      window.prometheusCreativeCore.elementLibrary = getCreativeElementLibrary([]);
      window.prometheusCreativeCore.enabledLibraryIds = getEnabledCreativeLibraryIds([]);
    }
    return null;
  }
  const rootHint = normalizeCanvasPath(options.root || canvasProjectRoot || '');
  const requestKey = `${sessionId}::${normalizedMode}::${rootHint}`;
  if (!options.force) {
    if (creativeLibrariesState.loading && creativeLibrariesState.key === requestKey) return creativeLibrariesState;
    if (creativeLibrariesState.key === requestKey && creativeLibrariesState.loadedAt && !creativeLibrariesState.error) return creativeLibrariesState;
  }
  creativeLibrariesState = {
    ...creativeLibrariesState,
    key: requestKey,
    sessionId,
    mode: normalizedMode,
    loading: true,
    error: '',
  };
  if (options.renderStart !== false) renderCreativeWorkspace();
  const requestToken = ++creativeLibrariesRequestToken;
  try {
    const params = new URLSearchParams({ sessionId });
    if (rootHint) params.set('root', rootHint);
    const response = await fetch(`/api/canvas/creative-libraries?${params.toString()}`);
    const data = await response.json().catch(() => ({}));
    if (!response.ok || data?.success === false) {
      throw new Error(data?.error || `HTTP ${response.status}`);
    }
    if (requestToken !== creativeLibrariesRequestToken) return creativeLibrariesState;
    syncCreativeLibrariesFromPayload(data, { sessionId, mode: normalizedMode, key: requestKey, root: rootHint });
    return creativeLibrariesState;
  } catch (err) {
    if (requestToken !== creativeLibrariesRequestToken) return null;
    creativeLibrariesState = {
      ...creativeLibrariesState,
      key: requestKey,
      sessionId,
      mode: normalizedMode,
      loading: false,
      error: String(err?.message || err || 'Could not load creative libraries.'),
    };
    if (!options.silent) {
      showToast('Could not load creative libraries', creativeLibrariesState.error, 'error');
    }
    return null;
  } finally {
    if (requestToken === creativeLibrariesRequestToken && options.renderEnd !== false) {
      renderCreativeWorkspace();
    }
  }
}

async function canvasToggleCreativeLibraryPack(libraryId, enabled) {
  const sessionId = getActiveCreativeSessionId();
  const mode = normalizeCreativeMode(window.currentCreativeMode);
  const normalizedId = String(libraryId || '').trim().toLowerCase();
  if (!sessionId || !normalizedId || !isStructuredCreativeMode(mode)) return null;
  creativeLibrariesState = {
    ...creativeLibrariesState,
    loading: true,
    error: '',
  };
  renderCreativeWorkspace();
  try {
    const response = await fetch('/api/canvas/creative-libraries', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId,
        mode,
        root: canvasProjectRoot || '',
        libraryId: normalizedId,
        enabled: enabled !== false,
      }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || data?.success === false) {
      throw new Error(data?.error || `HTTP ${response.status}`);
    }
    syncCreativeLibrariesFromPayload(data, {
      sessionId,
      mode,
      key: getCreativeLibrariesRequestKey(mode),
      root: canvasProjectRoot || '',
    });
    showToast(
      enabled !== false ? 'Library installed' : 'Library disabled',
      `${data?.libraries?.find?.((entry) => entry.id === normalizedId)?.label || normalizedId} ${enabled !== false ? 'is now available in the studio.' : 'has been hidden from the studio rail.'}`,
      'success'
    );
    renderCreativeWorkspace();
    persistActiveChat();
    return data;
  } catch (err) {
    creativeLibrariesState = {
      ...creativeLibrariesState,
      loading: false,
      error: String(err?.message || err || 'Could not update creative library.'),
    };
    showToast('Could not update creative library', creativeLibrariesState.error, 'error');
    renderCreativeWorkspace();
    return null;
  }
}

function canvasSetCreativeLibraryImportField(field, value) {
  const key = String(field || '').trim();
  if (!key) return;
  creativeLibraryImportDraft = {
    ...creativeLibraryImportDraft,
    [key]: String(value || ''),
  };
}

function canvasOpenCreativeLibraryManifestFile() {
  const input = document.getElementById('canvas-creative-library-manifest-file');
  if (input instanceof HTMLInputElement) input.click();
}

async function canvasHandleCreativeLibraryManifestFile(event) {
  const input = event?.target;
  const file = input?.files?.[0];
  if (!file) return;
  try {
    const text = await file.text();
    creativeLibraryImportDraft = {
      ...creativeLibraryImportDraft,
      manifestText: text,
      fileName: String(file.name || ''),
    };
    renderCreativeWorkspace();
    showToast('Manifest loaded', `${file.name} is ready to import.`, 'success');
  } catch (err) {
    showToast('Could not read manifest file', String(err?.message || err || 'Unknown file read error'), 'error');
  } finally {
    if (input && typeof input.value === 'string') input.value = '';
  }
}

async function canvasImportCreativeLibraryManifest(source = 'text') {
  const sessionId = getActiveCreativeSessionId();
  const mode = normalizeCreativeMode(window.currentCreativeMode);
  if (!sessionId || !isStructuredCreativeMode(mode)) return null;
  const importMode = String(source || 'text').trim().toLowerCase();
  const manifestText = String(creativeLibraryImportDraft.manifestText || '').trim();
  const sourceUrl = String(creativeLibraryImportDraft.sourceUrl || '').trim();
  if (importMode === 'url' && !sourceUrl) {
    showToast('Manifest URL required', 'Paste a manifest URL before importing.', 'info');
    return null;
  }
  if (importMode !== 'url' && !manifestText) {
    showToast('Manifest JSON required', 'Paste a manifest JSON block or load a local pack file first.', 'info');
    return null;
  }
  creativeLibrariesState = {
    ...creativeLibrariesState,
    loading: true,
    error: '',
  };
  renderCreativeWorkspace();
  try {
    const response = await fetch('/api/canvas/creative-libraries/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId,
        mode,
        root: canvasProjectRoot || '',
        enabled: true,
        sourceUrl: importMode === 'url' ? sourceUrl : '',
        manifestText: importMode === 'url' ? '' : manifestText,
      }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || data?.success === false) {
      throw new Error(data?.error || `HTTP ${response.status}`);
    }
    creativeLibraryImportDraft = {
      manifestText: '',
      sourceUrl: '',
      fileName: '',
    };
    syncCreativeLibrariesFromPayload(data, {
      sessionId,
      mode,
      key: getCreativeLibrariesRequestKey(mode),
      root: canvasProjectRoot || '',
    });
    showToast('Creative pack imported', `${data?.importedLibraryId || 'Custom pack'} is now available in the studio rail.`, 'success');
    renderCreativeWorkspace();
    persistActiveChat();
    return data;
  } catch (err) {
    creativeLibrariesState = {
      ...creativeLibrariesState,
      loading: false,
      error: String(err?.message || err || 'Could not import creative library pack.'),
    };
    showToast('Could not import creative library', creativeLibrariesState.error, 'error');
    renderCreativeWorkspace();
    return null;
  }
}

async function canvasRemoveCreativeLibraryPack(libraryId) {
  const sessionId = getActiveCreativeSessionId();
  const mode = normalizeCreativeMode(window.currentCreativeMode);
  const normalizedId = String(libraryId || '').trim().toLowerCase();
  if (!sessionId || !normalizedId || !isStructuredCreativeMode(mode)) return null;
  const ok = typeof confirm === 'function' ? confirm(`Remove the custom library pack "${normalizedId}" from this creative workspace?`) : true;
  if (!ok) return null;
  creativeLibrariesState = {
    ...creativeLibrariesState,
    loading: true,
    error: '',
  };
  renderCreativeWorkspace();
  try {
    const params = new URLSearchParams({
      sessionId,
      root: canvasProjectRoot || '',
    });
    const response = await fetch(`/api/canvas/creative-libraries/${encodeURIComponent(normalizedId)}?${params.toString()}`, {
      method: 'DELETE',
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || data?.success === false) {
      throw new Error(data?.error || `HTTP ${response.status}`);
    }
    syncCreativeLibrariesFromPayload(data, {
      sessionId,
      mode,
      key: getCreativeLibrariesRequestKey(mode),
      root: canvasProjectRoot || '',
    });
    showToast('Creative pack removed', `${normalizedId} has been removed from the workspace library registry.`, 'success');
    renderCreativeWorkspace();
    persistActiveChat();
    return data;
  } catch (err) {
    creativeLibrariesState = {
      ...creativeLibrariesState,
      loading: false,
      error: String(err?.message || err || 'Could not remove creative library pack.'),
    };
    showToast('Could not remove creative library', creativeLibrariesState.error, 'error');
    renderCreativeWorkspace();
    return null;
  }
}

export function ensureCreativeAssetsHydrated(mode = window.currentCreativeMode) {
  const normalizedMode = normalizeCreativeMode(mode);
  const sessionId = getActiveCreativeSessionId();
  if (!sessionId || !isStructuredCreativeMode(normalizedMode)) return;
  const requestKey = getCreativeAssetsRequestKey(normalizedMode);
  if (creativeAssetsState.loading && creativeAssetsState.key === requestKey) return;
  if (creativeAssetsState.key === requestKey && creativeAssetsState.loadedAt && !creativeAssetsState.error) return;
  loadCreativeAssets({ mode: normalizedMode, silent: true, renderStart: false }).catch(() => {});
}

export async function loadCreativeAssets(options = {}) {
  const sessionId = getActiveCreativeSessionId();
  const normalizedMode = normalizeCreativeMode(options.mode || window.currentCreativeMode);
  if (!sessionId || !isStructuredCreativeMode(normalizedMode)) {
    creativeAssetsState = {
      key: '',
      sessionId: '',
      mode: null,
      storageRoot: '',
      storageRootRelative: '',
      usesProjectRoot: false,
      renderJobsDir: '',
      renderJobsDirRelative: '',
      scenes: [],
      renderJobs: [],
      exports: [],
      counts: { scenes: 0, exports: 0, jobs: 0 },
      loadedAt: 0,
      loading: false,
      error: '',
    };
    creativeLibrariesState = {
      key: '',
      sessionId: '',
      mode: null,
      storageRoot: '',
      storageRootRelative: '',
      usesProjectRoot: false,
      librariesDir: '',
      librariesDirRelative: '',
      libraries: [],
      customPacks: [],
      enabledLibraryIds: [],
      loadedAt: 0,
      loading: false,
      error: '',
    };
    setCreativeLibraryRuntimePacks([]);
    if (window.prometheusCreativeCore && typeof window.prometheusCreativeCore === 'object') {
      window.prometheusCreativeCore.libraryPacks = getCreativeLibraryPackCatalog([]);
      window.prometheusCreativeCore.elementLibrary = getCreativeElementLibrary([]);
      window.prometheusCreativeCore.enabledLibraryIds = getEnabledCreativeLibraryIds([]);
    }
    return null;
  }
  const rootHint = normalizeCanvasPath(options.root || canvasProjectRoot || '');
  const requestKey = `${sessionId}::${normalizedMode}::${rootHint}`;
  if (!options.force) {
    if (creativeAssetsState.loading && creativeAssetsState.key === requestKey) return creativeAssetsState;
    if (creativeAssetsState.key === requestKey && creativeAssetsState.loadedAt && !creativeAssetsState.error) return creativeAssetsState;
  }
  const preserveExisting = creativeAssetsState.key === requestKey;
  creativeAssetsState = {
    ...creativeAssetsState,
    key: requestKey,
    sessionId,
    mode: normalizedMode,
    storageRoot: preserveExisting ? creativeAssetsState.storageRoot : '',
    storageRootRelative: preserveExisting ? creativeAssetsState.storageRootRelative : '',
    usesProjectRoot: preserveExisting ? creativeAssetsState.usesProjectRoot : false,
    renderJobsDir: preserveExisting ? creativeAssetsState.renderJobsDir : '',
    renderJobsDirRelative: preserveExisting ? creativeAssetsState.renderJobsDirRelative : '',
    scenes: preserveExisting ? creativeAssetsState.scenes : [],
    renderJobs: preserveExisting ? creativeAssetsState.renderJobs : [],
    exports: preserveExisting ? creativeAssetsState.exports : [],
    indexedAssets: preserveExisting ? creativeAssetsState.indexedAssets : [],
    counts: preserveExisting ? creativeAssetsState.counts : { scenes: 0, exports: 0, jobs: 0, indexedAssets: 0 },
    loadedAt: preserveExisting ? creativeAssetsState.loadedAt : 0,
    loading: true,
    error: '',
  };
  if (options.renderStart !== false) renderCreativeWorkspace();
  const requestToken = ++creativeAssetsRequestToken;
  try {
    const params = new URLSearchParams({ sessionId });
    if (rootHint) params.set('root', rootHint);
    const response = await fetch(`/api/canvas/creative-assets?${params.toString()}`);
    const data = await response.json().catch(() => ({}));
    if (!response.ok || data?.success === false) {
      throw new Error(data?.error || `HTTP ${response.status}`);
    }
    if (requestToken !== creativeAssetsRequestToken) return creativeAssetsState;
    syncCreativeLibrariesFromPayload(data, { sessionId, mode: normalizedMode, key: requestKey, root: rootHint });
    creativeAssetsState = {
      key: requestKey,
      sessionId,
      mode: normalizedMode,
      storageRoot: normalizeCanvasPath(data?.storageRoot || rootHint || ''),
      storageRootRelative: normalizeCanvasPath(data?.storageRootRelative || ''),
      usesProjectRoot: !!data?.usesProjectRoot,
      renderJobsDir: normalizeCanvasPath(data?.renderJobsDir || ''),
      renderJobsDirRelative: normalizeCanvasPath(data?.renderJobsDirRelative || ''),
      scenes: Array.isArray(data?.sceneEntries) ? data.sceneEntries : [],
      renderJobs: Array.isArray(data?.renderJobEntries) ? data.renderJobEntries : [],
      exports: Array.isArray(data?.exportEntries) ? data.exportEntries : [],
      indexedAssets: Array.isArray(data?.indexedAssets) ? data.indexedAssets : [],
      counts: {
        scenes: Number(data?.counts?.scenes) || (Array.isArray(data?.sceneEntries) ? data.sceneEntries.length : 0),
        jobs: Number(data?.counts?.jobs) || (Array.isArray(data?.renderJobEntries) ? data.renderJobEntries.length : 0),
        exports: Number(data?.counts?.exports) || (Array.isArray(data?.exportEntries) ? data.exportEntries.length : 0),
        indexedAssets: Number(data?.counts?.indexedAssets) || (Array.isArray(data?.indexedAssets) ? data.indexedAssets.length : 0),
      },
      loadedAt: Date.now(),
      loading: false,
      error: '',
    };
    window.prometheusCreativeAssetsState = creativeAssetsState;
    try {
      window.prometheusCreativeEditor?.hydrateCreativeAssets?.(creativeAssetsState);
    } catch (err) {
      console.warn('Could not hydrate Prometheus Video editor assets:', err);
    }
    return creativeAssetsState;
  } catch (err) {
    if (requestToken !== creativeAssetsRequestToken) return null;
    creativeAssetsState = {
      ...creativeAssetsState,
      key: requestKey,
      sessionId,
      mode: normalizedMode,
      loading: false,
      error: String(err?.message || err || 'Could not load creative assets.'),
    };
    if (!options.silent) {
      showToast('Could not load creative assets', creativeAssetsState.error, 'error');
    }
    return null;
  } finally {
    if (requestToken === creativeAssetsRequestToken && options.renderEnd !== false) {
      renderCreativeWorkspace();
    }
  }
}

async function canvasRefreshCreativeAssets() {
  await loadCreativeAssets({ force: true });
}

async function canvasRevealCreativeStorageRoot() {
  const mode = normalizeCreativeMode(window.currentCreativeMode);
  const storageRoot = normalizeCanvasPath(creativeAssetsState.storageRoot || canvasProjectRoot || '');
  if (!storageRoot) {
    showToast('No creative storage root yet', 'Save a scene or export an asset first so Prometheus has a workspace folder to reveal.', 'info');
    return;
  }
  if (!canvasProjectRoot) {
    setCanvasProjectState(storageRoot, getCreativeWorkspaceLabel(mode), { refreshPublish: false });
    await canvasLoadWorkspaceFiles(storageRoot).catch(() => {});
  }
  await openInFileLocation(storageRoot);
}

export async function canvasSaveCreativeSceneSnapshot(options = {}) {
  const mode = normalizeCreativeMode(options.mode || window.currentCreativeMode);
  if (!isStructuredCreativeMode(mode)) return null;
  if (creativeSceneSavePending) return null;
  creativeSceneSavePending = true;
  renderCreativeWorkspace();
  try {
    const filename = options.filename || `${getCreativeArtifactStem(mode)}-scene-${buildCreativeArtifactTimestamp()}.json`;
    const result = await persistCreativeSceneSnapshot({ mode, filename });
    addProcessEntry('info', `${getStructuredCreativeModeLabel(mode)}: saved scene snapshot ${result?.path || filename}.`);
    await loadCreativeAssets({ force: true, silent: true, renderStart: false, renderEnd: false });
    showToast('Scene snapshot saved', result?.path || filename, 'success');
    return result;
  } catch (err) {
    const message = String(err?.message || err || 'Could not save scene snapshot.');
    addProcessEntry('warn', `${getStructuredCreativeModeLabel(mode)}: could not save scene snapshot (${message})`);
    showToast('Could not save scene snapshot', message, 'error');
    return null;
  } finally {
    creativeSceneSavePending = false;
    renderCreativeWorkspace();
  }
}

async function canvasLoadCreativeSceneAsset(scenePath) {
  const normalizedPath = normalizeCanvasPath(scenePath);
  if (!normalizedPath) return;
  try {
    if (activeCreativeStageGesture) endCreativeStageGesture({ persist: false, render: false });
    if (activeCreativeTimelineGesture) endCreativeTimelineGesture({ persist: false, render: false });
    if (isCreativePlaybackActive()) stopCreativePlayback({ persist: false });
    const response = await fetch(`/api/canvas/creative-scene?path=${encodeURIComponent(normalizedPath)}`);
    const data = await response.json().catch(() => ({}));
    if (!response.ok || data?.success === false) {
      throw new Error(data?.error || `HTTP ${response.status}`);
    }
    const nextMode = normalizeCreativeMode(data?.meta?.creativeMode || window.currentCreativeMode);
    const sessionId = getActiveCreativeSessionId();
    if (sessionId && isStructuredCreativeMode(nextMode) && nextMode !== normalizeCreativeMode(window.currentCreativeMode)) {
      try {
        const savedMode = await persistCreativeMode(sessionId, nextMode);
        applySessionCreativeMode(sessionId, savedMode);
      } catch {
        applySessionCreativeMode(sessionId, nextMode);
      }
    }
    if (data?.meta?.storageRoot) {
      await ensureCreativeStorageRootVisible({ storageRoot: data.meta.storageRoot }, nextMode);
    }
    commitCreativeHistorySnapshot(captureCreativeSnapshot());
    const nextDoc = createSceneDocument(data?.doc || {});
    const nextSelectedId = nextDoc.elements[nextDoc.elements.length - 1]?.id || null;
    restoreCreativeSnapshot({
      doc: nextDoc,
      selectedId: nextSelectedId,
      timelineMs: 0,
    }, { render: false, persist: false });
    persistActiveChat();
    renderCreativeWorkspace();
    await loadCreativeAssets({ force: true, silent: true, renderStart: false, renderEnd: false });
    addProcessEntry('info', `${getStructuredCreativeModeLabel(nextMode)}: loaded saved scene ${normalizedPath}.`);
    showToast('Scene loaded', normalizedPath, 'success');
  } catch (err) {
    const message = String(err?.message || err || 'Could not load creative scene.');
    addProcessEntry('warn', `Creative scene load failed (${message})`);
    showToast('Could not load scene', message, 'error');
  }
}

export function isCreativeVideoMediaPath(value = '') {
  const ext = String(value || '').split('?')[0].split('#')[0].split('.').pop().toLowerCase();
  return /^(mp4|mov|m4v|webm|avi|mkv|mpeg|mpg|3gp)$/i.test(ext);
}

export function isCreativeImageMediaPath(value = '') {
  const ext = String(value || '').split('?')[0].split('#')[0].split('.').pop().toLowerCase();
  return /^(png|jpg|jpeg|webp|gif|svg)$/i.test(ext);
}

function canvasPlaceCreativeExportOnCanvas(sourcePath, filename = '') {
  const source = normalizeCanvasPath(sourcePath);
  if (!source) {
    showToast('No export path found', 'The selected export does not have a workspace path to place on the canvas.', 'error');
    return null;
  }
  const isVideoAsset = isCreativeVideoMediaPath(source);
  const isImageAsset = isCreativeImageMediaPath(source);
  if (!isVideoAsset && !isImageAsset) {
    showToast('Asset type cannot be placed here', filename || source, 'info');
    return null;
  }
  const mode = normalizeCreativeMode(window.currentCreativeMode);
  if (isVideoAsset && mode !== 'video') {
    showToast('Switch to Creative Video first', 'Video exports can be placed as live layers in the video workspace.', 'info');
    return null;
  }
  if (isImageAsset && mode !== 'image') {
    showToast('Switch to Creative Image first', 'Image assets can be placed as editable image layers in the image workspace.', 'info');
    return null;
  }
  if (isCreativePlaybackActive()) stopCreativePlayback({ persist: false });
  const result = applyCreativeAddAssetCommand({
    source,
    type: isVideoAsset ? 'video' : 'image',
    x: 0,
    y: 0,
    width: Math.max(1, Number(creativeSceneDoc?.width) || 1080),
    height: Math.max(1, Number(creativeSceneDoc?.height) || 1920),
    zIndex: (creativeSceneDoc?.elements || []).length,
    fit: 'contain',
    radius: 0,
    muted: true,
    volume: 0,
    startMs: 0,
    durationMs: Math.max(1000, Number(creativeSceneDoc?.durationMs) || 12000),
    meta: {
      label: filename || source.split(/[\\/]/).pop() || (isVideoAsset ? 'Video export' : 'Image asset'),
      sourceKind: isVideoAsset ? 'creative-export' : 'creative-layer-asset',
    },
  });
  showToast(isVideoAsset ? 'Video export placed on canvas' : 'Image asset placed on canvas', filename || source, 'success');
  return result;
}
window.canvasToggleCreativeLibraryPack = canvasToggleCreativeLibraryPack;
window.canvasSetCreativeLibraryImportField = canvasSetCreativeLibraryImportField;
window.canvasOpenCreativeLibraryManifestFile = canvasOpenCreativeLibraryManifestFile;
window.canvasHandleCreativeLibraryManifestFile = canvasHandleCreativeLibraryManifestFile;
window.canvasImportCreativeLibraryManifest = canvasImportCreativeLibraryManifest;
window.canvasRemoveCreativeLibraryPack = canvasRemoveCreativeLibraryPack;
window.canvasSetCreativeLibraryNavTab = canvasSetCreativeLibraryNavTab;
window.canvasSetCreativeLibraryCategory = canvasSetCreativeLibraryCategory;
window.canvasSearchIconify = canvasSearchIconify;
window.canvasAddIconifyIcon = canvasAddIconifyIcon;
window.canvasSetCreativeLibraryBrowserField = canvasSetCreativeLibraryBrowserField;
window.canvasSetCreativePresetBrowserField = canvasSetCreativePresetBrowserField;
window.canvasRefreshCreativeAssets = canvasRefreshCreativeAssets;
window.canvasRevealCreativeStorageRoot = canvasRevealCreativeStorageRoot;
window.canvasSaveCreativeSceneSnapshot = canvasSaveCreativeSceneSnapshot;
window.canvasLoadCreativeSceneAsset = canvasLoadCreativeSceneAsset;
window.canvasPlaceCreativeExportOnCanvas = canvasPlaceCreativeExportOnCanvas;

// Imports are read-only bindings, so other modules change this state through its owner.
export function setCreativeAssetsState(value) { return (creativeAssetsState = value); }
