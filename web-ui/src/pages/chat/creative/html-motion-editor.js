// Direct editing of HTML motion previews.
import { showToast } from '../../../utils.js';
import {
  creativeTimelineMs, formatCreativeTimelineTime, isCreativePlaybackActive, setCreativeTimelinePosition,
  syncCreativeHtmlMotionTimelinePosition,
} from './scene-state.js';
import { measureTextBlock } from './scene-graph.js';
import { addProcessEntry } from '../runtime.js';
import { sendChat } from '../composer/send.js';
import {
  creativeHtmlMotionClip, creativeHtmlMotionLintState, normalizeCreativeHtmlMotionClip, patchCreativeHtmlMotionClip,
  readCreativeHtmlMotionClip,
} from './html-motion-clips.js';
import { getCreativeTimelineDurationMs } from './stage-gestures.js';
import { _designHtmlEscape, getDesignFrameScale, updateDesignSelectionChip } from '../design/design-popovers.js';
import { renderCreativeWorkspace } from './workspace-legacy.js';
import { buildDesignElementSelector } from '../design/design-sources.js';

export let creativeHtmlMotionSelectedElementContext = null;
let creativeHtmlMotionActionPopoverEl = null;
let creativeHtmlMotionChatPopoverEl = null;
let creativeHtmlMotionLastClickedFrame = null;
let creativeHtmlMotionLastClickedElement = null;
let creativeHtmlMotionDragState = null;
let creativeHtmlMotionSpatialDebugEnabled = false;

export function getCreativeHtmlMotionTimelineTracks(durationMs) {
  const composition = creativeHtmlMotionLintState?.composition || creativeHtmlMotionClip?.composition || null;
  const nodes = Array.isArray(composition?.timedNodes) ? composition.timedNodes : [];
  if (!nodes.length) return [];
  const total = Math.max(1, Number(durationMs) || 0);
  const selectedSelector = String(creativeHtmlMotionSelectedElementContext?.selector || '').trim();
  return nodes.map((node) => {
    const startMs = Math.max(0, Math.min(total, Number(node.startMs) || 0));
    const explicitEnd = Number.isFinite(Number(node.endMs)) ? Number(node.endMs) : null;
    const explicitDur = Number.isFinite(Number(node.durationMs)) ? Number(node.durationMs) : null;
    let endMs = explicitEnd != null ? explicitEnd : (explicitDur != null ? startMs + explicitDur : total);
    endMs = Math.max(startMs + 50, Math.min(total, endMs));
    const role = String(node.role || '').trim();
    const id = String(node.id || '').trim();
    const selector = String(node.selector || '').trim();
    const label = role || id || selector || node.tag || 'Layer';
    const captionPart = node.caption ? ` | ${String(node.caption).slice(0, 40)}` : '';
    const animatePart = node.animate ? ` | anim ${String(node.animate).slice(0, 24)}` : '';
    const metaLine = `${formatCreativeTimelineTime(startMs)} - ${formatCreativeTimelineTime(endMs)}${animatePart}${captionPart}`;
    const tag = String(node.tag || '').toLowerCase();
    let icon = 'solar:layers-bold-duotone';
    if (tag === 'img') icon = 'solar:gallery-bold-duotone';
    else if (tag === 'video') icon = 'solar:videocamera-record-bold-duotone';
    else if (/^h[1-6]$/.test(tag) || tag === 'p' || tag === 'span') icon = 'solar:text-bold-duotone';
    else if (node.animate) icon = 'solar:play-circle-bold-duotone';
    return {
      selector,
      label,
      metaLine,
      icon,
      startMs,
      endMs,
      isSelected: selector && selectedSelector && selector === selectedSelector,
    };
  });
}

function canvasSelectCreativeHtmlMotionBySelector(encodedSelector) {
  const selector = (() => {
    try { return decodeURIComponent(String(encodedSelector || '')); } catch { return String(encodedSelector || ''); }
  })().trim();
  if (!selector) return;
  const frame = document.getElementById('creative-html-motion-frame');
  const doc = frame?.contentDocument;
  if (!frame || !doc) return;
  let element = null;
  try { element = doc.querySelector(selector); } catch { element = null; }
  if (!element) {
    addProcessEntry('warning', `HTML Motion: timeline selector "${selector}" not found in preview.`);
    return;
  }
  applyCreativeHtmlMotionPreviewSelection(element, frame);
  try { element.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'smooth' }); } catch {}
  renderCreativeWorkspace();
}

function canvasHandleCreativeHtmlMotionLanePointer(event, encodedSelector, laneNode) {
  if (!event || event.button !== 0) return;
  const lane = laneNode instanceof Element ? laneNode : (event.target instanceof Element ? event.target.closest('.creative-timeline-track-lane') : null);
  if (!lane) return;
  event.preventDefault();
  const rect = lane.getBoundingClientRect();
  if (rect.width > 0) {
    const ratio = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
    const durationMs = getCreativeTimelineDurationMs();
    setCreativeTimelinePosition(Math.round(ratio * durationMs), { persist: true, forceSeek: true });
  }
  canvasSelectCreativeHtmlMotionBySelector(encodedSelector);
}

export function clearCreativeHtmlMotionSelectionContext(options = {}) {
  const frame = creativeHtmlMotionLastClickedFrame;
  try {
    frame?.contentDocument?.querySelectorAll?.('[data-prometheus-html-motion-selected="true"],[data-prometheus-html-motion-hover="true"]').forEach((node) => {
      node.removeAttribute('data-prometheus-html-motion-selected');
      node.removeAttribute('data-prometheus-html-motion-hover');
    });
  } catch {}
  creativeHtmlMotionSelectedElementContext = null;
  creativeHtmlMotionLastClickedElement = null;
  creativeHtmlMotionLastClickedFrame = null;
  hideCreativeHtmlMotionTransformOverlay(frame);
  updateDesignSelectionChip();
  if (options.popovers !== false) hideCreativeHtmlMotionPopovers();
}

function getCreativeHtmlMotionElementSelector(element) {
  if (!element || !element.tagName) return '';
  if (element.id) return `#${element.id}`;
  const prometheusId = element.getAttribute?.('data-prometheus-id') || element.getAttribute?.('data-block-id');
  if (prometheusId) return `[data-prometheus-id="${String(prometheusId).replace(/"/g, '\\"')}"]`;
  const role = element.getAttribute?.('data-role');
  if (role) {
    const selector = `[data-role="${String(role).replace(/"/g, '\\"')}"]`;
    try {
      if (element.ownerDocument?.querySelectorAll?.(selector)?.length === 1) return selector;
    } catch {}
  }
  return buildDesignElementSelector(element);
}

function extractCreativeHtmlMotionElementContext(element, frame) {
  if (!element || !frame) return null;
  const tagName = String(element.tagName || '').toLowerCase();
  if (!tagName || ['html', 'head', 'style', 'script', 'meta', 'link'].includes(tagName)) return null;
  const rect = element.getBoundingClientRect();
  if (!rect.width || !rect.height) return null;
  const frameRect = frame.getBoundingClientRect();
  const computed = frame.contentWindow?.getComputedStyle?.(element);
  const clip = normalizeCreativeHtmlMotionClip(creativeHtmlMotionClip);
  const selector = getCreativeHtmlMotionElementSelector(element);
  const pretext = measureCreativeHtmlMotionTextElement(element, frame);
  const dataAttrs = {};
  try {
    Array.from(element.attributes || []).forEach((attr) => {
      if (String(attr.name || '').startsWith('data-')) dataAttrs[attr.name] = String(attr.value || '');
    });
  } catch {}
  return {
    kind: 'html_motion_element',
    clipPath: clip?.path || '',
    clipTitle: clip?.title || '',
    atMs: Number.isFinite(Number(creativeTimelineMs)) ? Number(creativeTimelineMs) : 0,
    tagName,
    id: element.id || '',
    classList: Array.from(element.classList || []),
    selector,
    role: element.getAttribute?.('data-role') || '',
    data: dataAttrs,
    text: String(element.innerText || element.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 360),
    htmlSnippet: String(element.outerHTML || '').slice(0, 1800),
    bounds: {
      x: Math.round(rect.left - frameRect.left),
      y: Math.round(rect.top - frameRect.top),
      width: Math.round(rect.width),
      height: Math.round(rect.height),
    },
    timing: {
      startMs: element.getAttribute?.('data-start') || '',
      durationMs: element.getAttribute?.('data-duration') || '',
      endMs: element.getAttribute?.('data-end') || '',
      trimStartMs: element.getAttribute?.('data-trim-start') || '',
      offsetMs: element.getAttribute?.('data-offset') || '',
    },
    computed: computed ? {
      display: computed.display,
      position: computed.position,
      color: computed.color,
      backgroundColor: computed.backgroundColor,
      font: computed.font,
      fontSize: computed.fontSize,
      fontWeight: computed.fontWeight,
      lineHeight: computed.lineHeight,
      opacity: computed.opacity,
      transform: computed.transform,
      zIndex: computed.zIndex,
      border: computed.border,
      borderRadius: computed.borderRadius,
      padding: computed.padding,
      margin: computed.margin,
    } : {},
    pretext,
  };
}

function parseCreativeHtmlMotionPx(value, fallback = 0) {
  const source = String(value || '').trim();
  const parsed = Number.parseFloat(source);
  return Number.isFinite(parsed) ? parsed : fallback;
}

const CREATIVE_HTML_MOTION_FLUID_LAYOUT_ENABLED = true;
const CREATIVE_HTML_MOTION_LAYOUT_HALO_PX = 18;
const CREATIVE_HTML_MOTION_FLOW_MARGIN_PX = 18;
const CREATIVE_HTML_MOTION_FLOW_EXCLUSION_SELECTOR = '[data-flow-exclusion],[data-layout-exclusion],[data-role="flow-exclusion"],[data-role="exclusion"],[data-role="orb"],.flow-exclusion,.orb';
const CREATIVE_HTML_MOTION_FLOW_TEXT_SELECTOR = '[data-flow-text],[data-role="flow-text"],[data-role="article-text"],[data-role="body-copy"],.flow-text,.article-copy';

function getCreativeHtmlMotionOffsetParent(element, frame) {
  if (!element || !frame) return null;
  const computed = frame.contentWindow?.getComputedStyle?.(element);
  if (computed?.position === 'fixed') return null;
  return element.offsetParent || element.parentElement || frame.contentDocument?.body || null;
}

function getCreativeHtmlMotionLayoutContainer(frame, element = null) {
  const doc = frame?.contentDocument;
  if (!doc) return null;
  return element?.closest?.('[data-role="scene"]') || doc.querySelector('[data-role="scene"]') || doc.getElementById('stage') || doc.body;
}

function getCreativeHtmlMotionPositionInOffsetParent(element, frame, rectOverride = null) {
  const rect = rectOverride || element?.getBoundingClientRect?.();
  if (!element || !frame || !rect) return { position: 'absolute', parent: null, left: 0, top: 0, parentRect: { left: 0, top: 0 } };
  const computed = frame.contentWindow?.getComputedStyle?.(element);
  if (computed?.position === 'fixed') {
    return { position: 'fixed', parent: null, left: rect.left, top: rect.top, parentRect: { left: 0, top: 0 } };
  }
  const parent = getCreativeHtmlMotionOffsetParent(element, frame);
  const parentRect = parent?.getBoundingClientRect?.() || frame.contentDocument?.body?.getBoundingClientRect?.() || { left: 0, top: 0 };
  return {
    position: 'absolute',
    parent,
    left: rect.left - parentRect.left,
    top: rect.top - parentRect.top,
    parentRect,
  };
}

