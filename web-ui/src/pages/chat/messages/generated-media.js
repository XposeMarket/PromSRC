// Presented files, generated images and videos.
import { escHtml, showToast } from '../../../utils.js';
import { encodeInlineJsString } from '../shared.js';
import { applyCreativeModeUI, applySessionCreativeMode, isCreativeModeLocked } from '../creative/mode.js';
import { persistActiveChat } from '../session/session-switch.js';
import { showCanvasFilesSurface } from '../browser/surface.js';
import { exitCreativeModeForBrowserSwitch, getCurrentChatModeSessionId, isBrowserCanvasSurfaceActive } from '../browser/session.js';
import { renderChatMessages } from './timeline.js';
import { canvasDownloadFile, canvasPresentFile } from '../canvas/workspace-files.js';
import { creativeLayerExtractionBusy } from '../creative/layer-extraction.js';
import { normalizeCanvasPath } from '../canvas/paths.js';

// File extension → icon SVG path data and color
function getFileIcon(filename) {
  const ext = String(filename || '').split('.').pop().toLowerCase();
  const icons = {
    html: { color:'#e34c26', label:'HTML', path:'M9.4 16.6l-4.3-4.3 4.3-4.3-1.4-1.4L2.6 12.3l5.4 5.4zm5.2 0l4.3-4.3-4.3-4.3 1.4-1.4 5.4 5.4-5.4 5.4z' },
    htm:  { color:'#e34c26', label:'HTM',  path:'M9.4 16.6l-4.3-4.3 4.3-4.3-1.4-1.4L2.6 12.3l5.4 5.4zm5.2 0l4.3-4.3-4.3-4.3 1.4-1.4 5.4 5.4-5.4 5.4z' },
    css:  { color:'#264de4', label:'CSS',  path:'M9.4 16.6l-4.3-4.3 4.3-4.3-1.4-1.4L2.6 12.3l5.4 5.4zm5.2 0l4.3-4.3-4.3-4.3 1.4-1.4 5.4 5.4-5.4 5.4z' },
    js:   { color:'#f7df1e', label:'JS',   path:'M3 3h18v18H3zm4.73 15.04c.4.85 1.19 1.55 2.54 1.55 1.48 0 2.4-.74 2.4-1.99 0-1.25-.84-1.76-2.07-2.26l-.75-.32c-.62-.28-.88-.56-.88-1.08 0-.44.34-.77.88-.77.52 0 .86.23 1.17.77l1.27-.82C11.96 11.59 11.19 11 10.06 11c-1.34 0-2.19.85-2.19 1.97 0 1.21.75 1.74 1.86 2.19l.75.32c.67.28 1.1.57 1.1 1.18 0 .51-.44.88-1.13.88-.82 0-1.31-.44-1.67-1.1z' },
    ts:   { color:'#3178c6', label:'TS',   path:'M3 3h18v18H3zm10.71 14.86c.5.98 1.51 1.73 3.09 1.73 1.6 0 2.8-.83 2.8-2.36 0-1.41-.81-2.08-2.25-2.67l-.42-.18c-.73-.31-1.04-.61-1.04-1.2 0-.48.36-.85 1-.85.61 0 .97.32 1.27.9l1.37-.88c-.59-1.08-1.43-1.5-2.64-1.5-1.67 0-2.74.99-2.74 2.29 0 1.38.81 2.08 2.03 2.59l.42.18c.78.34 1.24.64 1.24 1.29s-.45.99-1.28.99c-.89 0-1.42-.47-1.81-1.15z' },
    py:   { color:'#3776ab', label:'PY',   path:'M9.585 11.692h4.83s2.432.039 2.432-2.35V5.391S17.219 3 12.915 3c-3.053 0-2.861.32-2.861.32s-.481.021-.481 2.492v1.282h4.287v.427H7.629S5 7.846 5 10.96c0 3.114 2.247 3.047 2.247 3.047h1.338v-1.368s-.069-2.947 2.247-2.947zm-.462-6.52c-.353 0-.638-.292-.638-.653 0-.36.285-.653.638-.653.352 0 .637.293.637.653 0 .361-.285.653-.637.653z' },
    json: { color:'#5f6f85', label:'JSON', path:'M5 3h2v2H5v5a2 2 0 0 1-2 2 2 2 0 0 1 2 2v5h2v2H5c-1.07-.27-2-.9-2-2v-4a2 2 0 0 0-2-2H0v-2h1a2 2 0 0 0 2-2V5a2 2 0 0 1 2-2m14 0c1.07.27 2 .9 2 2v4a2 2 0 0 0 2 2h1v2h-1a2 2 0 0 0-2 2v4a2 2 0 0 1-2 2h-2v-2h2v-5a2 2 0 0 1 2-2 2 2 0 0 1-2-2V5h-2V3h2z' },
    md:   { color:'#083fa1', label:'MD',   path:'M22.27 19.385H1.73C.775 19.385 0 18.61 0 17.655V6.345c0-.955.775-1.73 1.73-1.73h20.54c.955 0 1.73.775 1.73 1.73v11.31c0 .955-.775 1.73-1.73 1.73zM5.769 15.923v-4.077l2.308 2.885 2.307-2.885v4.077h2.308V8.077h-2.308l-2.307 2.885-2.308-2.885H3.46v7.846zm14.538 0l-3.462-3.923h2.308V8.077h-2.308v3.923L13.384 8.077v7.846z' },
    sh:   { color:'#4eaa25', label:'SH',   path:'M3 3h18v18H3zm3.35 4.5l-1.4 1.4L9.25 13.3 5 17.5l1.4 1.4 5.65-5.6z' },
  };
  return icons[ext] || { color:'#5f6f85', label: ext.toUpperCase().slice(0,4) || 'FILE', path:'M14 2H6c-1.1 0-2 .9-2 2v16c0 1.1.9 2 2 2h12c1.1 0 2-.9 2-2V8l-6-6zm-1 7V3.5L18.5 9H13z' };
}

