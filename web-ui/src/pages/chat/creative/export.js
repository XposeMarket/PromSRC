// Export scenes to image, layers, video and GIF.
import { showToast } from '../../../utils.js';
import { clamp } from '../shared.js';
import {
  creativeSceneDoc, creativeSelectedId, getSelectedCreativeElement, getStructuredCreativeModeLabel, hasCreativeAudioTrack,
  isStructuredCreativeMode, setCreativeSelectedId,
} from './scene-state.js';
import { addProcessEntry } from '../runtime.js';
import { creativeExportEngine } from './feature-loaders.js';
import { normalizeCreativeMode } from './mode.js';
import { canvasProjectLabel, canvasProjectRoot, sanitizePublishName, setCanvasProjectState } from '../canvas/project.js';
import { canvasLoadWorkspaceFiles } from '../canvas/workspace-files.js';
import {
  creativeFabricBridge, creativeFabricLastRenderPromise, drawCreativeVideoLayersOnCanvas, getActiveCreativeFabricExportCanvas,
  isCreativeFabricRendererAvailable, prepareCreativeFabricCanvasForCleanExport, syncCreativeVideoElementsToTimeline,
} from './fabric-stage.js';
import { getCreativeTimelineDurationMs, getCreativeTimelineFrameRate, getRenderedCreativeElement } from './stage-gestures.js';
import { loadCreativeAssets } from './library.js';
import {
  canvasCancelCreativeRenderJob, createCreativeRenderJob, isCreativeRenderJobTerminalStatus, isCreativeRenderWorkerMode,
  normalizeCreativeRenderJobStatus, reportCreativeRenderJobProgress,
} from './render-jobs.js';
import { normalizeCanvasPath } from '../canvas/paths.js';
import { renderCreativeWorkspace } from './workspace-legacy.js';
import { getCreativeElementDisplayLabelStudioV3, renderCreativeStageElementStudioV3 } from './studio-view.js';

export let creativeActiveExport = null;
let creativeExportUiStamp = 0;

export function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

export function isCreativeExportActive(format = '') {
  if (!creativeActiveExport) return false;
  if (!format) return true;
  return String(creativeActiveExport.format || '').trim().toLowerCase() === String(format || '').trim().toLowerCase();
}

export function getCreativeActiveExportProgress() {
  return clamp(Number(creativeActiveExport?.progress) || 0, 0, 1);
}

export function getCreativeActiveExportPercent() {
  return Math.round(getCreativeActiveExportProgress() * 100);
}

export function updateCreativeActiveExportState(patch = {}, options = {}) {
  if (!creativeActiveExport || !patch || typeof patch !== 'object') return;
  creativeActiveExport = {
    ...creativeActiveExport,
    ...patch,
  };
  if (options.render === true) {
    renderCreativeWorkspace({ skipStageRender: true });
  }
}

export function refreshCreativeExportChrome(patch = {}, options = {}) {
  if (!creativeActiveExport) return;
  const nextProgress = Number.isFinite(Number(patch.progress)) ? clamp(Number(patch.progress), 0, 1) : getCreativeActiveExportProgress();
  const nextElapsedMs = Number.isFinite(Number(patch.elapsedMs)) ? Math.max(0, Number(patch.elapsedMs)) : Math.max(0, Number(creativeActiveExport.elapsedMs) || 0);
  const nextState = {
    ...patch,
    progress: nextProgress,
    elapsedMs: nextElapsedMs,
  };
  const now = Date.now();
  const shouldRender = options.force === true
    || Math.abs(nextProgress - getCreativeActiveExportProgress()) >= 0.02
    || now - creativeExportUiStamp >= 260
    || options.render === true;
  updateCreativeActiveExportState(nextState, { render: shouldRender });
  if (creativeActiveExport?.serverJobId) {
    const exportStatus = String(creativeActiveExport.status || '').trim().toLowerCase();
    const jobStatus = exportStatus === 'canceling'
      ? 'cancel_requested'
      : exportStatus === 'uploading'
      ? 'uploading'
      : exportStatus === 'completed'
      ? 'completed'
      : exportStatus === 'canceled'
      ? 'canceled'
      : exportStatus === 'failed'
      ? 'failed'
      : 'running';
    const progressLabel = exportStatus === 'capturing'
      ? 'Capturing frames'
      : exportStatus === 'encoding'
      ? 'Encoding render'
      : exportStatus === 'finalizing'
      ? 'Finalizing render'
      : exportStatus === 'uploading'
      ? 'Uploading render'
      : exportStatus === 'canceling'
      ? 'Cancellation requested'
      : exportStatus === 'recording'
      ? 'Recording timeline'
      : (creativeActiveExport.progressLabel || 'Rendering export');
    reportCreativeRenderJobProgress(creativeActiveExport.serverJobId, {
      status: jobStatus,
      progress: getCreativeActiveExportProgress(),
      progressLabel,
      cancelRequested: creativeActiveExport.cancelRequested === true,
      metadata: {
        elapsedMs: creativeActiveExport.elapsedMs || 0,
        frameRate: creativeActiveExport.frameRate || 0,
      },
    }, {
      throttleMs: 550,
      force: options.force === true || jobStatus === 'uploading' || isCreativeRenderJobTerminalStatus(jobStatus),
    });
  }
  if (shouldRender) creativeExportUiStamp = now;
}