function prepareCreativeHtmlMotionElementForLayoutEdit(element, frame, rectOverride = null) {
  if (!element || !frame) return null;
  const rect = rectOverride || element.getBoundingClientRect();
  const coords = getCreativeHtmlMotionPositionInOffsetParent(element, frame, rect);
  const computed = frame.contentWindow?.getComputedStyle?.(element);
  element.style.position = coords.position || (computed?.position === 'fixed' ? 'fixed' : 'absolute');
  element.style.left = `${Math.round(coords.left)}px`;
  element.style.top = `${Math.round(coords.top)}px`;
  element.style.width = `${Math.max(24, Math.round(rect.width))}px`;
  element.style.minWidth = '24px';
  element.style.boxSizing = 'border-box';
  return coords;
}

function getCreativeHtmlMotionLayoutPriority(element) {
  const explicit = Number(element?.getAttribute?.('data-layout-priority'));
  if (Number.isFinite(explicit)) return explicit;
  const role = String(element?.getAttribute?.('data-role') || '').toLowerCase();
  if (role === 'cta') return 95;
  if (role === 'headline') return 86;
  if (role === 'lower-third') return 78;
  if (role === 'chart') return 64;
  if (element?.classList?.contains?.('kicker')) return 58;
  if (element?.classList?.contains?.('bubble')) return 48;
  return 50;
}

function isCreativeHtmlMotionFluidLayoutBody(element, frame, activeElement = null) {
  if (!element || !frame?.contentWindow || element === frame.contentDocument?.body) return false;
  if (element.id === 'prometheus-html-motion-transform-overlay') return false;
  if (element.closest?.('#prometheus-html-motion-transform-overlay')) return false;
  if (activeElement && element.contains?.(activeElement) && element !== activeElement) return false;
  const rect = element.getBoundingClientRect?.();
  if (!rect || rect.width < 18 || rect.height < 18) return false;
  const computed = frame.contentWindow.getComputedStyle(element);
  if (!computed || computed.display === 'none' || computed.visibility === 'hidden' || Number(computed.opacity) === 0) return false;
  if (element.hasAttribute?.('data-layout-body')) return true;
  const role = String(element.getAttribute?.('data-role') || '').toLowerCase();
  if (['cta', 'lower-third', 'chart', 'headline'].includes(role)) return true;
  if (element.classList?.contains?.('bubble') || element.classList?.contains?.('kicker') || element.classList?.contains?.('stat-card')) return true;
  return false;
}

function isCreativeHtmlMotionFlowExclusion(element) {
  if (!element || element.nodeType !== 1) return false;
  if (element.hasAttribute?.('data-flow-exclusion')) return true;
  if (element.hasAttribute?.('data-layout-exclusion')) return true;
  const role = String(element.getAttribute?.('data-role') || '').toLowerCase();
  if (['flow-exclusion', 'exclusion', 'orb', 'object'].includes(role)) return true;
  return element.classList?.contains?.('orb') || element.classList?.contains?.('flow-exclusion');
}

function isCreativeHtmlMotionFlowTextTarget(element) {
  if (!element || element.nodeType !== 1) return false;
  if (element.hasAttribute?.('data-flow-text')) return true;
  const role = String(element.getAttribute?.('data-role') || '').toLowerCase();
  if (['flow-text', 'article-text', 'body-copy'].includes(role)) return true;
  return element.classList?.contains?.('flow-text') || element.classList?.contains?.('article-copy');
}

function ensureCreativeHtmlMotionFlowStyle(frame) {
  const doc = frame?.contentDocument;
  if (!doc?.head) return;
  let style = doc.getElementById('prometheus-html-motion-flow-style');
  if (style) return;
  style = doc.createElement('style');
  style.id = 'prometheus-html-motion-flow-style';
  style.textContent = `
    .prometheus-html-motion-flow-spacer {
      display:block !important;
      pointer-events:none !important;
      user-select:none !important;
      color:transparent !important;
      overflow:hidden !important;
    }
    [data-prometheus-html-motion-flow-active="true"] {
      text-wrap:pretty;
    }
    [data-prometheus-html-motion-flow-detached="true"] {
      float:none !important;
      shape-outside:none !important;
      margin:0 !important;
    }
  `;
  doc.head.appendChild(style);
}

function removeCreativeHtmlMotionFlowSpacers(frame) {
  const doc = frame?.contentDocument;
  if (!doc) return;
  doc.querySelectorAll('.prometheus-html-motion-flow-spacer').forEach((node) => node.remove());
  doc.querySelectorAll('[data-prometheus-html-motion-flow-active="true"]').forEach((node) => {
    node.removeAttribute('data-prometheus-html-motion-flow-active');
  });
}

function getCreativeHtmlMotionFlowShape(element) {
  const explicit = String(element?.getAttribute?.('data-flow-shape') || element?.getAttribute?.('data-layout-shape') || '').toLowerCase();
  if (explicit) return explicit;
  const computedRadius = String(element?.style?.borderRadius || '').toLowerCase();
  if (element?.classList?.contains?.('orb') || computedRadius.includes('50%') || computedRadius.includes('999')) return 'circle';
  return 'rect';
}

function getCreativeHtmlMotionClosestFlowTextTarget(element) {
  return element?.closest?.(CREATIVE_HTML_MOTION_FLOW_TEXT_SELECTOR) || null;
}

function getCreativeHtmlMotionClosestFlowExclusion(element) {
  return element?.closest?.(CREATIVE_HTML_MOTION_FLOW_EXCLUSION_SELECTOR) || null;
}

function detachCreativeHtmlMotionNestedFlowExclusions(frame) {
  const doc = frame?.contentDocument;
  const win = frame?.contentWindow;
  if (!doc || !win) return;
  Array.from(doc.querySelectorAll(CREATIVE_HTML_MOTION_FLOW_EXCLUSION_SELECTOR)).forEach((element) => {
    if (!isCreativeHtmlMotionFlowExclusion(element)) return;
    if (element.getAttribute('data-prometheus-html-motion-flow-detached') === 'true') return;
    const textElement = getCreativeHtmlMotionClosestFlowTextTarget(element);
    if (!textElement || !textElement.contains(element)) return;
    const rect = element.getBoundingClientRect?.();
    const textRect = textElement.getBoundingClientRect?.();
    if (!rect?.width || !rect?.height || !textRect?.width || !textRect?.height) return;
    const textStyle = win.getComputedStyle(textElement);
    if (textStyle?.position === 'static') textElement.style.position = 'relative';
    element.style.position = 'absolute';
    element.style.left = `${Math.round(rect.left - textRect.left)}px`;
    element.style.top = `${Math.round(rect.top - textRect.top)}px`;
    element.style.width = `${Math.round(rect.width)}px`;
    element.style.height = `${Math.round(rect.height)}px`;
    element.style.float = 'none';
    element.style.margin = '0';
    element.style.shapeOutside = 'none';
    element.style.zIndex = element.style.zIndex || '8';
    element.setAttribute('data-prometheus-html-motion-flow-detached', 'true');
  });
}

function collectCreativeHtmlMotionFlowExclusions(frame) {
  const doc = frame?.contentDocument;
  if (!doc) return [];
  const candidates = Array.from(doc.querySelectorAll(CREATIVE_HTML_MOTION_FLOW_EXCLUSION_SELECTOR));
  return candidates
    .filter((element) => isCreativeHtmlMotionFlowExclusion(element))
    .filter((element) => {
      const rect = element.getBoundingClientRect?.();
      return rect && rect.width >= 8 && rect.height >= 8;
    });
}

function collectCreativeHtmlMotionFlowTextTargets(frame) {
  const doc = frame?.contentDocument;
  if (!doc) return [];
  return Array.from(doc.querySelectorAll(CREATIVE_HTML_MOTION_FLOW_TEXT_SELECTOR))
    .filter((element) => isCreativeHtmlMotionFlowTextTarget(element));
}

function chooseCreativeHtmlMotionFlowExclusionForText(textRect, exclusions) {
  const matches = [];
  exclusions.forEach((element) => {
    const rect = element.getBoundingClientRect();
    const expanded = getCreativeHtmlMotionInflatedRect(rect, CREATIVE_HTML_MOTION_FLOW_MARGIN_PX);
    const overlap = getCreativeHtmlMotionRectOverlap(textRect, expanded);
    if (!overlap) return;
    const area = overlap.overlapX * overlap.overlapY;
    matches.push({ element, rect, expanded, overlap, area });
  });
  return matches.sort((a, b) => {
    const topDelta = a.expanded.top - b.expanded.top;
    if (Math.abs(topDelta) > 8) return topDelta;
    return b.area - a.area;
  }).slice(0, 4);
}

function applyCreativeHtmlMotionFlowSpacer(textElement, exclusion) {
  if (!textElement || !exclusion?.element) return false;
  const textRect = textElement.getBoundingClientRect();
  const exRect = exclusion.rect;
  const side = (exRect.left + exRect.width / 2) < (textRect.left + textRect.width / 2) ? 'left' : 'right';
  const overlapTop = Math.max(0, Math.round(exclusion.expanded.top - textRect.top));
  const overlapHeight = Math.max(16, Math.round(Math.min(textRect.bottom, exclusion.expanded.bottom) - Math.max(textRect.top, exclusion.expanded.top)));
  const intrusion = side === 'left'
    ? Math.max(0, Math.round(exclusion.expanded.right - textRect.left))
    : Math.max(0, Math.round(textRect.right - exclusion.expanded.left));
  const spacerWidth = Math.min(Math.max(24, intrusion), Math.max(24, Math.round(textRect.width * 0.82)));
  const shape = getCreativeHtmlMotionFlowShape(exclusion.element);
  const spacer = textElement.ownerDocument.createElement('span');
  spacer.className = 'prometheus-html-motion-flow-spacer';
  spacer.setAttribute('aria-hidden', 'true');
  spacer.dataset.prometheusFlowSource = getCreativeHtmlMotionElementSelector(exclusion.element);
  spacer.style.cssText = [
    `float:${side}`,
    `width:${spacerWidth}px`,
    `height:${overlapHeight}px`,
    `margin-${side === 'left' ? 'right' : 'left'}:${CREATIVE_HTML_MOTION_FLOW_MARGIN_PX}px`,
    `margin-top:${overlapTop}px`,
    shape === 'circle' ? 'shape-outside:circle(50%)' : 'shape-outside:inset(0 round 12px)',
    shape === 'circle' ? 'clip-path:circle(50%)' : '',
  ].filter(Boolean).join(';');
  textElement.insertBefore(spacer, textElement.firstChild);
  textElement.setAttribute('data-prometheus-html-motion-flow-active', 'true');
  return true;
}

function applyCreativeHtmlMotionFlowAroundExclusions(frame) {
  if (!frame?.contentDocument) return 0;
  try {
    ensureCreativeHtmlMotionFlowStyle(frame);
    removeCreativeHtmlMotionFlowSpacers(frame);
    detachCreativeHtmlMotionNestedFlowExclusions(frame);
    const exclusions = collectCreativeHtmlMotionFlowExclusions(frame);
    const textTargets = collectCreativeHtmlMotionFlowTextTargets(frame);
    let applied = 0;
    textTargets.forEach((textElement) => {
      const textRect = textElement.getBoundingClientRect();
      if (!textRect.width || !textRect.height) return;
      const matches = chooseCreativeHtmlMotionFlowExclusionForText(textRect, exclusions);
      matches.forEach((exclusion) => {
        if (applyCreativeHtmlMotionFlowSpacer(textElement, exclusion)) applied += 1;
      });
    });
    updateCreativeHtmlMotionSpatialDebugOverlay(frame);
    return applied;
  } catch (err) {
    console.warn('[HTML Motion] Flow reflow skipped:', err);
    return 0;
  }
}

