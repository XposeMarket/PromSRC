import { createShareFileCache, downloadFileObject } from './share-file-cache.js';

// Coalesce simultaneous actions without retaining large originals after use.
const originalFiles = createShareFileCache({ max:0, fetchImpl:src => fetch(src, {credentials:'same-origin', referrerPolicy:'no-referrer'}) });


// Renderer only: an explicit click, no clipboard reads, preload bridge or eager image fetches.
import { imageActions } from './image-actions-markup.js';
export { imageActions };

// Icon-only buttons get their name as a native tooltip. Lives here (desktop-only), not in the mobile slice.
const nameTip = e => { const b = e.target?.closest?.('.prom-image-actions button[data-image-action]'); if (b && !b.title) b.title = b.textContent.trim(); };
document.addEventListener('pointerover', nameTip);
document.addEventListener('focusin', nameTip);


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
      // Always start the download the user asked for; `current()` only gates the status text.
      downloadFileObject(file);
    }
    if (current()) status.textContent = copy ? 'Image copied' : 'Download started';
  } catch {
    if (current()) status.textContent = copy ? 'Couldn’t copy this image. Try Save image instead.' : 'Couldn’t download this image.';
  } finally { button.disabled = false; }
  return true;
}

// Electron has no built-in image context menu. Keep the browser's native menu on web.
// The menu is popover="manual" with explicit dismissal. popover="auto" light-dismisses on the
// pointer gesture that opened it: Linux/macOS fire contextmenu on mousedown, so the following
// pointerup/mouseup must not close it. Only Escape, a pointerdown that starts a new gesture
// outside the menu, window blur/resize, or the menu being hidden or removed close it.
let closeImageContextMenu = null;
export function imageContextMenu(event) {
  if (!window.prometheusApp || document.body.classList.contains('pm-mobile-active')) return;
  const img = event.target.closest?.('#chat-messages img, .prom-inline-figure img, .pc-lightbox img');
  if (!img || !img.naturalWidth || !HTMLElement.prototype.showPopover) return;
  event.preventDefault();
  closeImageContextMenu?.();
  const opener = document.activeElement;
  const menu = document.createElement('div');
  menu.className = 'prom-image-context'; menu.popover = 'manual'; menu.innerHTML = imageActions;
  const controller = new AbortController(), { signal } = controller;
  const close = () => {
    if (closeImageContextMenu === close) closeImageContextMenu = null;
    if (signal.aborted) return;
    controller.abort();
    const hadFocus = menu.contains(document.activeElement);
    if (menu.matches(':popover-open')) menu.hidePopover();
    menu.remove();
    if (hadFocus && opener?.isConnected) opener.focus?.({ preventScroll: true });
  };
  closeImageContextMenu = close;
  (img.closest('dialog[open]') || document.body).appendChild(menu); menu.showPopover();
  const rect = menu.getBoundingClientRect(), anchor = img.getBoundingClientRect();
  menu.style.left = Math.max(4, Math.min(event.clientX || anchor.left, innerWidth - rect.width - 4)) + 'px';
  menu.style.top = Math.max(4, Math.min(event.clientY || anchor.top, innerHeight - rect.height - 4)) + 'px';
  menu.addEventListener('click', e => handleImageAction(e, img), { signal });
  menu.addEventListener('toggle', e => { if (e.newState === 'closed') close(); }, { signal });
  // Escape closes only the menu; it must not also reach a surrounding dialog.
  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape') return;
    e.preventDefault(); e.stopPropagation(); close();
  }, { signal, capture: true });
  document.addEventListener('pointerdown', e => { if (!menu.contains(e.target)) close(); }, { signal, capture: true });
  // The menu is position:fixed, so page scrolling cannot misplace it; scroll does not dismiss it.
  window.addEventListener('blur', close, { signal });
  window.addEventListener('resize', close, { signal });
  menu.querySelector('button').focus({ preventScroll: true });
}

