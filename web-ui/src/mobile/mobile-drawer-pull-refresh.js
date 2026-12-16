// Drag-down-to-refresh for the mobile drawer's chat list.
//
// Installed iOS PWAs (standalone) have no native pull-to-refresh, so dragging
// the drawer list down from its top force-reloads the sessions.
//
// Bound per drawer element: createMobileShell builds a new drawer whenever
// #mobile-root was cleared (leaving the mobile route, boot recovery). The
// original wiring used one module-wide "bound" flag, so every later drawer
// never got the gesture and the pull did nothing until a full app reload.
// It also had no touchcancel (spinner could stay half open), accepted
// diagonal/horizontal drags, and overlaid the drawer header instead of
// moving the list.
//
// Only a clearly vertical, downward drag that starts with the list at its top
// becomes a pull; horizontal drags stay with the drawer swipe gesture. The
// spinner is a flex row above the list, so the list follows the finger.

export const DRAWER_PULL_THRESHOLD_PX = 64;
const MAX_PULL_PX = 96;
const DECIDE_PX = 8;
const RESISTANCE = 0.5;
const REFRESH_HOLD_PX = 44;
const MIN_SPIN_MS = 450;

function ensurePullStyles(doc) {
  if (!doc?.head || doc.getElementById('pm-ptr-style')) return;
  const style = doc.createElement('style');
  style.id = 'pm-ptr-style';
  style.textContent = [
    '@keyframes pm-ptr-spin{to{transform:rotate(360deg)}}',
    '.pm-drawer-ptr{flex:0 0 auto;display:flex;align-items:center;justify-content:center;height:0;overflow:hidden;pointer-events:none;opacity:0}',
    '.pm-drawer-ptr-spinner{width:22px;height:22px;border-radius:50%;box-sizing:border-box;border:2px solid color-mix(in srgb,currentColor 22%,transparent);border-top-color:var(--pm-orange,#ea6a1f);display:inline-block}',
    '.pm-drawer-ptr.is-armed .pm-drawer-ptr-spinner{border-color:var(--pm-orange,#ea6a1f);border-right-color:color-mix(in srgb,currentColor 22%,transparent)}',
    '.pm-drawer-ptr.is-refreshing .pm-drawer-ptr-spinner{animation:pm-ptr-spin .7s linear infinite}',
    '@media (prefers-reduced-motion:reduce){.pm-drawer-ptr.is-refreshing .pm-drawer-ptr-spinner{animation-duration:1.6s}}',
  ].join('\n');
  doc.head.appendChild(style);
}

/**
 * Attach the pull gesture to `drawerEl` (must contain `.pm-drawer-scroll`).
 * `onRefresh` may return a promise; `isEnabled` gates each new pull (drawer
 * open, no active search). Returns a cleanup function.
 */
export function attachDrawerPullToRefresh(drawerEl, { onRefresh, isEnabled = () => true, now = () => Date.now(), wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) } = {}) {
  const scrollEl = drawerEl?.querySelector?.('.pm-drawer-scroll');
  if (!scrollEl || typeof onRefresh !== 'function') return () => {};
  const doc = drawerEl.ownerDocument || document;
  ensurePullStyles(doc);

  drawerEl.querySelectorAll('.pm-drawer-ptr').forEach((node) => node.remove());
  const indicator = doc.createElement('div');
  indicator.className = 'pm-drawer-ptr';
  indicator.setAttribute('aria-hidden', 'true');
  indicator.innerHTML = '<span class="pm-drawer-ptr-spinner"></span>';
  scrollEl.parentNode.insertBefore(indicator, scrollEl);
  const spinner = indicator.firstElementChild;

  let gesture = null;
  let refreshing = false;
  let disposed = false;

  const setPull = (distance, { animate = false } = {}) => {
    const d = Math.max(0, Math.min(MAX_PULL_PX, distance));
    indicator.style.transition = animate ? 'height .2s ease, opacity .15s ease' : 'none';
    indicator.style.height = `${Math.round(d)}px`;
    indicator.style.opacity = d > 4 ? '1' : '0';
    indicator.classList.toggle('is-armed', !refreshing && d >= DRAWER_PULL_THRESHOLD_PX);
    if (spinner) spinner.style.transform = refreshing ? '' : `rotate(${Math.round(d * 4)}deg)`;
  };
  const settle = () => setPull(0, { animate: true });
  const atTop = () => Number(scrollEl.scrollTop || 0) <= 0;
  const point = (event) => event?.touches?.[0] || event?.changedTouches?.[0] || null;

  const onTouchStart = (event) => {
    gesture = null;
    if (refreshing || disposed || (event.touches && event.touches.length !== 1)) return;
    if (!atTop()) return;
    try { if (!isEnabled()) return; } catch { return; }
    const touch = point(event);
    if (!touch) return;
    gesture = { x: touch.clientX, y: touch.clientY, mode: '', distance: 0 };
  };

  const onTouchMove = (event) => {
    if (!gesture) return;
    if (event.touches && event.touches.length !== 1) { gesture = null; settle(); return; }
    const touch = point(event);
    if (!touch) return;
    const dx = touch.clientX - gesture.x;
    const dy = touch.clientY - gesture.y;
    if (!gesture.mode) {
      if (Math.abs(dx) < DECIDE_PX && Math.abs(dy) < DECIDE_PX) return;
      // Vertical and downward from the very top, or it is not a pull at all.
      if (dy > 0 && Math.abs(dy) > Math.abs(dx) * 1.2 && atTop()) {
        gesture.mode = 'pull';
        gesture.y = touch.clientY;
      } else {
        gesture = null;
        return;
      }
    }
    if (!atTop()) { gesture = null; settle(); return; }
    // Our own drag replaces the iOS rubber band, so the list does not bounce
    // and slide at the same time.
    if (event.cancelable) event.preventDefault();
    gesture.distance = Math.max(0, touch.clientY - gesture.y) * RESISTANCE;
    setPull(gesture.distance);
  };

  const runRefresh = async () => {
    refreshing = true;
    indicator.classList.remove('is-armed');
    indicator.classList.add('is-refreshing');
    setPull(REFRESH_HOLD_PX, { animate: true });
    const startedAt = now();
    try { await onRefresh(); } catch {}
    const remaining = MIN_SPIN_MS - (now() - startedAt);
    if (remaining > 0) await wait(remaining);
    refreshing = false;
    indicator.classList.remove('is-refreshing');
    if (!disposed) settle();
  };

  const onTouchEnd = () => {
    const done = gesture;
    gesture = null;
    if (!done || done.mode !== 'pull') return;
    if (done.distance >= DRAWER_PULL_THRESHOLD_PX) runRefresh();
    else settle();
  };

  const onTouchCancel = () => {
    if (!gesture) return;
    gesture = null;
    if (!refreshing) settle();
  };

  scrollEl.addEventListener('touchstart', onTouchStart, { passive: true });
  scrollEl.addEventListener('touchmove', onTouchMove, { passive: false });
  scrollEl.addEventListener('touchend', onTouchEnd, { passive: true });
  scrollEl.addEventListener('touchcancel', onTouchCancel, { passive: true });

  return () => {
    disposed = true;
    gesture = null;
    scrollEl.removeEventListener('touchstart', onTouchStart, { passive: true });
    scrollEl.removeEventListener('touchmove', onTouchMove, { passive: false });
    scrollEl.removeEventListener('touchend', onTouchEnd, { passive: true });
    scrollEl.removeEventListener('touchcancel', onTouchCancel, { passive: true });
    indicator.remove();
  };
}