function scheduleCreativeHtmlMotionFlowAroundExclusions(frame) {
  if (!frame?.contentDocument) return;
  if (frame._htmlMotionFlowRefreshPending) return;
  frame._htmlMotionFlowRefreshPending = true;
  const raf = frame.contentWindow?.requestAnimationFrame?.bind(frame.contentWindow) || window.requestAnimationFrame || ((callback) => setTimeout(callback, 16));
  raf(() => {
    frame._htmlMotionFlowRefreshPending = false;
    applyCreativeHtmlMotionFlowAroundExclusions(frame);
  });
}

function installCreativeHtmlMotionFlowWatchers(frame) {
  const doc = frame?.contentDocument;
  if (!doc?.documentElement || frame._htmlMotionFlowWatchersReady) return;
  frame._htmlMotionFlowWatchersReady = true;
  try {
    const observer = new frame.contentWindow.MutationObserver((records) => {
      if (records.some((record) => getCreativeHtmlMotionClosestFlowExclusion(record.target) || getCreativeHtmlMotionClosestFlowTextTarget(record.target))) {
        scheduleCreativeHtmlMotionFlowAroundExclusions(frame);
      }
    });
    observer.observe(doc.documentElement, {
      subtree: true,
      attributes: true,
      attributeFilter: ['style', 'class', 'data-drag-x', 'data-drag-y', 'data-dragX', 'data-dragY', 'data-flow-shape', 'data-layout-shape'],
    });
    frame._htmlMotionFlowObserver = observer;
  } catch {}
}

function ensureCreativeHtmlMotionSpatialDebugStyle(frame) {
  const doc = frame?.contentDocument;
  if (!doc?.head) return;
  let style = doc.getElementById('prometheus-html-motion-spatial-debug-style');
  if (style) return;
  style = doc.createElement('style');
  style.id = 'prometheus-html-motion-spatial-debug-style';
  style.textContent = `
    #prometheus-html-motion-spatial-debug-overlay {
      position:absolute; inset:0; z-index:2147483645; pointer-events:none;
    }
    .prometheus-html-motion-debug-box {
      position:absolute; border:2px solid rgba(56,189,248,.95); background:rgba(56,189,248,.08);
      box-shadow:0 0 0 6px rgba(56,189,248,.08); box-sizing:border-box;
    }
    .prometheus-html-motion-debug-box[data-kind="flow-text"] { border-color:rgba(34,197,94,.95); background:rgba(34,197,94,.09); }
    .prometheus-html-motion-debug-box[data-kind="flow-exclusion"] { border-color:rgba(163,255,18,.95); background:rgba(163,255,18,.10); border-radius:999px; }
    .prometheus-html-motion-debug-box[data-kind="halo"] { border:1px dashed rgba(251,191,36,.95); background:rgba(251,191,36,.06); box-shadow:none; }
    .prometheus-html-motion-debug-label {
      position:absolute; left:0; top:-20px; padding:3px 6px; border-radius:6px; background:rgba(2,6,23,.86);
      color:#e0f2fe; font:800 10px/1 Inter,system-ui,sans-serif; white-space:nowrap;
    }
  `;
  doc.head.appendChild(style);
}

function updateCreativeHtmlMotionSpatialDebugOverlay(frame = creativeHtmlMotionLastClickedFrame) {
  const doc = frame?.contentDocument;
  if (!doc?.body) return;
  let overlay = doc.getElementById('prometheus-html-motion-spatial-debug-overlay');
  if (!creativeHtmlMotionSpatialDebugEnabled) {
    if (overlay) overlay.remove();
    return;
  }
  ensureCreativeHtmlMotionSpatialDebugStyle(frame);
  if (!overlay) {
    overlay = doc.createElement('div');
    overlay.id = 'prometheus-html-motion-spatial-debug-overlay';
    doc.body.appendChild(overlay);
  }
  const bodyRect = doc.body.getBoundingClientRect();
  const bodies = collectCreativeHtmlMotionFluidLayoutBodies(frame, null);
  const flows = [...collectCreativeHtmlMotionFlowExclusions(frame), ...collectCreativeHtmlMotionFlowTextTargets(frame)];
  const seen = new Set();
  const rows = [];
  [...bodies, ...flows].forEach((element) => {
    if (!element || seen.has(element)) return;
    seen.add(element);
    const rect = element.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const isFlowText = isCreativeHtmlMotionFlowTextTarget(element);
    const isFlowEx = isCreativeHtmlMotionFlowExclusion(element);
    const kind = isFlowEx ? 'flow-exclusion' : (isFlowText ? 'flow-text' : 'body');
    const label = isFlowEx ? 'flow exclusion' : (isFlowText ? 'flow text' : (element.getAttribute('data-role') || 'layout body'));
    rows.push(`<div class="prometheus-html-motion-debug-box" data-kind="${kind}" style="left:${Math.round(rect.left - bodyRect.left)}px;top:${Math.round(rect.top - bodyRect.top)}px;width:${Math.round(rect.width)}px;height:${Math.round(rect.height)}px"><span class="prometheus-html-motion-debug-label">${label}</span></div>`);
    const halo = getCreativeHtmlMotionInflatedRect(rect, isFlowEx ? CREATIVE_HTML_MOTION_FLOW_MARGIN_PX : CREATIVE_HTML_MOTION_LAYOUT_HALO_PX);
    rows.push(`<div class="prometheus-html-motion-debug-box" data-kind="halo" style="left:${Math.round(halo.left - bodyRect.left)}px;top:${Math.round(halo.top - bodyRect.top)}px;width:${Math.round(halo.width)}px;height:${Math.round(halo.height)}px"></div>`);
  });
  overlay.innerHTML = rows.join('');
}

function collectCreativeHtmlMotionFluidLayoutBodies(frame, activeElement = null) {
  const doc = frame?.contentDocument;
  if (!doc) return [];
  const selector = [
    '[data-layout-body]',
    '[data-role="cta"]',
    '[data-role="lower-third"]',
    '[data-role="chart"]',
    '[data-role="headline"]',
    '.bubble',
    '.kicker',
    '.stat-card',
  ].join(',');
  const elements = new Set(Array.from(doc.querySelectorAll(selector)));
  if (activeElement) elements.add(activeElement);
  return Array.from(elements).filter((element) => isCreativeHtmlMotionFluidLayoutBody(element, frame, activeElement));
}

function getCreativeHtmlMotionInflatedRect(rect, halo = CREATIVE_HTML_MOTION_LAYOUT_HALO_PX) {
  return {
    left: rect.left - halo,
    top: rect.top - halo,
    right: rect.right + halo,
    bottom: rect.bottom + halo,
    width: rect.width + halo * 2,
    height: rect.height + halo * 2,
  };
}

function getCreativeHtmlMotionRectOverlap(a, b) {
  const overlapX = Math.min(a.right, b.right) - Math.max(a.left, b.left);
  const overlapY = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
  if (overlapX <= 0 || overlapY <= 0) return null;
  return { overlapX, overlapY };
}

function rememberCreativeHtmlMotionFluidElement(state, element) {
  if (!state?.fluidPreviousStyles || !element) return;
  if (!state.fluidPreviousStyles.has(element)) {
    state.fluidPreviousStyles.set(element, element.getAttribute('style') || '');
  }
}

function markCreativeHtmlMotionFluidElementChanged(state, element) {
  if (!state?.fluidChangedElements || !element || element === state.element) return;
  state.fluidChangedElements.add(element);
}

function moveCreativeHtmlMotionFluidElement(state, element, dx, dy) {
  if (!state?.frame || !element || (!dx && !dy)) return false;
  rememberCreativeHtmlMotionFluidElement(state, element);
  const rect = element.getBoundingClientRect();
  const container = getCreativeHtmlMotionLayoutContainer(state.frame, element);
  const containerRect = container?.getBoundingClientRect?.();
  prepareCreativeHtmlMotionElementForLayoutEdit(element, state.frame, rect);
  const left = parseCreativeHtmlMotionPx(element.style.left, 0);
  const top = parseCreativeHtmlMotionPx(element.style.top, 0);
  let nextLeft = left + dx;
  let nextTop = top + dy;
  if (containerRect) {
    const coords = getCreativeHtmlMotionPositionInOffsetParent(element, state.frame, rect);
    const viewportLeft = coords.parentRect.left + nextLeft;
    const viewportTop = coords.parentRect.top + nextTop;
    if (viewportLeft < containerRect.left) nextLeft += containerRect.left - viewportLeft;
    if (viewportTop < containerRect.top) nextTop += containerRect.top - viewportTop;
    if (viewportLeft + rect.width > containerRect.right) nextLeft -= (viewportLeft + rect.width) - containerRect.right;
    if (viewportTop + rect.height > containerRect.bottom) nextTop -= (viewportTop + rect.height) - containerRect.bottom;
  }
  element.style.left = `${Math.round(nextLeft)}px`;
  element.style.top = `${Math.round(nextTop)}px`;
  element.style.transition = 'left 120ms cubic-bezier(.16,1,.3,1), top 120ms cubic-bezier(.16,1,.3,1), width 120ms cubic-bezier(.16,1,.3,1), height 120ms cubic-bezier(.16,1,.3,1)';
  const changed = Math.abs(nextLeft - left) >= 1 || Math.abs(nextTop - top) >= 1;
  if (changed) markCreativeHtmlMotionFluidElementChanged(state, element);
  if (isCreativeHtmlMotionElementTextEditable(element)) {
    applyCreativeHtmlMotionPretextInlineFeedback(element, state.frame, String(element.textContent || ''));
  }
  return changed;
}

function resizeCreativeHtmlMotionFluidElement(state, element, axis, amount) {
  if (!state?.frame || !element || !amount) return false;
  rememberCreativeHtmlMotionFluidElement(state, element);
  const rect = element.getBoundingClientRect();
  prepareCreativeHtmlMotionElementForLayoutEdit(element, state.frame, rect);
  const minWidth = Math.max(120, Number(element.getAttribute?.('data-layout-min-width')) || 120);
  const minHeight = Math.max(56, Number(element.getAttribute?.('data-layout-min-height')) || 56);
  let nextWidth = rect.width;
  let nextHeight = rect.height;
  if (axis === 'x') nextWidth = Math.max(minWidth, rect.width - Math.abs(amount));
  else nextHeight = Math.max(minHeight, rect.height - Math.abs(amount));
  const changed = Math.abs(nextWidth - rect.width) >= 1 || Math.abs(nextHeight - rect.height) >= 1;
  if (!changed) return false;
  element.style.width = `${Math.round(nextWidth)}px`;
  element.style.height = `${Math.round(nextHeight)}px`;
  element.style.minWidth = `${Math.round(minWidth)}px`;
  element.style.boxSizing = 'border-box';
  element.style.transition = 'left 120ms cubic-bezier(.16,1,.3,1), top 120ms cubic-bezier(.16,1,.3,1), width 120ms cubic-bezier(.16,1,.3,1), height 120ms cubic-bezier(.16,1,.3,1)';
  markCreativeHtmlMotionFluidElementChanged(state, element);
  if (isCreativeHtmlMotionElementTextEditable(element)) {
    applyCreativeHtmlMotionPretextInlineFeedback(element, state.frame, String(element.textContent || ''));
  }
  return true;
}