export function renderFilePills(canvasFiles) {
  if (!Array.isArray(canvasFiles) || !canvasFiles.length) return '';
  const mediaCards = canvasFiles
    .map((filePath) => normalizePresentedMediaFile(filePath))
    .filter(Boolean);
  const mediaKeys = new Set(mediaCards.map((file) => file.path));
  const pills = canvasFiles.filter((filePath) => !mediaKeys.has(normalizeCanvasPath(filePath))).map(filePath => {
    const path = String(filePath || '');
    const name = path.split('/').pop().split('\\').pop() || path;
    const ext = name.split('.').pop().toLowerCase();
    const icon = getFileIcon(name);
    const pathArg = encodeInlineJsString(path);
    const nameArg = encodeInlineJsString(name);
    return `
      <div class="file-pill">
        <div class="file-pill-icon">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="${escHtml(icon.color)}">
            <path d="${escHtml(icon.path)}"/>
          </svg>
        </div>
        <div class="file-pill-info">
          <div class="file-pill-name">${escHtml(name)}</div>
          <div class="file-pill-meta">${escHtml(ext.toUpperCase())} file</div>
        </div>
        <div class="file-pill-actions">
          <button class="file-pill-btn" title="Open in Canvas" onclick="canvasPresentFile(${pathArg}, ${nameArg})">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="20" height="18" rx="2"/><path d="M8 9l-4 3 4 3"/><path d="M16 9l4 3-4 3"/><path d="M12 6v12"/></svg>
          </button>
          <button class="file-pill-btn" title="Download" onclick="canvasDownloadFile(${pathArg}, ${nameArg})">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
          </button>
        </div>
      </div>`;
  }).join('');
  return `${renderPresentedMediaCards(mediaCards)}${pills ? `<div class="file-pills">${pills}</div>` : ''}`;
}

