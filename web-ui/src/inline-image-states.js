// Load states for workspace images in chat markdown (utils.js
// resolveWorkspaceImageSources -> .prom-inline-figure > img.prom-inline-media).
// A pending /api/canvas/inline request (busy or restarting gateway) used to
// collapse the image to a 2px bordered line, and an error left it broken for
// good (Dec 15 2026). Now: after 250ms an unloaded image reserves a pulsing
// box, a failure shows "Image didn't load" and retries (2s, 6s, 15s), then a
// click/tap retries. One source for desktop and mobile, so the CSS lives here
// instead of being duplicated in components.css and mobile.css.

export const INLINE_IMAGE_RETRY_DELAYS_MS = [2000, 6000, 15000];

// Cache-busting retry URL: replaces any earlier `r=` marker, keeps other
// params (the mobile `pt=` pairing token) and the hash.
export function inlineImageRetryUrl(src, attempt = Date.now()) {
  const raw = String(src || '');
  if (!raw || /^(data|blob):/i.test(raw)) return raw;
  const hashAt = raw.indexOf('#');
  const hash = hashAt >= 0 ? raw.slice(hashAt) : '';
  const base = (hashAt >= 0 ? raw.slice(0, hashAt) : raw)
    .replace(/([?&])r=[^&]*(&|$)/, (m, lead, tail) => (tail ? lead : ''))
    .replace(/[?&]$/, '');
  return `${base}${base.includes('?') ? '&' : '?'}r=${encodeURIComponent(String(attempt))}${hash}`;
}

export const INLINE_IMAGE_STATES_CSS = `
.prom-inline-figure:not(.is-video){position:relative}
.prom-inline-figure:not(.is-video):not(.is-loaded){animation:prom-inline-pending-w 0s linear .25s forwards}
.prom-inline-figure:not(.is-video):not(.is-loaded) .prom-inline-media{animation:prom-inline-pending-h 0s linear .25s forwards,prom-inline-pulse 1.6s ease-in-out .25s infinite}
@keyframes prom-inline-pending-w{to{min-width:min(320px,100%)}}
@keyframes prom-inline-pending-h{to{min-height:180px}}
@keyframes prom-inline-pulse{50%{opacity:.55}}
.prom-inline-figure:is(.is-failed,.is-retrying):not(.is-video){animation:none;min-width:min(320px,100%)}
.prom-inline-figure:is(.is-failed,.is-retrying):not(.is-video) .prom-inline-media{animation:none;min-height:180px;visibility:hidden}
.prom-inline-figure:is(.is-failed,.is-retrying):not(.is-video)::after{content:'Image didn\\2019t load. Click to retry';position:absolute;left:0;right:0;top:0;height:182px;display:flex;align-items:center;justify-content:center;text-align:center;padding:0 16px;box-sizing:border-box;border-radius:14px;border:1px solid var(--prom-border,rgba(127,127,127,.22));background:var(--prom-surface-secondary,rgba(127,127,127,.08));color:var(--prom-muted,rgba(127,127,127,.9));font-size:13px;font-weight:600;cursor:pointer}
.pm-mobile-active .prom-inline-figure.is-failed:not(.is-video)::after{content:'Image didn\\2019t load. Tap to retry'}
.prom-inline-figure.is-retrying:not(.is-video)::after,.pm-mobile-active .prom-inline-figure.is-retrying:not(.is-video)::after{content:'Retrying\\2026';cursor:progress}
@media (prefers-reduced-motion:reduce){.prom-inline-figure:not(.is-video):not(.is-loaded) .prom-inline-media{animation:prom-inline-pending-h 0s linear .25s forwards}}
`;

export function retryInlineImage(img, figure) {
  if (!img?.isConnected || !figure) return;
  figure.classList.remove('is-failed');
  figure.classList.add('is-retrying');
  img.src = inlineImageRetryUrl(img.getAttribute('src'));
}

const inlineImage = (event) => {
  const img = event.target;
  if (typeof HTMLImageElement === 'undefined' || !(img instanceof HTMLImageElement)) return null;
  return img.classList.contains('prom-inline-media') ? img : null;
};

// Idempotent. Must run before any message renders so no load event is missed
// (utils.js calls it at module load).
export function installInlineImageStates(doc = document) {
  if (!doc || doc.__promInlineImageStates) return;
  doc.__promInlineImageStates = true;
  const style = doc.createElement('style');
  style.id = 'prom-inline-image-states';
  style.textContent = INLINE_IMAGE_STATES_CSS;
  (doc.head || doc.documentElement).appendChild(style);
  doc.addEventListener('load', (event) => {
    const img = inlineImage(event);
    const figure = img?.closest('.prom-inline-figure');
    if (!figure) return;
    figure.classList.remove('is-failed', 'is-retrying');
    figure.classList.add('is-loaded');
    delete img.dataset.retries;
  }, true);
  doc.addEventListener('error', (event) => {
    const img = inlineImage(event);
    const figure = img?.closest('.prom-inline-figure');
    if (!figure) return;
    // The target handler still has the original to try after a mobile thumbnail fails.
    if (img.dataset.src && img.src !== img.dataset.src) {
      try {
        const url = new URL(img.src);
        if (url.pathname === '/api/canvas/inline' && url.searchParams.has('preview')) return;
      } catch {}
    }
    figure.classList.remove('is-loaded', 'is-retrying');
    figure.classList.add('is-failed');
    const tries = Number(img.dataset.retries || 0);
    if (tries >= INLINE_IMAGE_RETRY_DELAYS_MS.length) return;
    img.dataset.retries = String(tries + 1);
    setTimeout(() => { if (figure.classList.contains('is-failed')) retryInlineImage(img, figure); }, INLINE_IMAGE_RETRY_DELAYS_MS[tries]);
  }, true);
}