function runCreativeHtmlMotionFluidLayoutPass(state) {
  const bodies = collectCreativeHtmlMotionFluidLayoutBodies(state.frame, state.element).map((element) => ({
    element,
    priority: element === state.element ? 1000 : getCreativeHtmlMotionLayoutPriority(element),
    rect: element.getBoundingClientRect(),
  }));
  let moved = false;
  for (let i = 0; i < bodies.length; i += 1) {
    for (let j = i + 1; j < bodies.length; j += 1) {
      const a = bodies[i];
      const b = bodies[j];
      if (!a?.element || !b?.element) continue;
      const overlap = getCreativeHtmlMotionRectOverlap(getCreativeHtmlMotionInflatedRect(a.rect), getCreativeHtmlMotionInflatedRect(b.rect));
      if (!overlap) continue;
      const moveA = a.element !== state.element && (b.element === state.element || a.priority <= b.priority);
      const mover = moveA ? a : b;
      const anchor = moveA ? b : a;
      if (mover.element === state.element) continue;
      const moverCenterX = mover.rect.left + mover.rect.width / 2;
      const moverCenterY = mover.rect.top + mover.rect.height / 2;
      const anchorCenterX = anchor.rect.left + anchor.rect.width / 2;
      const anchorCenterY = anchor.rect.top + anchor.rect.height / 2;
      let dx = 0;
      let dy = 0;
      if (overlap.overlapX < overlap.overlapY) {
        dx = (moverCenterX < anchorCenterX ? -1 : 1) * Math.ceil(overlap.overlapX + 4);
      } else {
        dy = (moverCenterY < anchorCenterY ? -1 : 1) * Math.ceil(overlap.overlapY + 4);
      }
      if (moveCreativeHtmlMotionFluidElement(state, mover.element, dx, dy)) {
        moved = true;
      } else if (resizeCreativeHtmlMotionFluidElement(state, mover.element, overlap.overlapX < overlap.overlapY ? 'x' : 'y', overlap.overlapX < overlap.overlapY ? overlap.overlapX + 4 : overlap.overlapY + 4)) {
        moved = true;
      }
    }
  }
  return moved;
}

function runCreativeHtmlMotionFluidLayout(state) {
  if (state?.frame) applyCreativeHtmlMotionFlowAroundExclusions(state.frame);
  if (!CREATIVE_HTML_MOTION_FLUID_LAYOUT_ENABLED || !state?.frame || !state?.element) return;
  for (let pass = 0; pass < 6; pass += 1) {
    if (!runCreativeHtmlMotionFluidLayoutPass(state)) break;
  }
  applyCreativeHtmlMotionFlowAroundExclusions(state.frame);
}

function getCreativeHtmlMotionStylePatchFromElement(element) {
  if (!element) return null;
  const patch = {
    position: element.style.position || 'absolute',
    left: element.style.left,
    top: element.style.top,
    width: element.style.width,
    height: element.style.height,
    minWidth: element.style.minWidth,
    boxSizing: element.style.boxSizing,
  };
  Object.keys(patch).forEach((key) => {
    if (!String(patch[key] ?? '').trim()) delete patch[key];
  });
  return patch;
}

function captureCreativeHtmlMotionTemporaryMotionStyle(element) {
  if (!element?.style) return null;
  return {
    animation: element.style.getPropertyValue('animation') || '',
    transition: element.style.getPropertyValue('transition') || '',
    transform: element.style.getPropertyValue('transform') || '',
  };
}

function restoreCreativeHtmlMotionTemporaryMotionStyle(element, captured) {
  if (!element?.style || !captured) return;
  ['animation', 'transition', 'transform'].forEach((property) => {
    const value = String(captured[property] || '').trim();
    if (value) element.style.setProperty(property, value);
    else element.style.removeProperty(property);
  });
}

function restoreCreativeHtmlMotionFluidPreviousStyles(state) {
  state?.fluidPreviousStyles?.forEach((style, element) => {
    try { element.setAttribute('style', style || ''); } catch {}
  });
}

function buildCreativeHtmlMotionFlowOrbHtml(frame, textElement) {
  const rect = textElement?.getBoundingClientRect?.();
  const coords = textElement && frame && rect ? getCreativeHtmlMotionPositionInOffsetParent(textElement, frame, rect) : null;
  const size = Math.max(150, Math.min(340, Math.round(Math.min(rect?.width || 320, rect?.height || 320) * 0.42)));
  const left = Math.round((coords?.left || 80) + Math.max(24, (rect?.width || 640) * 0.08));
  const top = Math.round((coords?.top || 120) + Math.max(24, (rect?.height || 420) * 0.38));
  const id = `prom-flow-orb-${Date.now().toString(36)}`;
  return `<div id="${id}" class="prom-flow-orb flow-exclusion" data-role="orb" data-layout-body="flow-object" data-flow-exclusion data-flow-shape="circle" data-layout-priority="72" style="position:absolute;left:${left}px;top:${top}px;width:${size}px;height:${size}px;border-radius:50%;display:grid;place-items:center;background:radial-gradient(circle at 36% 31%,#f7ffb0 0%,#a3ff12 32%,rgba(80,180,20,.64) 58%,rgba(80,180,20,.12) 72%,transparent 74%);box-shadow:0 0 64px rgba(163,255,18,.62),0 0 0 2px rgba(163,255,18,.38);z-index:2;box-sizing:border-box;"><span style="font:950 11px/1 Inter,system-ui,sans-serif;letter-spacing:.2em;color:#1a2508;text-transform:uppercase;pointer-events:none;">FLOW OBJECT</span></div>`;
}

function getCreativeHtmlMotionLineHeightPx(computed, fontSize) {
  const raw = String(computed?.lineHeight || '').trim();
  const parsed = Number.parseFloat(raw);
  if (Number.isFinite(parsed)) {
    if (raw.endsWith('px')) return Math.max(fontSize, parsed);
    if (!raw || raw === 'normal') return Math.max(fontSize, fontSize * 1.2);
    return parsed <= 4 ? Math.max(fontSize, fontSize * parsed) : parsed;
  }
  return Math.max(fontSize, fontSize * 1.2);
}

function measureCreativeHtmlMotionTextElement(element, frame, textOverride = null) {
  if (!element || !frame) return null;
  const text = textOverride == null
    ? String(element.innerText || element.textContent || '')
    : String(textOverride || '');
  if (!text.trim()) return null;
  const rect = element.getBoundingClientRect();
  const computed = frame.contentWindow?.getComputedStyle?.(element);
  if (!computed || !rect.width) return null;
  const fontSize = Math.max(8, parseCreativeHtmlMotionPx(computed.fontSize, 16));
  const lineHeightPx = getCreativeHtmlMotionLineHeightPx(computed, fontSize);
  const width = Math.max(8, Math.floor(rect.width));
  const availableHeight = Math.max(0, Math.floor(rect.height));
  const fontSpec = computed.font && computed.font !== ''
    ? computed.font
    : `${computed.fontStyle || 'normal'} ${computed.fontWeight || 400} ${fontSize}px ${computed.fontFamily || 'Inter'}`;
  const measurement = measureTextBlock(text, fontSpec, width, lineHeightPx, {
    fontSize,
    fontWeight: computed.fontWeight,
    fontFamily: computed.fontFamily,
    fontStyle: computed.fontStyle,
  });
  const measuredHeight = Math.ceil(Number(measurement?.height) || 0);
  return {
    engine: measurement?.kind || 'fallback',
    fontSpec: measurement?.fontSpec || fontSpec,
    lineCount: Math.max(1, Number(measurement?.lineCount) || 1),
    lineHeightPx: Math.round(Number(measurement?.lineHeightPx) || lineHeightPx),
    measuredHeight,
    availableWidth: Math.round(width),
    availableHeight,
    overflowY: availableHeight > 0 && measuredHeight > availableHeight + 2,
  };
}

function applyCreativeHtmlMotionPretextInlineFeedback(element, frame, textOverride = null) {
  const measurement = measureCreativeHtmlMotionTextElement(element, frame, textOverride);
  if (!measurement) return null;
  const message = `PreText: ${measurement.lineCount} line${measurement.lineCount === 1 ? '' : 's'}, ${measurement.measuredHeight}px measured / ${measurement.availableHeight}px box`;
  element.dataset.prometheusHtmlMotionPretext = message;
  element.title = message;
  if (measurement.overflowY) {
    element.style.outline = '2px solid #fb7185';
    element.style.boxShadow = '0 0 0 5px rgba(251,113,133,0.20), inset 0 0 0 9999px rgba(251,113,133,0.08)';
  } else {
    element.style.outline = '2px solid #22c55e';
    element.style.boxShadow = '0 0 0 5px rgba(34,197,94,0.18), inset 0 0 0 9999px rgba(34,197,94,0.06)';
  }
  return measurement;
}

function getCreativeHtmlMotionPointerMode(event, element) {
  const rect = element?.getBoundingClientRect?.();
  if (!rect) return 'move';
  const edge = 18;
  const nearRight = Number(event.clientX) >= rect.right - edge;
  const nearBottom = Number(event.clientY) >= rect.bottom - edge;
  if (nearRight || nearBottom) return 'resize';
  return 'move';
}

function maybeStartCreativeHtmlMotionDirectManipulation(event, frame) {
  if (!frame || event.button !== 0) return;
  const handle = event.target?.closest?.('[data-prometheus-html-motion-handle]');
  const target = handle ? creativeHtmlMotionLastClickedElement : getCreativeHtmlMotionSelectableTarget(event.target, frame);
  if (!target || target !== creativeHtmlMotionLastClickedElement) return;
  if (!target.hasAttribute('data-prometheus-html-motion-selected')) return;
  if (target.getAttribute('contenteditable') === 'true') return;
  const mode = handle
    ? (String(handle.getAttribute('data-prometheus-html-motion-handle') || '') === 'move' ? 'move' : 'resize')
    : getCreativeHtmlMotionPointerMode(event, target);
  const rect = target.getBoundingClientRect();
  const computed = frame.contentWindow?.getComputedStyle?.(target);
  if (!computed) return;
  event.preventDefault();
  event.stopPropagation();
  const doc = frame.contentDocument;
  const previousInlineStyle = target.getAttribute('style') || '';
  const previousMotionStyle = captureCreativeHtmlMotionTemporaryMotionStyle(target);
  target.style.animation = 'none';
  target.style.transition = 'none';
  target.style.transform = 'none';
  const coords = prepareCreativeHtmlMotionElementForLayoutEdit(target, frame, rect);
  const baseLeft = parseCreativeHtmlMotionPx(target.style.left, coords?.left || 0);
  const baseTop = parseCreativeHtmlMotionPx(target.style.top, coords?.top || 0);
  creativeHtmlMotionDragState = {
    frame,
    element: target,
    mode,
    pointerId: event.pointerId,
    startClientX: event.clientX,
    startClientY: event.clientY,
    baseLeft,
    baseTop,
    baseWidth: Math.max(24, rect.width),
    baseHeight: Math.max(24, rect.height),
    previousInlineStyle,
    previousMotionStyle,
    fluidPreviousStyles: new Map(),
    fluidChangedElements: new Set(),
    moved: false,
    textAware: isCreativeHtmlMotionElementTextEditable(target),
  };
  target.setPointerCapture?.(event.pointerId);
  hideCreativeHtmlMotionPopovers();
  target.style.cursor = mode === 'resize' ? 'nwse-resize' : 'move';
  doc.addEventListener('pointermove', handleCreativeHtmlMotionDirectManipulationMove, true);
  doc.addEventListener('pointerup', handleCreativeHtmlMotionDirectManipulationEnd, true);
  doc.addEventListener('pointercancel', handleCreativeHtmlMotionDirectManipulationCancel, true);
}