function canvasCancelCreativeExport() {
  if (!creativeActiveExport) return;
  if (creativeActiveExport.serverJobId) {
    canvasCancelCreativeRenderJob(creativeActiveExport.serverJobId).catch(() => {});
  }
  try {
    if (typeof creativeActiveExport.abort === 'function') creativeActiveExport.abort();
  } catch {}
  refreshCreativeExportChrome({ cancelRequested: true, status: 'canceling' }, { force: true });
  showToast('Stopping export', 'The current creative export will stop after the current frame finishes.', 'info');
}

export function getCreativeExportBaseName(format = 'png') {
  const mode = normalizeCreativeMode(window.currentCreativeMode);
  const normalized = String(format || 'png').trim().toLowerCase();
  if (mode === 'video') return ['webm', 'mp4', 'gif'].includes(normalized) ? 'prometheus-video' : 'prometheus-video-frame';
  return 'prometheus-image';
}

export function getActiveCreativeSessionId() {
  return String(window.activeChatSessionId || window.agentSessionId || '').trim();
}

export function buildCreativeArtifactTimestamp() {
  const now = new Date();
  const yyyy = now.getFullYear();
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  const dd = String(now.getDate()).padStart(2, '0');
  const hh = String(now.getHours()).padStart(2, '0');
  const min = String(now.getMinutes()).padStart(2, '0');
  const ss = String(now.getSeconds()).padStart(2, '0');
  return `${yyyy}${mm}${dd}-${hh}${min}${ss}`;
}

export function getCreativeWorkspaceLabel(mode = window.currentCreativeMode) {
  return normalizeCreativeMode(mode) === 'video'
    ? 'Prometheus Video Workspace'
    : 'Prometheus Image Workspace';
}

export function getCreativeArtifactStem(mode = window.currentCreativeMode) {
  const normalizedMode = normalizeCreativeMode(mode);
  const fallback = normalizedMode === 'video' ? 'prometheus-video' : 'prometheus-image';
  return sanitizePublishName(canvasProjectLabel || fallback);
}

export function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || '');
      resolve(result.replace(/^data:.*?;base64,/, ''));
    };
    reader.onerror = () => reject(new Error('Could not read exported blob.'));
    reader.readAsDataURL(blob);
  });
}

export async function ensureCreativeStorageRootVisible(payload, mode = window.currentCreativeMode, options = {}) {
  const storageRoot = normalizeCanvasPath(payload?.storageRoot || '');
  if (!storageRoot) return;
  const expandBrowser = options.expandBrowser === true;
  const projectOptions = {
    refreshPublish: false,
    expandBrowser,
  };
  if (!canvasProjectRoot) {
    setCanvasProjectState(storageRoot, getCreativeWorkspaceLabel(mode), projectOptions);
  }
  if (options.refreshFiles === false) return;
  await canvasLoadWorkspaceFiles(storageRoot, { expandBrowser }).catch(() => {});
}

export async function ensureCreativeStorageRootQuiet(payload, mode = window.currentCreativeMode) {
  await ensureCreativeStorageRootVisible(payload, mode, { expandBrowser: false, refreshFiles: false });
}

