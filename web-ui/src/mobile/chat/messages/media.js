// Generated and presented media: normalize, merge, gallery and viewer.
import { ICONS, escapeHtml, el } from '../../mobile-shell.js';
import { buildInlineMediaUrl, buildDownloadMediaUrl, buildWorkspaceCanvasUrl } from '../../mobile-api.js';
import { _formatBytes } from '../renderer-bridge.js';

function _renderMobileGeneratedFiles(files) {
  const media = _normalizeMobileMediaList(files);
  if (!media.length) return '';
  return _renderMobileMediaGallery(media);
}

export function _mobileFileExt(pathOrName) {
  const base = String(pathOrName || '').split(/[\\/]/).pop() || '';
  const m = base.toLowerCase().match(/\.([a-z0-9]+)(?:[?#].*)?$/);
  return m ? m[1] : '';
}

export function _mobileMediaKind(item) {
  const declared = String(item?.kind || item?.type || '').toLowerCase();
  const mime = String(item?.mime_type || item?.mimeType || '').toLowerCase();
  const src = String(item?.path || item?.absPath || item?.rel_path || item?.relPath || item?.cache_path || item?.cachePath || item?.url || item?.src || item || '');
  const ext = _mobileFileExt(src || item?.file_name || item?.fileName || item?.name);
  if (declared === 'image' || mime.startsWith('image/') || ['png','jpg','jpeg','gif','webp','bmp','svg'].includes(ext)) return 'image';
  if (declared === 'video' || mime.startsWith('video/') || ['mp4','webm','mov','m4v','avi','mkv'].includes(ext)) return 'video';
  if (declared === 'audio' || mime.startsWith('audio/') || ['mp3','wav','m4a','ogg','aac','flac'].includes(ext)) return 'audio';
  return 'file';
}

export function _mobileMediaPath(item) {
  if (typeof item === 'string') return item.trim();
  return String(item?.path || item?.absPath || item?.rel_path || item?.relPath || item?.to_path || item?.toPath || item?.from_path || item?.fromPath || item?.cache_path || item?.cachePath || item?.workspacePath || item?.url || item?.src || '').trim();
}

function _mobileMediaName(item, path) {
  if (typeof item === 'string') return String(path || item).split(/[\\/]/).pop() || 'file';
  return String(item?.file_name || item?.fileName || item?.name || item?.title || String(path || '').split(/[\\/]/).pop() || 'file').trim();
}

function _mobilePreviewAttr(url, video = false) {
  return window.__promMobilePreviewAttrs?.(url, escapeHtml, video) || `src="${escapeHtml(url)}"`;
}

export function _mobileMediaUrl(media, mode = 'inline') {
  if (media.dataUrl) return media.dataUrl;
  if (/^https?:\/\//i.test(media.path)) return media.path;
  if (!media.path) return '#';
  if (mode === 'download') return buildDownloadMediaUrl(media.path);
  const ext = _mobileFileExt(media.path || media.name);
  if (['html', 'htm'].includes(ext)) return buildWorkspaceCanvasUrl(media.path);
  return buildInlineMediaUrl(media.path);
}

export function _normalizeMobileMedia(item) {
  if (!item) return null;
  const dataUrl = item?.dataUrl || (item?.base64 ? `data:${item?.mimeType || item?.mime_type || 'image/png'};base64,${item.base64}` : '');
  const path = _mobileMediaPath(item);
  if (!path && !dataUrl) return null;
  const kind = _mobileMediaKind(item);
  const name = _mobileMediaName(item, path || dataUrl);
  return {
    kind,
    path,
    dataUrl,
    name,
    prompt: String(item?.prompt || item?.revised_prompt || item?.revisedPrompt || '').trim(),
    provider: String(item?.provider || '').trim(),
    model: String(item?.model || '').trim(),
    bytes: Number(item?.bytes || 0) || 0,
    generated: item?.generated === true,
    gallery: item?.gallery === true,
    deliveryBatchId: String(item?.deliveryBatchId || item?.batchId || '').trim(),
    deliveryBatchIndex: Number.isFinite(Number(item?.deliveryBatchIndex ?? item?.batchIndex))
      ? Number(item?.deliveryBatchIndex ?? item?.batchIndex)
      : -1,
  };
}

export const MOBILE_MERGE_MEDIA_KEYS = new Set(['generatedImages', 'generatedVideos', 'files', 'artifacts']);

export function _normalizeMobileMediaList(value) {
  const list = Array.isArray(value) ? value : (value ? [value] : []);
  const seen = new Set();
  return list.map(_normalizeMobileMedia).filter((media) => {
    if (!media) return false;
    const key = media.dataUrl || media.path || media.name;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function _dedupeMobileMediaList(mediaList) {
  const seen = new Set();
  return (Array.isArray(mediaList) ? mediaList : []).filter((media) => {
    const key = media?.dataUrl || media?.path || media?.name;
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function _collectMessageGeneratedImages(m) {
  const b = m?.body || {};
  // Background generations are working assets. They are already rendered in
  // the tool timeline by the generated-image vision event, so promoting the
  // same files into the assistant's large final gallery duplicates the image.
  // Check the durable trace as well as the live flag so reopened chats keep the
  // same presentation.
  const traceSources = [
    ...(Array.isArray(m?.liveTraceEntries) ? m.liveTraceEntries : []),
    ...(Array.isArray(m?.processEntries) ? m.processEntries : []),
    ...(Array.isArray(b?.processEntries) ? b.processEntries : []),
  ];
  const hasInlineGeneratedImage = m?._pmBackgroundImageGeneration === true
    || traceSources.some((entry) => /^generated_image(?:_|$)/i.test(String(entry?.preview?.artifactKind || '')));
  if (hasInlineGeneratedImage) return [];
  return _normalizeMobileMediaList(m?.generatedImages || b.generatedImages).map(x => ({ ...x, kind: 'image', generated: true }));
}

function _collectMessageGeneratedVideos(m) {
  const b = m?.body || {};
  return _normalizeMobileMediaList(m?.generatedVideos || b.generatedVideos).map(x => ({ ...x, kind: 'video', generated: true }));
}

export function _collectMessageMedia(m) {
  const b = m.body || {};
  const fromImages = _collectMessageGeneratedImages(m);
  const fromVideos = _collectMessageGeneratedVideos(m);
  const fromFiles = _normalizeMobileMediaList(b.files || m.files);
  return _dedupeMobileMediaList([...fromImages, ...fromVideos, ...fromFiles]);
}

export function _mergeMobileMediaIntoMessage(message, items) {
  if (!message) return;
  const merged = _normalizeMobileMediaList([
    ..._normalizeMobileMediaList(message.body?.files),
    ..._normalizeMobileMediaList(message.files),
    ..._normalizeMobileMediaList(items),
  ]);
  if (!merged.length) return;
  const files = merged.map((media) => ({
    kind: media.kind,
    path: media.path,
    dataUrl: media.dataUrl,
    name: media.name,
    file_name: media.name,
    bytes: media.bytes,
    generated: media.generated === true,
    gallery: media.gallery === true,
    deliveryBatchId: media.deliveryBatchId,
    deliveryBatchIndex: media.deliveryBatchIndex,
  }));
  if (!message.body || typeof message.body !== 'object') message.body = { sender: 'Prometheus', text: '' };
  message.body.files = files;
  message.files = files;
}

export function _mergeMobileProductCarouselIntoMessage(message, carousel) {
  if (!message || !carousel || typeof carousel !== 'object') return;
  const items = Array.isArray(carousel.items) ? carousel.items.filter(Boolean) : [];
  if (!items.length) return;
  const existingItems = Array.isArray(message.productCarousel?.items) ? message.productCarousel.items : [];
  const byKey = new Map();
  for (const item of existingItems) {
    const key = String(item?.productUrl || item?.title || '').trim();
    if (key) byKey.set(key, item);
  }
  for (const item of items) {
    const key = String(item?.productUrl || item?.title || '').trim();
    if (key && !byKey.has(key)) byKey.set(key, item);
  }
  const mergedItems = Array.from(byKey.values());
  if (!mergedItems.length) return;
  message.productCarousel = {
    title: String(message.productCarousel?.title || carousel.title || '').trim(),
    items: mergedItems,
  };
}

function _renderMobileGeneratedImageBatch(mediaList) {
  const list = _dedupeMobileMediaList(_normalizeMobileMediaList(mediaList).map((media) => ({ ...media, kind: 'image', generated: true })));
  if (!list.length) return '';
  const first = list[0];
  const firstSrc = _mobileMediaUrl(first, 'inline');
  const firstDownload = _mobileMediaUrl(first, 'download');
  const primaryAttrs = `data-pm-media data-pm-generated-primary data-kind="image" data-src="${escapeHtml(firstSrc)}" data-download="${escapeHtml(firstDownload)}" data-name="${escapeHtml(first.name)}" data-path="${escapeHtml(first.path || '')}" data-index="0"`;
  const thumbs = list.length > 1 ? `<div class="pm-generated-image-thumbs" aria-label="Image options">${list.map((media, idx) => {
    const src = _mobileMediaUrl(media, 'inline');
    const download = _mobileMediaUrl(media, 'download');
    const attrs = `data-pm-generated-thumb data-kind="image" data-src="${escapeHtml(src)}" data-download="${escapeHtml(download)}" data-name="${escapeHtml(media.name)}" data-path="${escapeHtml(media.path || '')}" data-index="${idx}"`;
    return `<button type="button" class="pm-generated-image-thumb${idx === 0 ? ' selected' : ''}" ${attrs} aria-label="Show image ${idx + 1}" aria-pressed="${idx === 0 ? 'true' : 'false'}"><img ${_mobilePreviewAttr(src)} alt="${escapeHtml(media.name)}" loading="lazy" decoding="async"><span>${idx + 1}</span></button>`;
  }).join('')}</div>` : '';
  return `<div class="pm-generated-image-batch" data-count="${escapeHtml(String(list.length))}">
    <button type="button" class="pm-generated-image-primary" ${primaryAttrs}><img ${_mobilePreviewAttr(firstSrc)} alt="${escapeHtml(first.name)}" loading="lazy" decoding="async"></button>
    ${thumbs}
  </div>`;
}

export function _mobileToolEventName(evtOrName) {
  if (typeof evtOrName === 'string') return evtOrName.replace(/\s+/g, '_').toLowerCase();
  const evt = evtOrName && typeof evtOrName === 'object' ? evtOrName : {};
  const raw = String(
    evt.action
    || evt.name
    || evt.toolName
    || evt.tool_name
    || evt.tool
    || evt.label
    || '',
  ).trim();
  return raw.replace(/\s+/g, '_').toLowerCase();
}

export function _isMobileGenerateImageToolName(name) {
  const value = _mobileToolEventName(name)
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '');
  return value === 'generate_image'
    || value === 'image_gen'
    || value === 'imagegen'
    || value === 'image_generation'
    || value === 'voice_generate_image'
    || value === 'creative_generate_image_shot';
}

export function _isMobileGenerateVideoToolName(name) {
  const value = _mobileToolEventName(name)
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '');
  return value === 'generate_video'
    || value === 'video_generation'
    || value === 'voice_generate_video'
    || value === 'creative_generate_video_shot';
}

export function _isMobileExplicitMediaToolName(name) {
  const value = _mobileToolEventName(name)
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '');
  return _isMobileGenerateImageToolName(value)
    || _isMobileGenerateVideoToolName(value)
    || value === 'present_file'
    || value === 'canvas_present'
    || value.startsWith('creative_')
    || value.startsWith('hyperframes_');
}

export function _isMobileImageGenerationStreamEntry(entry) {
  const activity = entry?.activity && typeof entry.activity === 'object' ? entry.activity : {};
  const extra = entry?.extra && typeof entry.extra === 'object' ? entry.extra : {};
  const args = activity.args && typeof activity.args === 'object'
    ? activity.args
    : extra.args && typeof extra.args === 'object'
      ? extra.args
      : entry?.args && typeof entry.args === 'object'
        ? entry.args
        : {};
  const action = _mobileToolEventName(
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
    || entry?.name,
  );
  if (!_isMobileGenerateImageToolName(action)) return false;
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
  return presentationMode === 'foreground';
}

export function _renderMobileGeneratedImageLoadingCard() {
  return `<div class="pm-generated-image-batch pm-generated-image-batch--pending" aria-live="polite">
    <div class="pm-generated-image-loading-panel">
      <span class="pm-generated-image-particles" aria-hidden="true"></span>
      <span class="pm-generated-image-orb" aria-hidden="true"></span>
      <i aria-hidden="true"></i>
    </div>
  </div>`;
}

export function _renderMobileMediaGallery(mediaList) {
  const list = Array.isArray(mediaList) ? mediaList : [];
  if (!list.length) return '';
  const generatedImages = list
    .filter((media) => media.kind === 'image' && (media.generated || media.gallery))
    .sort((a, b) => Number(a.deliveryBatchIndex ?? -1) - Number(b.deliveryBatchIndex ?? -1));
  const rest = list.filter((media) => !(media.kind === 'image' && (media.generated || media.gallery)));
  const generatedHtml = generatedImages.length ? _renderMobileGeneratedImageBatch(generatedImages) : '';
  const restHtml = rest.length ? `<div class="pm-media-gallery">${rest.map((media, idx) => {
    const src = _mobileMediaUrl(media, 'inline');
    const download = _mobileMediaUrl(media, 'download');
    const ext = _mobileFileExt(media.name || media.path).toUpperCase() || 'FILE';
    const meta = [media.provider, media.model, media.bytes ? _formatBytes(media.bytes) : ''].filter(Boolean).join(' · ');
    const attrs = `data-pm-media data-kind="${escapeHtml(media.kind)}" data-src="${escapeHtml(src)}" data-download="${escapeHtml(download)}" data-name="${escapeHtml(media.name)}" data-path="${escapeHtml(media.path || '')}" data-index="${idx}"`;
    if (media.kind === 'image') {
      return `<button type="button" class="pm-media-card image" ${attrs}><img ${_mobilePreviewAttr(src)} alt="${escapeHtml(media.name)}" loading="lazy"><span><strong>${escapeHtml(media.name)}</strong>${meta ? `<em>${escapeHtml(meta)}</em>` : ''}</span></button>`;
    }
    if (media.kind === 'video') {
      return `<button type="button" class="pm-media-card video" ${attrs}><video ${_mobilePreviewAttr(src, true)} muted playsinline preload="none"></video><span class="pm-media-play">${ICONS.play}</span><span><strong>${escapeHtml(media.name)}</strong>${meta ? `<em>${escapeHtml(meta)}</em>` : ''}</span></button>`;
    }
    return `<button type="button" class="pm-generated-file" ${attrs}><span class="pm-generated-file-icon">${ICONS.clipboard}</span><span class="pm-generated-file-info"><strong>${escapeHtml(media.name)}</strong><em>${escapeHtml(ext)} file${meta ? ` · ${escapeHtml(meta)}` : ''}</em></span></button>`;
  }).join('')}</div>` : '';
  return `${generatedHtml}${restHtml}`;
}

function _openMobileMediaViewer({ kind, src, download, name }) {
  const safeKind = String(kind || 'file').toLowerCase();
  const title = String(name || 'Media preview');
  const mediaSrc = String(src || download || '');
  const downloadHref = String(download || src || '#');
  if (!mediaSrc) return;
  document.getElementById('pm-media-viewer')?.remove();
  const viewer = el(`
    <div class="pm-media-viewer" id="pm-media-viewer" role="dialog" aria-modal="true" aria-label="${escapeHtml(title)}">
      <div class="pm-media-viewer-top">
        <button type="button" class="pm-media-viewer-close" aria-label="Close">${ICONS.back}<span>Chat</span></button>
        <strong>${escapeHtml(title)}</strong>
        <a class="pm-media-viewer-save" href="${escapeHtml(downloadHref)}" download="${escapeHtml(title)}" target="_blank" rel="noopener noreferrer">${ICONS.upload}<span>Save</span></a>
      </div>
      <div class="pm-media-viewer-stage ${escapeHtml(safeKind)}">
        ${safeKind === 'video'
          ? `<video src="${escapeHtml(mediaSrc)}" controls autoplay playsinline></video>`
          : safeKind === 'audio'
            ? `<audio src="${escapeHtml(mediaSrc)}" controls autoplay></audio>`
            : `<img src="${escapeHtml(mediaSrc)}" alt="${escapeHtml(title)}">`}
      </div>
      ${safeKind === 'image' ? `
        <div class="pm-media-viewer-zoom" aria-label="Zoom controls">
          <button type="button" data-zoom="-0.25">-</button>
          <button type="button" data-zoom="reset">1x</button>
          <button type="button" data-zoom="0.25">+</button>
        </div>
      ` : ''}
    </div>
  `);
  document.body.appendChild(viewer);
  const img = viewer.querySelector('img');
  let zoom = 1;
  const applyZoom = () => { if (img) img.style.transform = `scale(${zoom})`; };
  viewer.querySelector('.pm-media-viewer-close')?.addEventListener('click', () => viewer.remove());
  viewer.addEventListener('click', (ev) => { if (ev.target === viewer) viewer.remove(); });
  viewer.querySelectorAll('[data-zoom]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const raw = btn.getAttribute('data-zoom');
      zoom = raw === 'reset' ? 1 : Math.max(0.5, Math.min(4, zoom + Number(raw || 0)));
      applyZoom();
    });
  });
}

export function _openMobileMediaTarget({ kind, src, download, name, path, openMode }) {
  const safeKind = String(kind || 'file').toLowerCase();
  const mediaPath = String(path || '').trim();
  const mediaSrc = String(src || '').trim();
  const title = String(name || (mediaPath || mediaSrc).split(/[\\/]/).pop() || 'Preview');
  if (window.__pmCanvasSheet && (mediaPath || mediaSrc)) {
    window.__pmCanvasSheet.open({
      name: title,
      kind: safeKind,
      path: mediaPath,
      src: mediaSrc || (mediaPath ? _mobileMediaUrl({ path: mediaPath }, 'inline') : ''),
      download: String(download || '') || (mediaPath ? _mobileMediaUrl({ path: mediaPath }, 'download') : mediaSrc),
      openMode: String(openMode || '') || undefined,
    });
    return;
  }
  if (['image', 'video', 'audio'].includes(safeKind)) {
    _openMobileMediaViewer({ kind: safeKind, src: mediaSrc, download, name: title });
  }
}


export function _wireMobileMediaCards(root = document) {
  root?.querySelectorAll?.('[data-pm-generated-thumb]')?.forEach((thumb) => {
    if (thumb.dataset.pmGeneratedThumbWired === '1') return;
    thumb.dataset.pmGeneratedThumbWired = '1';
    thumb.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      const batch = thumb.closest('.pm-generated-image-batch');
      const primary = batch?.querySelector('[data-pm-generated-primary]');
      const primaryImage = primary?.querySelector('img');
      if (!batch || !primary || !primaryImage) return;
      ['kind', 'src', 'download', 'name', 'path', 'index'].forEach((field) => {
        primary.setAttribute(`data-${field}`, thumb.getAttribute(`data-${field}`) || '');
      });
      const replacement = primaryImage.cloneNode(false);
      replacement.removeAttribute('src');
      replacement.removeAttribute('data-src');
      replacement.removeAttribute('data-pm-preview');
      const target = thumb.getAttribute('data-src') || '';
      if (thumb.querySelector('img')?.dataset.src) {
        replacement.dataset.src = target;
        replacement.dataset.pmPreview = '';
      } else replacement.src = target;
      primaryImage.replaceWith(replacement);
      replacement.alt = thumb.getAttribute('data-name') || '';
      batch.querySelectorAll('[data-pm-generated-thumb]').forEach((candidate) => {
        const selected = candidate === thumb;
        candidate.classList.toggle('selected', selected);
        candidate.setAttribute('aria-pressed', selected ? 'true' : 'false');
      });
    });
  });
  root?.querySelectorAll?.('[data-pm-media]')?.forEach((card) => {
    if (card.dataset.pmMediaWired === '1') return;
    card.dataset.pmMediaWired = '1';
    card.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      _openMobileMediaTarget({
        kind: card.getAttribute('data-kind') || 'file',
        src: card.getAttribute('data-src') || '',
        download: card.getAttribute('data-download') || '',
        name: card.getAttribute('data-name') || 'Preview',
        path: card.getAttribute('data-path') || '',
      });
    });
  });
}