function handleCreativeHtmlMotionDirectManipulationMove(event) {
  const state = creativeHtmlMotionDragState;
  if (!state?.element || event.pointerId !== state.pointerId) return;
  event.preventDefault();
  event.stopPropagation();
  const dx = event.clientX - state.startClientX;
  const dy = event.clientY - state.startClientY;
  if (Math.abs(dx) > 2 || Math.abs(dy) > 2) state.moved = true;
  if (state.mode === 'resize') {
    const width = Math.max(36, Math.round(state.baseWidth + dx));
    const height = Math.max(24, Math.round(state.baseHeight + dy));
    state.element.style.width = `${width}px`;
    state.element.style.height = `${height}px`;
    runCreativeHtmlMotionFluidLayout(state);
  } else {
    state.element.style.left = `${Math.round(state.baseLeft + dx)}px`;
    state.element.style.top = `${Math.round(state.baseTop + dy)}px`;
    runCreativeHtmlMotionFluidLayout(state);
  }
  if (state.textAware) applyCreativeHtmlMotionPretextInlineFeedback(state.element, state.frame, String(state.element.textContent || ''));
  updateCreativeHtmlMotionTransformOverlay(state.frame, state.element);
}

async function handleCreativeHtmlMotionDirectManipulationEnd(event) {
  const state = creativeHtmlMotionDragState;
  if (!state?.element || event.pointerId !== state.pointerId) return;
  cleanupCreativeHtmlMotionDirectManipulationListeners(state);
  event.preventDefault();
  event.stopPropagation();
  state.frame._htmlMotionSuppressClick = true;
  state.element.style.cursor = '';
  const measurement = state.textAware ? measureCreativeHtmlMotionTextElement(state.element, state.frame) : null;
  try {
    if (state.moved) {
      const stylePatches = [{
        selector: getCreativeHtmlMotionElementSelector(state.element),
        stylePatch: getCreativeHtmlMotionStylePatchFromElement(state.element),
      }];
      state.fluidChangedElements?.forEach((element) => {
        stylePatches.push({
          selector: getCreativeHtmlMotionElementSelector(element),
          stylePatch: getCreativeHtmlMotionStylePatchFromElement(element),
        });
      });
      await patchCreativeHtmlMotionElementStylesBySelectors(
        stylePatches,
        `${state.mode === 'resize' ? 'Resize' : 'Move'} selected HTML motion element${state.textAware ? ' with PreText fit feedback' : ''}${state.fluidChangedElements?.size ? ' and fluid panel negotiation' : ''}.`
      );
      showToast(
        measurement?.overflowY ? 'HTML Motion: layout updated, but text may overflow.' : 'HTML Motion: layout updated.',
        measurement
          ? (measurement.overflowY ? 'PreText measured the text taller than the resized box.' : `PreText fit check passed${state.fluidChangedElements?.size ? `; ${state.fluidChangedElements.size} nearby panel${state.fluidChangedElements.size === 1 ? '' : 's'} negotiated.` : '.'}`)
          : `Element position/size patched${state.fluidChangedElements?.size ? `; ${state.fluidChangedElements.size} nearby panel${state.fluidChangedElements.size === 1 ? '' : 's'} negotiated.` : '.'}`,
        measurement?.overflowY ? 'warn' : 'success'
      );
      restoreCreativeHtmlMotionTemporaryMotionStyle(state.element, state.previousMotionStyle);
      syncCreativeHtmlMotionTimelinePosition(creativeTimelineMs, { playing: isCreativePlaybackActive(), forceSeek: true });
    }
  } catch (err) {
    state.element.setAttribute('style', state.previousInlineStyle);
    restoreCreativeHtmlMotionFluidPreviousStyles(state);
    showToast(`HTML motion layout edit failed: ${err.message || err}`, 'error');
  } finally {
    creativeHtmlMotionDragState = null;
    if (state.textAware) {
      state.element.style.outline = '';
      state.element.style.boxShadow = '';
      state.element.removeAttribute('title');
      delete state.element.dataset.prometheusHtmlMotionPretext;
    }
    restoreCreativeHtmlMotionTemporaryMotionStyle(state.element, state.previousMotionStyle);
    applyCreativeHtmlMotionPreviewSelection(state.element, state.frame);
    setTimeout(() => { state.frame._htmlMotionSuppressClick = false; }, 80);
  }
}

function handleCreativeHtmlMotionDirectManipulationCancel(event) {
  const state = creativeHtmlMotionDragState;
  if (!state?.element || event.pointerId !== state.pointerId) return;
  cleanupCreativeHtmlMotionDirectManipulationListeners(state);
  state.element.setAttribute('style', state.previousInlineStyle);
  restoreCreativeHtmlMotionFluidPreviousStyles(state);
  creativeHtmlMotionDragState = null;
}

function cleanupCreativeHtmlMotionDirectManipulationListeners(state) {
  const doc = state?.frame?.contentDocument;
  if (!doc) return;
  doc.removeEventListener('pointermove', handleCreativeHtmlMotionDirectManipulationMove, true);
  doc.removeEventListener('pointerup', handleCreativeHtmlMotionDirectManipulationEnd, true);
  doc.removeEventListener('pointercancel', handleCreativeHtmlMotionDirectManipulationCancel, true);
}

async function patchCreativeHtmlMotionElementStyleBySelection(stylePatch = {}, reason = 'Patch selected HTML motion element style.') {
  const selector = String(creativeHtmlMotionSelectedElementContext?.selector || '').trim();
  if (!selector) throw new Error('No selected HTML motion selector is available.');
  return patchCreativeHtmlMotionElementStylesBySelectors([{ selector, stylePatch }], reason);
}

async function patchCreativeHtmlMotionElementStylesBySelectors(stylePatches = [], reason = 'Patch HTML motion element styles.') {
  const normalized = (Array.isArray(stylePatches) ? stylePatches : [])
    .map((entry) => ({
      selector: String(entry?.selector || '').trim(),
      stylePatch: entry?.stylePatch || {},
    }))
    .filter((entry) => entry.selector && entry.stylePatch && Object.keys(entry.stylePatch).length);
  if (!normalized.length) throw new Error('No HTML motion style patches were provided.');
  const read = await readCreativeHtmlMotionClip({ includeHtml: true });
  const html = String(read?.clip?.html || read?.html || '');
  if (!html) throw new Error('Could not read active HTML motion clip HTML.');
  const parser = new DOMParser();
  const doc = parser.parseFromString(html, 'text/html');
  const ops = [];
  normalized.forEach(({ selector, stylePatch }) => {
    const target = doc.querySelector(selector);
    if (!target) throw new Error(`Could not find selected element in clip HTML: ${selector}`);
    const beforeOuter = String(target.outerHTML || '');
    Object.entries(stylePatch || {}).forEach(([key, value]) => {
      const val = String(value ?? '').trim();
      if (!val) return;
      target.style[key] = val;
    });
    const afterOuter = String(target.outerHTML || '');
    if (!beforeOuter || !afterOuter || beforeOuter === afterOuter) return;
    ops.push({ op: 'replace_text', find: beforeOuter, replace: afterOuter, occurrence: 1 });
  });
  if (!ops.length) {
    throw new Error('Selected element style did not change.');
  }
  return patchCreativeHtmlMotionClip({
    reason,
    ops,
  });
}

async function handleCreativeHtmlMotionSeparateFlowObject() {
  if (creativeHtmlMotionActionPopoverEl) creativeHtmlMotionActionPopoverEl.style.display = 'none';
  const element = creativeHtmlMotionLastClickedElement;
  const frame = creativeHtmlMotionLastClickedFrame;
  if (!element || !frame) return;
  try {
    const selector = getCreativeHtmlMotionElementSelector(element);
    if (!selector) throw new Error('No selected HTML motion selector is available.');
    const read = await readCreativeHtmlMotionClip({ includeHtml: true });
    const html = String(read?.clip?.html || read?.html || '');
    if (!html) throw new Error('Could not read active HTML motion clip HTML.');
    const parser = new DOMParser();
    const doc = parser.parseFromString(html, 'text/html');
    const target = doc.querySelector(selector);
    if (!target) throw new Error(`Could not find selected element in clip HTML: ${selector}`);
    const beforeOuter = String(target.outerHTML || '');
    target.setAttribute('data-flow-text', '');
    target.setAttribute('data-layout-body', target.getAttribute('data-layout-body') || 'flow-text');
    if (!target.getAttribute('data-role')) target.setAttribute('data-role', 'flow-text');
    const style = String(target.getAttribute('style') || '');
    const rect = element.getBoundingClientRect();
    const coords = getCreativeHtmlMotionPositionInOffsetParent(element, frame, rect);
    if (!/position\s*:/i.test(style)) target.style.position = coords.position || 'absolute';
    if (!/left\s*:/i.test(style)) target.style.left = `${Math.round(coords.left)}px`;
    if (!/top\s*:/i.test(style)) target.style.top = `${Math.round(coords.top)}px`;
    if (!/width\s*:/i.test(style)) target.style.width = `${Math.max(24, Math.round(rect.width))}px`;
    if (!/min-width\s*:/i.test(style)) target.style.minWidth = '24px';
    if (!/box-sizing\s*:/i.test(style)) target.style.boxSizing = 'border-box';
    const orbHtml = buildCreativeHtmlMotionFlowOrbHtml(frame, element);
    const afterOuter = `${orbHtml}${String(target.outerHTML || '')}`;
    if (!beforeOuter || beforeOuter === afterOuter) throw new Error('Selected flow text did not change.');
    await patchCreativeHtmlMotionClip({
      reason: 'Separate selected HTML motion text into flow text plus a draggable flow-exclusion object.',
      ops: [{ op: 'replace_text', find: beforeOuter, replace: afterOuter, occurrence: 1 }],
    });
    showToast('HTML Motion: flow object separated.', 'A draggable orb was added and the selected copy now participates in flow wrapping.', 'success');
  } catch (err) {
    showToast(`HTML motion separate flow object failed: ${err.message || err}`, 'error');
  }
}

function buildCreativeHtmlMotionPretextFontSpec(computed, fontSize) {
  return `${computed?.fontStyle || 'normal'} ${computed?.fontWeight || 400} ${fontSize}px ${computed?.fontFamily || 'Inter'}`;
}

function measureCreativeHtmlMotionTextForSize(element, frame, fontSize, width = null, height = null) {
  if (!element || !frame) return null;
  const computed = frame.contentWindow?.getComputedStyle?.(element);
  if (!computed) return null;
  const rect = element.getBoundingClientRect();
  const targetWidth = Math.max(8, Math.floor(Number(width) || rect.width || 0));
  const targetHeight = Math.max(0, Math.floor(Number(height) || rect.height || 0));
  const currentFontSize = Math.max(8, parseCreativeHtmlMotionPx(computed.fontSize, 16));
  const currentLineHeightPx = getCreativeHtmlMotionLineHeightPx(computed, currentFontSize);
  const lineHeightRatio = Math.max(0.8, Math.min(2.2, currentLineHeightPx / Math.max(1, currentFontSize)));
  const lineHeightPx = Math.max(fontSize, fontSize * lineHeightRatio);
  const text = String(element.innerText || element.textContent || '');
  const measurement = measureTextBlock(text, buildCreativeHtmlMotionPretextFontSpec(computed, fontSize), targetWidth, lineHeightPx, {
    fontSize,
    fontWeight: computed.fontWeight,
    fontFamily: computed.fontFamily,
    fontStyle: computed.fontStyle,
  });
  const measuredHeight = Math.ceil(Number(measurement?.height) || 0);
  return {
    fontSize,
    lineHeightRatio,
    lineHeightPx,
    measuredHeight,
    lineCount: Math.max(1, Number(measurement?.lineCount) || 1),
    availableWidth: targetWidth,
    availableHeight: targetHeight,
    overflowY: targetHeight > 0 && measuredHeight > targetHeight + 2,
  };
}

