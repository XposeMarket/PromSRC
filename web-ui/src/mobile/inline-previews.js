// Only use the inline URL already produced by this gateway's media resolver.
// Never copy a pairing token onto another URL. The original remains the
// gallery/save target; only the displayed resource changes.
export function previewAttrs(url, escape, video = false) {
  const attr = video ? 'data-base-src' : 'data-src';
  try {
    const u = new URL(url, document.baseURI);
    const file = u.searchParams.get('path') || '';
    const supported = video ? /\.(mp4|mov|m4v|webm)$/i : /\.(png|jpe?g|webp|avif)$/i;
    if (u.pathname === '/api/canvas/inline' && supported.test(file) && typeof IntersectionObserver === 'function') {
      install();
      return `data-pm-preview ${attr}="${escape(url)}"${video ? '' : ' width="960" height="540"'}`;
    }
  } catch { /* non-DOM hosts and older browsers use native loading */ }
  return `src="${escape(url)}"`;
}

const selector = 'img[data-pm-preview],video[data-pm-preview]';
const queue = new Set();
let observer;
let running = 0;
function pump() {
  while (running < 3 && queue.size) {
    const el = queue.values().next().value;
    queue.delete(el);
    if (!el.isConnected || !el.hasAttribute('data-pm-preview')) continue;
    observer.unobserve(el);
    const video = el.tagName === 'VIDEO';
    const original = video ? el.dataset.baseSrc : el.dataset.src;
    if (!original) continue;
    let url;
    try { url = new URL(original, document.baseURI); } catch { continue; }
    if (!/^https?:$/.test(url.protocol) || url.pathname !== '/api/canvas/inline') continue;
    const width = Math.ceil((el.getBoundingClientRect().width || 320) * Math.min(3, window.devicePixelRatio || 1));
    const variant = [240, 480, 640, 960, 1280].find(w => w >= width) || 1280;
    url.searchParams.set('preview', video ? 'poster' : String(variant));
    el.removeAttribute('data-pm-preview');
    running++;
    const image = video ? new Image() : el;
    const finish = e => {
      image.removeEventListener('load', finish);
      image.removeEventListener('error', finish);
      image.removeEventListener('error', fallback);
      if (video && e.type === 'load' && el.isConnected && !el.currentSrc) el.poster = image.src;
      running--;
      pump();
    };
    const fallback = () => {
      if (image.src !== url.href) { finish({ type: 'error' }); return; }
      image.removeEventListener('error', fallback);
      image.addEventListener('error', finish, { once: true });
      image.src = original;
    };
    image.addEventListener('load', finish, { once: true });
    image.addEventListener('error', video ? finish : fallback, { once: true });
    image.loading = 'eager';
    image.src = url.href;
  }
}

function install() {
  if (observer) return;
  document.addEventListener('click', event => {
    const button = event.target?.closest?.('button[data-pm-play]');
    const video = button?.previousElementSibling;
    if (!video?.matches('video.prom-inline-media[data-base-src]')) return;
    const url = new URL(video.dataset.baseSrc, document.baseURI);
    if (!/^https?:$/.test(url.protocol) || url.pathname !== '/api/canvas/inline') return;
    event.preventDefault();
    observer.unobserve(video);
    queue.delete(video);
    video.removeAttribute('data-pm-preview');
    video.controls = true;
    video.src = url.href;
    button.remove();
    video.play().catch(() => { /* native controls stay available */ });
  });
  observer = new IntersectionObserver(entries => {
    for (const e of entries) {
      if (e.isIntersecting && e.target.isConnected) queue.add(e.target);
      else queue.delete(e.target);
    }
    pump();
  });
  function visit(node, added) {
    if (node.nodeType !== 1) return;
    const update = el => {
      if (added) observer.observe(el);
      else { observer.unobserve(el); queue.delete(el); }
    };
    if (node.matches(selector)) update(node);
    node.querySelectorAll(selector).forEach(update);
  }
  new MutationObserver(records => {
    for (const record of records) {
      record.removedNodes.forEach(n => visit(n, false));
      record.addedNodes.forEach(n => visit(n, true));
    }
  }).observe(document.documentElement, { childList: true, subtree: true });
}
