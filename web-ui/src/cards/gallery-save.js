import { createShareFileCache, shareOrDownloadFile } from '../share-file-cache.js';

// Cache only this viewer's current/recent slides. Never send credentials to a third-party image host.
export function installGallerySave(box) {
  const cache = createShareFileCache({ max: 2, fetchImpl: src => fetch(src, {
    credentials: new URL(src).origin === location.origin ? 'same-origin' : 'omit', referrerPolicy: 'no-referrer',
  }) });
  const button = document.createElement('button'), status = document.createElement('div');
  button.type = 'button'; button.className = 'pc-lb-save'; button.textContent = 'Save';
  button.setAttribute('aria-label', 'Save image');
  status.className = 'pc-lb-save-status'; status.setAttribute('role', 'status');
  box.append(button, status);
  let current, name, generation = 0;
  function load() { return cache.load(current, name); }
  button.addEventListener('click', async () => {
    const rev = generation;
    button.disabled = true; status.textContent = '';
    try {
      const file = cache.get(current) || await load();
      if (rev !== generation || !box.open) return;
      const ext = /^image\/(jpeg|png|gif|webp|avif|heic|heif|bmp|svg\+xml)$/i.exec(file.type)?.[1];
      const suffix = ({ jpeg: 'jpg', 'svg+xml': 'svg' })[ext] || ext;
      const named = suffix && !file.name.toLowerCase().endsWith('.' + suffix) && !(ext === 'jpeg' && /\.jpeg$/i.test(file.name))
        ? new File([file], `${file.name}.${suffix}`, {type:file.type}) : file;
      const outcome = await shareOrDownloadFile(named);
      if (rev === generation && outcome === 'needs-tap') status.textContent = 'Image ready. Tap Save again.';
    } catch {
      if (rev === generation) status.textContent = 'Couldn’t save here. Touch and hold the photo for image options.';
    } finally { if (rev === generation) button.disabled = false; }
  });
  return (src, title) => {
    generation++; current = src; name = (title || 'Image').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').slice(0, 100);
    status.textContent = ''; button.disabled = false;
    // Warm before tapping: Safari needs a fresh user gesture to present the file share sheet.
    load().catch(() => {});
  };
}