async function patchSelectedCreativeHtmlMotionTextStyle(stylePatch, reason, successTitle = 'HTML Motion: text layout updated.') {
  const element = creativeHtmlMotionLastClickedElement;
  const frame = creativeHtmlMotionLastClickedFrame;
  if (!element || !frame || !isCreativeHtmlMotionElementTextEditable(element)) return null;
  Object.entries(stylePatch || {}).forEach(([key, value]) => {
    const val = String(value ?? '').trim();
    if (val) element.style[key] = val;
  });
  const measurement = applyCreativeHtmlMotionPretextInlineFeedback(element, frame, String(element.textContent || ''));
  updateCreativeHtmlMotionTransformOverlay(frame, element);
  const result = await patchCreativeHtmlMotionElementStyleBySelection(stylePatch, reason);
  showToast(
    measurement?.overflowY ? `${successTitle} It may overflow.` : successTitle,
    measurement?.overflowY ? 'PreText measured the text taller than the selected box.' : 'PreText fit check passed.',
    measurement?.overflowY ? 'warn' : 'success'
  );
  applyCreativeHtmlMotionPreviewSelection(element, frame);
  creativeHtmlMotionSelectedElementContext = extractCreativeHtmlMotionElementContext(element, frame);
  updateDesignSelectionChip();
  return result;
}

function getCreativeHtmlMotionSelectableTarget(target, frame) {
  if (!target || !frame?.contentWindow) return null;
  const HTMLElementCtor = frame.contentWindow.HTMLElement;
  if (!(target instanceof HTMLElementCtor)) return null;
  let cursor = target;
  let firstVisible = null;
  const skipTags = new Set(['html', 'body', 'main', 'style', 'script', 'meta', 'link']);
  while (cursor && cursor instanceof HTMLElementCtor) {
    const tag = String(cursor.tagName || '').toLowerCase();
    if (cursor.classList?.contains?.('prometheus-html-motion-flow-spacer')) {
      cursor = cursor.parentElement;
      continue;
    }
    const rect = cursor.getBoundingClientRect?.();
    if (!skipTags.has(tag) && rect && rect.width >= 4 && rect.height >= 4) {
      if (!firstVisible) firstVisible = cursor;
      const role = String(cursor.getAttribute?.('data-role') || '').toLowerCase();
      const isComponentRoot = cursor.hasAttribute?.('data-prometheus-edit-root')
        || cursor.hasAttribute?.('data-layout-body')
        || cursor.hasAttribute?.('data-track-index')
        || (cursor.hasAttribute?.('data-start') && cursor.hasAttribute?.('data-duration'))
        || (role && !['stage', 'texture', 'glow'].includes(role));
      if (isComponentRoot) return cursor;
    }
    cursor = cursor.parentElement;
  }
  return firstVisible;
}

function applyCreativeHtmlMotionPreviewSelection(element, frame) {
  const doc = frame?.contentDocument;
  if (!doc) return;
  doc.querySelectorAll('[data-prometheus-html-motion-selected="true"]').forEach((node) => {
    node.removeAttribute('data-prometheus-html-motion-selected');
  });
  if (element && element instanceof frame.contentWindow.HTMLElement) {
    element.setAttribute('data-prometheus-html-motion-selected', 'true');
    creativeHtmlMotionSelectedElementContext = extractCreativeHtmlMotionElementContext(element, frame);
    creativeHtmlMotionLastClickedElement = element;
    creativeHtmlMotionLastClickedFrame = frame;
    ensureCreativeHtmlMotionTransformOverlay(frame);
    updateCreativeHtmlMotionTransformOverlay(frame, element);
    updateDesignSelectionChip();
    addProcessEntry('info', `HTML Motion: selected ${creativeHtmlMotionSelectedElementContext?.selector || creativeHtmlMotionSelectedElementContext?.tagName || 'element'} in video preview.`);
  } else {
    clearCreativeHtmlMotionSelectionContext();
  }
}

function ensureCreativeHtmlMotionTransformOverlay(frame) {
  const doc = frame?.contentDocument;
  if (!doc?.body) return null;
  let overlay = doc.getElementById('prometheus-html-motion-transform-overlay');
  if (overlay) return overlay;
  overlay = doc.createElement('div');
  overlay.id = 'prometheus-html-motion-transform-overlay';
  overlay.innerHTML = `
    <div data-prometheus-html-motion-handle="move" title="Drag to move"></div>
    <div data-prometheus-html-motion-handle="nw" title="Resize"></div>
    <div data-prometheus-html-motion-handle="ne" title="Resize"></div>
    <div data-prometheus-html-motion-handle="sw" title="Resize"></div>
    <div data-prometheus-html-motion-handle="se" title="Resize"></div>
  `;
  overlay.style.cssText = 'position:absolute;display:none;z-index:2147483646;pointer-events:none;border:2px solid #38bdf8;border-radius:6px;box-shadow:0 0 0 5px rgba(56,189,248,.14);box-sizing:border-box';
  doc.body.appendChild(overlay);
  const move = overlay.querySelector('[data-prometheus-html-motion-handle="move"]');
  if (move) {
    move.style.cssText = 'position:absolute;inset:0;pointer-events:auto;background:rgba(56,189,248,.02)';
    move.style.setProperty('cursor', 'move', 'important');
  }
  ['nw','ne','sw','se'].forEach((id) => {
    const handle = overlay.querySelector(`[data-prometheus-html-motion-handle="${id}"]`);
    if (!handle) return;
    const x = id.includes('e') ? 'right:-8px' : 'left:-8px';
    const y = id.includes('s') ? 'bottom:-8px' : 'top:-8px';
    handle.style.cssText = `position:absolute;${x};${y};width:14px;height:14px;border-radius:4px;background:#38bdf8;border:2px solid rgba(2,6,23,.95);box-shadow:0 8px 18px rgba(2,6,23,.35);pointer-events:auto;box-sizing:border-box`;
    handle.style.setProperty('cursor', 'nwse-resize', 'important');
  });
  return overlay;
}

function updateCreativeHtmlMotionTransformOverlay(frame, element) {
  const overlay = ensureCreativeHtmlMotionTransformOverlay(frame);
  const doc = frame?.contentDocument;
  if (!overlay || !doc?.body || !element) return;
  const rect = element.getBoundingClientRect();
  const bodyRect = doc.body.getBoundingClientRect();
  overlay.style.display = 'block';
  overlay.style.left = `${Math.round(rect.left - bodyRect.left)}px`;
  overlay.style.top = `${Math.round(rect.top - bodyRect.top)}px`;
  overlay.style.width = `${Math.max(1, Math.round(rect.width))}px`;
  overlay.style.height = `${Math.max(1, Math.round(rect.height))}px`;
}

function hideCreativeHtmlMotionTransformOverlay(frame = creativeHtmlMotionLastClickedFrame) {
  try {
    const overlay = frame?.contentDocument?.getElementById?.('prometheus-html-motion-transform-overlay');
    if (overlay) overlay.style.display = 'none';
  } catch {}
}

export function setupCreativeHtmlMotionPreviewSelection(frame) {
  const doc = frame?.contentDocument;
  if (!doc || !doc.documentElement) return;
  let styleEl = doc.getElementById('prometheus-html-motion-selection-style');
  if (!styleEl) {
    styleEl = doc.createElement('style');
    styleEl.id = 'prometheus-html-motion-selection-style';
    styleEl.textContent = `
      [data-prometheus-html-motion-selected="true"] {
        outline: 2px solid #38bdf8 !important;
        outline-offset: 3px !important;
        box-shadow: 0 0 0 5px rgba(56,189,248,0.18), inset 0 0 0 9999px rgba(56,189,248,0.07) !important;
      }
      [data-prometheus-html-motion-hover="true"] {
        outline: 1px dashed rgba(251,191,36,0.95) !important;
        outline-offset: 3px !important;
        box-shadow: inset 0 0 0 9999px rgba(251,191,36,0.08) !important;
      }
      body[data-prometheus-html-motion-selectable="true"] *:not(#prometheus-html-motion-transform-overlay):not(#prometheus-html-motion-transform-overlay *) {
        cursor: crosshair !important;
      }
    `;
    doc.head.appendChild(styleEl);
  }
  if (doc.body) doc.body.dataset.prometheusHtmlMotionSelectable = 'true';
  if (frame._htmlMotionSelectionReady) return;
  frame._htmlMotionSelectionReady = true;
  doc.addEventListener('mouseover', (event) => {
    const target = getCreativeHtmlMotionSelectableTarget(event.target, frame);
    doc.querySelectorAll('[data-prometheus-html-motion-hover="true"]').forEach((node) => node.removeAttribute('data-prometheus-html-motion-hover'));
    if (target) target.setAttribute('data-prometheus-html-motion-hover', 'true');
  }, true);
  doc.addEventListener('mouseout', () => {
    doc.querySelectorAll('[data-prometheus-html-motion-hover="true"]').forEach((node) => node.removeAttribute('data-prometheus-html-motion-hover'));
  }, true);
  doc.addEventListener('mousedown', () => {
    if (creativeHtmlMotionChatPopoverEl && creativeHtmlMotionChatPopoverEl.style.display !== 'none') hideCreativeHtmlMotionChatPopover();
  }, true);
  doc.addEventListener('pointerdown', (event) => {
    maybeStartCreativeHtmlMotionDirectManipulation(event, frame);
  }, true);
  doc.addEventListener('click', (event) => {
    if (frame._htmlMotionSuppressClick) {
      event.preventDefault();
      event.stopPropagation();
      frame._htmlMotionSuppressClick = false;
      return;
    }
    const target = getCreativeHtmlMotionSelectableTarget(event.target, frame);
    if (!target) return;
    event.preventDefault();
    event.stopPropagation();
    applyCreativeHtmlMotionPreviewSelection(target, frame);
    showCreativeHtmlMotionActionPopover(target, frame);
  }, true);
  frame.contentWindow?.addEventListener?.('scroll', () => repositionCreativeHtmlMotionPopovers(), true);
  applyCreativeHtmlMotionFlowAroundExclusions(frame);
  installCreativeHtmlMotionFlowWatchers(frame);
  if (creativeHtmlMotionSelectedElementContext?.selector) {
    try {
      const existing = doc.querySelector(creativeHtmlMotionSelectedElementContext.selector);
      if (existing) applyCreativeHtmlMotionPreviewSelection(existing, frame);
    } catch {}
  }
}

