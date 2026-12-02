'use strict';
// Page size, phone emulation and zoom for one in-app tab
// (browser_session(action:"viewport")).
//
// Size and phone emulation are CDP device-metrics overrides on that tab only;
// they survive navigation and are re-applied when a sleeping tab wakes. Zoom is
// Chromium page zoom, which Chromium keeps per site, so it also applies to the
// user's other in-app tabs on the same site (the same as Chrome).

const LIMITS = Object.freeze({ minWidth: 240, maxWidth: 3840, minHeight: 240, maxHeight: 2160, minZoom: 0.25, maxZoom: 5 });
const PHONE = Object.freeze({ width: 390, height: 844 });

const READ_VIEWPORT_SCRIPT = `(() => ({
  width: innerWidth,
  height: innerHeight,
  devicePixelRatio: devicePixelRatio,
  touch: navigator.maxTouchPoints || 0,
  coarsePointer: matchMedia('(pointer: coarse)').matches,
}))()`;

function finiteOrNull(value, label) {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n)) throw new Error(`${label} must be a number.`);
  return n;
}

const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));

/**
 * Turns a request into a plan. `current` is the tab's stored override.
 * Returns { change, reset, metrics: { width, height, mobile } | null, zoom: number | null, state }.
 */
function planNativeViewport(request = {}, current = null) {
  if (request.reset === true) return { change: true, reset: true, metrics: null, zoom: 1, state: null };
  const width = finiteOrNull(request.width, 'width');
  const height = finiteOrNull(request.height, 'height');
  const zoom = finiteOrNull(request.zoom, 'zoom');
  const mobile = typeof request.mobile === 'boolean' ? request.mobile : null;
  let metrics = null;
  // mobile:false with no size: back to following the panel (zoom is kept).
  if (mobile === false && width === null && height === null) {
    const z0 = zoom === null ? null : Math.round(clamp(zoom, LIMITS.minZoom, LIMITS.maxZoom) * 100) / 100;
    const keptZoom = z0 ?? current?.zoom ?? null;
    return { change: true, reset: false, clearMetrics: true, metrics: null, zoom: z0, state: keptZoom !== null ? { metrics: null, zoom: keptZoom } : null };
  }
  if (width !== null || height !== null || mobile !== null) {
    const phone = mobile === true || (mobile === null && current?.metrics?.mobile === true);
    const base = current?.metrics || (phone ? PHONE : null);
    const w = width ?? base?.width ?? (phone ? PHONE.width : null);
    const h = height ?? base?.height ?? (phone ? PHONE.height : null);
    if (w === null || h === null) throw new Error('Give width and height (CSS pixels), or mobile:true for a phone-sized page.');
    metrics = {
      width: Math.round(clamp(w, LIMITS.minWidth, LIMITS.maxWidth)),
      height: Math.round(clamp(h, LIMITS.minHeight, LIMITS.maxHeight)),
      mobile: phone,
    };
  }
  const z = zoom === null ? null : Math.round(clamp(zoom, LIMITS.minZoom, LIMITS.maxZoom) * 100) / 100;
  const change = metrics !== null || z !== null;
  const state = change ? { metrics: metrics || current?.metrics || null, zoom: z ?? current?.zoom ?? null } : current;
  return { change, reset: false, metrics, zoom: z, state };
}

/** Applies a plan to a tab's webContents (debugger attached on demand). */
async function applyNativeViewport(wc, plan) {
  if (!plan?.change) return;
  const dbg = wc.debugger;
  if (!dbg.isAttached()) dbg.attach('1.3');
  if (plan.reset) {
    await dbg.sendCommand('Emulation.clearDeviceMetricsOverride').catch(() => {});
    await dbg.sendCommand('Emulation.setTouchEmulationEnabled', { enabled: false }).catch(() => {});
    wc.setZoomFactor(1);
    return;
  }
  if (plan.clearMetrics) {
    await dbg.sendCommand('Emulation.clearDeviceMetricsOverride').catch(() => {});
    await dbg.sendCommand('Emulation.setTouchEmulationEnabled', { enabled: false }).catch(() => {});
  }
  if (plan.metrics) {
    const { width, height, mobile } = plan.metrics;
    await dbg.sendCommand('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: mobile ? 3 : 0, mobile: !!mobile });
    await dbg.sendCommand('Emulation.setTouchEmulationEnabled', mobile ? { enabled: true, maxTouchPoints: 5 } : { enabled: false }).catch(() => {});
  }
  if (plan.zoom !== null && plan.zoom !== undefined) wc.setZoomFactor(plan.zoom);
}

/** Re-applies a stored override (a woken tab is a new webContents). */
function reapplyNativeViewport(wc, state) {
  if (!state) return Promise.resolve();
  return applyNativeViewport(wc, { change: true, reset: false, metrics: state.metrics || null, zoom: state.zoom ?? null });
}

/** One line for the tool result. */
function describeNativeViewport({ page, panel, hiddenSize, state, zoom } = {}) {
  const parts = [];
  if (page) parts.push(`The page is ${page.width}x${page.height} CSS px${page.coarsePointer ? ' (phone emulation, touch on)' : ''}.`);
  if (state?.metrics) parts.push(`Fixed size ${state.metrics.width}x${state.metrics.height}${state.metrics.mobile ? ' phone' : ''} for this tab until reset.`);
  else if (panel) parts.push(`It follows the browser panel on screen (${panel.width}x${panel.height}).`);
  else if (hiddenSize) parts.push(`The tab is not on screen; it renders at ${hiddenSize.width}x${hiddenSize.height} (the user's browser panel size, or 1280x800 when the panel is small or has not been opened).`);
  if (zoom && Math.abs(zoom - 1) > 0.001) parts.push(`Zoom ${Math.round(zoom * 100)}% (Chromium keeps zoom per site, so other in-app tabs on this site use it too).`);
  return parts.join(' ');
}

module.exports = { LIMITS, PHONE, READ_VIEWPORT_SCRIPT, planNativeViewport, applyNativeViewport, reapplyNativeViewport, describeNativeViewport };