export async function refreshCreativeStorageRootQuiet(payload, mode = window.currentCreativeMode) {
  await ensureCreativeStorageRootVisible(payload, mode, { expandBrowser: false });
}

export async function persistCreativeSceneSnapshot(options = {}) {
  const sessionId = getActiveCreativeSessionId();
  const mode = normalizeCreativeMode(options.mode || window.currentCreativeMode);
  if (!sessionId || !isStructuredCreativeMode(mode)) return null;
  const response = await fetch('/api/canvas/creative-scene', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      sessionId,
      mode,
      filename: options.filename || `${mode}-scene.json`,
      doc: creativeSceneDoc,
    }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data?.success === false) {
    throw new Error(data?.error || `HTTP ${response.status}`);
  }
  await refreshCreativeStorageRootQuiet(data, mode);
  return data;
}

async function persistCreativeExportArtifact(blob, filename, mimeType, options = {}) {
  const sessionId = getActiveCreativeSessionId();
  const mode = normalizeCreativeMode(options.mode || window.currentCreativeMode);
  if (!sessionId || !blob) return null;
  const base64 = await blobToBase64(blob);
  const response = await fetch('/api/canvas/creative-export', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      sessionId,
      mode,
      filename,
      mimeType,
      base64,
    }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data?.success === false) {
    throw new Error(data?.error || `HTTP ${response.status}`);
  }
  await refreshCreativeStorageRootQuiet(data, mode);
  return data;
}

async function persistCreativeLayerAssetBatch(layers, options = {}) {
  const sessionId = getActiveCreativeSessionId();
  const mode = normalizeCreativeMode(options.mode || window.currentCreativeMode);
  if (!sessionId || !Array.isArray(layers) || !layers.length) return null;
  const response = await fetch('/api/canvas/creative-layer-assets', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      sessionId,
      mode,
      root: canvasProjectRoot || '',
      sceneId: creativeSceneDoc?.id || '',
      batchName: options.batchName || `${getCreativeArtifactStem(mode)}-layers-${buildCreativeArtifactTimestamp()}`,
      layers,
    }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data?.success === false) {
    throw new Error(data?.error || `HTTP ${response.status}`);
  }
  await refreshCreativeStorageRootQuiet(data, mode);
  return data;
}

export async function persistCreativeExportBundle({ blob, extension, mimeType, mode = window.currentCreativeMode }) {
  if (!blob) return null;
  const normalizedMode = normalizeCreativeMode(mode);
  if (!isStructuredCreativeMode(normalizedMode)) return null;
  const exportFilename = `${getCreativeArtifactStem(normalizedMode)}-${buildCreativeArtifactTimestamp()}.${String(extension || 'bin').trim().toLowerCase()}`;
  const results = await Promise.allSettled([
    persistCreativeSceneSnapshot({ mode: normalizedMode, filename: `${normalizedMode}-scene.json` }),
    persistCreativeExportArtifact(blob, exportFilename, mimeType, { mode: normalizedMode }),
  ]);
  const [sceneResult, exportResult] = results;
  if (sceneResult?.status === 'fulfilled' && sceneResult.value?.path) {
    addProcessEntry('info', `${getStructuredCreativeModeLabel(normalizedMode)}: saved scene snapshot ${sceneResult.value.path}.`);
  } else if (sceneResult?.status === 'rejected') {
    addProcessEntry('warn', `${getStructuredCreativeModeLabel(normalizedMode)}: could not save scene snapshot (${String(sceneResult.reason?.message || sceneResult.reason)})`);
  }
  if (exportResult?.status === 'fulfilled' && exportResult.value?.path) {
    addProcessEntry('info', `${getStructuredCreativeModeLabel(normalizedMode)}: saved workspace export ${exportResult.value.path}.`);
    return exportResult.value;
  }
  if (exportResult?.status === 'rejected') {
    addProcessEntry('warn', `${getStructuredCreativeModeLabel(normalizedMode)}: could not save workspace export (${String(exportResult.reason?.message || exportResult.reason)})`);
  }
  return null;
}

