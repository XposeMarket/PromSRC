import { createShareFileCache, downloadFileObject } from './share-file-cache.js';

// Coalesce simultaneous actions without retaining large originals after use.
const originalFiles = createShareFileCache({ max:0, fetchImpl:src => fetch(src, {credentials:'same-origin', referrerPolicy:'no-referrer'}) });


// Renderer only: an explicit click, no clipboard reads, preload bridge or eager image fetches.
export const imageActions = '<span class="prom-image-actions" role="group" aria-label="Image actions"><button type="button" data-image-action="save">Save image</button><button type="button" data-image-action="copy">Copy image</button><span role="status"></span></span>';

const extensions = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp', 'image/avif': 'avif', 'image/svg+xml': 'svg', 'image/bmp': 'bmp', 'image/x-icon': 'ico', 'image/tiff': 'tif' };
function fileName(img, url, type) {
  const path = img.dataset.workspacePath || (url.origin === location.origin && url.searchParams.get('path')) || (/^https?:$/.test(url.protocol) && url.pathname) || '';
  let name = path.split(/[\\/]/).pop();
  if (name && !img.dataset.workspacePath) { try { name = decodeURIComponent(name); } catch {} }
  name = (name || img.alt || 'Image').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 150).replace(/[. ]+$/, '') || 'Image';
  const ext = extensions[type];
  return !ext || name.toLowerCase().endsWith('.' + ext) || (ext === 'jpg' && /\.jpeg$/i.test(name)) ? name : `${name}.${ext}`;
}

async function original(img, src) {
  const url = new URL(src, document.baseURI);
  if (!/^(https?:|blob:|data:)$/.test(url.protocol)) throw Error('Unsupported image source');
  const file = await originalFiles.load(url.href, 'Image');
  if (!file.type.startsWith('image/')) throw Error('Not an image');
  return new File([file], fileName(img, url, file.type), {type:file.type});
}

async function png(file) {
  if (file.type === 'image/png') return file;
  // Draw the original, not the CSS-scaled or cropped thumbnail. A blob URL also
  // handles SVG images, which createImageBitmap doesn't decode on all platforms.
  const image = new Image(), url = URL.createObjectURL(file);
  try {
    image.src = url; await image.decode();
    if (image.naturalWidth * image.naturalHeight > 64 * 1024 * 1024) throw Error('Image too large to copy');
    const canvas = document.createElement('canvas');
    canvas.width = image.naturalWidth; canvas.height = image.naturalHeight;
    canvas.getContext('2d').drawImage(image, 0, 0);
    return await new Promise((ok, fail) => canvas.toBlob(blob => blob ? ok(blob) : fail(Error('PNG encoding failed')), 'image/png'));
  } finally { URL.revokeObjectURL(url); }
}

export async function handleImageAction(event, targetImage) {
  const button = event.target?.closest?.('.prom-image-actions button[data-image-action]');
  if (!button || document.body.classList.contains('pm-mobile-active')) return false;
  event.preventDefault(); event.stopPropagation();
  const bar = button.parentElement, img = targetImage || bar.parentElement.querySelector('img'), status = bar.querySelector('[role=status]');
  const source = () => img?.srcset ? img.currentSrc : img?.src;
  const src = source();
  if (!src || button.disabled) return true;
  const current = () => bar.isConnected && source() === src;
  const copy = button.dataset.imageAction === 'copy';
  button.disabled = true; status.textContent = copy ? 'Copying…' : 'Preparing download…';
  try {
    if (copy) {
      if (!navigator.clipboard?.write || typeof ClipboardItem !== 'function') throw Error('Clipboard unavailable');
      // Begin the clipboard write synchronously, before awaiting the fetch/PNG conversion.
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': original(img, src).then(png) })]);
    } else {
      const file = await original(img, src);
      if (!current()) return true;
      downloadFileObject(file);
    }
    if (current()) status.textContent = copy ? 'Image copied' : 'Download started';
  } catch {
    if (current()) status.textContent = copy ? 'Couldn’t copy this image. Try Save image instead.' : 'Couldn’t download this image.';
  } finally { button.disabled = false; }
  return true;
}

// Electron has no built-in image context menu. Keep the browser's native menu on web.
export function imageContextMenu(event) {
  if (!window.prometheusApp || document.body.classList.contains('pm-mobile-active')) return;
  const img = event.target.closest?.('#chat-messages img, .prom-inline-figure img, .pc-lightbox img');
  if (!img || !img.naturalWidth || !HTMLElement.prototype.showPopover) return;
  event.preventDefault();
  document.querySelector('.prom-image-context')?.remove();
  const menu = document.createElement('div');
  menu.className = 'prom-image-context'; menu.popover = 'auto'; menu.innerHTML = imageActions;
  (img.closest('dialog[open]') || document.body).appendChild(menu); menu.showPopover();
  const rect = menu.getBoundingClientRect(), anchor = img.getBoundingClientRect();
  menu.style.left = Math.max(4, Math.min(event.clientX || anchor.left, innerWidth - rect.width - 4)) + 'px';
  menu.style.top = Math.max(4, Math.min(event.clientY || anchor.top, innerHeight - rect.height - 4)) + 'px';
  menu.addEventListener('click', e => handleImageAction(e, img));
  menu.addEventListener('toggle', e => { if (e.newState === 'closed') menu.remove(); });
  menu.querySelector('button').focus();
}