function getPresentedMediaKind(pathOrName, mimeType = '') {
  const mime = String(mimeType || '').toLowerCase();
  const ext = String(pathOrName || '').split(/[\\/]/).pop().toLowerCase().match(/\.([a-z0-9]+)(?:[?#].*)?$/)?.[1] || '';
  if (mime.startsWith('image/') || ['png', 'jpg', 'jpeg'].includes(ext)) return 'image';
  if (mime.startsWith('video/') || ext === 'mp4') return 'video';
  return '';
}

export function normalizePresentedMediaFile(raw) {
  const path = normalizeCanvasPath(
    typeof raw === 'string'
      ? raw
      : (raw?.path || raw?.absPath || raw?.rel_path || raw?.relPath || raw?.to_path || raw?.toPath || raw?.from_path || raw?.fromPath || raw?.workspacePath || raw?.url || raw?.src || '')
  );
  if (!path) return null;
  const name = String(
    typeof raw === 'string'
      ? path.split('/').pop().split('\\').pop()
      : (raw?.file_name || raw?.fileName || raw?.name || raw?.title || path.split('/').pop().split('\\').pop())
  || 'file').trim();
  const kind = getPresentedMediaKind(name || path, typeof raw === 'object' ? (raw?.mime_type || raw?.mimeType || '') : '');
  if (!kind) return null;
  return {
    kind,
    path,
    name,
    bytes: Number(typeof raw === 'object' ? raw?.bytes : 0) || 0,
    provider: String(typeof raw === 'object' ? (raw?.provider || '') : '').trim(),
    model: String(typeof raw === 'object' ? (raw?.model || '') : '').trim(),
  };
}

export function renderPresentedMediaCards(files) {
  const rows = Array.isArray(files) ? files.filter(Boolean) : [];
  if (!rows.length) return '';
  return `
    <div class="assistant-image-gallery">
      ${rows.map((file) => {
        const inlineSrc = `/api/canvas/inline?path=${encodeURIComponent(file.path)}`;
        const downloadSrc = `/api/canvas/download?path=${encodeURIComponent(file.path)}`;
        const copyPathArg = encodeInlineJsString(file.path);
        const fileNameArg = encodeInlineJsString(file.name);
        const metaParts = [
          file.kind === 'video' ? 'Presented video' : 'Presented image',
          file.provider,
          file.model,
          formatGeneratedImageSize(file.bytes),
        ].filter(Boolean);
        const mediaStage = file.kind === 'video'
          ? `<video class="assistant-generated-video" src="${escHtml(inlineSrc)}" controls playsinline preload="metadata"></video>`
          : `<div class="assistant-image-preview assistant-image-preview--static"><img src="${escHtml(inlineSrc)}" alt="${escHtml(file.name)}" loading="lazy"></div>`;
        return `
          <div class="assistant-image-card">
            <div class="assistant-image-stage">
              ${mediaStage}
            </div>
            <div class="assistant-image-footer">
              <div class="assistant-image-meta">
                <div class="assistant-image-name">${escHtml(file.name)}</div>
                ${metaParts.length ? `<div class="assistant-image-subtitle">${escHtml(metaParts.join(' | '))}</div>` : ''}
              </div>
              <div class="assistant-image-actions">
                <button class="assistant-image-btn" type="button" title="Copy saved file path" aria-label="Copy saved file path" onclick="copyGeneratedImagePath(${copyPathArg})">
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10 13a5 5 0 0 0 7.07 0l3.54-3.54a5 5 0 0 0-7.07-7.07L11 4"/><path d="M14 11a5 5 0 0 0-7.07 0L3.39 14.54a5 5 0 1 0 7.07 7.07L13 19"/></svg>
                </button>
                <a class="assistant-image-btn assistant-image-btn--primary" href="${escHtml(downloadSrc)}" download="${escHtml(file.name)}" title="Download file" aria-label="Download file">
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
                </a>
              </div>
            </div>
          </div>`;
      }).join('')}
    </div>`;
}

function formatGeneratedImageSize(bytes) {
  const value = Number(bytes || 0);
  if (!Number.isFinite(value) || value <= 0) return '';
  if (value >= 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(1)} MB`;
  if (value >= 1024) return `${Math.max(1, Math.round(value / 1024))} KB`;
  return `${Math.max(1, Math.round(value))} B`;
}

export function normalizeGeneratedImageEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const relPath = normalizeCanvasPath(raw.rel_path || raw.relPath || '');
  const absPath = normalizeCanvasPath(raw.path || raw.absPath || '');
  const cachePath = normalizeCanvasPath(raw.cache_path || raw.cachePath || '');
  const previewPath = absPath || relPath || cachePath;
  if (!previewPath) return null;
  const fileName = String(raw.file_name || raw.fileName || previewPath.split('/').pop() || 'generated-image.png').trim();
  return {
    previewPath,
    relPath,
    absPath,
    cachePath,
    fileName,
    mimeType: String(raw.mime_type || raw.mimeType || '').trim(),
    provider: String(raw.provider || '').trim(),
    model: String(raw.model || '').trim(),
    prompt: String(raw.prompt || '').trim(),
    revisedPrompt: String(raw.revised_prompt || raw.revisedPrompt || '').trim(),
    aspectRatio: String(raw.aspect_ratio || raw.aspectRatio || '').trim(),
    bytes: Number(raw.bytes || 0) || 0,
  };
}

function getGeneratedImagePreviewPath(image) {
  const normalized = normalizeGeneratedImageEntry(image);
  return normalized ? normalized.previewPath : '';
}

function getGeneratedImageCopyPath(image) {
  const normalized = normalizeGeneratedImageEntry(image);
  return normalized ? (normalized.absPath || normalized.relPath || normalized.previewPath) : '';
}

function getGeneratedImageInlineSrc(image) {
  const previewPath = getGeneratedImagePreviewPath(image);
  return previewPath ? `/api/canvas/inline?path=${encodeURIComponent(previewPath)}` : '';
}

export function normalizeGeneratedVideoEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const relPath = normalizeCanvasPath(raw.rel_path || raw.relPath || '');
  const absPath = normalizeCanvasPath(raw.path || raw.absPath || '');
  const cachePath = normalizeCanvasPath(raw.cache_path || raw.cachePath || '');
  const previewPath = absPath || relPath || cachePath;
  if (!previewPath) return null;
  const fileName = String(raw.file_name || raw.fileName || previewPath.split('/').pop() || 'generated-video.mp4').trim();
  return {
    previewPath,
    relPath,
    absPath,
    cachePath,
    fileName,
    mimeType: String(raw.mime_type || raw.mimeType || 'video/mp4').trim() || 'video/mp4',
    provider: String(raw.provider || '').trim(),
    model: String(raw.model || '').trim(),
    prompt: String(raw.prompt || '').trim(),
    mode: String(raw.mode || '').trim(),
    duration: Number(raw.duration || 0) || 0,
    resolution: String(raw.resolution || '').trim(),
    bytes: Number(raw.bytes || 0) || 0,
    sourceUrl: String(raw.source_url || raw.sourceUrl || '').trim(),
  };
}

function getGeneratedVideoInlineSrc(video) {
  const normalized = normalizeGeneratedVideoEntry(video);
  return normalized ? `/api/canvas/inline?path=${encodeURIComponent(normalized.previewPath)}` : '';
}

function getGeneratedVideoDownloadSrc(video) {
  const normalized = normalizeGeneratedVideoEntry(video);
  return normalized ? `/api/canvas/download?path=${encodeURIComponent(normalized.absPath || normalized.relPath || normalized.previewPath)}` : '';
}

export async function copyTextToClipboard(text, successTitle, successBody = '') {
  const value = String(text || '').trim();
  if (!value) return;
  try {
    if (!navigator.clipboard?.writeText) throw new Error('Clipboard access is not available.');
    await navigator.clipboard.writeText(value);
    showToast(successTitle, successBody, 'success');
  } catch (err) {
    showToast('Clipboard copy failed', String(err?.message || err || 'Unknown clipboard error.'), 'error');
  }
}

async function copyGeneratedImagePath(pathValue) {
  const normalizedPath = normalizeCanvasPath(pathValue || '');
  if (!normalizedPath) return;
  const filename = normalizedPath.split('/').pop() || normalizedPath;
  await copyTextToClipboard(normalizedPath, 'Image path copied', filename);
}

async function copyGeneratedImageToClipboard(diskPath, filename = 'generated-image.png') {
  const previewPath = normalizeCanvasPath(diskPath || '');
  if (!previewPath) return;
  try {
    if (!navigator.clipboard?.write || typeof window.ClipboardItem === 'undefined') {
      throw new Error('Image clipboard copy is not supported in this browser.');
    }
    const response = await fetch(`/api/canvas/inline?path=${encodeURIComponent(previewPath)}`);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const blob = await response.blob();
    const mimeType = blob.type || 'image/png';
    await navigator.clipboard.write([
      new window.ClipboardItem({ [mimeType]: blob }),
    ]);
    showToast('Image copied', filename, 'success');
  } catch (err) {
    showToast('Image copy failed', String(err?.message || err || 'Unknown clipboard error.'), 'error');
  }
}

function getGeneratedImageRowsForMessage(messageIndex) {
  const msgIndex = Number(messageIndex);
  if (!Number.isInteger(msgIndex) || msgIndex < 0) return [];
  const msg = window.chatHistory?.[msgIndex];
  return Array.isArray(msg?.generatedImages)
    ? msg.generatedImages.map((image) => normalizeGeneratedImageEntry(image)).filter(Boolean)
    : [];
}

function getSelectedGeneratedImageForMessage(messageIndex, imageIndex = null) {
  const rows = getGeneratedImageRowsForMessage(messageIndex);
  if (!rows.length) return { rows, selected: null, selectedIndex: 0 };
  const msg = window.chatHistory?.[Number(messageIndex)];
  const requestedIndex = Number(imageIndex);
  const savedIndex = Number(msg?.generatedImageSelectedIndex || 0);
  const rawIndex = Number.isInteger(requestedIndex) && requestedIndex >= 0 ? requestedIndex : savedIndex;
  const selectedIndex = Math.max(0, Math.min(rows.length - 1, Number.isInteger(rawIndex) ? rawIndex : 0));
  return { rows, selected: rows[selectedIndex], selectedIndex };
}

async function copyGeneratedImageSetToClipboard(messageIndex, imageIndex = null, all = false) {
  const { rows, selected } = getSelectedGeneratedImageForMessage(messageIndex, imageIndex);
  const targets = all ? rows : (selected ? [selected] : []);
  if (!targets.length) return;
  try {
    if (!navigator.clipboard?.write || typeof window.ClipboardItem === 'undefined') {
      throw new Error('Image clipboard copy is not supported in this browser.');
    }
    const items = [];
    for (const image of targets) {
      const previewPath = normalizeCanvasPath(image.previewPath || '');
      if (!previewPath) continue;
      const response = await fetch(`/api/canvas/inline?path=${encodeURIComponent(previewPath)}`);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const blob = await response.blob();
      const mimeType = blob.type || image.mimeType || 'image/png';
      items.push(new window.ClipboardItem({ [mimeType]: blob }));
    }
    if (!items.length) return;
    await navigator.clipboard.write(items);
    showToast(all && items.length > 1 ? 'Images copied' : 'Image copied', all && items.length > 1 ? `${items.length} images copied to clipboard.` : (targets[0]?.fileName || ''), 'success');
  } catch (err) {
    showToast('Image copy failed', String(err?.message || err || 'Unknown clipboard error.'), 'error');
  }
}

async function saveGeneratedImageSet(messageIndex, imageIndex = null, all = false) {
  const { rows, selected } = getSelectedGeneratedImageForMessage(messageIndex, imageIndex);
  const targets = all ? rows : (selected ? [selected] : []);
  for (const image of targets) {
    await saveGeneratedImageFile(image.previewPath, image.fileName);
  }
}

function closeGeneratedImageQuickModal() {
  document.getElementById('assistant-image-quick-modal')?.remove();
  document.removeEventListener('keydown', handleGeneratedImageModalEscape);
}

function handleGeneratedImageModalEscape(evt) {
  if (evt.key === 'Escape') closeGeneratedImageQuickModal();
}

function openGeneratedImageSaveCopyModal(messageIndex, imageIndex = null) {
  closeGeneratedImageQuickModal();
  const { rows, selected, selectedIndex } = getSelectedGeneratedImageForMessage(messageIndex, imageIndex);
  if (!selected) return;
  const multi = rows.length > 1;
  const modal = document.createElement('div');
  modal.id = 'assistant-image-quick-modal';
  modal.className = 'assistant-image-modal assistant-image-modal--quick';
  modal.innerHTML = `
    <div class="assistant-image-modal-backdrop" data-assistant-image-close="1"></div>
    <div class="assistant-image-quick-panel" role="dialog" aria-modal="true" aria-label="Save or copy generated image">
      <button class="assistant-image-modal-close" type="button" data-assistant-image-close="1" aria-label="Close">×</button>
      <strong>Save or copy image</strong>
      <span>${escHtml(multi ? `Image ${selectedIndex + 1} of ${rows.length}` : selected.fileName)}</span>
      <div class="assistant-image-quick-actions">
        <button type="button" onclick="saveGeneratedImageSet(${Number(messageIndex)}, ${selectedIndex}, false); closeGeneratedImageQuickModal();">Save current</button>
        <button type="button" onclick="copyGeneratedImageSetToClipboard(${Number(messageIndex)}, ${selectedIndex}, false); closeGeneratedImageQuickModal();">Copy current</button>
        ${multi ? `<button type="button" onclick="saveGeneratedImageSet(${Number(messageIndex)}, ${selectedIndex}, true); closeGeneratedImageQuickModal();">Save all ${rows.length}</button>
        <button type="button" onclick="copyGeneratedImageSetToClipboard(${Number(messageIndex)}, ${selectedIndex}, true); closeGeneratedImageQuickModal();">Copy all ${rows.length}</button>` : ''}
      </div>
    </div>`;
  modal.addEventListener('click', (evt) => {
    if (evt.target?.closest?.('[data-assistant-image-close]')) closeGeneratedImageQuickModal();
  });
  document.body.appendChild(modal);
  document.addEventListener('keydown', handleGeneratedImageModalEscape);
}

function openGeneratedImagePreviewModal(messageIndex, imageIndex = null) {
  closeGeneratedImageQuickModal();
  const { rows, selected, selectedIndex } = getSelectedGeneratedImageForMessage(messageIndex, imageIndex);
  if (!selected) return;
  const previewPath = selected.previewPath;
  const openPath = selected.absPath || selected.relPath || selected.previewPath;
  const copyPath = selected.absPath || selected.relPath || selected.previewPath;
  const promptPreview = selected.revisedPrompt || selected.prompt || '';
  const thumbsHtml = rows.length > 1
    ? `<div class="assistant-image-modal-thumbs" aria-label="Generated image set">
        ${rows.map((image, idx) => `
          <button
            type="button"
            class="${idx === selectedIndex ? 'active' : ''}"
            title="Show image ${idx + 1}"
            aria-label="Show image ${idx + 1}"
            onclick="openGeneratedImagePreviewModal(${Number(messageIndex)}, ${idx})"
          >
            <img src="${escHtml(getGeneratedImageInlineSrc(image))}" alt="${escHtml(image.fileName || `Generated image ${idx + 1}`)}" loading="lazy" decoding="async">
            <span>${idx + 1}</span>
          </button>
        `).join('')}
      </div>`
    : '';
  const modal = document.createElement('div');
  modal.id = 'assistant-image-quick-modal';
  modal.className = 'assistant-image-modal assistant-image-modal--preview';
  modal.innerHTML = `
    <div class="assistant-image-modal-backdrop" data-assistant-image-close="1"></div>
    <div class="assistant-image-preview-panel" role="dialog" aria-modal="true" aria-label="Generated image preview">
      <button class="assistant-image-modal-close" type="button" data-assistant-image-close="1" aria-label="Close">×</button>
      <div class="assistant-image-modal-body">
        <div class="assistant-image-modal-stage">
          <img src="${escHtml(getGeneratedImageInlineSrc(selected))}" alt="${escHtml(selected.fileName || 'Generated image')}" loading="eager" decoding="async">
        </div>
        ${thumbsHtml}
      </div>
      <div class="assistant-image-modal-footer">
        <div class="assistant-image-modal-meta">
          <strong>${escHtml(selected.fileName || 'Generated image')}</strong>
          <span>${rows.length > 1 ? escHtml(`Image ${selectedIndex + 1} of ${rows.length}`) : 'Generated image'}</span>
        </div>
        <div class="assistant-image-modal-actions">
          <button type="button" onclick="closeGeneratedImageQuickModal(); openGeneratedImageInCanvas(${encodeInlineJsString(openPath)}, ${encodeInlineJsString(selected.fileName)});">Open in Canvas</button>
          <button type="button" onclick="closeGeneratedImageQuickModal(); canvasExtractLayersFromSource(${encodeInlineJsString(openPath)}, ${encodeInlineJsString(promptPreview)});" ${creativeLayerExtractionBusy ? 'disabled' : ''}>Extract Layers</button>
          <button type="button" onclick="copyGeneratedImageToClipboard(${encodeInlineJsString(previewPath)}, ${encodeInlineJsString(selected.fileName)});">Copy Image</button>
          <button type="button" onclick="copyGeneratedImagePath(${encodeInlineJsString(copyPath)});">Copy Path</button>
          <button type="button" onclick="saveGeneratedImageFile(${encodeInlineJsString(previewPath)}, ${encodeInlineJsString(selected.fileName)});">Save</button>
        </div>
      </div>
    </div>`;
  modal.addEventListener('click', (evt) => {
    if (evt.target?.closest?.('[data-assistant-image-close]')) closeGeneratedImageQuickModal();
  });
  document.body.appendChild(modal);
  document.addEventListener('keydown', handleGeneratedImageModalEscape);
}

async function saveGeneratedImageFile(diskPath, filename = 'generated-image.png') {
  const previewPath = normalizeCanvasPath(diskPath || '');
  if (!previewPath) return;
  try {
    if (typeof window.showSaveFilePicker !== 'function') {
      canvasDownloadFile(previewPath, filename);
      return;
    }
    const response = await fetch(`/api/canvas/inline?path=${encodeURIComponent(previewPath)}`);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const blob = await response.blob();
    const extMatch = String(filename || '').match(/(\.[a-z0-9]+)$/i);
    const types = blob.type
      ? [{
          description: 'Image file',
          accept: { [blob.type]: [extMatch ? extMatch[1] : '.png'] },
        }]
      : undefined;
    const handle = await window.showSaveFilePicker({
      suggestedName: filename,
      types,
    });
    const writable = await handle.createWritable();
    await writable.write(blob);
    await writable.close();
    showToast('Image saved', filename, 'success');
  } catch (err) {
    if (err?.name === 'AbortError') return;
    showToast('Save failed', String(err?.message || err || 'Unknown save error.'), 'error');
  }
}

async function openGeneratedImageInCanvas(diskPath, label) {
  const targetPath = normalizeCanvasPath(diskPath || '');
  if (!targetPath) return;
  const targetLabel = String(label || targetPath.split('/').pop() || targetPath).trim();
  try {
    if (isBrowserCanvasSurfaceActive()) {
      showCanvasFilesSurface();
    }
    if (isCreativeModeLocked()) {
      try {
        await exitCreativeModeForBrowserSwitch({
          sessionId: getCurrentChatModeSessionId(),
          mode: window.currentCreativeMode,
        });
      } catch (err) {
        const sid = getCurrentChatModeSessionId();
        if (sid) applySessionCreativeMode(sid, null);
        else {
          window.currentCreativeMode = null;
          applyCreativeModeUI();
        }
      }
    }
    await canvasPresentFile(targetPath, targetLabel);
  } catch (err) {
    showToast('Could not open image in Canvas', String(err?.message || err || 'Unknown canvas error.'), 'error');
  }
}

function setGeneratedImagePreview(messageIndex, imageIndex) {
  const msgIndex = Number(messageIndex);
  const nextIndex = Number(imageIndex);
  if (!Number.isInteger(msgIndex) || !Number.isInteger(nextIndex) || msgIndex < 0 || nextIndex < 0) return;
  const msg = window.chatHistory[msgIndex];
  if (!msg || !Array.isArray(msg.generatedImages)) return;
  if (nextIndex >= msg.generatedImages.length) return;
  msg.generatedImageSelectedIndex = nextIndex;
  persistActiveChat();
  renderChatMessages();
}

export function renderAssistantGeneratedImages(message, messageIndex) {
  const rows = Array.isArray(message?.generatedImages)
    ? message.generatedImages.map((image) => normalizeGeneratedImageEntry(image)).filter(Boolean)
    : [];
  if (!rows.length) return '';

  const rawSelectedIndex = Number(message?.generatedImageSelectedIndex || 0);
  const selectedIndex = Number.isInteger(rawSelectedIndex)
    ? Math.max(0, Math.min(rows.length - 1, rawSelectedIndex))
    : 0;
  const selected = rows[selectedIndex] || rows[0];
  if (!selected) return '';

  const previewPath = selected.previewPath;
  const copyPath = selected.absPath || selected.relPath || selected.previewPath;
  const inlineSrc = getGeneratedImageInlineSrc(selected);
  const copyPathArg = encodeInlineJsString(copyPath);
  const promptPreview = selected.revisedPrompt || selected.prompt;
  const thumbsHtml = rows.length > 1
    ? `
      <div class="assistant-image-thumb-rail">
        ${rows.map((image, idx) => {
          const thumbSrc = getGeneratedImageInlineSrc(image);
          const isActive = idx === selectedIndex;
          return `
            <button
              class="assistant-image-thumb${isActive ? ' active' : ''}"
              type="button"
              title="Show image ${idx + 1}"
              aria-label="Show image ${idx + 1}"
              onclick="setGeneratedImagePreview(${Number(messageIndex)}, ${idx})"
            >
              <img src="${escHtml(thumbSrc)}" alt="${escHtml(image.fileName || `Generated image ${idx + 1}`)}" loading="eager" decoding="async">
            </button>`;
        }).join('')}
      </div>`
    : '';

  return `
    <div class="assistant-image-gallery">
      <div class="assistant-image-card${rows.length > 1 ? ' assistant-image-card--multi' : ''}" data-count="${rows.length}">
        <div class="assistant-image-stage">
          <button class="assistant-image-preview assistant-image-preview--selectable" type="button" title="Preview generated image" aria-label="Preview generated image" onclick="openGeneratedImagePreviewModal(${Number(messageIndex)}, ${selectedIndex})">
            <img src="${escHtml(inlineSrc)}" alt="${escHtml(promptPreview || selected.fileName || 'Generated image')}" loading="eager" decoding="async" fetchpriority="high">
          </button>
          ${thumbsHtml}
        </div>
        <div class="assistant-image-footer">
          <div class="assistant-image-actions">
            <button class="assistant-image-btn assistant-image-action-text assistant-image-btn--primary" type="button" title="Save or copy image" aria-label="Save or copy image" onclick="openGeneratedImageSaveCopyModal(${Number(messageIndex)}, ${selectedIndex})">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
              <span>Save/copy image</span>
            </button>
            <button class="assistant-image-btn assistant-image-action-text" type="button" title="Copy saved file path" aria-label="Copy saved file path" onclick="copyGeneratedImagePath(${copyPathArg})">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10 13a5 5 0 0 0 7.07 0l3.54-3.54a5 5 0 0 0-7.07-7.07L11 4"/><path d="M14 11a5 5 0 0 0-7.07 0L3.39 14.54a5 5 0 1 0 7.07 7.07L13 19"/></svg>
              <span>Copy file path</span>
            </button>
          </div>
        </div>
      </div>
    </div>`;
}

export function renderAssistantGeneratedVideos(message) {
  const rows = Array.isArray(message?.generatedVideos)
    ? message.generatedVideos.map((video) => normalizeGeneratedVideoEntry(video)).filter(Boolean)
    : [];
  if (!rows.length) return '';

  return `
    <div class="assistant-image-gallery">
      ${rows.map((video) => {
        const inlineSrc = getGeneratedVideoInlineSrc(video);
        const downloadSrc = getGeneratedVideoDownloadSrc(video);
        const openPath = video.absPath || video.relPath || video.previewPath;
        const openPathArg = encodeInlineJsString(openPath);
        const fileNameArg = encodeInlineJsString(video.fileName);
        const copyPathArg = encodeInlineJsString(openPath);
        const metaParts = [
          video.provider || 'Generated video',
          video.model,
          video.resolution,
          video.duration ? `${video.duration}s` : '',
          formatGeneratedImageSize(video.bytes),
        ].filter(Boolean);
        return `
          <div class="assistant-image-card">
            <div class="assistant-image-stage">
              <video
                class="assistant-generated-video"
                src="${escHtml(inlineSrc)}"
                controls
                playsinline
                preload="metadata"
                style="width:100%;max-height:420px;display:block;background:#050816;border-radius:12px;object-fit:contain"
              ></video>
            </div>
            <div class="assistant-image-footer">
              <div class="assistant-image-meta">
                <div class="assistant-image-name">${escHtml(video.fileName || 'Generated video')}</div>
                ${metaParts.length ? `<div class="assistant-image-subtitle">${escHtml(metaParts.join(' | '))}</div>` : ''}
              </div>
              <div class="assistant-image-actions">
                <button class="assistant-image-btn" type="button" title="Open in Canvas" aria-label="Open in Canvas" onclick="canvasPresentFile(${openPathArg}, ${fileNameArg})">
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="20" height="18" rx="2"/><path d="M8 9l-4 3 4 3"/><path d="M16 9l4 3-4 3"/><path d="M12 6v12"/></svg>
                </button>
                <button class="assistant-image-btn" type="button" title="Copy saved file path" aria-label="Copy saved file path" onclick="copyGeneratedImagePath(${copyPathArg})">
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10 13a5 5 0 0 0 7.07 0l3.54-3.54a5 5 0 0 0-7.07-7.07L11 4"/><path d="M14 11a5 5 0 0 0-7.07 0L3.39 14.54a5 5 0 1 0 7.07 7.07L13 19"/></svg>
                </button>
                <a class="assistant-image-btn assistant-image-btn--primary" href="${escHtml(downloadSrc)}" download="${escHtml(video.fileName)}" title="Download video" aria-label="Download video">
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
                </a>
              </div>
            </div>
          </div>`;
      }).join('')}
    </div>`;
}

export function isGenerateImagePendingFromEntries(...entryGroups) {
  const rawEntries = entryGroups.flatMap((group) => Array.isArray(group) ? group : []);
  const entries = [];
  const seen = new Set();
  rawEntries.forEach((entry) => {
    if (!entry || typeof entry !== 'object') return;
    const type = String(entry?.type || '').toLowerCase();
    const extra = entry?.extra && typeof entry.extra === 'object' ? entry.extra : {};
    const eventKey = String(extra.eventKey || entry.eventKey || '').trim();
    const activity = entry?.activity && typeof entry.activity === 'object' ? entry.activity : {};
    const callId = String(activity.callId || activity.call_id || activity.activityId || extra.callId || extra.call_id || extra.toolCallId || extra.tool_call_id || entry.callId || entry.call_id || entry.toolCallId || '').trim();
    const text = String(entry?.text || entry?.content || entry?.message || '').replace(/\s+/g, ' ').trim();
    const key = `${type}|${eventKey || callId || text}`;
    if (seen.has(key)) return;
    seen.add(key);
    entries.push(entry);
  });
  const activeImageCalls = new Set();
  let observedImageActivity = false;
  entries.forEach((entry) => {
    const type = String(entry?.type || '').toLowerCase();
    const extra = entry?.extra && typeof entry.extra === 'object' ? entry.extra : {};
    const activity = entry?.activity && typeof entry.activity === 'object' ? entry.activity : {};
    const args = activity.args && typeof activity.args === 'object'
      ? activity.args
      : extra.args && typeof extra.args === 'object'
        ? extra.args
        : entry?.args && typeof entry.args === 'object'
          ? entry.args
          : {};
    const action = String(
      activity.action
      || activity.toolName
      || activity.tool_name
      || activity.name
      || extra.action
      || extra.toolName
      || extra.tool_name
      || extra.name
      || entry?.action
      || entry?.toolName
      || entry?.tool_name
      || entry?.name
      || '',
    ).trim().toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '');
    if (!['generate_image', 'image_gen', 'imagegen', 'image_generation', 'voice_generate_image', 'creative_generate_image_shot'].includes(action)) return;
    const presentationMode = String(
      args.presentation_mode
      || args.presentationMode
      || activity.presentation_mode
      || activity.presentationMode
      || extra.presentation_mode
      || extra.presentationMode
      || entry?.presentation_mode
      || entry?.presentationMode
      || '',
    ).trim().toLowerCase();
    const key = String(
      activity.callId
      || activity.call_id
      || activity.activityId
      || extra.callId
      || extra.call_id
      || extra.toolCallId
      || extra.tool_call_id
      || entry?.callId
      || entry?.call_id
      || entry?.toolCallId
      || entry?.eventKey
      || extra.eventKey
      || `${action || 'image'}:anonymous`,
    ).trim();
    const hasIdentity = !!(
      entry?.callId
      || entry?.eventKey
      || extra.callId
      || extra.call_id
      || extra.toolCallId
      || extra.tool_call_id
      || extra.eventKey
      || activity.callId
      || activity.activityId
    );
    if (type === 'result' || type === 'error' || type === 'tool_result') {
      if (presentationMode === 'background') return;
      if (entry?.callId || entry?.eventKey || extra.callId || extra.call_id || extra.toolCallId || extra.tool_call_id || extra.eventKey || activity.callId || activity.activityId) activeImageCalls.delete(key);
      else activeImageCalls.clear();
      return;
    }
    if (type === 'tool' || type === 'call' || type === 'tool_call') {
      if (presentationMode !== 'foreground') return;
      observedImageActivity = true;
      activeImageCalls.add(key);
      return;
    }
    // A progress or prose row can mention image generation, but it cannot
    // create this loader without an explicit foreground tool call.
    if (presentationMode === 'background' || !hasIdentity || !activeImageCalls.has(key)) return;
  });
  return observedImageActivity && activeImageCalls.size > 0;
}

export function renderGeneratedImageLoadingCard() {
  return `
    <div class="assistant-image-gallery assistant-image-gallery--pending" aria-live="polite">
      <div class="assistant-image-card assistant-image-card--pending">
        <div class="assistant-image-pending-preview">
          <div class="assistant-image-pending-grid" aria-hidden="true"></div>
          <div class="assistant-image-pending-scan" aria-hidden="true"></div>
        </div>
        <div class="assistant-image-footer assistant-image-footer--pending">
          <div class="assistant-image-meta">
            <div class="assistant-image-name">Generating image</div>
            <div class="assistant-image-subtitle">Building the preview. GPT image jobs can take about 60-120 seconds depending on model, references, and count.</div>
          </div>
          <div class="assistant-image-pending-spinner" aria-hidden="true"></div>
        </div>
      </div>
    </div>`;
}
window.renderAssistantGeneratedImages = renderAssistantGeneratedImages;
window.setGeneratedImagePreview = setGeneratedImagePreview;
// window.getFileIcon — first declaration already exposed above
window.renderFilePills = renderFilePills;
window.copyGeneratedImagePath = copyGeneratedImagePath;
window.copyGeneratedImageToClipboard = copyGeneratedImageToClipboard;
window.copyGeneratedImageSetToClipboard = copyGeneratedImageSetToClipboard;
window.saveGeneratedImageSet = saveGeneratedImageSet;
window.openGeneratedImageSaveCopyModal = openGeneratedImageSaveCopyModal;
window.openGeneratedImagePreviewModal = openGeneratedImagePreviewModal;
window.closeGeneratedImageQuickModal = closeGeneratedImageQuickModal;
window.saveGeneratedImageFile = saveGeneratedImageFile;
window.openGeneratedImageInCanvas = openGeneratedImageInCanvas;