function positionCreativeHtmlMotionPopover(popover, element, frame, offset = 8) {
  if (!popover || !element || !frame) return;
  const frameRect = frame.getBoundingClientRect();
  const rect = element.getBoundingClientRect();
  const scale = getDesignFrameScale(frame);
  const pw = popover.offsetWidth || 220;
  const ph = popover.offsetHeight || 44;
  let left = frameRect.left + (rect.left * scale);
  let top = frameRect.top + (rect.top * scale) - ph - offset;
  if (top < 8) top = frameRect.top + ((rect.top + rect.height) * scale) + offset;
  if (left + pw > window.innerWidth - 8) left = window.innerWidth - pw - 8;
  if (left < 8) left = 8;
  if (top + ph > window.innerHeight - 8) top = Math.max(8, window.innerHeight - ph - 8);
  popover.style.left = `${left}px`;
  popover.style.top = `${top}px`;
}

function showCreativeHtmlMotionActionPopover(element, frame) {
  if (!creativeHtmlMotionActionPopoverEl) {
    creativeHtmlMotionActionPopoverEl = document.createElement('div');
    creativeHtmlMotionActionPopoverEl.id = 'creative-html-motion-action-popover';
    creativeHtmlMotionActionPopoverEl.style.cssText = 'position:fixed;z-index:10000;display:none;gap:4px;padding:4px;border-radius:10px;border:1px solid rgba(255,255,255,0.14);background:rgba(12,16,24,0.96);box-shadow:0 8px 24px rgba(0,0,0,0.45);backdrop-filter:blur(12px);font-family:Manrope,sans-serif';
    document.body.appendChild(creativeHtmlMotionActionPopoverEl);
  }
  const showEdit = isCreativeHtmlMotionElementTextEditable(element);
  const canSeparateFlow = showEdit && !isCreativeHtmlMotionFlowTextTarget(element);
  creativeHtmlMotionActionPopoverEl.innerHTML = `
    <button type="button" onclick="handleCreativeHtmlMotionChat()" style="display:inline-flex;align-items:center;gap:6px;border:none;background:rgba(56,189,248,0.16);color:#bae6fd;border-radius:6px;padding:6px 10px;font-size:11px;font-weight:800;cursor:pointer;font-family:inherit"><iconify-icon icon="solar:chat-round-line-bold-duotone" width="14" height="14"></iconify-icon>Chat</button>
    ${showEdit ? `<button type="button" onclick="handleCreativeHtmlMotionEdit()" style="display:inline-flex;align-items:center;gap:6px;border:none;background:rgba(214,183,94,0.16);color:#fdba74;border-radius:6px;padding:6px 10px;font-size:11px;font-weight:800;cursor:pointer;font-family:inherit"><iconify-icon icon="solar:pen-2-bold-duotone" width="14" height="14"></iconify-icon>Edit</button>` : ''}
    ${canSeparateFlow ? `<button type="button" onclick="handleCreativeHtmlMotionSeparateFlowObject()" title="Create a separate draggable flow object and mark this copy as flow text" style="display:inline-flex;align-items:center;gap:6px;border:none;background:rgba(163,255,18,0.16);color:#d9ff99;border-radius:6px;padding:6px 10px;font-size:11px;font-weight:800;cursor:pointer;font-family:inherit"><iconify-icon icon="solar:scissors-bold-duotone" width="14" height="14"></iconify-icon>Separate Flow</button>` : ''}
    <button type="button" onclick="toggleCreativeHtmlMotionSpatialDebug()" title="Show or hide layout bodies, collision halos, and flow shapes" style="display:inline-flex;align-items:center;gap:6px;border:none;background:${creativeHtmlMotionSpatialDebugEnabled ? 'rgba(34,197,94,0.22)' : 'rgba(255,255,255,0.06)'};color:${creativeHtmlMotionSpatialDebugEnabled ? '#bbf7d0' : '#d6d3d1'};border-radius:6px;padding:6px 10px;font-size:11px;font-weight:800;cursor:pointer;font-family:inherit"><iconify-icon icon="solar:radar-2-bold-duotone" width="14" height="14"></iconify-icon>Debug</button>
    <button type="button" onclick="clearCreativeHtmlMotionSelectionContext()" style="display:inline-flex;align-items:center;gap:6px;border:none;background:rgba(255,255,255,0.06);color:#d6d3d1;border-radius:6px;padding:6px 10px;font-size:11px;font-weight:800;cursor:pointer;font-family:inherit"><iconify-icon icon="solar:close-circle-bold-duotone" width="14" height="14"></iconify-icon>Clear</button>
  `;
  creativeHtmlMotionActionPopoverEl.style.display = 'flex';
  positionCreativeHtmlMotionPopover(creativeHtmlMotionActionPopoverEl, element, frame);
}

function toggleCreativeHtmlMotionSpatialDebug() {
  creativeHtmlMotionSpatialDebugEnabled = !creativeHtmlMotionSpatialDebugEnabled;
  updateCreativeHtmlMotionSpatialDebugOverlay(creativeHtmlMotionLastClickedFrame);
  if (creativeHtmlMotionLastClickedElement && creativeHtmlMotionLastClickedFrame) {
    showCreativeHtmlMotionActionPopover(creativeHtmlMotionLastClickedElement, creativeHtmlMotionLastClickedFrame);
  }
  showToast(
    creativeHtmlMotionSpatialDebugEnabled ? 'HTML Motion: spatial debug on.' : 'HTML Motion: spatial debug off.',
    creativeHtmlMotionSpatialDebugEnabled ? 'Showing layout bodies, collision halos, and flow exclusions.' : 'Spatial debug overlay hidden.',
    'info'
  );
}

function repositionCreativeHtmlMotionPopovers() {
  if (creativeHtmlMotionActionPopoverEl && creativeHtmlMotionActionPopoverEl.style.display !== 'none' && creativeHtmlMotionLastClickedElement && creativeHtmlMotionLastClickedFrame) {
    showCreativeHtmlMotionActionPopover(creativeHtmlMotionLastClickedElement, creativeHtmlMotionLastClickedFrame);
  }
  if (creativeHtmlMotionChatPopoverEl && creativeHtmlMotionChatPopoverEl.style.display !== 'none' && creativeHtmlMotionLastClickedElement && creativeHtmlMotionLastClickedFrame) {
    positionCreativeHtmlMotionPopover(creativeHtmlMotionChatPopoverEl, creativeHtmlMotionLastClickedElement, creativeHtmlMotionLastClickedFrame);
  }
}

function hideCreativeHtmlMotionPopovers() {
  if (creativeHtmlMotionActionPopoverEl) creativeHtmlMotionActionPopoverEl.style.display = 'none';
  if (creativeHtmlMotionChatPopoverEl) creativeHtmlMotionChatPopoverEl.style.display = 'none';
}

function hideCreativeHtmlMotionChatPopover() {
  if (creativeHtmlMotionChatPopoverEl) creativeHtmlMotionChatPopoverEl.style.display = 'none';
}

function handleCreativeHtmlMotionChat() {
  if (creativeHtmlMotionActionPopoverEl) creativeHtmlMotionActionPopoverEl.style.display = 'none';
  if (!creativeHtmlMotionLastClickedElement || !creativeHtmlMotionLastClickedFrame) return;
  showCreativeHtmlMotionChatPopover(creativeHtmlMotionLastClickedElement, creativeHtmlMotionLastClickedFrame);
}

function handleCreativeHtmlMotionEdit() {
  if (creativeHtmlMotionActionPopoverEl) creativeHtmlMotionActionPopoverEl.style.display = 'none';
  const el = creativeHtmlMotionLastClickedElement;
  const frame = creativeHtmlMotionLastClickedFrame;
  if (!el || !frame || !isCreativeHtmlMotionElementTextEditable(el)) return;
  showCreativeHtmlMotionInlineEditor(el, frame);
}

async function handleCreativeHtmlMotionAutoHeight() {
  if (creativeHtmlMotionActionPopoverEl) creativeHtmlMotionActionPopoverEl.style.display = 'none';
  const el = creativeHtmlMotionLastClickedElement;
  const frame = creativeHtmlMotionLastClickedFrame;
  if (!el || !frame || !isCreativeHtmlMotionElementTextEditable(el)) return;
  try {
    const measurement = measureCreativeHtmlMotionTextElement(el, frame, String(el.textContent || ''));
    if (!measurement) throw new Error('Could not measure selected text.');
    const nextHeight = Math.max(24, Math.ceil(measurement.measuredHeight + 8));
    await patchSelectedCreativeHtmlMotionTextStyle({
      height: `${nextHeight}px`,
      minHeight: `${nextHeight}px`,
      boxSizing: 'border-box',
    }, 'Auto-fit selected HTML motion text height with PreText.', 'HTML Motion: text height fit.');
  } catch (err) {
    showToast(`HTML motion auto-height failed: ${err.message || err}`, 'error');
  }
}

async function handleCreativeHtmlMotionShrinkToFit() {
  if (creativeHtmlMotionActionPopoverEl) creativeHtmlMotionActionPopoverEl.style.display = 'none';
  const el = creativeHtmlMotionLastClickedElement;
  const frame = creativeHtmlMotionLastClickedFrame;
  if (!el || !frame || !isCreativeHtmlMotionElementTextEditable(el)) return;
  try {
    const computed = frame.contentWindow?.getComputedStyle?.(el);
    const rect = el.getBoundingClientRect();
    if (!computed || !rect.width || !rect.height) throw new Error('Could not inspect selected text bounds.');
    const startSize = Math.max(8, parseCreativeHtmlMotionPx(computed.fontSize, 16));
    const minSize = Math.max(10, Math.floor(startSize * 0.55));
    let chosen = measureCreativeHtmlMotionTextForSize(el, frame, startSize, rect.width, rect.height);
    for (let size = Math.floor(startSize); size >= minSize; size -= 1) {
      const measured = measureCreativeHtmlMotionTextForSize(el, frame, size, rect.width, rect.height);
      if (!measured) continue;
      chosen = measured;
      if (!measured.overflowY) break;
    }
    if (!chosen) throw new Error('Could not calculate a fitting font size.');
    await patchSelectedCreativeHtmlMotionTextStyle({
      fontSize: `${Math.round(chosen.fontSize)}px`,
      lineHeight: Number(chosen.lineHeightRatio || 1.15).toFixed(2),
      boxSizing: 'border-box',
    }, 'Shrink selected HTML motion text to fit with PreText.', 'HTML Motion: text shrunk to fit.');
  } catch (err) {
    showToast(`HTML motion shrink-to-fit failed: ${err.message || err}`, 'error');
  }
}

async function handleCreativeHtmlMotionBalanceText() {
  if (creativeHtmlMotionActionPopoverEl) creativeHtmlMotionActionPopoverEl.style.display = 'none';
  const el = creativeHtmlMotionLastClickedElement;
  const frame = creativeHtmlMotionLastClickedFrame;
  if (!el || !frame || !isCreativeHtmlMotionElementTextEditable(el)) return;
  try {
    const rect = el.getBoundingClientRect();
    if (!rect.width || !rect.height) throw new Error('Could not inspect selected text bounds.');
    const currentWidth = Math.max(24, Math.round(rect.width));
    const minWidth = Math.max(80, Math.round(currentWidth * 0.72));
    const maxWidth = Math.round(currentWidth * 1.28);
    let best = null;
    for (let width = minWidth; width <= maxWidth; width += 8) {
      const measured = measureCreativeHtmlMotionTextForSize(
        el,
        frame,
        Math.max(8, parseCreativeHtmlMotionPx(frame.contentWindow?.getComputedStyle?.(el)?.fontSize, 16)),
        width,
        rect.height
      );
      if (!measured) continue;
      const linePenalty = Math.abs(measured.lineCount - 2.5) * 28;
      const overflowPenalty = measured.overflowY ? 10000 + Math.max(0, measured.measuredHeight - rect.height) * 20 : 0;
      const driftPenalty = Math.abs(width - currentWidth) * 0.18;
      const ragPenalty = Math.abs((measured.measuredHeight / Math.max(1, measured.lineHeightPx)) - measured.lineCount) * 6;
      const score = linePenalty + overflowPenalty + driftPenalty + ragPenalty;
      if (!best || score < best.score) best = { score, width, measured };
    }
    if (!best) throw new Error('Could not calculate a balanced text width.');
    await patchSelectedCreativeHtmlMotionTextStyle({
      width: `${Math.round(best.width)}px`,
      boxSizing: 'border-box',
    }, 'Balance selected HTML motion text width with PreText.', 'HTML Motion: text balanced.');
  } catch (err) {
    showToast(`HTML motion text balance failed: ${err.message || err}`, 'error');
  }
}