async function buildCreativeExportSvgMarkup() {
  if (isCreativeFabricRendererAvailable(window.currentCreativeMode)) {
    await Promise.resolve(creativeFabricLastRenderPromise).catch(() => null);
    const sourceCanvas = creativeFabricBridge?.canvas;
    if (sourceCanvas && typeof sourceCanvas.toSVG === 'function') {
      const restoreFabricExportState = prepareCreativeFabricCanvasForCleanExport();
      try {
        const svgMarkup = sourceCanvas.toSVG();
        return String(svgMarkup || '').startsWith('<?xml')
          ? String(svgMarkup)
          : `<?xml version="1.0" encoding="UTF-8"?>\n${svgMarkup}`;
      } finally {
        restoreFabricExportState?.();
      }
    }
  }
    const stage = document.getElementById('canvas-creative-stage');
    if (!stage) throw new Error('Creative stage is not available.');
    await syncCreativeVideoElementsToTimeline();
    const clone = stage.cloneNode(true);
    clone.querySelectorAll('video[data-creative-video-element]').forEach((node) => {
      if (node instanceof HTMLElement) {
        node.style.opacity = '0';
        node.style.background = 'transparent';
        node.removeAttribute('src');
      }
    });
    clone.querySelectorAll('[data-creative-resize-handle="true"]').forEach((node) => node.remove());
  clone.querySelectorAll('[data-creative-selection="true"]').forEach((node) => {
    if (node instanceof HTMLElement) node.style.boxShadow = 'none';
  });
  const nodes = [clone, ...clone.querySelectorAll('*')];
  nodes.forEach((node) => {
    if (!(node instanceof HTMLElement)) return;
    node.style.outline = 'none';
    node.style.outlineOffset = '0';
    node.style.cursor = 'default';
  });
  clone.style.margin = '0';
  clone.style.width = `${creativeSceneDoc.width}px`;
  clone.style.height = `${creativeSceneDoc.height}px`;
  clone.style.maxWidth = 'none';
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${creativeSceneDoc.width}" height="${creativeSceneDoc.height}" viewBox="0 0 ${creativeSceneDoc.width} ${creativeSceneDoc.height}">
  <foreignObject x="0" y="0" width="${creativeSceneDoc.width}" height="${creativeSceneDoc.height}">
    <div xmlns="http://www.w3.org/1999/xhtml" style="width:${creativeSceneDoc.width}px;height:${creativeSceneDoc.height}px;overflow:hidden;background:${creativeSceneDoc.background || '#ffffff'};font-family:Manrope, Arial, sans-serif;">
      ${clone.outerHTML}
    </div>
  </foreignObject>
</svg>`;
}

function loadImageFromUrl(url) {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error('Could not rasterize creative export.'));
    image.src = url;
  });
}

export async function renderCreativeExportCanvas(format = 'png') {
  if (isCreativeFabricRendererAvailable(window.currentCreativeMode)) {
    await Promise.resolve(creativeFabricLastRenderPromise).catch(() => null);
    const restoreFabricExportState = prepareCreativeFabricCanvasForCleanExport();
    try {
      const sourceCanvas = getActiveCreativeFabricExportCanvas();
      if (sourceCanvas) {
        const canvas = document.createElement('canvas');
        canvas.width = creativeSceneDoc.width;
        canvas.height = creativeSceneDoc.height;
        const ctx = canvas.getContext('2d');
        if (!ctx) throw new Error('Canvas export context is unavailable.');
        if (String(format).toLowerCase() === 'jpeg') {
          ctx.fillStyle = creativeSceneDoc.background || '#ffffff';
          ctx.fillRect(0, 0, canvas.width, canvas.height);
        }
        ctx.drawImage(sourceCanvas, 0, 0, canvas.width, canvas.height);
        return canvas;
      }
    } finally {
      restoreFabricExportState?.();
    }
  }
  const svgMarkup = await buildCreativeExportSvgMarkup();
  const svgBlob = new Blob([svgMarkup], { type: 'image/svg+xml;charset=utf-8' });
  const svgUrl = URL.createObjectURL(svgBlob);
  try {
    const image = await loadImageFromUrl(svgUrl);
    const canvas = document.createElement('canvas');
    canvas.width = creativeSceneDoc.width;
    canvas.height = creativeSceneDoc.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas export context is unavailable.');
      if (String(format).toLowerCase() === 'jpeg') {
        ctx.fillStyle = creativeSceneDoc.background || '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
      }
      drawCreativeVideoLayersOnCanvas(ctx);
      ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
      return canvas;
  } finally {
    URL.revokeObjectURL(svgUrl);
  }
}

function sanitizeCreativeLayerAssetName(raw, fallback = 'layer') {
  return String(raw || fallback)
    .trim()
    .replace(/[^a-zA-Z0-9._\-() ]/g, '_')
    .replace(/\s+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80) || fallback;
}

function getCreativeLayerAssetExportCandidates(options = {}) {
  const selectedOnly = options.selectedOnly === true;
  const selectedId = String(options.elementId || creativeSelectedId || '').trim();
  return (creativeSceneDoc?.elements || [])
    .filter((element) => {
      if (!element || element.visible === false) return false;
      if (selectedOnly && element.id !== selectedId) return false;
      const type = String(element.type || '').toLowerCase();
      if (!['text', 'shape', 'image', 'icon', 'group'].includes(type)) return false;
      if (Math.max(1, Number(element.width) || 0) <= 1 || Math.max(1, Number(element.height) || 0) <= 1) return false;
      return true;
    })
    .sort((left, right) => (Number(left.zIndex) || 0) - (Number(right.zIndex) || 0));
}

async function hydrateCreativeLayerExportIcons(root) {
  const iconNodes = [...root.querySelectorAll('iconify-icon')];
  if (!iconNodes.length) return;
  const iconify = window.Iconify;
  if (!iconify?.renderSVG) return;
  const names = iconNodes.map((node) => String(node.getAttribute('icon') || '').trim()).filter(Boolean);
  if (names.length && typeof iconify.loadIcons === 'function') {
    await new Promise((resolve) => iconify.loadIcons([...new Set(names)], () => resolve()));
  }
  iconNodes.forEach((node) => {
    const iconName = String(node.getAttribute('icon') || '').trim();
    const svg = iconify.renderSVG(iconName, {
      width: node.getAttribute('width') || '100%',
      height: node.getAttribute('height') || '100%',
    });
    if (!svg) return;
    svg.setAttribute('width', node.getAttribute('width') || '100%');
    svg.setAttribute('height', node.getAttribute('height') || '100%');
    if (node.style?.color) svg.setAttribute('color', node.style.color);
    node.replaceWith(svg);
  });
}

function sanitizeCreativeLayerExportDom(root, element, width, height) {
  root.querySelectorAll('[data-creative-resize-handle="true"]').forEach((node) => node.remove());
  const nodes = [root, ...root.querySelectorAll('*')];
  nodes.forEach((node) => {
    if (!(node instanceof HTMLElement) && !(node instanceof SVGElement)) return;
    [...node.attributes].forEach((attr) => {
      if (/^on/i.test(attr.name)) node.removeAttribute(attr.name);
    });
    if (node instanceof HTMLElement) {
      node.style.outline = 'none';
      node.style.outlineOffset = '0';
      node.style.boxShadow = 'none';
      node.style.cursor = 'default';
      node.style.pointerEvents = 'none';
    }
  });
  root.style.position = 'absolute';
  root.style.left = '0';
  root.style.top = '0';
  root.style.width = `${width}px`;
  root.style.height = `${height}px`;
  root.style.transform = 'none';
  root.style.zIndex = '0';
  root.style.margin = '0';
  root.style.visibility = 'visible';
  root.style.pointerEvents = 'none';
  if (element?.type === 'image') {
    const body = root.firstElementChild;
    if (body instanceof HTMLElement) body.style.border = 'none';
  }
}

async function buildCreativeLayerExportSvgMarkup(element, mode) {
  const rendered = getRenderedCreativeElement(element, mode);
  const width = Math.max(1, Math.ceil(Number(rendered.width) || Number(element.width) || 1));
  const height = Math.max(1, Math.ceil(Number(rendered.height) || Number(element.height) || 1));
  const previousSelectedId = creativeSelectedId;
  let markup = '';
  try {
    setCreativeSelectedId(null);
    markup = renderCreativeStageElementStudioV3({ ...element, x: 0, y: 0, width, height, rotation: 0 }, mode);
  } finally {
    setCreativeSelectedId(previousSelectedId);
  }
  const holder = document.createElement('div');
  holder.innerHTML = markup;
  const root = holder.firstElementChild;
  if (!(root instanceof HTMLElement)) throw new Error('Could not prepare layer markup.');
  sanitizeCreativeLayerExportDom(root, element, width, height);
  await hydrateCreativeLayerExportIcons(root);
  return {
    width,
    height,
    svg: `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
  <foreignObject x="0" y="0" width="${width}" height="${height}">
    <div xmlns="http://www.w3.org/1999/xhtml" style="position:relative;width:${width}px;height:${height}px;overflow:hidden;background:transparent;font-family:Manrope, Arial, sans-serif;">
      ${root.outerHTML}
    </div>
  </foreignObject>
</svg>`,
  };
}

async function renderCreativeElementLayerCanvas(element, mode) {
  const layerSvg = await buildCreativeLayerExportSvgMarkup(element, mode);
  const svgBlob = new Blob([layerSvg.svg], { type: 'image/svg+xml;charset=utf-8' });
  const svgUrl = URL.createObjectURL(svgBlob);
  try {
    const image = await loadImageFromUrl(svgUrl);
    const canvas = document.createElement('canvas');
    canvas.width = layerSvg.width;
    canvas.height = layerSvg.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Layer export canvas is unavailable.');
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
    return canvas;
  } finally {
    URL.revokeObjectURL(svgUrl);
  }
}

function canvasToCreativePngBlob(canvas) {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error('Could not encode layer PNG.'));
    }, 'image/png', 1);
  });
}

async function canvasSaveCreativeLayerAssets(options = {}) {
  try {
    const mode = normalizeCreativeMode(window.currentCreativeMode);
    if (mode !== 'image') {
      showToast('Switch to Image mode', 'Layer PNG assets are saved from the Image canvas.', 'info');
      return null;
    }
    const candidates = getCreativeLayerAssetExportCandidates(options);
    if (!candidates.length) {
      showToast('No layers to save', 'Add or show at least one image, text, shape, icon, or component layer first.', 'info');
      return null;
    }
    const limit = Math.min(candidates.length, Math.max(1, Number(options.limit) || 300));
    const layers = [];
    const stamp = buildCreativeArtifactTimestamp();
    showToast('Saving layer PNGs', `${limit} layer${limit === 1 ? '' : 's'} queued.`, 'info');
    for (let index = 0; index < limit; index += 1) {
      const element = candidates[index];
      const label = getCreativeElementDisplayLabelStudioV3(element, index);
      const canvas = await renderCreativeElementLayerCanvas(element, mode);
      const blob = await canvasToCreativePngBlob(canvas);
      layers.push({
        elementId: element.id,
        elementType: element.type,
        filename: `${String(index + 1).padStart(3, '0')}-${sanitizeCreativeLayerAssetName(label || element.id || `layer-${index + 1}`)}.png`,
        mimeType: 'image/png',
        width: canvas.width,
        height: canvas.height,
        base64: await blobToBase64(blob),
        tags: [String(element.type || 'layer').toLowerCase()],
      });
    }
    const result = await persistCreativeLayerAssetBatch(layers, {
      mode,
      batchName: `${getCreativeArtifactStem(mode)}-layers-${stamp}`,
    });
    const count = Number(result?.count || layers.length || 0);
    addProcessEntry('info', `${getStructuredCreativeModeLabel(mode)}: saved ${count} layer PNG asset${count === 1 ? '' : 's'} to the Creative asset library.`);
    showToast('Layer PNGs saved', `${count} asset${count === 1 ? '' : 's'} indexed for reuse.`, 'success');
    loadCreativeAssets({ force: true }).catch(() => {});
    renderCreativeWorkspace({ skipStageRender: true });
    return result;
  } catch (err) {
    const message = String(err?.message || err || 'Layer PNG export failed.');
    addProcessEntry('error', `Layer PNG export failed: ${message}`);
    showToast('Layer PNG export failed', message, 'error');
    return null;
  }
}

function waitForCreativeExportDelay(ms = 0) {
  return creativeExportEngine.waitForCreativeExportDelay(ms);
}

export function waitForCreativeExportPaint(frames = 1) {
  return creativeExportEngine.waitForCreativeExportPaint(frames);
}

export function getCreativeVideoExportConfig(format = 'webm') {
  return creativeExportEngine.getCreativeVideoExportConfig(format);
}

export function getCreativeGifExportConfig() {
  return creativeExportEngine.getCreativeGifExportConfig();
}

async function renderCreativeExportCanvasAtTimeline(atMs = 0, format = 'png') {
  return creativeExportEngine.renderCreativeExportCanvasAtTimeline(atMs, format);
}

async function exportCreativeVideoRecording(format = 'webm', options = {}) {
  return creativeExportEngine.exportCreativeVideoRecording(format, options);
}

async function exportCreativeVideoWebm(options = {}) {
  return exportCreativeVideoRecording('webm', options);
}

async function exportCreativeVideoMp4(options = {}) {
  return exportCreativeVideoRecording('mp4', options);
}

async function exportCreativeVideoGif(options = {}) {
  return creativeExportEngine.exportCreativeVideoGif(options);
}

function shouldPreferCreativeServerRender(format = 'webm') {
  if (isCreativeRenderWorkerMode()) return false;
  const normalized = String(format || '').trim().toLowerCase();
  return normalizeCreativeMode(window.currentCreativeMode) === 'video' && ['webm', 'gif'].includes(normalized);
}

async function startCreativeServerRenderExport(format = 'webm') {
  const normalized = String(format || 'webm').trim().toLowerCase();
  if (normalizeCreativeMode(window.currentCreativeMode) !== 'video') {
    throw new Error(`${normalized.toUpperCase()} export is only available in Video mode.`);
  }
  if (isCreativeExportActive()) {
    showToast('Creative export already running', 'Wait for the current export to finish before starting another one.', 'info');
    return;
  }
  const durationMs = getCreativeTimelineDurationMs();
  const exportFrameRate = Math.max(6, Math.min(normalized === 'gif' ? 16 : 30, getCreativeTimelineFrameRate()));
  const width = Math.max(1, Number(creativeSceneDoc?.width) || 1);
  const height = Math.max(1, Number(creativeSceneDoc?.height) || 1);
  const hasAudioLane = hasCreativeAudioTrack();
  const label = normalized.toUpperCase();
  const serverJob = await createCreativeRenderJob({
    mode: 'video',
    format: normalized,
    renderer: 'server-browser',
    autoStart: true,
    doc: creativeSceneDoc,
    exportOptions: {
      durationMs,
      frameRate: exportFrameRate,
      width,
      height,
      audioRequested: hasAudioLane,
    },
    metadata: {
      audioRequested: hasAudioLane,
      exportLabel: label,
      requestedBy: 'studio-ui',
    },
  });
  if (!serverJob?.id) {
    throw new Error('Could not create the server render job.');
  }
  creativeExportUiStamp = 0;
  creativeActiveExport = {
    format: normalized,
    renderer: 'server-browser',
    serverJobId: serverJob.id,
    startedAt: Date.now(),
    frameRate: exportFrameRate,
    progress: Number(serverJob.progress) || 0,
    elapsedMs: 0,
    cancelRequested: false,
    status: normalizeCreativeRenderJobStatus(serverJob.status) === 'queued' ? 'queued' : 'recording',
    progressLabel: serverJob.progressLabel || 'Queued for server render',
    audioRequested: hasAudioLane,
    audioEnabled: hasAudioLane,
  };
  renderCreativeWorkspace();
  addProcessEntry('info', `${getStructuredCreativeModeLabel()}: queued server ${label} export job ${serverJob.id}.`);
  showToast(`Queued server ${label} export`, 'Prometheus is rendering this export in a headless browser worker.', 'info');
  return serverJob;
}

export async function canvasExportCreative(format = 'png', options = {}) {
    const normalized = String(format || 'png').trim().toLowerCase();
    const baseName = getCreativeExportBaseName(normalized);
    const skipDownload = options?.skipDownload === true;
    try {
    const selectedForExport = getSelectedCreativeElement();
    if (selectedForExport?.type === 'hyperframes' && ['mp4', 'webm', 'mov'].includes(normalized)) {
      return await window.canvasExportHyperframesClip(selectedForExport.id, normalized);
    }
    if (isCreativeExportActive()) {
      showToast('Creative export already running', 'Wait for the current export to finish before starting another one.', 'info');
      return;
    }
      if (shouldPreferCreativeServerRender(normalized)) {
        try {
          const serverJob = await startCreativeServerRenderExport(normalized);
          return { format: normalized, queued: true, job: serverJob || null };
        } catch (serverErr) {
        addProcessEntry('warn', `${getStructuredCreativeModeLabel()}: server ${normalized.toUpperCase()} export bootstrap failed, falling back to local export (${String(serverErr?.message || serverErr)}).`);
        showToast(`Server ${normalized.toUpperCase()} export unavailable`, 'Falling back to the in-browser exporter for this run.', 'info');
      }
      }
      if (normalized === 'webm') {
        return await exportCreativeVideoWebm({ skipDownload });
      }
      if (normalized === 'mp4') {
        return await exportCreativeVideoMp4({ skipDownload });
      }
      if (normalized === 'gif') {
        return await exportCreativeVideoGif({ skipDownload });
      }
      if (normalized === 'svg') {
        const svgBlob = new Blob([await buildCreativeExportSvgMarkup()], { type: 'image/svg+xml;charset=utf-8' });
        if (!skipDownload) downloadBlob(svgBlob, `${baseName}.svg`);
        addProcessEntry('info', `${getStructuredCreativeModeLabel()}: exported SVG.`);
        const exportResult = await persistCreativeExportBundle({ blob: svgBlob, extension: 'svg', mimeType: 'image/svg+xml', mode: window.currentCreativeMode });
        return { format: normalized, extension: 'svg', mimeType: 'image/svg+xml', filename: `${baseName}.svg`, ...(exportResult || {}) };
      }
    const canvas = await renderCreativeExportCanvas(normalized);
    if (normalized === 'pdf') {
      const { jsPDF } = await import('/vendor/jspdf/jspdf.es.min.js');
      const pdf = new jsPDF({
        orientation: creativeSceneDoc.width >= creativeSceneDoc.height ? 'landscape' : 'portrait',
        unit: 'px',
        format: [creativeSceneDoc.width, creativeSceneDoc.height],
      });
      pdf.addImage(canvas.toDataURL('image/png', 1), 'PNG', 0, 0, creativeSceneDoc.width, creativeSceneDoc.height);
        const pdfBlob = pdf.output('blob');
        if (!skipDownload) downloadBlob(pdfBlob, `${baseName}.pdf`);
        addProcessEntry('info', `${getStructuredCreativeModeLabel()}: exported PDF.`);
        const exportResult = await persistCreativeExportBundle({ blob: pdfBlob, extension: 'pdf', mimeType: 'application/pdf', mode: window.currentCreativeMode });
        return { format: normalized, extension: 'pdf', mimeType: 'application/pdf', filename: `${baseName}.pdf`, ...(exportResult || {}) };
      }
    const mime = normalized === 'jpeg' ? 'image/jpeg' : 'image/png';
    const extension = normalized === 'jpeg' ? 'jpg' : 'png';
      return await new Promise((resolve, reject) => {
        canvas.toBlob(async (blob) => {
        if (!blob) {
          reject(new Error('Creative export failed.'));
          return;
        }
        try {
            if (!skipDownload) downloadBlob(blob, `${baseName}.${extension}`);
            addProcessEntry('info', `${getStructuredCreativeModeLabel()}: exported ${extension.toUpperCase()}.`);
            const exportResult = await persistCreativeExportBundle({ blob, extension, mimeType: mime, mode: window.currentCreativeMode });
            resolve({ format: normalized, extension, mimeType: mime, filename: `${baseName}.${extension}`, ...(exportResult || {}) });
          } catch (err) {
          reject(err);
        }
      }, mime, normalized === 'jpeg' ? 0.94 : 1);
    });
    } catch (err) {
      showToast(`Creative export failed: ${err.message}`, 'error');
      addProcessEntry('error', `Creative export failed: ${String(err?.message || err)}`);
      throw err;
    }
  }
window.canvasExportCreative = canvasExportCreative;
window.canvasSaveCreativeLayerAssets = canvasSaveCreativeLayerAssets;
window.canvasCancelCreativeExport = canvasCancelCreativeExport;

// Imports are read-only bindings, so other modules change this state through its owner.
export function setCreativeActiveExport(value) { return (creativeActiveExport = value); }
export function setCreativeExportUiStamp(value) { return (creativeExportUiStamp = value); }