function isCreativeHtmlMotionElementTextEditable(element) {
  if (!element || element.nodeType !== 1) return false;
  const tag = String(element.tagName || '').toLowerCase();
  if (['input','textarea','select','script','style','img','svg','video','audio','iframe','canvas','picture','source','hr','br','meta','link'].includes(tag)) return false;
  const text = String(element.innerText || element.textContent || '').trim();
  if (!text) return false;
  const children = Array.from(element.children || []);
  if (!children.length) return true;
  const inlineTags = new Set(['b','i','em','strong','span','br','u','small','sup','sub','mark']);
  return children.every((child) => inlineTags.has(String(child.tagName || '').toLowerCase()) && !child.children.length);
}

function showCreativeHtmlMotionInlineEditor(element, frame) {
  if (!element || !frame) return;
  if (element.dataset.prometheusHtmlMotionInlineEditing === '1') return;
  const originalText = String(element.textContent || '');
  element.dataset.prometheusHtmlMotionInlineEditing = '1';
  element.dataset.prometheusHtmlMotionOriginalText = originalText;
  element.setAttribute('contenteditable', 'true');
  element.spellcheck = false;
  try { element.focus({ preventScroll: false }); } catch { element.focus(); }
  applyCreativeHtmlMotionPretextInlineFeedback(element, frame, originalText);
  try {
    const doc = frame.contentDocument;
    const range = doc.createRange();
    range.selectNodeContents(element);
    const sel = frame.contentWindow.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
  } catch {}
  let canceled = false;
  const cleanup = () => {
    element.removeEventListener('blur', onBlur);
    element.removeEventListener('keydown', onKey);
    element.removeEventListener('input', onInput);
    element.removeAttribute('contenteditable');
    element.style.outline = '';
    element.style.boxShadow = '';
    element.removeAttribute('title');
    delete element.dataset.prometheusHtmlMotionPretext;
    delete element.dataset.prometheusHtmlMotionInlineEditing;
  };
  const onKey = (e) => {
    if (e.key === 'Escape') { e.preventDefault(); canceled = true; element.blur(); }
    else if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); element.blur(); }
  };
  const onInput = () => {
    applyCreativeHtmlMotionPretextInlineFeedback(element, frame, String(element.textContent || ''));
  };
  const onBlur = () => {
    cleanup();
    if (canceled) {
      element.textContent = originalText;
      delete element.dataset.prometheusHtmlMotionOriginalText;
      return;
    }
    commitCreativeHtmlMotionInlineEdit(element, originalText);
  };
  element.addEventListener('blur', onBlur);
  element.addEventListener('keydown', onKey);
  element.addEventListener('input', onInput);
}

async function commitCreativeHtmlMotionInlineEdit(element, originalText) {
  const newText = String(element.textContent || '');
  delete element.dataset.prometheusHtmlMotionOriginalText;
  if (newText === originalText) return;
  if (!creativeHtmlMotionClip) {
    element.textContent = originalText;
    showToast('No active HTML motion clip to patch.', 'error');
    return;
  }
  const measurement = measureCreativeHtmlMotionTextElement(element, creativeHtmlMotionLastClickedFrame, newText);
  try {
    const result = await patchCreativeHtmlMotionInlineTextBySelection(element, originalText, newText);
    const appliedCount = (Array.isArray(result?.appliedOps) ? result.appliedOps : Array.isArray(result?.applied) ? result.applied : [])
      .reduce((sum, op) => sum + Math.max(0, Number(op?.count) || 0), 0);
    if (!appliedCount) throw new Error('Could not uniquely locate that text in the clip HTML.');
    showToast(
      measurement?.overflowY ? 'HTML Motion: text updated, but may overflow.' : 'HTML Motion: text updated.',
      measurement?.overflowY ? 'PreText measured the edited copy taller than its selected box.' : 'PreText fit check passed.',
      measurement?.overflowY ? 'warn' : 'success'
    );
    if (creativeHtmlMotionLastClickedElement && creativeHtmlMotionLastClickedFrame) {
      creativeHtmlMotionSelectedElementContext = extractCreativeHtmlMotionElementContext(creativeHtmlMotionLastClickedElement, creativeHtmlMotionLastClickedFrame);
      updateDesignSelectionChip();
    }
  } catch (err) {
    element.textContent = originalText;
    showToast(`HTML motion edit failed: ${err.message || err}`, 'error');
  }
}

async function patchCreativeHtmlMotionInlineTextBySelection(element, originalText, newText) {
  const selector = String(creativeHtmlMotionSelectedElementContext?.selector || '').trim();
  if (selector) {
    try {
      const read = await readCreativeHtmlMotionClip({ includeHtml: true });
      const html = String(read?.clip?.html || read?.html || '');
      if (html) {
        const parser = new DOMParser();
        const doc = parser.parseFromString(html, 'text/html');
        const target = doc.querySelector(selector);
        if (target) {
          const beforeOuter = String(target.outerHTML || '');
          target.textContent = String(newText || '');
          const afterOuter = String(target.outerHTML || '');
          if (beforeOuter && afterOuter && beforeOuter !== afterOuter) {
            return patchCreativeHtmlMotionClip({
              reason: `Direct inline text edit for selected HTML motion element ${selector}.`,
              ops: [{ op: 'replace_text', find: beforeOuter, replace: afterOuter, occurrence: 1 }],
            });
          }
        }
      }
    } catch {}
  }
  const originalEscaped = _designHtmlEscape(originalText);
  const newEscaped = _designHtmlEscape(newText);
  return patchCreativeHtmlMotionClip({
    reason: 'Direct inline text edit from the HTML motion preview.',
    ops: [
      { op: 'replace_text', find: originalText, replace: newText, occurrence: 1, required: false },
      originalEscaped !== originalText
        ? { op: 'replace_text', find: originalEscaped, replace: newEscaped, occurrence: 1, required: false }
        : null,
    ].filter(Boolean),
  });
}

function showCreativeHtmlMotionChatPopover(element, frame) {
  if (!creativeHtmlMotionChatPopoverEl) {
    creativeHtmlMotionChatPopoverEl = document.createElement('div');
    creativeHtmlMotionChatPopoverEl.id = 'creative-html-motion-chat-popover';
    creativeHtmlMotionChatPopoverEl.style.cssText = 'position:fixed;z-index:10000;display:none;width:320px;padding:10px;border-radius:12px;border:1px solid rgba(255,255,255,0.14);background:rgba(12,16,24,0.98);box-shadow:0 14px 36px rgba(0,0,0,0.5);backdrop-filter:blur(14px);font-family:Manrope,sans-serif;flex-direction:column;gap:8px';
    creativeHtmlMotionChatPopoverEl.innerHTML = `
      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px">
        <div style="font-size:10px;font-weight:800;letter-spacing:0.08em;text-transform:uppercase;color:#a8a29e">Chat about selected clip element</div>
        <button type="button" onclick="hideCreativeHtmlMotionChatPopover()" style="border:none;background:transparent;color:#a8a29e;font-size:16px;cursor:pointer;padding:0;line-height:1;font-family:inherit">x</button>
      </div>
      <textarea id="creative-html-motion-chat-input" rows="3" placeholder="Ask to move, restyle, replace, retime, or explain this element..." style="width:100%;box-sizing:border-box;border:1px solid rgba(255,255,255,0.12);background:rgba(255,255,255,0.04);color:#fafaf9;border-radius:8px;padding:8px 10px;font-size:12px;font-family:inherit;resize:vertical;outline:none"></textarea>
      <div style="display:flex;align-items:center;gap:6px">
        <div style="flex:1"></div>
        <button type="button" onclick="submitCreativeHtmlMotionChatPopover()" style="display:inline-flex;align-items:center;gap:5px;border:1px solid rgba(56,189,248,0.28);background:rgba(56,189,248,0.16);color:#bae6fd;border-radius:8px;padding:6px 12px;font-size:11px;font-weight:800;cursor:pointer;font-family:inherit"><iconify-icon icon="solar:plain-bold-duotone" width="14" height="14"></iconify-icon>Send</button>
      </div>
    `;
    document.body.appendChild(creativeHtmlMotionChatPopoverEl);
    const ta = creativeHtmlMotionChatPopoverEl.querySelector('#creative-html-motion-chat-input');
    ta?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submitCreativeHtmlMotionChatPopover(); }
      if (e.key === 'Escape') { e.preventDefault(); hideCreativeHtmlMotionChatPopover(); }
    });
  }
  const ta = document.getElementById('creative-html-motion-chat-input');
  if (ta) ta.value = '';
  creativeHtmlMotionChatPopoverEl.style.display = 'flex';
  positionCreativeHtmlMotionPopover(creativeHtmlMotionChatPopoverEl, element, frame);
  setTimeout(() => document.getElementById('creative-html-motion-chat-input')?.focus(), 30);
}

async function submitCreativeHtmlMotionChatPopover() {
  const textarea = document.getElementById('creative-html-motion-chat-input');
  const text = String(textarea?.value || '').trim();
  if (!text) return;
  const mainInput = document.getElementById('chat-input');
  if (!mainInput) { showToast('Main chat input not found.', 'error'); return; }
  mainInput.value = text;
  hideCreativeHtmlMotionChatPopover();
  try { await sendChat(); } catch (err) { showToast(`Send failed: ${err.message}`, 'error'); }
}
window.handleCreativeHtmlMotionChat = handleCreativeHtmlMotionChat;
window.handleCreativeHtmlMotionEdit = handleCreativeHtmlMotionEdit;
window.handleCreativeHtmlMotionAutoHeight = handleCreativeHtmlMotionAutoHeight;
window.handleCreativeHtmlMotionShrinkToFit = handleCreativeHtmlMotionShrinkToFit;
window.handleCreativeHtmlMotionBalanceText = handleCreativeHtmlMotionBalanceText;
window.handleCreativeHtmlMotionSeparateFlowObject = handleCreativeHtmlMotionSeparateFlowObject;
window.toggleCreativeHtmlMotionSpatialDebug = toggleCreativeHtmlMotionSpatialDebug;
window.hideCreativeHtmlMotionChatPopover = hideCreativeHtmlMotionChatPopover;
window.submitCreativeHtmlMotionChatPopover = submitCreativeHtmlMotionChatPopover;
window.clearCreativeHtmlMotionSelectionContext = clearCreativeHtmlMotionSelectionContext;
window.canvasSelectCreativeHtmlMotionBySelector = canvasSelectCreativeHtmlMotionBySelector;
window.canvasHandleCreativeHtmlMotionLanePointer = canvasHandleCreativeHtmlMotionLanePointer;
